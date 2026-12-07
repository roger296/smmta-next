import { createFileRoute } from '@tanstack/react-router';
import { DeliveryCostsPanel } from '@/features/ebay/delivery-costs';
import { EbayPageHeader } from '@/features/ebay/ebay-nav';

export const Route = createFileRoute('/_authed/integrations/ebay/delivery-costs')({
  component: () => (
    <div className="max-w-5xl space-y-6">
      <EbayPageHeader title="Delivery costs" description="What eBay buyers pay for postage. Each cost becomes an eBay postage policy." />
      <DeliveryCostsPanel />
    </div>
  ),
});
