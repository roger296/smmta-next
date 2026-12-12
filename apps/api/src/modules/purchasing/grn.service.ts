import { eq, and, isNull, count } from 'drizzle-orm';
import { reviveRetired } from '../products/end-of-life.js';
import { drizzle } from 'drizzle-orm/node-postgres';
import { getDb, getPool } from '../../config/database.js';
import {
  goodsReceivedNotes, grnLines, purchaseOrderLines, stockItems, products,
} from '../../db/schema/index.js';
import * as schema from '../../db/schema/index.js';
import { LucaGLService } from '../../integrations/luca/luca-gl.service.js';
import { PurchaseOrderService } from './purchase-order.service.js';
import type { CreateGRNInput } from './purchase-order.schema.js';
import { roundMoney } from '../../shared/utils/currency.js';
import { NotifyMeService, type NotifyMeSender } from '../storefront/notify-me.service.js';
import { GateNotifyMeSender } from '../email/services/back-in-stock.service.js';
import { SerialNumberError, serialsForIncomingStock } from '../products/serial-numbers.js';

/**
 * GRNService — Goods Received Note (book-in stock) with GL posting.
 *
 * When goods arrive against a PO, this service:
 *   1. Creates a GRN record and GRN lines
 *   2. Creates one stock item for each booked-in unit (none for a service)
 *   3. Updates PO line quantities
 *   4. Posts a MANUAL_JOURNAL to Luca: Debit Stock (1150), Credit GRNI Accrual (2310)
 *
 * Source: Libraries/DSB.Service/Purchases/GoodsReceivedNoteServices.cs
 *   InsertBookIn, Insert, MarkPurchaseOrderStatus
 * GL source: Libraries/DSB.Service/Ledgers/GeneralLedgerServices.cs
 *   LedgerEntryFromBookInStockLineObject (lines 3192-3299)
 */
export class GRNService {
  private db = getDb();
  private lucaGL = new LucaGLService();
  private poService = new PurchaseOrderService();
  private notifyMe = new NotifyMeService();
  /** Override in tests to swap out the HTTP sender. */
  // Back-in-stock emails go through the email system's gate and sender
  // (modules/email); this used to post to the storefront's email route.
  public notifyMeSender: NotifyMeSender = new GateNotifyMeSender();

  // ── List GRNs for a PO ──

  async listByPO(purchaseOrderId: string) {
    return this.db.query.goodsReceivedNotes.findMany({
      where: and(
        eq(goodsReceivedNotes.purchaseOrderId, purchaseOrderId),
        isNull(goodsReceivedNotes.deletedAt),
      ),
      with: { lines: { with: { product: true } } },
      orderBy: (g, { desc }) => [desc(g.createdAt)],
    });
  }

  // ── Get by ID ──

  async getById(id: string, companyId: string) {
    return this.db.query.goodsReceivedNotes.findFirst({
      where: and(
        eq(goodsReceivedNotes.id, id),
        eq(goodsReceivedNotes.companyId, companyId),
        isNull(goodsReceivedNotes.deletedAt),
      ),
      with: {
        purchaseOrder: { with: { supplier: true } },
        lines: { with: { product: true } },
      },
    });
  }

  // ── Book In Stock (THE main operation) — triggers GL ──

  async bookIn(
    purchaseOrderId: string,
    companyId: string,
    userId: string,
    input: CreateGRNInput,
  ) {
    const pool = getPool();
    const client = await pool.connect();

    try {
      await client.query('BEGIN');
      const txDb = drizzle(client, { schema });

      // Load PO with lines and supplier
      const po = await txDb.query.purchaseOrders.findFirst({
        where: and(eq(schema.purchaseOrders.id, purchaseOrderId), eq(schema.purchaseOrders.companyId, companyId)),
        with: { supplier: true, lines: { where: isNull(schema.purchaseOrderLines.deletedAt) } },
      });
      if (!po) throw new GRNValidationError('Purchase order not found');

      // Generate GRN number
      const grnNumber = await this.generateGRNNumber(txDb, companyId);
      const dateBookedIn = input.dateBookedIn ?? new Date().toISOString().slice(0, 10);

      // Create GRN record
      const [grn] = await txDb
        .insert(goodsReceivedNotes)
        .values({
          companyId,
          purchaseOrderId,
          grnNumber,
          dateBookedIn,
          supplierDeliveryNoteNo: input.supplierDeliveryNoteNo,
          status: 'COMPLETED',
        })
        .returning();

      let totalStockValue = 0;

      // Process each GRN line
      for (const lineInput of input.lines) {
        // Find the matching PO line
        const poLine = po.lines.find((l) => l.productId === lineInput.productId);
        if (!poLine) throw new GRNValidationError(`Product ${lineInput.productId} not found on PO`);

        // Load product to check if it's SERVICE type
        const product = await txDb.query.products.findFirst({
          where: eq(schema.products.id, lineInput.productId),
        });
        if (!product) throw new GRNValidationError(`Product ${lineInput.productId} not found`);

        // Determine unit value (from input, PO line, or product expected cost)
        const valuePerUnit = lineInput.valuePerUnit
          ?? Number(poLine.pricePerUnit)
          ?? Number(product.expectedNextCost ?? 0);

        const lineValue = roundMoney(lineInput.quantityBookedIn * valuePerUnit);
        totalStockValue += lineValue;

        // Create GRN line
        await txDb
          .insert(grnLines)
          .values({
            grnId: grn.id,
            productId: lineInput.productId,
            quantity: lineInput.quantityBookedIn,
            qtyBookedIn: lineInput.quantityBookedIn,
          });

        // One stock row per unit, serial-tracked or not. Everything that counts
        // or moves stock (free stock, allocation, reservations, shipping) treats
        // a row as one unit, so a single row holding the whole quantity would
        // be counted, allocated and sold as one.
        const warehouseId = po.deliveryWarehouseId ?? product.defaultWarehouseId;

        if (product.productType !== 'SERVICE') {
          if (!warehouseId) {
            throw new GRNValidationError(`No warehouse specified for product ${product.name}`);
          }
          if (!Number.isInteger(lineInput.quantityBookedIn)) {
            throw new GRNValidationError(`Book in whole units of ${product.name}: ${lineInput.quantityBookedIn} is not a whole number`);
          }

          let serials: Array<string | null>;
          try {
            serials = await serialsForIncomingStock(txDb, companyId, product, lineInput.quantityBookedIn, lineInput.serialNumbers);
          } catch (err) {
            if (err instanceof SerialNumberError) throw new GRNValidationError(err.message);
            throw err;
          }

          const units = serials.map((serialNumber) => ({
            companyId,
            productId: lineInput.productId,
            warehouseId,
            serialNumber,
            batchId: lineInput.batchId ?? null,
            locationIsle: lineInput.locationIsle ?? null,
            locationShelf: lineInput.locationShelf ?? null,
            locationBin: lineInput.locationBin ?? null,
            quantity: 1,
            status: 'IN_STOCK' as const,
            bookedInDate: dateBookedIn,
            purchaseOrderId,
            value: valuePerUnit.toString(),
            currencyCode: po.currencyCode,
          }));
          // Chunked: a large delivery would otherwise pass Postgres's parameter limit.
          for (let i = 0; i < units.length; i += 500) {
            await txDb.insert(stockItems).values(units.slice(i, i + 500));
          }
          await reviveRetired(txDb as any, [lineInput.productId]);
        }

        // Update PO line booked-in quantity
        const newQtyBookedIn = (poLine.qtyBookedIn ?? 0) + lineInput.quantityBookedIn;
        const lineDeliveryStatus = newQtyBookedIn >= poLine.quantity ? 'FULLY_RECEIVED' : 'PARTIALLY_RECEIVED';

        await txDb
          .update(purchaseOrderLines)
          .set({
            qtyBookedIn: newQtyBookedIn,
            deliveryStatus: lineDeliveryStatus,
            updatedAt: new Date(),
          })
          .where(eq(purchaseOrderLines.id, poLine.id));

        // Update product expected next cost
        await txDb
          .update(schema.products)
          .set({
            expectedNextCost: valuePerUnit.toString(),
            updatedAt: new Date(),
          })
          .where(eq(schema.products.id, lineInput.productId));
      }

      // ── GL POSTING: Debit Stock, Credit GRNI Accrual ──
      const deliveryCharge = Number(po.deliveryCharge ?? 0);
      const isServicePO = (await txDb.query.products.findFirst({
        where: eq(schema.products.id, input.lines[0].productId),
      }))?.productType === 'SERVICE';

      await this.lucaGL.postGoodsReceivedNote(txDb as any, {
        companyId,
        grnId: grn.id,
        grnNumber,
        poNumber: po.poNumber,
        bookedInDate: new Date(dateBookedIn),
        stockValue: totalStockValue,
        deliveryCharge,
        isService: isServicePO,
      });

      await client.query('COMMIT');

      // Recalculate PO delivery status (outside transaction — non-critical)
      await this.poService.recalculateDeliveryStatus(purchaseOrderId);

      // Back-in-stock notifications. Each affected product is checked
      // for free stock; pending notifications are dispatched in FIFO
      // order, capped at the available count. Errors are logged but
      // don't fail the GRN commit — pending rows stay pending and a
      // future trigger can retry.
      const productIds = Array.from(
        new Set(input.lines.map((l) => l.productId)),
      );
      for (const productId of productIds) {
        try {
          await this.notifyMe.fulfilForProduct(
            companyId,
            productId,
            this.notifyMeSender,
          );
        } catch {
          // swallow — never break the GRN flow on a notification error
        }
      }

      return this.getById(grn.id, companyId);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // ── GRN Number Generation ──

  private async generateGRNNumber(db: any, companyId: string): Promise<string> {
    const result = await db
      .select({ count: count() })
      .from(goodsReceivedNotes)
      .where(eq(goodsReceivedNotes.companyId, companyId));
    const num = Number(result[0]?.count ?? 0) + 1;
    return `GRN-${String(num).padStart(6, '0')}`;
  }
}

export class GRNValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GRNValidationError';
  }
}
