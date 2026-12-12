/**
 * End of life: a flagged product is hidden only once our warehouse and every
 * supplier have none left, and comes back when stock does. Runs against the
 * test database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { closeDatabase, getDb } from '../../config/database.js';
import {
  productGroups,
  products,
  stockItems,
  supplierProducts,
  suppliers,
  warehouses,
} from '../../db/schema/index.js';
import { reviveRetired, runEndOfLifeCheck, setEndOfLife } from './end-of-life.js';
import { applyEndOfLife } from '../../../scripts/seed-ralawise-catalogue.js';

const COMPANY = '11111111-eeee-4eee-8eee-111111111111';
const db = () => getDb();
let supplierId: string;
let warehouseId: string;
let groupId: string;

async function wipe() {
  const ps = await db().select({ id: products.id }).from(products).where(eq(products.companyId, COMPANY));
  const ids = ps.map((p) => p.id);
  if (ids.length) {
    await db().delete(stockItems).where(inArray(stockItems.productId, ids));
    await db().delete(supplierProducts).where(inArray(supplierProducts.productId, ids));
    await db().delete(products).where(inArray(products.id, ids));
  }
  await db().delete(productGroups).where(eq(productGroups.companyId, COMPANY));
  await db().delete(suppliers).where(eq(suppliers.companyId, COMPANY));
  await db().delete(warehouses).where(eq(warehouses.companyId, COMPANY));
}

beforeAll(async () => {
  await wipe();
});

afterAll(async () => {
  await wipe();
  await closeDatabase();
});

beforeEach(async () => {
  await wipe();
  const [s] = await db().insert(suppliers).values({ companyId: COMPANY, name: 'EOL Test Supplier' }).returning();
  supplierId = s!.id;
  const [w] = await db().insert(warehouses).values({ companyId: COMPANY, name: 'EOL Test Warehouse' }).returning();
  warehouseId = w!.id;
  const [g] = await db()
    .insert(productGroups)
    .values({ companyId: COMPANY, name: 'EOL range', slug: 'eol-range', isPublished: true })
    .returning();
  groupId = g!.id;
});

/** A published product in the range, with one supplier mapping. */
async function product(
  sku: string,
  opts: { endOfLife?: boolean; supplierStock?: number | null; pollError?: string | null; published?: boolean } = {},
) {
  const [p] = await db()
    .insert(products)
    .values({
      companyId: COMPANY,
      name: `EOL ${sku}`,
      stockCode: sku,
      slug: `eol-${sku.toLowerCase()}`,
      groupId,
      isPublished: opts.published ?? true,
      endOfLife: opts.endOfLife ?? false,
      endOfLifeReason: opts.endOfLife ? 'manual' : null,
    })
    .returning();
  await db().insert(supplierProducts).values({
    companyId: COMPANY,
    productId: p!.id,
    supplierId,
    supplierSku: sku,
    costGbp: '5.00',
    lastKnownStock: opts.supplierStock === undefined ? 0 : opts.supplierStock,
    lastPollError: opts.pollError ?? null,
    lastPolledAt: new Date(),
  });
  return p!.id;
}

async function addStock(productId: string, status: 'IN_STOCK' | 'SOLD' = 'IN_STOCK') {
  await db().insert(stockItems).values({ companyId: COMPANY, productId, warehouseId, status });
}

async function state(id: string) {
  const [p] = await db().select().from(products).where(eq(products.id, id));
  return { published: p!.isPublished, retired: p!.retiredAt !== null };
}

async function range() {
  const [g] = await db().select().from(productGroups).where(eq(productGroups.id, groupId));
  return { published: g!.isPublished, retired: g!.retiredAt !== null };
}

describe('runEndOfLifeCheck', () => {
  it('keeps an end-of-life product on sale while we still have some', async () => {
    const id = await product('A1', { endOfLife: true });
    await addStock(id);
    await runEndOfLifeCheck();
    expect(await state(id)).toEqual({ published: true, retired: false });
  });

  it('keeps it on sale while the supplier still has some', async () => {
    const id = await product('A2', { endOfLife: true, supplierStock: 3 });
    await runEndOfLifeCheck();
    expect(await state(id)).toEqual({ published: true, retired: false });
  });

  it('keeps it on sale when the supplier figure is unknown', async () => {
    const neverPolled = await product('A3', { endOfLife: true, supplierStock: null });
    const pollFailed = await product('A4', { endOfLife: true, supplierStock: null, pollError: 'HTTP 503' });
    await runEndOfLifeCheck();
    expect(await state(neverPolled)).toEqual({ published: true, retired: false });
    expect(await state(pollFailed)).toEqual({ published: true, retired: false });
  });

  it('hides it once all our stock is sold and the supplier has none', async () => {
    const id = await product('A5', { endOfLife: true, supplierStock: 0 });
    await addStock(id, 'SOLD');
    const res = await runEndOfLifeCheck();
    expect(res.retired).toBeGreaterThanOrEqual(1);
    expect(await state(id)).toEqual({ published: false, retired: true });
  });

  it('counts a SKU the supplier no longer lists as none left', async () => {
    const id = await product('A6', { endOfLife: true, supplierStock: null, pollError: 'sku_not_found' });
    await runEndOfLifeCheck();
    expect(await state(id)).toEqual({ published: false, retired: true });
  });

  it('never hides a product that is not end of life, however little stock', async () => {
    const id = await product('A7', { supplierStock: 0 });
    await runEndOfLifeCheck();
    expect(await state(id)).toEqual({ published: true, retired: false });
  });

  it('hides the range only when every variant has been retired', async () => {
    const a = await product('B1', { endOfLife: true });
    const b = await product('B2', { endOfLife: true });
    await addStock(b);
    await runEndOfLifeCheck();
    expect(await state(a)).toEqual({ published: false, retired: true });
    expect(await range()).toEqual({ published: true, retired: false });

    await db().update(stockItems).set({ status: 'SOLD' }).where(eq(stockItems.productId, b));
    await runEndOfLifeCheck();
    expect(await state(b)).toEqual({ published: false, retired: true });
    expect(await range()).toEqual({ published: false, retired: true });
  });

  it('brings a retired product and its range back when stock returns', async () => {
    const id = await product('C1', { endOfLife: true });
    await runEndOfLifeCheck();
    expect(await range()).toEqual({ published: false, retired: true });

    await addStock(id); // e.g. a cancelled order put a unit back on the shelf
    const res = await runEndOfLifeCheck();
    expect(res.revived).toBeGreaterThanOrEqual(1);
    expect(await state(id)).toEqual({ published: true, retired: false });
    expect(await range()).toEqual({ published: true, retired: false });
  });

  it('brings it back when the supplier restocks', async () => {
    const id = await product('C2', { endOfLife: true });
    await runEndOfLifeCheck();
    await db().update(supplierProducts).set({ lastKnownStock: 12 }).where(eq(supplierProducts.productId, id));
    await runEndOfLifeCheck();
    expect(await state(id)).toEqual({ published: true, retired: false });
  });

  it('brings it back when a person takes the end-of-life mark off', async () => {
    const id = await product('C3', { endOfLife: true });
    await runEndOfLifeCheck();
    await setEndOfLife(db(), [id], false, 'manual');
    await runEndOfLifeCheck();
    expect(await state(id)).toEqual({ published: true, retired: false });
  });

  it('never publishes a product a person unpublished', async () => {
    const id = await product('C4', { endOfLife: true, supplierStock: 5, published: false });
    await addStock(id);
    await runEndOfLifeCheck();
    expect(await state(id)).toEqual({ published: false, retired: false });
  });
});

describe('reviveRetired (stock booked in)', () => {
  it('puts a retired product and its range back at once', async () => {
    const id = await product('D1', { endOfLife: true });
    await runEndOfLifeCheck();
    expect(await range()).toEqual({ published: false, retired: true });

    const n = await reviveRetired(db(), [id]);
    expect(n).toBe(1);
    expect(await state(id)).toEqual({ published: true, retired: false });
    expect(await range()).toEqual({ published: true, retired: false });
  });

  it('leaves products it did not hide alone', async () => {
    const id = await product('D2', { published: false });
    expect(await reviveRetired(db(), [id])).toBe(0);
    expect(await state(id)).toEqual({ published: false, retired: false });
  });
});

describe('Ralawise importer end-of-life pass', () => {
  const ctx = () => ({ companyId: COMPANY, supplierId, channelId: null, publish: false, dryRun: false });

  it('marks discontinued SKUs, and clears its own mark when a SKU is Live again', async () => {
    const dead = await product('E1');
    const live = await product('E2');
    const manual = await product('E3', { endOfLife: true });

    const first = await applyEndOfLife(ctx(), new Set(['E2', 'E3']), new Set(['E1']), { wholeFile: false });
    expect(first.flagged).toBe(1);
    const [p] = await db().select().from(products).where(eq(products.id, dead));
    expect(p!.endOfLife).toBe(true);
    expect(p!.endOfLifeReason).toBe('supplier_discontinued');

    // Relisted: the importer's own mark comes off; a person's mark stays.
    const second = await applyEndOfLife(ctx(), new Set(['E1', 'E2', 'E3']), new Set(), { wholeFile: false });
    expect(second.cleared).toBe(1);
    const rows = await db().select().from(products).where(inArray(products.id, [dead, live, manual]));
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(dead)!.endOfLife).toBe(false);
    expect(byId.get(live)!.endOfLife).toBe(false);
    expect(byId.get(manual)!.endOfLife).toBe(true);
  });

  it('on the whole file, marks SKUs the file no longer lists', async () => {
    await product('F1');
    const gone = await product('F2');
    const res = await applyEndOfLife(ctx(), new Set(['F1']), new Set(), { wholeFile: true });
    expect(res.flagged).toBe(1);
    const [p] = await db().select().from(products).where(eq(products.id, gone));
    expect(p!.endOfLife).toBe(true);
  });

  it('a dry run counts and writes nothing', async () => {
    const id = await product('G1');
    const res = await applyEndOfLife({ ...ctx(), dryRun: true }, new Set(), new Set(['G1']), { wholeFile: false });
    expect(res.flagged).toBe(1);
    const [p] = await db().select().from(products).where(eq(products.id, id));
    expect(p!.endOfLife).toBe(false);
  });
});

describe('ProductService.update (the admin product page)', () => {
  it('ticking End of life marks it as a manual flag', async () => {
    const { ProductService } = await import('./product.service.js');
    const id = await product('H1', { supplierStock: 4 });
    await new ProductService().update(id, COMPANY, { endOfLife: true });
    const [p] = await db().select().from(products).where(eq(products.id, id));
    expect(p!.endOfLife).toBe(true);
    expect(p!.endOfLifeReason).toBe('manual');
    expect(p!.endOfLifeAt).not.toBeNull();
  });

  it('unticking it puts a hidden product back on sale at once', async () => {
    const { ProductService } = await import('./product.service.js');
    const id = await product('H2', { endOfLife: true });
    await runEndOfLifeCheck();
    expect(await range()).toEqual({ published: false, retired: true });
    await new ProductService().update(id, COMPANY, { endOfLife: false });
    expect(await state(id)).toEqual({ published: true, retired: false });
    expect(await range()).toEqual({ published: true, retired: false });
  });

  it('a person hiding it by hand takes it out of the check’s hands', async () => {
    const { ProductService } = await import('./product.service.js');
    const id = await product('H3', { endOfLife: true });
    await runEndOfLifeCheck();
    await new ProductService().update(id, COMPANY, { isPublished: false });
    await addStock(id);
    await runEndOfLifeCheck();
    expect(await state(id)).toEqual({ published: false, retired: false });
  });
});
