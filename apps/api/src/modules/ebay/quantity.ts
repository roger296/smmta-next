/**
 * The quantity sent to eBay (docs/ebay/SPEC.md § The quantity sent to eBay;
 * decision B8). Pure.
 *
 *   eBay quantity = min(cap, max(0, free stock - channel buffer))
 *
 * Free stock is warehouse free stock when above zero, otherwise supplier free
 * stock; the two are never added together, so the dispatch promise stays true
 * to one source. The buffer is the warehouse or drop-ship buffer of that source.
 */

export interface QuantityInput {
  warehouseFreeStock: number;
  supplierFreeStock: number;
  cap: number;
  warehouseBuffer: number;
  dropshipBuffer: number;
}

export type StockSource = 'WAREHOUSE' | 'SUPPLIER';

export function stockSource(i: Pick<QuantityInput, 'warehouseFreeStock'>): StockSource {
  return i.warehouseFreeStock > 0 ? 'WAREHOUSE' : 'SUPPLIER';
}

export function ebayQuantity(i: QuantityInput): number {
  const source = stockSource(i);
  const free = source === 'WAREHOUSE' ? i.warehouseFreeStock : i.supplierFreeStock;
  const buffer = source === 'WAREHOUSE' ? i.warehouseBuffer : i.dropshipBuffer;
  const n = Math.max(0, Math.floor(free) - Math.max(0, Math.floor(buffer)));
  return Math.min(Math.max(0, Math.floor(i.cap)), n);
}
