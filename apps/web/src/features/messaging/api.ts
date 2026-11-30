/**
 * Data hooks for shops, lists, saved audiences and contact channels
 * (docs/messaging). Thin wrappers over the API's /messaging/* admin routes.
 * Query keys sit under ['email'] so the email mutations refresh them too.
 */
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

export interface Shop {
  id: string;
  channelId: string;
  channelSlug: string;
  displayName: string;
  fromName: string;
  fromEmail: string;
  replyTo: string;
  baseUrl: string;
  logoUrl: string | null;
  theme: { accent?: string; button?: string };
  footerNote: string | null;
  smsSender: string | null;
  whatsappSender: string | null;
  digestEnabled: boolean;
  digestKind: 'materials' | 'categories';
  isActive: boolean;
  isDefault: boolean;
}

export interface ListRow {
  name: string;
  contacts: number;
  defaultBrandId: string | null;
  shopName: string | null;
}

export interface SavedAudience {
  id: string;
  name: string;
  description: string | null;
  tree: Record<string, unknown>;
  summary: string;
  createdBy: string;
  updatedAt: string;
}

export interface AudiencePreview {
  count: number;
  matched: number;
  excluded: Record<string, number>;
  description: string;
  samples: Array<{ id: string; email: string; marketingStatus: string; isTrade: boolean }>;
}

export type Channel = 'email' | 'sms' | 'whatsapp';
export type ChannelConsent = 'none' | 'transactional_only' | 'all' | 'never';

export interface ContactChannels {
  addresses: Array<{ channel: Channel; address: string; deliverability: string; source: string }>;
  consent: Record<Channel, ChannelConsent>;
  shops: Array<{ brandId: string; shopName: string; via: string; isCustomer: boolean; orderCount: number; firstSeenAt: string; lastOrderAt: string | null }>;
  optOuts: Array<{ brandId: string; shopName: string; channel: Channel; source: string; createdAt: string }>;
}

export const mk = {
  shops: ['email', 'messaging', 'shops'] as const,
  lists: ['email', 'messaging', 'lists'] as const,
  audiences: ['email', 'messaging', 'audiences'] as const,
  channels: ['email', 'messaging', 'channels'] as const,
  contact: (id: string) => ['email', 'messaging', 'contact', id] as const,
};

export const useShops = () =>
  useQuery({
    queryKey: mk.shops,
    queryFn: () => apiFetch<{ shops: Shop[]; channelsWithoutShop: Array<{ id: string; slug: string; name: string; kind: string }> }>('/messaging/shops'),
  });

export const useLists = () => useQuery({ queryKey: mk.lists, queryFn: () => apiFetch<ListRow[]>('/messaging/lists') });

export const useAudiences = () => useQuery({ queryKey: mk.audiences, queryFn: () => apiFetch<SavedAudience[]>('/messaging/audiences') });

export const useChannelModes = () =>
  useQuery({ queryKey: mk.channels, queryFn: () => apiFetch<{ modes: Record<Channel, string>; channels: Channel[] }>('/messaging/channels') });

export const useContactChannels = (id: string) => useQuery({ queryKey: mk.contact(id), queryFn: () => apiFetch<ContactChannels>(`/messaging/contacts/${id}`) });

export interface ShopReportRow {
  brandId: string | null;
  shop: string;
  channel: Channel;
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  complained: number;
  dropped: number;
  orders: number;
  revenueExVat: number;
  revenuePer1000: number;
}

export const useShopReport = (days: number) =>
  useQuery({ queryKey: ['email', 'messaging', 'report', days] as const, queryFn: () => apiFetch<ShopReportRow[]>('/messaging/reports', { searchParams: { days } }) });

export interface WhatsappTemplate {
  id: string;
  brandId: string | null;
  name: string;
  contentSid: string;
  category: 'marketing' | 'utility';
  language: string;
  body: string;
  variables: number;
  isActive: boolean;
}

export const useWhatsappTemplates = () =>
  useQuery({ queryKey: ['email', 'messaging', 'whatsapp-templates'] as const, queryFn: () => apiFetch<WhatsappTemplate[]>('/messaging/whatsapp-templates') });

/** A template's wording with its fill-ins in place. */
export function fillTemplate(body: string, variables: string[]): string {
  return body.replace(/\{\{(\d+)\}\}/g, (_m, n: string) => variables[Number(n) - 1] || `{{${n}}}`);
}

export const CONSENT_LABEL: Record<ChannelConsent, string> = {
  none: 'No consent',
  transactional_only: 'Transactional only',
  all: 'Accepts all',
  never: 'Never',
};
