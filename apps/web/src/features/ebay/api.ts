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

// ---- Section 4: scope, rules, listings, product panel -----------------------

export type ScopeLevel = 'everything' | 'store' | 'supplier' | 'category' | 'brand' | 'group' | 'product';

export interface ScopeEntryRow {
  id: string;
  level: ScopeLevel;
  refId: string;
  action: 'include' | 'exclude';
  note: string | null;
  isActive: boolean;
  covers: number;
}

export interface ScopeEntryInput {
  level: ScopeLevel;
  refId: string;
  action: 'include' | 'exclude';
  note?: string | null;
}

export interface ScopePreview {
  before: number;
  after: number;
  added: number;
  removed: number;
}

export interface ListingRuleRow {
  id: string;
  name: string;
  source: 'warehouse' | 'supplier';
  minFreeStock: number;
  maxPrice: string | null;
  minPrice: string | null;
  maxSnapshotAgeHours: string | null;
  storeChannelId: string | null;
  supplierId: string | null;
  categoryId: string | null;
  brand: string | null;
  isActive: boolean;
}

export interface ListingRow {
  id: string;
  kind: 'single' | 'group';
  productId: string | null;
  groupId: string | null;
  name: string | null;
  stockCode: string | null;
  status: string;
  statusLabel: string;
  ebayListingId: string | null;
  ebayUrl: string | null;
  lastError: string | null;
  lastPublishedAt: string | null;
  revisionsToday: number;
  notReadyReasons: string[];
  endReason: string | null;
  quantity: number | null;
  /** What eBay would be shown now, for comparison with `quantity` (last sent). */
  ourQuantity?: number | null;
  price: string | null;
  deliveryCost?: string | null;
  lastSync: string | null;
}

export interface NotReadyGroup {
  check: string;
  count: number;
  items: Array<{ productId: string | null; name: string | null; stockCode: string | null; reason: string; live: boolean }>;
}

export interface ProductPanel {
  listingMode: 'auto' | 'always' | 'never' | null;
  quantityCap: number | null;
  stockBuffer: number | null;
  listing: null | {
    id: string;
    status: string;
    statusLabel: string;
    ebayListingId: string | null;
    ebayUrl: string | null;
    notReadyReasons: string[];
    lastError: string | null;
    endReason: string | null;
    quantity: number | null;
    price: string | null;
    sku: string | null;
  };
}

export function useScopeEntries(channelId: string | undefined) {
  return useQuery({ queryKey: ['ebay', 'scope', channelId], enabled: !!channelId, queryFn: () => apiFetch<ScopeEntryRow[]>(`/ebay/channels/${channelId}/scope`) });
}

export function useScopePreview(channelId: string) {
  return useMutation<ScopePreview, Error, { add?: ScopeEntryInput[]; removeIds?: string[] }>({
    mutationFn: (change) => apiFetch<ScopePreview>(`/ebay/channels/${channelId}/scope/preview`, { method: 'POST', body: change }),
  });
}

export function useAddScopeEntry(channelId: string) {
  const qc = useQueryClient();
  return useMutation<unknown, Error, ScopeEntryInput>({
    mutationFn: (entry) => apiFetch(`/ebay/channels/${channelId}/scope`, { method: 'POST', body: entry }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay', 'scope', channelId] }),
  });
}

export function useRemoveScopeEntry(channelId: string) {
  const qc = useQueryClient();
  return useMutation<unknown, Error, string>({
    mutationFn: (entryId) => apiFetch(`/ebay/channels/${channelId}/scope/${entryId}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay', 'scope', channelId] }),
  });
}

export function useToggleScopeEntry(channelId: string) {
  const qc = useQueryClient();
  return useMutation<unknown, Error, { entryId: string; isActive: boolean }>({
    mutationFn: ({ entryId, isActive }) => apiFetch(`/ebay/channels/${channelId}/scope/${entryId}`, { method: 'PATCH', body: { isActive } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay', 'scope', channelId] }),
  });
}

export function useListingRules(channelId: string | undefined) {
  return useQuery({ queryKey: ['ebay', 'rules', channelId], enabled: !!channelId, queryFn: () => apiFetch<ListingRuleRow[]>(`/ebay/channels/${channelId}/rules`) });
}

export function useSaveRule(channelId: string) {
  const qc = useQueryClient();
  return useMutation<unknown, Error, { id?: string; body: Record<string, unknown> }>({
    mutationFn: ({ id, body }) => apiFetch(`/ebay/channels/${channelId}/rules${id ? `/${id}` : ''}`, { method: id ? 'PUT' : 'POST', body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay', 'rules', channelId] }),
  });
}

export function useEbayListings(channelId: string | undefined, filter: { status?: string; q?: string; page?: number }) {
  return useQuery({
    queryKey: ['ebay', 'listings', channelId, filter],
    enabled: !!channelId,
    queryFn: () => apiFetch<ListingRow[]>(`/ebay/channels/${channelId}/listings`, { searchParams: { ...filter } }),
  });
}

export function useNotReady(channelId: string | undefined) {
  return useQuery({ queryKey: ['ebay', 'not-ready', channelId], enabled: !!channelId, queryFn: () => apiFetch<NotReadyGroup[]>(`/ebay/channels/${channelId}/not-ready`) });
}

export function useEvaluateNow(channelId: string) {
  const qc = useQueryClient();
  return useMutation<{ looked: number; queued: number; ended: number; notReady: number }, Error, void>({
    mutationFn: () => apiFetch(`/ebay/channels/${channelId}/evaluate`, { method: 'POST', body: {} }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay'] }),
  });
}

export function useProductPanel(channelId: string | undefined, productId: string) {
  return useQuery({
    queryKey: ['ebay', 'product', channelId, productId],
    enabled: !!channelId,
    queryFn: () => apiFetch<ProductPanel>(`/ebay/channels/${channelId}/products/${productId}`),
  });
}

export function useProductPanelActions(channelId: string, productId: string) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ['ebay'] });
  return {
    save: useMutation<unknown, Error, { listingMode?: 'auto' | 'always' | 'never' | null; quantityCap?: number | null; stockBuffer?: number | null }>({
      mutationFn: (body) => apiFetch(`/ebay/channels/${channelId}/products/${productId}/settings`, { method: 'PUT', body }),
      onSuccess: refresh,
    }),
    listNow: useMutation<{ outcome: string; reasons?: string[]; reason?: string }, Error, void>({
      mutationFn: () => apiFetch(`/ebay/channels/${channelId}/products/${productId}/list-now`, { method: 'POST' }),
      onSuccess: refresh,
    }),
    end: useMutation<{ outcome: string }, Error, void>({
      mutationFn: () => apiFetch(`/ebay/channels/${channelId}/products/${productId}/end`, { method: 'POST' }),
      onSuccess: refresh,
    }),
  };
}

export const SCOPE_LEVEL_LABELS: Record<ScopeLevel, string> = {
  everything: 'Everything',
  store: 'Store',
  supplier: 'Supplier',
  category: 'Category',
  brand: 'Brand',
  group: 'Product group',
  product: 'Product',
};

export const NOT_READY_LABELS: Record<string, string> = {
  sku: 'Stock code',
  image: 'Image',
  identifiers: 'Brand and barcode',
  delivery_cost: 'Delivery cost',
  category: 'Category and item specifics',
  size: 'Size',
  title: 'Title',
  description: 'Description',
  price: 'Price',
  margin: 'Margin',
  channel: 'eBay set-up',
};

// ---- Section 5: the group page's eBay panel ----------------------------------

export interface GroupPanel {
  listingMode: 'auto' | 'always' | 'never';
  listings: Array<{ id: string; part: string | null; status: string; statusLabel: string; ebayListingId: string | null; ebayUrl: string | null; variations: number; quantity: number; notReadyReasons: string[]; lastError: string | null }>;
}

export function useGroupPanel(channelId: string | undefined, groupId: string) {
  return useQuery({ queryKey: ['ebay', 'group', channelId, groupId], enabled: !!channelId, queryFn: () => apiFetch<GroupPanel>(`/ebay/channels/${channelId}/groups/${groupId}`) });
}

export function useSaveGroupMode(channelId: string, groupId: string) {
  const qc = useQueryClient();
  return useMutation<unknown, Error, 'auto' | 'always' | 'never'>({
    mutationFn: (listingMode) => apiFetch(`/ebay/channels/${channelId}/groups/${groupId}/settings`, { method: 'PUT', body: { listingMode } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay', 'group', channelId, groupId] }),
  });
}

// ---- Section 6: sync now --------------------------------------------------------

export function useSyncListing(channelId: string) {
  const qc = useQueryClient();
  return useMutation<{ calls: number; skusSent: number; refused?: string; waitingForTomorrow: number }, Error, string>({
    mutationFn: (listingId) => apiFetch(`/ebay/channels/${channelId}/listings/${listingId}/sync`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay'] }),
  });
}

export function describeSync(r: { calls: number; skusSent: number; refused?: string; waitingForTomorrow: number }): string {
  if (r.refused) return `Not sent: ${r.refused}`;
  if (r.skusSent === 0 && r.waitingForTomorrow === 0) return 'eBay already matches.';
  return `Sent ${r.skusSent} update${r.skusSent === 1 ? '' : 's'} to eBay${r.waitingForTomorrow ? `; ${r.waitingForTomorrow} wait for tomorrow (eBay's daily revision limit)` : ''}.`;
}

// ---- Section 7: orders ---------------------------------------------------------

export interface EbayOrderError {
  id: string;
  ebayOrderId: string;
  reason: string;
  attempts: number;
  lastAttemptAt: string;
  resolvedAt: string | null;
  resolution: string | null;
}

export interface EbayOrderBlock {
  ebayOrderId: string;
  buyerUsername: string | null;
  shipBy: string | null;
  overseas: boolean;
  taxCollectedByEbay: boolean;
  cancelState: string | null;
  fulfilmentPushedAt: string | null;
  lines: Array<{ lineItemId: string; sku: string; quantity: number }>;
  /** Tracking per parcel (section 8). */
  parcels?: EbayParcelStatus[];
}

export interface EbayParcelStatus {
  key: string;
  source: 'warehouse' | 'supplier';
  shipped: boolean;
  courierName: string | null;
  trackingNumber: string | null;
  lineCount: number;
  /** succeeded, failed, ambiguous, in_progress, dry_run, not_sent, no_tracking, not_shipped */
  status: string;
  sentAt: string | null;
  error: string | null;
}

export function useOrderErrors() {
  return useQuery({ queryKey: ['ebay', 'order-errors'], queryFn: () => apiFetch<EbayOrderError[]>('/ebay/order-errors') });
}

export function useRetryOrderError() {
  const qc = useQueryClient();
  return useMutation<{ status: string; reason?: string; orderNumber?: string }, Error, string>({
    mutationFn: (id) => apiFetch(`/ebay/order-errors/${id}/retry`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay', 'order-errors'] }),
  });
}

export function useResolveOrderError() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, string>({
    mutationFn: (id) => apiFetch(`/ebay/order-errors/${id}/resolve`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay', 'order-errors'] }),
  });
}

export function useEbayOrderBlock(orderId: string, enabled: boolean) {
  return useQuery({ queryKey: ['ebay', 'order', orderId], enabled, queryFn: () => apiFetch<EbayOrderBlock | null>(`/ebay/orders/${orderId}`) });
}

export type EbayCancelReason = 'BUYER_REQUESTED' | 'OUT_OF_STOCK' | 'SHIPPING_ADDRESS_ISSUES' | 'UNPAID_CONTRACT';

/** Cancel on eBay: a seller cancellation with a reason; the order is cancelled here too. */
export function useCancelOnEbay(orderId: string) {
  const qc = useQueryClient();
  return useMutation<{ status: 'cancelled' | 'held'; reason?: string }, Error, EbayCancelReason>({
    mutationFn: (reason) => apiFetch(`/ebay/orders/${orderId}/cancel`, { method: 'POST', body: { reason } }),
    onSettled: () => qc.invalidateQueries(),
  });
}

/** Send again: upload tracking for the order's shipped parcels now. */
export function useSendTracking(orderId: string) {
  const qc = useQueryClient();
  return useMutation<{ status: string; reason?: string; allSent?: boolean }, Error, void>({
    mutationFn: () => apiFetch(`/ebay/orders/${orderId}/fulfilment`, { method: 'POST' }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['ebay', 'order', orderId] }),
  });
}

// ---- Section 10: Activity, alerts and bulk actions --------------------------------

export interface EbayActivityRow {
  id: string;
  at: string;
  updatedAt: string;
  api: string;
  operation: string;
  entityType: string;
  entityId: string;
  status: string;
  attempts: number;
  httpStatus: number | null;
  error: string | null;
  request: unknown;
  response: unknown;
  completedAt: string | null;
}

export interface EbayActivityFilter {
  listingId?: string;
  orderId?: string;
  operation?: string;
  status?: string;
  q?: string;
  page?: number;
}

export function useEbayActivity(filter: EbayActivityFilter) {
  return useQuery({ queryKey: ['ebay', 'activity', filter], queryFn: () => apiFetch<EbayActivityRow[]>('/ebay/activity', { searchParams: { ...filter } }) });
}

export function useActivityOperations() {
  return useQuery({ queryKey: ['ebay', 'activity-operations'], queryFn: () => apiFetch<string[]>('/ebay/activity/operations') });
}

export interface EbayAlertRow {
  id: string;
  kind: string;
  title: string;
  severity: 'info' | 'warning' | 'urgent' | string;
  message: string;
  entityType: string | null;
  entityId: string | null;
  count: number;
  firstRaisedAt: string;
  lastRaisedAt: string;
  sentAt: string | null;
  resolvedAt: string | null;
}

export function useEbayAlerts(includeResolved = false) {
  return useQuery({ queryKey: ['ebay', 'alerts', includeResolved], queryFn: () => apiFetch<EbayAlertRow[]>('/ebay/alerts', { searchParams: { includeResolved: includeResolved ? 'true' : undefined } }) });
}

export function useResolveAlert() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, string>({
    mutationFn: (id) => apiFetch(`/ebay/alerts/${id}/resolve`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay', 'alerts'] }),
  });
}

export type BulkListingAction = 'sync' | 'list-now' | 'end' | 'set-mode';

export interface BulkListingResult {
  action: string;
  listings: number;
  products: number;
  synced?: number;
  published: number;
  outcomes: Record<string, number>;
}

export function useBulkListings(channelId: string) {
  const qc = useQueryClient();
  return useMutation<BulkListingResult, Error, { action: BulkListingAction; listingIds: string[]; mode?: 'auto' | 'always' | 'never' }>({
    mutationFn: (body) => apiFetch(`/ebay/channels/${channelId}/listings/bulk`, { method: 'POST', body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ebay'] }),
  });
}

export function describeBulk(r: BulkListingResult): string {
  if (r.action === 'sync') return `Synced ${r.listings} listing${r.listings === 1 ? '' : 's'}: ${r.synced ?? 0} SKU${r.synced === 1 ? '' : 's'} sent to eBay`;
  if (r.action === 'set-mode') return `Mode saved for ${r.products} product${r.products === 1 ? '' : 's'}; the hourly check applies it`;
  const parts = Object.entries(r.outcomes).map(([k, v]) => `${v} ${k.replace('_', ' ')}`);
  return `${r.action === 'end' ? 'Ending' : 'Listing'} ${r.listings} listing${r.listings === 1 ? '' : 's'}${parts.length ? `: ${parts.join(', ')}` : ''}`;
}
