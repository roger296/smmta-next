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

// ---- Section 3: delivery costs, policies, categories ------------------------

export interface DeliveryBand {
  id: string;
  maxWeightKg: string;
  cost: string;
  additionalItemCost: string | null;
  fulfilmentPolicyId: string | null;
  lastError: string | null;
}

export interface SupplierCost {
  supplierId: string;
  supplierName: string;
  rowId: string | null;
  cost: string | null;
  shopCharge: string | null;
  dispatchDays: number;
  fulfilmentPolicyId: string | null;
  lastError: string | null;
}

export interface DeliveryCostsView {
  channelId: string;
  destination: string;
  currency: string;
  bands: DeliveryBand[];
  suppliers: SupplierCost[];
}

export interface SaveResult {
  pushed: 'created' | 'updated' | 'unchanged' | 'dry_run' | null;
  reason?: string;
}

export function useDeliveryCosts(channelId: string | undefined) {
  return useQuery({
    queryKey: ['ebay', 'delivery-costs', channelId],
    enabled: !!channelId,
    queryFn: () => apiFetch<DeliveryCostsView>(`/ebay/channels/${channelId}/delivery-costs`),
  });
}

export function useSaveBand(channelId: string) {
  const qc = useQueryClient();
  return useMutation<SaveResult, Error, { id?: string; maxWeightKg: string; cost: string; additionalItemCost: string | null }>({
    mutationFn: (band) => apiFetch<SaveResult>(`/ebay/channels/${channelId}/delivery-costs/bands`, { method: 'POST', body: band }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay', 'delivery-costs', channelId] }),
  });
}

export function useSaveSupplierCost(channelId: string) {
  const qc = useQueryClient();
  return useMutation<SaveResult, Error, { supplierId: string; cost: string }>({
    mutationFn: ({ supplierId, cost }) => apiFetch<SaveResult>(`/ebay/channels/${channelId}/delivery-costs/suppliers/${supplierId}`, { method: 'PUT', body: { cost } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay', 'delivery-costs', channelId] }),
  });
}

export function useRemoveDeliveryCost(channelId: string) {
  const qc = useQueryClient();
  return useMutation<unknown, Error, string>({
    mutationFn: (rowId) => apiFetch(`/ebay/channels/${channelId}/delivery-costs/${rowId}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay', 'delivery-costs', channelId] }),
  });
}

export function usePushAllPolicies(channelId: string) {
  const qc = useQueryClient();
  return useMutation<Array<{ rowId: string } & SaveResult>, Error, void>({
    mutationFn: () => apiFetch(`/ebay/channels/${channelId}/delivery-costs/push`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay', 'delivery-costs', channelId] }),
  });
}

export function useSellerPolicies(channelId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['ebay', 'policies', channelId],
    enabled: !!channelId && enabled,
    queryFn: () => apiFetch<{ payment: Array<{ id: string; name: string }>; returns: Array<{ id: string; name: string }> }>(`/ebay/channels/${channelId}/policies`),
  });
}

export function useEnsureLocations(channelId: string) {
  return useMutation<Array<{ key: string; name: string; outcome: string; reason?: string }>, Error, void>({
    mutationFn: () => apiFetch(`/ebay/channels/${channelId}/locations`, { method: 'POST' }),
  });
}

export interface CategoryRow {
  categoryId: string;
  name: string;
  parentId: string | null;
  productCount: number;
  mapping: null | {
    ebayCategoryId: string;
    ebayCategoryName: string | null;
    condition: string;
    defaultAspects: Record<string, string[]>;
    sizeMap: Record<string, string>;
    sizeAspectName: string | null;
    aspectsFetchedAt: string | null;
    requiredAspects: string[];
  };
}

export interface ItemAspect {
  name: string;
  required: boolean;
  usage: string;
  mode: string;
  enabledForVariations: boolean;
  cardinality: string;
  values: string[];
}

export function useEbayCategories(channelId: string | undefined) {
  return useQuery({
    queryKey: ['ebay', 'categories', channelId],
    enabled: !!channelId,
    queryFn: () => apiFetch<CategoryRow[]>(`/ebay/channels/${channelId}/categories`),
  });
}

export function useCategorySuggestions(channelId: string, categoryId: string | null, q: string) {
  return useQuery({
    queryKey: ['ebay', 'suggestions', channelId, categoryId, q],
    enabled: !!categoryId,
    queryFn: () => apiFetch<Array<{ categoryId: string; categoryName: string; path: string[] }>>(`/ebay/channels/${channelId}/categories/${categoryId}/suggestions`, { searchParams: { q } }),
  });
}

export function useMapCategory(channelId: string) {
  const qc = useQueryClient();
  return useMutation<unknown, Error, { categoryId: string; ebayCategoryId: string; ebayCategoryName?: string; defaultAspects?: Record<string, string[]> }>({
    mutationFn: ({ categoryId, ...body }) => apiFetch(`/ebay/channels/${channelId}/categories/${categoryId}`, { method: 'PUT', body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay', 'categories', channelId] }),
  });
}

export function useUnmapCategory(channelId: string) {
  const qc = useQueryClient();
  return useMutation<unknown, Error, string>({
    mutationFn: (categoryId) => apiFetch(`/ebay/channels/${channelId}/categories/${categoryId}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay', 'categories', channelId] }),
  });
}

export function useCategoryAspects(channelId: string, categoryId: string | null) {
  return useQuery({
    queryKey: ['ebay', 'aspects', channelId, categoryId],
    enabled: !!categoryId,
    queryFn: () => apiFetch<ItemAspect[]>(`/ebay/channels/${channelId}/categories/${categoryId}/aspects`),
  });
}

export function useCategorySizes(channelId: string, categoryId: string | null) {
  return useQuery({
    queryKey: ['ebay', 'sizes', channelId, categoryId],
    enabled: !!categoryId,
    queryFn: () => apiFetch<Array<{ size: string; ebayValue: string | null }>>(`/ebay/channels/${channelId}/categories/${categoryId}/sizes`),
  });
}

export function useSaveSizeMap(channelId: string, categoryId: string) {
  const qc = useQueryClient();
  return useMutation<unknown, Error, Record<string, string>>({
    mutationFn: (sizeMap) => apiFetch(`/ebay/channels/${channelId}/categories/${categoryId}/sizes`, { method: 'PUT', body: { sizeMap } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ebay', 'sizes', channelId, categoryId] });
      qc.invalidateQueries({ queryKey: ['ebay', 'categories', channelId] });
    },
  });
}

/** Words for the result of pushing a cost to eBay. */
export function describePush(r: SaveResult): string {
  switch (r.pushed) {
    case 'created':
      return 'Saved, and the eBay postage policy was created.';
    case 'updated':
      return 'Saved, and the eBay postage policy was updated.';
    case 'unchanged':
      return 'Saved. The eBay postage policy already matched.';
    case 'dry_run':
      return 'Saved. Dry run: nothing was sent to eBay.';
    default:
      return `Saved here, but not sent to eBay: ${r.reason ?? 'unknown reason'}`;
  }
}
