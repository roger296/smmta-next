/**
 * Store Analytics data hooks (docs/ANALYTICS.md): thin wrappers over the
 * API's /analytics/* routes.
 */
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

export interface RangeParams {
  from: string;
  to: string;
  channel?: string;
}

export interface Overview {
  visitors: number;
  pageViews: number;
  productViews: number;
  addToCarts: number;
  orders: number;
  salesExVat: number;
  conversionRate: number;
  daily: Array<{ day: string; visitors: number; pageViews: number; addToCarts: number; orders: number }>;
  devices: Array<{ device: string; visitors: number }>;
}

export interface ProductRow {
  productId: string;
  name: string;
  colour: string | null;
  groupSlug: string | null;
  views: number;
  viewers: number;
  addToCarts: number;
  orders: number;
  units: number;
  salesExVat: number;
  featured?: boolean;
}

export interface Sources {
  bySource: Array<{ source: string; visitors: number; addToCarts: number; orders: number; salesExVat: number }>;
  referrers: Array<{ host: string; visitors: number }>;
  campaigns: Array<{ campaignId: string; name: string; visitors: number; productViews: number; addToCarts: number; orders: number; salesExVat: number }>;
}

export interface CampaignAnalytics {
  campaignId: string;
  name: string;
  range: { from: string; to: string };
  funnel: {
    sent: number;
    delivered: number;
    clicked: number;
    visitors: number;
    productViewers: number;
    productViews: number;
    basketVisitors: number;
    addToCarts: number;
    orders: number;
    salesExVat: number;
  };
  products: ProductRow[];
}

const params = (r: RangeParams) => ({ from: r.from, to: r.to, ...(r.channel ? { channel: r.channel } : {}) });

export const useAnalyticsShops = () =>
  useQuery({ queryKey: ['analytics', 'shops'], queryFn: () => apiFetch<Array<{ id: string; slug: string; name: string }>>('/analytics/shops') });
export const useAnalyticsOverview = (r: RangeParams) =>
  useQuery({ queryKey: ['analytics', 'overview', r], queryFn: () => apiFetch<Overview>('/analytics/overview', { searchParams: params(r) }) });
export const useAnalyticsPages = (r: RangeParams) =>
  useQuery({ queryKey: ['analytics', 'pages', r], queryFn: () => apiFetch<Array<{ path: string; views: number; visitors: number }>>('/analytics/pages', { searchParams: { ...params(r), limit: '25' } }) });
export const useAnalyticsProducts = (r: RangeParams) =>
  useQuery({ queryKey: ['analytics', 'products', r], queryFn: () => apiFetch<ProductRow[]>('/analytics/products', { searchParams: { ...params(r), limit: '50' } }) });
export const useAnalyticsSources = (r: RangeParams) =>
  useQuery({ queryKey: ['analytics', 'sources', r], queryFn: () => apiFetch<Sources>('/analytics/sources', { searchParams: params(r) }) });
export const useCampaignAnalytics = (id: string, enabled = true) =>
  useQuery({ queryKey: ['analytics', 'campaign', id], queryFn: () => apiFetch<CampaignAnalytics>(`/analytics/campaigns/${id}`), enabled, refetchInterval: 5 * 60_000 });

/** UK date (YYYY-MM-DD) `days` ago; 0 = today. */
export function ukDate(daysAgo = 0, now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now.getTime() - daysAgo * 86_400_000));
}

export const gbp = (n: number) => `£${n.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const pct = (n: number, digits = 1) => `${(n * 100).toFixed(digits)}%`;
/** a / b as a percentage, or a dash when b is 0. */
export const rate = (a: number, b: number) => (b ? pct(a / b) : '—');

export const SOURCE_LABELS: Record<string, string> = {
  email: 'Email',
  search: 'Search engines',
  social: 'Social media',
  referral: 'Other sites',
  paid: 'Paid ads',
  direct: 'Direct',
};

/** Show a product's colour beside its name unless the name already says it. */
export const showColour = (p: { name: string; colour: string | null }) => !!p.colour && !p.name.toLowerCase().includes(p.colour.toLowerCase());

/** "2026-11-26" → "26 Nov". */
export const shortDay = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
