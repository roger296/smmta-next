/**
 * The shop an email is being built for (docs/messaging/SPEC.md 4.1). While a
 * send is rendered and addressed, everything that makes a shop link — the
 * links in blocks, the tracking tags, the unsubscribe and preferences pages,
 * the List-Unsubscribe header — reads the base URL from here, and the layout
 * takes the shop's name, colour, logo and footer note. Outside a scope the
 * email system behaves as before: STOREFRONT_BASE_URL and the house style.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface ShopScope {
  id: string;
  /** The shop's channel slug, used in unsubscribe and preferences links. */
  slug?: string | null;
  displayName: string;
  baseUrl: string;
  logoUrl?: string | null;
  accent?: string | null;
  /** Button colour; the house ink when unset. */
  button?: string | null;
  footerNote?: string | null;
}

const store = new AsyncLocalStorage<ShopScope>();

export function withShop<T>(shop: ShopScope | null | undefined, fn: () => T): T {
  if (!shop) return fn();
  return store.run({ ...shop, baseUrl: shop.baseUrl.replace(/\/+$/, '') }, fn);
}

export function currentShop(): ShopScope | undefined {
  return store.getStore();
}

/** A brand row as a scope. */
export function shopScopeOf(b: {
  id: string;
  channelSlug?: string;
  displayName: string;
  baseUrl: string;
  logoUrl: string | null;
  theme: Record<string, string>;
  footerNote: string | null;
}): ShopScope {
  const colour = (v: string | undefined) => (v && /^#[0-9A-Fa-f]{6}$/.test(v) ? v : null);
  return {
    id: b.id,
    slug: b.channelSlug ?? null,
    displayName: b.displayName,
    baseUrl: b.baseUrl,
    logoUrl: b.logoUrl,
    accent: colour(b.theme?.accent),
    button: colour(b.theme?.button),
    footerNote: b.footerNote,
  };
}
