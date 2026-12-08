import { createFileRoute } from '@tanstack/react-router';
import { ListingsPanel } from '@/features/ebay/listings-panel';
import { EbayPageHeader } from '@/features/ebay/ebay-nav';

export const Route = createFileRoute('/_authed/integrations/ebay/listings')({
  component: () => (
    <div className="max-w-6xl space-y-6">
      <EbayPageHeader title="Listings" description="Every eBay listing, its status and its quantity." />
      <ListingsPanel />
    </div>
  ),
});
