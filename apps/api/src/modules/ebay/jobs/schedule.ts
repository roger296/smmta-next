/**
 * The eBay integration's scheduled jobs (docs/ebay/SPEC.md § Jobs). Times
 * are UK local time where a time of day matters. Later sections add theirs.
 */
import type { ScheduledJob } from '../../../worker/registry.js';

export const EBAY_SCHEDULED_JOBS: ScheduledJob[] = [
  { name: 'ebay-listing-evaluate', cron: '5 * * * *', description: 'Hourly at :05: eBay listing rules and checks; queues publish and end (full pass nightly)' },
  { name: 'ebay-stock-sync', cron: '25 * * * *', description: 'Hourly at :25: every changed eBay quantity and price (increases travel here)' },
  { name: 'ebay-drift-check', cron: '30 3 * * *', tz: 'Europe/London', description: 'Nightly 03:30 UK: read eBay back, correct and report differences; anonymise deleted eBay buyers' },
  { name: 'ebay-token-check', cron: '40 6 * * *', tz: 'Europe/London', description: 'Daily 06:40 UK: warn when an eBay refresh token is within 30 days of expiry' },
];
