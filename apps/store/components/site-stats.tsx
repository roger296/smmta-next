'use client';

/**
 * Store Analytics components (lib/site-stats.ts): page views from the
 * layout, product views from product pages, and the privacy page's opt-out.
 */
import * as React from 'react';
import { usePathname } from 'next/navigation';
import { arrivalOf, isOptedOut, setOptedOut, trackSiteEvent } from '@/lib/site-stats';

let enabled = false;
let firstView = true;

/** In the root layout: one page view per page, with the visit's source on the first. */
export function SiteStats({ enabled: on }: { enabled: boolean }) {
  const pathname = usePathname();
  enabled = on;
  React.useEffect(() => {
    if (!on || !pathname) return;
    const arrival = arrivalOf(window.location.href, firstView ? document.referrer : '');
    // Later pages in the tab keep the campaign tags only if the address still has them.
    firstView = false;
    trackSiteEvent({ kind: 'page_view', path: pathname, ...arrival });
  }, [on, pathname]);
  return null;
}

/** On a product page: counts a view of the product shown (again when the shown variant changes). */
export function TrackProductView({ productId, groupId }: { productId: string; groupId?: string | null }) {
  const pathname = usePathname();
  React.useEffect(() => {
    if (!enabled || !pathname) return;
    trackSiteEvent({ kind: 'product_view', path: pathname, productId, ...(groupId ? { groupId } : {}) });
  }, [productId, groupId, pathname]);
  return null;
}

/** Report an add to cart or an order (no-op when Store Analytics is off). */
export function trackSiteAction(kind: 'add_to_cart' | 'purchase', ids: { productId?: string; orderId?: string }): void {
  if (!enabled) return;
  trackSiteEvent({ kind, path: window.location.pathname, ...ids });
}

/** The privacy page's switch. */
export function SiteStatsOptOut() {
  const [out, setOut] = React.useState<boolean | null>(null);
  React.useEffect(() => setOut(isOptedOut()), []);
  if (out === null) return null;
  return (
    <p>
      <label className="inline-flex items-center gap-2">
        <input
          type="checkbox"
          checked={!out}
          onChange={(e) => {
            setOptedOut(!e.target.checked);
            setOut(!e.target.checked);
          }}
        />
        Count my visits in the shop&rsquo;s own visitor statistics
      </label>
    </p>
  );
}
