import { createFileRoute } from '@tanstack/react-router';
import { NotReadyPanel } from '@/features/ebay/listings-panel';
import { EbayPageHeader } from '@/features/ebay/ebay-nav';

export const Route = createFileRoute('/_authed/integrations/ebay/not-ready')({
  component: () => (
    <div className="max-w-6xl space-y-6">
      <EbayPageHeader title="Not ready" description="Products that meet the rules but fail a check, by reason." />
      <NotReadyPanel />
    </div>
  ),
});
