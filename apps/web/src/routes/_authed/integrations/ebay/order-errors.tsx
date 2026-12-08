import { createFileRoute } from '@tanstack/react-router';
import { OrderErrorsPanel } from '@/features/ebay/order-errors-panel';
import { EbayPageHeader } from '@/features/ebay/ebay-nav';

export const Route = createFileRoute('/_authed/integrations/ebay/order-errors')({
  component: () => (
    <div className="max-w-5xl space-y-6">
      <EbayPageHeader title="Order errors" description="eBay orders that could not be imported, and why." />
      <OrderErrorsPanel />
    </div>
  ),
});
