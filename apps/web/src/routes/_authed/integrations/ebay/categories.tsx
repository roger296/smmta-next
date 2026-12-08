import { createFileRoute } from '@tanstack/react-router';
import { CategoriesPanel } from '@/features/ebay/categories-panel';
import { EbayPageHeader } from '@/features/ebay/ebay-nav';

export const Route = createFileRoute('/_authed/integrations/ebay/categories')({
  component: () => (
    <div className="max-w-6xl space-y-6">
      <EbayPageHeader title="Categories and specifics" description="Map our categories to eBay’s, fill the item specifics eBay requires, and map sizes." />
      <CategoriesPanel />
    </div>
  ),
});
