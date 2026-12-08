/**
 * The eBay section's sub-navigation. Each later screen adds its tab here.
 */
import { Link } from '@tanstack/react-router';

export const EBAY_TABS: Array<{ to: string; label: string }> = [
  { to: '/integrations/ebay', label: 'Connection' },
  { to: '/integrations/ebay/scope', label: 'Scope and rules' },
  { to: '/integrations/ebay/listings', label: 'Listings' },
  { to: '/integrations/ebay/not-ready', label: 'Not ready' },
  { to: '/integrations/ebay/order-errors', label: 'Order errors' },
  { to: '/integrations/ebay/delivery-costs', label: 'Delivery costs' },
  { to: '/integrations/ebay/categories', label: 'Categories and specifics' },
  { to: '/integrations/ebay/activity', label: 'Activity' },
];

export function EbayNav() {
  return (
    <nav aria-label="eBay" className="flex flex-wrap gap-1 border-b border-[var(--color-border)] pb-2">
      {EBAY_TABS.map((t) => (
        <Link
          key={t.to}
          to={t.to}
          activeOptions={{ exact: true }}
          className="rounded-md px-3 py-1.5 text-sm hover:bg-[var(--color-accent)]"
          activeProps={{ className: 'bg-[var(--color-accent)] font-medium' }}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}

export function EbayPageHeader({ title, description }: { title: string; description: string }) {
  return (
    <div className="space-y-3">
      <div>
        <h1 className="text-2xl font-semibold">eBay — {title}</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">{description}</p>
      </div>
      <EbayNav />
    </div>
  );
}
