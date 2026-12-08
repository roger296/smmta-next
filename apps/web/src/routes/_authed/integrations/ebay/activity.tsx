import { createFileRoute } from '@tanstack/react-router';
import { ActivityPanel } from '@/features/ebay/activity-panel';
import { EbayPageHeader } from '@/features/ebay/ebay-nav';

export const Route = createFileRoute('/_authed/integrations/ebay/activity')({
  component: () => (
    <div className="max-w-6xl space-y-6">
      <EbayPageHeader title="Activity" description="What the integration has been doing, and what is waiting for you." />
      <ActivityPanel />
    </div>
  ),
});
