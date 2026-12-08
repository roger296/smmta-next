/**
 * The eBay integration's scheduled jobs (docs/ebay/SPEC.md § Jobs). Times
 * are UK local time where a time of day matters. Later sections add theirs.
 */
import type { ScheduledJob } from '../../../worker/registry.js';

export const EBAY_SCHEDULED_JOBS: ScheduledJob[] = [
  { name: 'ebay-listing-evaluate', cron: '5 * * * *', description: 'Hourly at :05: eBay listing rules and checks; queues publish and end (full pass nightly)' },
  { name: 'ebay-stock-sync', cron: '25 * * * *', description: 'Hourly at :25: every changed eBay quantity and price (increases travel here)' },
  { name: 'ebay-drift-check', cron: '30 3 * * *', tz: 'Europe/London', description: 'Nightly 03:30 UK: read eBay back, correct and report differences; anonymise deleted eBay buyers' },
  { name: 'ebay-order-poll', cron: '*/5 * * * *', description: 'Every 5 minutes: eBay orders modified since the last clean poll (30-minute overlap), each imported once' },
  { name: 'ebay-fulfilment-sweep', cron: '45 * * * *', description: 'Hourly at :45: tracking for shipped eBay parcels not yet on eBay (sent while paused or off, or interrupted)' },
  { name: 'ebay-alerts', cron: '*/5 * * * *', description: 'Every 5 minutes: the no-order-poll-for-30-minutes check, then each new eBay alert emailed once to EBAY_ALERT_EMAIL' },
  { name: 'ebay-cancellation-reminder', cron: '50 * * * *', description: 'Hourly at :50: remind once about eBay cancellation requests held for over 24 hours' },
  { name: 'ebay-dispatch-watch', cron: '10 8 * * *', tz: 'Europe/London', description: 'Daily 08:10 UK: alert on eBay orders within 24 hours of dispatch-by and not shipped' },
  { name: 'ebay-token-check', cron: '40 6 * * *', tz: 'Europe/London', description: 'Daily 06:40 UK: warn when an eBay refresh token is within 30 days of expiry' },
];
