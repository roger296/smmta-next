/**
 * Shops that send messages under their own name (docs/messaging/SPEC.md 4.1).
 * A brand is keyed to its sales channel, so anything that knows the channel
 * — a storefront's API key, an order — knows the brand.
 */
import { and, asc, eq } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { channels, messageBrands, type MessageBrand } from '../../db/schema/index.js';
import { getSingletonCompanyId } from '../../shared/auth/company.js';
import { envStorefrontBaseUrl } from '../email/lib/config.js';
import type { Executor } from '../email/lib/db.js';

export type Brand = MessageBrand & { channelSlug: string };

const TTL_MS = 60_000;
let cache: { at: number; rows: Brand[] } | null = null;

/** Forget cached brands (after an edit, and in tests). */
export function clearBrandCache(): void {
  cache = null;
}

export async function listBrands(ex: Executor = getDb()): Promise<Brand[]> {
  if (cache && Date.now() - cache.at < TTL_MS && ex === getDb()) return cache.rows;
  const rows = await ex
    .select({ brand: messageBrands, slug: channels.slug })
    .from(messageBrands)
    .innerJoin(channels, eq(channels.id, messageBrands.channelId))
    .orderBy(asc(messageBrands.createdAt));
  const brands = rows.map((r) => ({ ...r.brand, channelSlug: r.slug }));
  if (ex === getDb()) cache = { at: Date.now(), rows: brands };
  return brands;
}

export async function getBrand(id: string | null | undefined, ex?: Executor): Promise<Brand | undefined> {
  if (!id) return undefined;
  return (await listBrands(ex)).find((b) => b.id === id);
}

/** The brand of a sales channel (a storefront key's channel, an order's). */
export async function brandForChannel(channelId: string | null | undefined, ex?: Executor): Promise<Brand | undefined> {
  if (!channelId) return undefined;
  return (await listBrands(ex)).find((b) => b.channelId === channelId);
}

export async function brandBySlug(slug: string, ex?: Executor): Promise<Brand | undefined> {
  return (await listBrands(ex)).find((b) => b.channelSlug === slug);
}

/** The brand for mail that names none: the active brand whose web address is
 *  STOREFRONT_BASE_URL, else the first active brand. Undefined on an install
 *  with no shops set up, where the email system falls back to its settings. */
export async function defaultBrand(ex?: Executor): Promise<Brand | undefined> {
  const brands = (await listBrands(ex)).filter((b) => b.isActive);
  const base = envStorefrontBaseUrl();
  return brands.find((b) => b.baseUrl.replace(/\/+$/, '') === base) ?? brands[0];
}

/** The active shop at STOREFRONT_BASE_URL, if there is one. Mail that names
 *  no shop (order mail, automations) takes its look only from this shop, so
 *  its links never move to another web address. */
export async function shopAtStorefrontUrl(ex?: Executor): Promise<Brand | undefined> {
  const base = envStorefrontBaseUrl();
  return (await listBrands(ex)).find((b) => b.isActive && b.baseUrl.replace(/\/+$/, '') === base);
}

export interface BrandInput {
  channelId: string;
  displayName: string;
  fromName?: string;
  fromEmail: string;
  replyTo?: string;
  baseUrl: string;
  logoUrl?: string | null;
  theme?: Record<string, string>;
  footerNote?: string | null;
  digestEnabled?: boolean;
  digestKind?: 'materials' | 'categories';
  isActive?: boolean;
  /** Twilio sender for texts: a Messaging Service SID (MG…) or a number. */
  smsSender?: string | null;
  /** Twilio WhatsApp sender (phase 5). */
  whatsappSender?: string | null;
}

export async function createBrand(input: BrandInput, ex: Executor = getDb()): Promise<MessageBrand> {
  const [row] = await ex
    .insert(messageBrands)
    .values({
      companyId: getSingletonCompanyId(),
      channelId: input.channelId,
      displayName: input.displayName,
      fromName: input.fromName ?? input.displayName,
      fromEmail: input.fromEmail,
      replyTo: input.replyTo ?? input.fromEmail,
      baseUrl: input.baseUrl.replace(/\/+$/, ''),
      logoUrl: input.logoUrl ?? null,
      theme: input.theme ?? {},
      footerNote: input.footerNote ?? null,
      digestEnabled: input.digestEnabled ?? false,
      digestKind: input.digestKind ?? 'categories',
      isActive: input.isActive ?? true,
    })
    .returning();
  clearBrandCache();
  return row!;
}

export async function updateBrand(id: string, patch: Partial<Omit<BrandInput, 'channelId'>>, ex: Executor = getDb()): Promise<MessageBrand | undefined> {
  const [row] = await ex
    .update(messageBrands)
    .set({
      ...patch,
      ...(patch.baseUrl ? { baseUrl: patch.baseUrl.replace(/\/+$/, '') } : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(messageBrands.id, id)))
    .returning();
  clearBrandCache();
  return row;
}
