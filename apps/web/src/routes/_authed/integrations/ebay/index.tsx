import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { EbayConnectionPanel } from '@/features/ebay/connection-panel';
import { EbayPageHeader } from '@/features/ebay/ebay-nav';

const search = z.object({ connected: z.string().optional(), error: z.string().optional() });

export const Route = createFileRoute('/_authed/integrations/ebay/')({
  validateSearch: (s) => search.parse(s),
  component: EbayConnectionPage,
});

function EbayConnectionPage() {
  const { connected, error } = Route.useSearch();
  return (
    <div className="max-w-4xl space-y-6">
      <EbayPageHeader title="Connection" description="The eBay seller account, its authorisation, and the switches that control what is sent to eBay." />
      {connected ? <p role="status" className="text-sm">eBay is connected.</p> : null}
      {error ? <p role="alert" className="text-sm text-[var(--color-destructive)]">{error}</p> : null}
      <EbayConnectionPanel />
    </div>
  );
}
