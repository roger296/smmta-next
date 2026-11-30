/**
 * Fill the messaging tables from history (docs/messaging/SPEC.md phase 1).
 * Idempotent. From the api container:
 *
 *   cd /app/apps/api && npx tsx scripts/messaging/backfill.ts \
 *     --fallback-shop filament-store --fallback-until 2026-10-01 \
 *     --list-shop "Maki=filament-store" --list-shop "CD Web Signups=filament-store" \
 *     --list-shop "Friends=clothes-shop" [--dry-run]
 *
 *  --fallback-shop   shop for old orders / sign-ups that can't be placed by
 *                    their products (e.g. everything before a second shop)
 *  --fallback-until  only use the fallback for rows before this date
 *  --list-shop       a list's usual shop (repeat); any shop may still send to it
 *  --dry-run         count what would be placed, write nothing
 */
import { closeDatabase } from '../../src/config/database.js';
import { MessagingBackfillService } from '../../src/modules/messaging/backfill.service.js';

function parseArgs(argv: string[]) {
  const listShops: Record<string, string> = {};
  let fallbackShop: string | undefined;
  let fallbackUntil: Date | undefined;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => {
      const v = argv[++i];
      if (!v) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--fallback-shop') fallbackShop = next();
    else if (a === '--fallback-until') {
      fallbackUntil = new Date(next());
      if (Number.isNaN(fallbackUntil.getTime())) throw new Error('--fallback-until must be a date, e.g. 2026-10-01');
    } else if (a === '--list-shop') {
      const [name, slug] = next().split('=');
      if (!name?.trim() || !slug?.trim()) throw new Error('--list-shop takes "List name=shop-slug"');
      listShops[name.trim()] = slug.trim();
    } else if (a === '--dry-run') dryRun = true;
    else throw new Error(`unknown option ${a}`);
  }
  return { fallbackShop, fallbackUntil, listShops, dryRun };
}

async function main() {
  const report = await new MessagingBackfillService().run(parseArgs(process.argv.slice(2)));
  console.log(JSON.stringify(report, null, 2));
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => closeDatabase());
