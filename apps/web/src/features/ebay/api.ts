/**
 * eBay integration data hooks (docs/ebay/SPEC.md § Admin UI): thin wrappers
 * over the API's /ebay/* routes.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

export interface EbayChannelSettings {
  quantityCap: number;
  warehouseBuffer: number;
  dropshipBuffer: number;
  maxSnapshotAgeHours: number;
  outOfStockEndDays: number;
  minMarginPercent: number | null;
  warehouseHandlingDays: number;
  zeroRatedCategoryIds: string[];
  paymentPolicyId: string | null;
  returnPolicyId: string | null;
  carrierMap: Record<string, string>;
  revisionSoftLimit: number;
  shippingServiceCode: string;
  cancelAutoApprove: boolean;
}

export interface EbayAccountStatus {
  id: string;
  environment: string;
  displayName: string | null;
  status: string;
  connectedAt: string | null;
  refreshExpiresAt: string | null;
  expiringSoon: boolean;
  lastError: string | null;
}

export interface EbayChannelStatus {
  channelId: string;
  slug: string;
  name: string;
  marketplaceId: string;
  currency: string;
  paused: boolean;
  settings: EbayChannelSettings;
  account: EbayAccountStatus | null;
}

export interface EbayStatus {
  environment: 'sandbox' | 'production';
  usingFake: boolean;
  switches: Record<string, string | boolean>;
  channels: EbayChannelStatus[];
  callsToday: Record<string, { calls: number; failed: number }>;
  rateLimited: Array<{ api: string; until: string }>;
}

export const ebayKeys = {
  status: ['ebay', 'status'] as const,
};

export function useEbayStatus() {
  return useQuery({ queryKey: ebayKeys.status, queryFn: () => apiFetch<EbayStatus>('/ebay/status') });
}

export function useEbayConnect() {
  return useMutation<{ url: string }, Error, string>({
    mutationFn: (channelId) => apiFetch<{ url: string }>(`/ebay/channels/${channelId}/connect`, { method: 'POST' }),
  });
}

export function useEbayPause() {
  const qc = useQueryClient();
  return useMutation<{ paused: boolean }, Error, { channelId: string; paused: boolean }>({
    mutationFn: ({ channelId, paused }) =>
      apiFetch<{ paused: boolean }>(`/ebay/channels/${channelId}/${paused ? 'pause' : 'resume'}`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay'] }),
  });
}

export function useEbaySettings() {
  const qc = useQueryClient();
  return useMutation<EbayChannelSettings, Error, { channelId: string; patch: Partial<EbayChannelSettings> }>({
    mutationFn: ({ channelId, patch }) =>
      apiFetch<EbayChannelSettings>(`/ebay/channels/${channelId}/settings`, { method: 'PATCH', body: patch }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay'] }),
  });
}

/** Human wording for each switch. */
export const SWITCH_LABELS: Record<string, string> = {
  EBAY_ENV: 'eBay environment',
  EBAY_LISTING_MODE: 'Listing',
  EBAY_STOCK_PUSH_ENABLED: 'Stock and price updates',
  EBAY_ORDER_IMPORT_ENABLED: 'Order import',
  EBAY_FULFILMENT_PUSH_ENABLED: 'Tracking upload',
  EBAY_CANCEL_AUTO_APPROVE: 'Automatic cancellation approval',
};

export function describeSwitch(key: string, value: string | boolean): string {
  if (key === 'EBAY_ENV') return value === 'production' ? 'Production' : 'Sandbox';
  if (key === 'EBAY_LISTING_MODE') return value === 'live' ? 'Live' : value === 'dry-run' ? 'Dry run (nothing sent)' : 'Off';
  return value ? 'On' : 'Off';
}

export interface EbayNotificationRow {
  id: string;
  notificationId: string;
  topic: string;
  status: string;
  attempts: number;
  error: string | null;
  receivedAt: string;
  processedAt: string | null;
}

export function useEbayNotifications(filter: { topic?: string; status?: string } = {}) {
  return useQuery({
    queryKey: ['ebay', 'notifications', filter],
    queryFn: () => apiFetch<EbayNotificationRow[]>('/ebay/notifications', { searchParams: { ...filter, limit: 50 } }),
  });
}

export function useEbayReplayNotification() {
  const qc = useQueryClient();
  return useMutation<{ outcome: string }, Error, { id: string; force?: boolean }>({
    mutationFn: ({ id, force }) => apiFetch<{ outcome: string }>(`/ebay/notifications/${id}/replay`, { method: 'POST', body: { force } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay', 'notifications'] }),
  });
}

export function useEbaySetupNotifications() {
  return useMutation<{ destinationId: string; created: string[]; existing: string[] }, Error, string>({
    mutationFn: (channelId) => apiFetch(`/ebay/channels/${channelId}/notifications/setup`, { method: 'POST' }),
  });
}

/** Plain words for an inbox status. */
export const NOTIFICATION_STATUS: Record<string, string> = {
  received: 'Waiting',
  processed: 'Done',
  ignored: 'Nothing to do',
  unhandled: 'Stored for later',
  held: 'Held (switch off)',
  failed: 'Failed, retrying',
};
