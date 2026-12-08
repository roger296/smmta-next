import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

export interface DigestPayload {
  date: string;
  queue: { pending: number; byType: Record<string, number> };
  autoSent: number;
  failedDrafts: number;
  expiredDrafts: number;
  openEscalations: number;
  paymentWindow: { awaiting: number; overdue: number };
  llmSpend: { spentMicroUsd: number; capMicroUsd: number; overCap: boolean };
  upcomingRenewals: number;
  marketingSegments: Record<string, number>;
  jobFailures: number;
  /** Absent from servers older than the eBay integration. */
  ebay?: EbayDigestBlock;
}

export interface EbayDigestBlock {
  connected: boolean;
  ordersImported: number;
  listingsAdded: number;
  listingsEnded: number;
  callErrors: number;
  orderErrors: number;
  drift: Array<{ channel: string; differences: number; corrected: number; at: string }>;
  waiting: Array<{ title: string; count: number }>;
  heldCancellations: number;
}

export function useDigest() {
  return useQuery({
    queryKey: ['digest'],
    queryFn: () => apiFetch<DigestPayload>('/admin/digest'),
    refetchInterval: 60_000,
  });
}
