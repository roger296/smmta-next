import { createFileRoute } from '@tanstack/react-router';
import { ScopeRulesPanel } from '@/features/ebay/scope-rules-panel';
import { EbayPageHeader } from '@/features/ebay/ebay-nav';

export const Route = createFileRoute('/_authed/integrations/ebay/scope')({
  component: () => (
    <div className="max-w-6xl space-y-6">
      <EbayPageHeader title="Scope and rules" description="What may be listed on eBay, and when." />
      <ScopeRulesPanel />
    </div>
  ),
});
