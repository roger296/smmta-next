/**
 * Typed server-side client for the SMMTA-NEXT storefront read surface
 * (Prompt 4 endpoints).
 *
 * Retries 5xx and network errors up to 3 times with jittered exponential
 * back-off. Any 4xx or terminal failure throws `SmmtaApiError` carrying the
 * status and parsed body so route handlers can branch on `notFound()` vs.
 * a 5xx page.
 *
 * Server-only — guarded by `import 'server-only'` to keep the api key out
 * of the client bundle.
 */
import 'server-only';
import { getEnv } from './env';
import type {
  ApiEnvelope,
  FullGroup,
  FullProduct,
  GroupListItem,
  PublicOrder,
} from './api-types';

export class SmmtaApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = 'SmmtaApiError';
    this.status = status;
    this.body = body;
  }
}

interface RequestOptions {
  /** Next.js fetch revalidate window in seconds. Defaults to 60. Pass `false`
   *  to opt out of caching entirely. */
  revalidate?: number | false;
  /** Tags for fine-grained `revalidateTag` invalidation. */
  tags?: string[];
  signal?: AbortSignal;
  /** Optional `X-Request-Id` to propagate. The API mirrors it back so a
   *  single id ties storefront → API → Mollie / SendGrid log lines
   *  together for end-to-end tracing. Omit to skip the header. */
  requestId?: string;
}

interface MutationOptions {
  signal?: AbortSignal;
  /** Optional Idempotency-Key forwarded to SMMTA (used by order commit). */
  idempotencyKey?: string;
  /** Optional `X-Request-Id` for trace propagation — same role as on
   *  RequestOptions above. */
  requestId?: string;
}

const DEFAULT_RETRIES = 3;
/** Base back-off in ms. Final delay = uniform(0, base * 2^attempt + base). */
const BASE_BACKOFF_MS = 200;

function isRetriable(status: number): boolean {
  return status >= 500 && status <= 599;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoffMs(attempt: number, baseMs = BASE_BACKOFF_MS): number {
  const exp = baseMs * 2 ** attempt;
  return Math.floor(Math.random() * (exp + baseMs));
}

async function safeJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

function ensureTrailingSlash(s: string): string {
  return s.endsWith('/') ? s : `${s}/`;
}

/** Internal fetch with retries. Exposed for testing only — page code uses the
 *  typed entry points below. */
export async function smmtaFetch<T>(
  path: string,
  options: RequestOptions = {},
  retries = DEFAULT_RETRIES,
): Promise<T> {
  const env = getEnv();
  const url = new URL(
    path.startsWith('/') ? path.slice(1) : path,
    ensureTrailingSlash(env.SMMTA_API_BASE_URL),
  );

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (env.SMMTA_API_KEY) headers.Authorization = `Bearer ${env.SMMTA_API_KEY}`;
  if (options.requestId) headers['X-Request-Id'] = options.requestId;

  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers,
        signal: options.signal,
        next:
          options.revalidate === false
            ? { revalidate: false, tags: options.tags }
            : { revalidate: options.revalidate ?? 60, tags: options.tags },
      });

      if (res.ok) {
        const envelope = (await res.json()) as ApiEnvelope<T>;
        if (!envelope.success) {
          throw new SmmtaApiError(
            envelope.error ?? `Request to ${path} failed`,
            res.status,
            envelope,
          );
        }
        return envelope.data as T;
      }

      const body = await safeJson(res);
      if (isRetriable(res.status) && attempt < retries) {
        await sleep(backoffMs(attempt));
        continue;
      }
      throw new SmmtaApiError(
        typeof body === 'object' && body && 'error' in body && typeof body.error === 'string'
          ? body.error
          : `Request to ${path} failed with ${res.status}`,
        res.status,
        body,
      );
    } catch (err) {
      lastError = err;
      // SmmtaApiError from a 4xx is terminal — we already decided not to retry.
      if (err instanceof SmmtaApiError) throw err;
      if (attempt >= retries) break;
      await sleep(backoffMs(attempt));
    }
  }

  throw lastError instanceof Error
    ? new SmmtaApiError(lastError.message, 0, undefined)
    : new SmmtaApiError(`Request to ${path} failed`, 0, undefined);
}

// ---------------------------------------------------------------------------
// Public typed API — used by the page components.
// ---------------------------------------------------------------------------

/** GET /storefront/groups — published groups + thin variants, first by sort
 *  order. Pass `limit` wherever the page only shows a few: the full clothing
 *  catalogue runs to thousands of ranges and around 100k variants. */
export function listGroups(opts?: RequestOptions & { limit?: number }): Promise<GroupListItem[]> {
  const { limit, ...fetchOpts } = opts ?? {};
  const path = limit ? `storefront/groups?limit=${encodeURIComponent(String(limit))}` : 'storefront/groups';
  return smmtaFetch<GroupListItem[]>(path, {
    revalidate: 60,
    tags: ['storefront:groups'],
    ...fetchOpts,
  });
}

/** GET /storefront/groups/:slug — full group with full variants. */
export function getGroupBySlug(
  slug: string,
  opts?: RequestOptions,
): Promise<FullGroup> {
  return smmtaFetch<FullGroup>(`storefront/groups/${encodeURIComponent(slug)}`, {
    revalidate: 60,
    tags: [`storefront:group:${slug}`],
    ...opts,
  });
}

// ─────────────────────────────────────────────────────────────────
// Category nav + category-products
// ─────────────────────────────────────────────────────────────────

export interface NavCategoryTop {
  slug: string;
  name: string;
  description: string | null;
  children: Array<{ slug: string; name: string }>;
}

export type StockState = 'IN_STOCK' | 'AVAILABLE_FROM_SUPPLIER' | 'OUT_OF_STOCK';

export interface ListingColour {
  name: string;
  hex: string | null;
}

/** One card on a category or search page. A range (`kind: 'range'`) carries
 *  every size and colour and opens /shop/<slug>, where they are picked; a
 *  product with no range page (`kind: 'product'`) opens /shop/p/<slug>. */
export interface CategoryListing {
  /** The range's id, or the product's for a product listed on its own. */
  id: string;
  kind: 'range' | 'product';
  slug: string | null;
  name: string;
  /** Cheapest and dearest of the variants that match the filters. */
  priceMinGbp: string | null;
  priceMaxGbp: string | null;
  heroImageUrl: string | null;
  /** The best stock state among the variants that match. */
  stockState: StockState;
  /** Colours alphabetical, sizes in size order. */
  colours: ListingColour[];
  sizes: string[];
  brand: string | null;
}

export interface CategoryMeta {
  slug: string;
  name: string;
  description: string | null;
  path: string;
  breadcrumbs: Array<{ slug: string; name: string; path: string }>;
}

export interface CategoryFacets {
  brand: Record<string, number>;
  colour: Record<string, number>;
  size: Record<string, number>;
  stockState: Record<StockState, number>;
  priceRange: { min: string; max: string } | null;
}

export interface CategoryProductsResponse {
  category: CategoryMeta;
  /** One page of listings — a range per card, not a size or colour. */
  listings: CategoryListing[];
  /** Listings across every page. */
  totalCount: number;
  /** Counts of listings. */
  facets: CategoryFacets;
}

/** GET /storefront/categories — top-tiers + visible subcategories. */
export function listCategories(opts?: RequestOptions): Promise<NavCategoryTop[]> {
  return smmtaFetch<NavCategoryTop[]>('storefront/categories', {
    revalidate: 300,
    tags: ['storefront:categories'],
    ...opts,
  });
}

/** GET /storefront/categories/:slugPath/products — products + facets
 *  for a category slug path (either `top` or `top/sub`). The slug path
 *  is URL-encoded with `/` → `%2F`. */
export function listCategoryProducts(
  slugPath: string,
  query: {
    stock?: string;
    colour?: string;
    size?: string;
    brand?: string;
    price?: string;
    sort?: string;
    page?: number;
  } = {},
  opts?: RequestOptions,
): Promise<CategoryProductsResponse> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== '') qs.set(k, String(v));
  }
  const queryStr = qs.toString();
  const url =
    `storefront/categories/${encodeURIComponent(slugPath)}/products` +
    (queryStr ? `?${queryStr}` : '');
  return smmtaFetch<CategoryProductsResponse>(url, {
    revalidate: 60,
    tags: [`storefront:category:${slugPath}`],
    ...opts,
  });
}

// ─────────────────────────────────────────────────────────────────
// Conversational search
// ─────────────────────────────────────────────────────────────────

export interface ParsedSearchQuery {
  interpretation: string;
  categorySlug?: string;
  keywords: string[];
  filters: Record<string, unknown>;
  confidence: 'high' | 'medium' | 'low';
}

export interface SearchResponse {
  interpretation: string;
  parsed: ParsedSearchQuery | null;
  /** One listing per range, as on the category pages. */
  listings: CategoryListing[];
  totalCount: number;
  confidence: 'high' | 'medium' | 'low' | null;
  llmBypassed: boolean;
  latencyMs: number;
}

/** GET /storefront/search?q=... — conversational search. */
export function searchProducts(
  query: string,
  opts?: RequestOptions,
): Promise<SearchResponse> {
  const qs = new URLSearchParams({ q: query }).toString();
  return smmtaFetch<SearchResponse>(`storefront/search?${qs}`, {
    // Don't cache search responses — they're per-query.
    revalidate: false,
    ...opts,
  });
}

/** GET /storefront/products/:slug — single product (works for grouped variants too). */
export function getProductBySlug(
  slug: string,
  opts?: RequestOptions,
): Promise<FullProduct> {
  return smmtaFetch<FullProduct>(`storefront/products/${encodeURIComponent(slug)}`, {
    revalidate: 60,
    tags: [`storefront:product:${slug}`],
    ...opts,
  });
}

/** GET /storefront/orders/:id — public-safe order projection used by
 *  the customer-facing `/track/[orderId]` page. Throws SmmtaApiError(404)
 *  if the order doesn't exist. The page handler turns that into notFound(). */
export function getPublicOrder(
  orderId: string,
  opts?: RequestOptions,
): Promise<PublicOrder> {
  return smmtaFetch<PublicOrder>(`storefront/orders/${encodeURIComponent(orderId)}`, {
    // The status timeline must reflect the latest API state — never cache.
    revalidate: false,
    ...opts,
  });
}

/** GET /storefront/products?ids=<csv> — batch lookup for cart price snapshots. */
export function getProductsByIds(
  ids: string[],
  opts?: RequestOptions,
): Promise<FullProduct[]> {
  if (ids.length === 0) return Promise.resolve([]);
  const params = new URLSearchParams({ ids: ids.join(',') });
  return smmtaFetch<FullProduct[]>(`storefront/products?${params.toString()}`, {
    // Cart price snapshots must always reflect live availability.
    revalidate: false,
    ...opts,
  });
}

// ---------------------------------------------------------------------------
// Storefront write surface (Prompt 5 endpoints) — used by checkout in Prompt 10.
// These intentionally do NOT go through `smmtaFetch` because:
//   - They're POST/DELETE; the retry loop is GET-shaped (idempotent reads).
//   - They need to map specific status codes (409 INSUFFICIENT_STOCK, 422
//     total mismatch, 410 reservation expired) into typed errors the
//     checkout orchestrator branches on.
// ---------------------------------------------------------------------------

export interface ReservationLineInput {
  productId: string;
  quantity: number;
}

export interface ReservationResult {
  reservationId: string;
  expiresAt: string;
  /** SUPPLIER lines are drop-shipped and hold no stock items. */
  lines: Array<{
    productId: string;
    quantity: number;
    source: 'WAREHOUSE' | 'SUPPLIER';
    supplierId?: string;
    stockItemIds: string[];
  }>;
  /** The per-parcel delivery charge, when defaultDeliveryChargeGbp was sent.
   *  Absent from an API that pre-dates per-supplier delivery. */
  delivery?: DeliveryQuote | null;
}

/** One parcel: our warehouse's items, or one supplier's. */
export interface DeliveryParcel {
  supplierId: string | null;
  /** Only when the supplier's name may be shown to customers. */
  supplierName: string | null;
  chargeGbp: string;
  productIds: string[];
}

/** A basket's delivery charge: one charge per parcel. */
export interface DeliveryQuote {
  totalGbp: string;
  parcels: DeliveryParcel[];
}

/** POST /storefront/delivery-quote — the delivery charge per parcel for a
 *  basket, before checkout. Nothing is reserved. */
export async function getDeliveryQuote(
  items: ReservationLineInput[],
  defaultDeliveryChargeGbp: string,
  opts?: MutationOptions,
): Promise<DeliveryQuote> {
  const { status, data, rawBody } = await smmtaPost<DeliveryQuote>(
    'storefront/delivery-quote',
    { items, defaultDeliveryChargeGbp },
    opts,
  );
  if (status === 200 && data) return data;
  throw new SmmtaApiError(`Delivery quote failed (${status})`, status, rawBody);
}

export interface InsufficientStockResponse {
  productId: string;
  available: number;
  requested: number;
}

export class InsufficientStockError extends Error {
  readonly productId: string;
  readonly available: number;
  readonly requested: number;
  constructor(body: InsufficientStockResponse) {
    super(
      `Insufficient stock for product ${body.productId}: only ${body.available} of ${body.requested} available`,
    );
    this.name = 'InsufficientStockError';
    this.productId = body.productId;
    this.available = body.available;
    this.requested = body.requested;
  }
}

async function smmtaPost<T>(
  path: string,
  body: unknown,
  opts: MutationOptions = {},
): Promise<{ status: number; data: T | null; rawBody: unknown }> {
  const env = getEnv();
  const url = new URL(
    path.startsWith('/') ? path.slice(1) : path,
    ensureTrailingSlash(env.SMMTA_API_BASE_URL),
  );
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (env.SMMTA_API_KEY) headers.Authorization = `Bearer ${env.SMMTA_API_KEY}`;
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
  if (opts.requestId) headers['X-Request-Id'] = opts.requestId;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: opts.signal,
    cache: 'no-store',
  });
  const raw = await safeJson(res);
  return {
    status: res.status,
    data:
      typeof raw === 'object' && raw && 'data' in raw
        ? ((raw as { data: T }).data ?? null)
        : null,
    rawBody: raw,
  };
}

async function smmtaDelete(
  path: string,
  opts: MutationOptions = {},
): Promise<{ status: number; rawBody: unknown }> {
  const env = getEnv();
  const url = new URL(
    path.startsWith('/') ? path.slice(1) : path,
    ensureTrailingSlash(env.SMMTA_API_BASE_URL),
  );
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (env.SMMTA_API_KEY) headers.Authorization = `Bearer ${env.SMMTA_API_KEY}`;
  if (opts.requestId) headers['X-Request-Id'] = opts.requestId;
  const res = await fetch(url, {
    method: 'DELETE',
    headers,
    signal: opts.signal,
    cache: 'no-store',
  });
  const rawBody = res.status === 204 ? null : await safeJson(res);
  return { status: res.status, rawBody };
}

/** POST /storefront/reservations. Throws InsufficientStockError on 409. */
export async function createReservation(
  items: ReservationLineInput[],
  opts: { ttlSeconds?: number; defaultDeliveryChargeGbp?: string } & MutationOptions = {},
): Promise<ReservationResult> {
  const { status, data, rawBody } = await smmtaPost<ReservationResult>(
    'storefront/reservations',
    {
      items,
      ttlSeconds: opts.ttlSeconds ?? 15 * 60,
      ...(opts.defaultDeliveryChargeGbp ? { defaultDeliveryChargeGbp: opts.defaultDeliveryChargeGbp } : {}),
    },
    opts,
  );
  if (status === 201 && data) return data;
  if (status === 409) {
    const body = rawBody as Partial<InsufficientStockResponse> & { error?: string };
    if (body && body.error === 'INSUFFICIENT_STOCK' && body.productId && body.available !== undefined) {
      throw new InsufficientStockError({
        productId: body.productId,
        available: body.available,
        requested: body.requested ?? 0,
      });
    }
  }
  throw new SmmtaApiError(
    `Reservation failed (${status})`,
    status,
    rawBody,
  );
}

/**
 * POST /storefront/notify-me — record a "notify me when back in stock"
 * request. Idempotent on (productId, email) for currently-pending rows.
 * Returns true on success.
 */
export async function notifyMe(
  input: { productId: string; email: string; subscribeToNewsletter: boolean },
  opts?: MutationOptions,
): Promise<{ ok: true }> {
  const { status, rawBody } = await smmtaPost<{ ok: true }>(
    'storefront/notify-me',
    input,
    opts,
  );
  if (status === 200 || status === 201) return { ok: true };
  throw new SmmtaApiError(
    `notify-me failed (${status})`,
    status,
    rawBody,
  );
}

/** POST /storefront/events — Store Analytics events (app/api/collect). */
export async function postSiteEvents(input: {
  ip: string;
  userAgent: string;
  events: Array<Record<string, unknown>>;
}): Promise<void> {
  const { status, rawBody } = await smmtaPost<{ kept: number }>('storefront/events', input, {
    signal: AbortSignal.timeout(3_000),
  });
  if (status !== 202) throw new SmmtaApiError(`site events failed (${status})`, status, rawBody);
}

/** DELETE /storefront/reservations/:id — idempotent. 204 on success, 404
 *  for an unknown id. */
export async function releaseReservation(
  reservationId: string,
  opts?: MutationOptions,
): Promise<void> {
  const { status, rawBody } = await smmtaDelete(
    `storefront/reservations/${encodeURIComponent(reservationId)}`,
    opts,
  );
  if (status === 204 || status === 404) return;
  throw new SmmtaApiError(
    `Reservation release failed (${status})`,
    status,
    rawBody,
  );
}

export interface OrderCommitInput {
  reservationId: string;
  customer: {
    email: string;
    firstName: string;
    lastName: string;
    phone?: string;
  };
  deliveryAddress: {
    line1: string;
    line2?: string;
    city: string;
    region?: string;
    postCode: string;
    country: string;
    contactName?: string;
  };
  invoiceAddress?: OrderCommitInput['deliveryAddress'];
  mollie: {
    paymentId: string;
    amount: string;
    currency: string;
    methodPaid: string;
    status: string;
  };
  deliveryCharge?: string;
}

export interface OrderCommitResult {
  orderId: string;
  status: string;
}

/** POST /storefront/orders. Idempotent on Idempotency-Key. */
export async function commitOrder(
  input: OrderCommitInput,
  idempotencyKey: string,
  opts?: MutationOptions,
): Promise<OrderCommitResult> {
  const { status, data, rawBody } = await smmtaPost<OrderCommitResult>(
    'storefront/orders',
    input,
    { ...opts, idempotencyKey },
  );
  if ((status === 201 || status === 200) && data) return data;
  throw new SmmtaApiError(
    `Order commit failed (${status})`,
    status,
    rawBody,
  );
}

/**
 * Cheap reachability probe used by /healthz. A 4xx is still "reachable"
 * from the storefront's perspective; only network failures and 5xx count
 * as down.
 */
export async function ping(timeoutMs = 2_000): Promise<{ ok: boolean; status: number }> {
  const env = getEnv();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const url = new URL(
      'storefront/products',
      ensureTrailingSlash(env.SMMTA_API_BASE_URL),
    );
    url.searchParams.set('ids', '00000000-0000-4000-8000-000000000000');
    const res = await fetch(url, {
      headers: env.SMMTA_API_KEY ? { Authorization: `Bearer ${env.SMMTA_API_KEY}` } : {},
      signal: ctrl.signal,
      cache: 'no-store',
    });
    return { ok: res.status < 500, status: res.status };
  } catch {
    return { ok: false, status: 0 };
  } finally {
    clearTimeout(t);
  }
}

/**
 * GET /storefront/email-links/cart — resolve a signed add-to-cart link from
 * an email to the product and quantity it names. Throws SmmtaApiError (410)
 * when the link is tampered with, expired or the product is gone.
 */
export async function resolveEmailCartLink(token: string): Promise<{ productId: string; quantity: number }> {
  return smmtaFetch<{ productId: string; quantity: number }>(
    `storefront/email-links/cart?t=${encodeURIComponent(token)}`,
    { revalidate: false },
    0,
  );
}

// ---------------------------------------------------------------------------
// Email marketing — consent, newsletter signup, basket capture
// ---------------------------------------------------------------------------

export interface EmailConsentInput {
  email: string;
  /** true = marketing consent; false = transactional email only. */
  granted: boolean;
  form: 'checkout' | 'signup_form';
  /** The exact words the shopper saw next to the tick box. */
  wording?: string;
  ip?: string;
  userAgent?: string;
}

/** POST /storefront/email/consent — record the checkout marketing tick box. */
export async function recordEmailConsent(
  input: EmailConsentInput,
  opts?: MutationOptions,
): Promise<{ ok: true }> {
  const { status, rawBody } = await smmtaPost<{ ok: true }>('storefront/email/consent', input, opts);
  if (status === 200 || status === 201) return { ok: true };
  throw new SmmtaApiError(`email consent failed (${status})`, status, rawBody);
}

export interface ChannelConsentInput {
  email: string;
  channel: 'sms' | 'whatsapp';
  phone: string;
  form: 'checkout' | 'signup_form';
  /** The exact words the shopper saw next to the tick box. */
  wording: string;
  ip?: string;
  userAgent?: string;
}

/** POST /storefront/messaging/consent — a ticked "Text me offers" box. */
export async function recordChannelConsent(input: ChannelConsentInput, opts?: MutationOptions): Promise<{ ok: true }> {
  const { status, rawBody } = await smmtaPost<{ ok: true }>('storefront/messaging/consent', input, opts);
  if (status === 200 || status === 201) return { ok: true };
  throw new SmmtaApiError(`messaging consent failed (${status})`, status, rawBody);
}

export interface EmailSubscribeInput {
  email: string;
  /** Interest keys, e.g. `material:pla`. Empty for no stated interests. */
  interests: string[];
  wording?: string;
  ip?: string;
  userAgent?: string;
}

/** POST /storefront/email/subscribe — newsletter signup (active opt-in). */
export async function subscribeEmail(
  input: EmailSubscribeInput,
  opts?: MutationOptions,
): Promise<{ ok: true }> {
  const { status, rawBody } = await smmtaPost<{ ok: true }>('storefront/email/subscribe', input, opts);
  if (status === 200 || status === 201) return { ok: true };
  throw new SmmtaApiError(`email subscribe failed (${status})`, status, rawBody);
}

export interface EmailCartInput {
  cartId: string;
  /** Channel slug, e.g. `filament-store`. */
  channel: string;
  email: string;
  lines: Array<{ productId: string; quantity: number; priceGbp?: string | null }>;
}

/** POST /storefront/email/cart — the basket and the shopper's address at
 *  checkout start, so an abandoned basket can be followed up by email. */
export async function reportEmailCart(
  input: EmailCartInput,
  opts?: MutationOptions,
): Promise<{ ok: true }> {
  const { status, rawBody } = await smmtaPost<{ ok: true }>('storefront/email/cart', input, opts);
  if (status === 200 || status === 201) return { ok: true };
  throw new SmmtaApiError(`email cart failed (${status})`, status, rawBody);
}
