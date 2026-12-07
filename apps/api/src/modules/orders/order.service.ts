import { eq, and, or, isNull, ilike, inArray, notInArray, count, gte, lte, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { OrderHoldService } from './order-hold.service.js';
import { emitDomainEvent, type DbTx } from '../../shared/events/emit.js';
import {
  customerOrders, orderLines, orderNotes, customers, orderHolds,
} from '../../db/schema/index.js';
import type { CreateOrderInput, OrderQueryInput } from './order.schema.js';
import { paginationOffset, paginationMeta } from '../../shared/utils/pagination.js';
import { roundMoney } from '../../shared/utils/currency.js';
import { StockItemService } from '../products/stock-item.service.js';

/**
 * Adds the customer's name as a top-level field.
 *
 * The admin SPA reads `customerName` on orders — the list, the detail page,
 * the dashboard and the bulk-integrations page all do — but the API only ever
 * returned the customer nested under `customer`. Every one of those screens
 * therefore fell back to a slice of the customer UUID, which looked enough
 * like data that nobody noticed. The nested object is kept for anything that
 * already reads it.
 */
function withCustomerName<T extends { customer?: { name: string } | null }>(
  order: T,
): T & { customerName: string | null } {
  return { ...order, customerName: order.customer?.name ?? null };
}

/**
 * OrderService — Customer order lifecycle CRUD with stock allocation.
 *
 * Source: Libraries/DSB.Service/Orders/CustomerOrderServices.cs (200+ methods)
 *   GetAll, GetById, Insert, Update, Delete, ChangeStatusToCancelled,
 *   getCompanyOrdernumber, InsertNote
 */
/**
 * Opt-in extras for OrderService.create. Every default leaves create exactly
 * as it was, so existing callers are unaffected.
 */
export interface CreateOrderOptions {
  /** Prices and the delivery charge include VAT (the storefront convention):
   *  each line's VAT is the part inside its price, delivery VAT is at
   *  `deliveryTaxRate`, and grand total = goods + delivery. */
  grossPricing?: { deliveryTaxRate: number };
  /** Order columns the create input does not carry, written in the same insert. */
  extra?: { thirdPartyOrderId?: string; salesChannelId?: string | null; courierName?: string | null };
  /** Per line, in input order: where it ships from, the supplier, the sender's line reference. */
  lineExtras?: Array<{ fulfilmentSource?: 'WAREHOUSE' | 'SUPPLIER'; supplierId?: string | null; thirdPartyProductId?: string | null }>;
  /** Runs inside the order's transaction after the lines and order.created. */
  inTransaction?: (tx: DbTx, order: { id: string; orderNumber: string }, lines: Array<{ id: string; productId: string }>) => Promise<void>;
}

export class OrderService {
  private db = getDb();
  private stockService = new StockItemService();

  // ================================================================
  // List / Search with filtering
  // ================================================================

  async list(companyId: string, query: OrderQueryInput) {
    const { page, pageSize, customerId, status, sourceChannel, search, dateFrom, dateTo, held } = query;
    const offset = paginationOffset(page, pageSize);

    const conditions = [eq(customerOrders.companyId, companyId), isNull(customerOrders.deletedAt)];
    if (customerId) conditions.push(eq(customerOrders.customerId, customerId));
    if (status) conditions.push(eq(customerOrders.status, status));
    if (sourceChannel) conditions.push(eq(customerOrders.sourceChannel, sourceChannel));
    if (search) {
      const pattern = `%${search}%`;
      // Customer name is matched by resolving the matching customer ids first,
      // then filtering orders by those ids — NOT by a raw subquery. Inside a
      // relational findMany, Drizzle aliases the root table as "customerOrders"
      // and rewrites column references in raw sql to that alias, so a subquery's
      // "customers"."name" was emitted as "customerOrders"."name", a column that
      // does not exist. Plain queries avoid the rewrite, and the one resulting
      // condition still drives both the count and the rows.
      const matchingCustomers = await this.db
        .select({ id: customers.id })
        .from(customers)
        .where(and(eq(customers.companyId, companyId), ilike(customers.name, pattern)));
      const terms = [
        ilike(customerOrders.orderNumber, pattern),
        ilike(customerOrders.customerOrderNumber, pattern),
      ];
      // Only when something matched: an empty IN list is not safe to rely on
      // across Drizzle versions.
      if (matchingCustomers.length > 0) {
        terms.push(inArray(customerOrders.customerId, matchingCustomers.map((c) => c.id)));
      }
      conditions.push(or(...terms)!);
    }
    if (held !== undefined) {
      // By id lookup, not a raw subquery: see the note on customer search above.
      const heldRows = await this.db
        .selectDistinct({ orderId: orderHolds.orderId })
        .from(orderHolds)
        .where(and(eq(orderHolds.companyId, companyId), isNull(orderHolds.releasedAt), isNull(orderHolds.deletedAt)));
      const heldIds = heldRows.map((r) => r.orderId);
      if (held) conditions.push(heldIds.length > 0 ? inArray(customerOrders.id, heldIds) : sql`false`);
      else if (heldIds.length > 0) conditions.push(notInArray(customerOrders.id, heldIds));
    }
    if (dateFrom) conditions.push(gte(customerOrders.orderDate, dateFrom));
    if (dateTo) conditions.push(lte(customerOrders.orderDate, dateTo));

    const where = and(...conditions);

    const [totalResult, rows] = await Promise.all([
      this.db.select({ count: count() }).from(customerOrders).where(where),
      this.db.query.customerOrders.findMany({
        where,
        with: { customer: true },
        limit: pageSize,
        offset,
        orderBy: (o, { desc }) => [desc(o.createdAt)],
      }),
    ]);

    const holds = await new OrderHoldService().liveByOrder(rows.map((r) => r.id));
    return {
      data: rows.map((row) => ({
        ...withCustomerName(row),
        holds: (holds.get(row.id) ?? []).map((h) => ({ holderKey: h.holderKey, reason: h.reason })),
      })),
      ...paginationMeta(Number(totalResult[0]?.count ?? 0), page, pageSize),
    };
  }

  // ================================================================
  // Get by ID (full detail)
  // ================================================================

  async getById(id: string, companyId: string) {
    const order = await this.db.query.customerOrders.findFirst({
      where: and(eq(customerOrders.id, id), eq(customerOrders.companyId, companyId), isNull(customerOrders.deletedAt)),
      with: {
        customer: true,
        contact: true,
        invoiceAddress: true,
        deliveryAddress: true,
        warehouse: true,
        lines: {
          where: isNull(orderLines.deletedAt),
          with: { product: true },
        },
        notes: {
          where: isNull(orderNotes.deletedAt),
          orderBy: (n, { desc }) => [desc(n.createdAt)],
        },
        holds: {
          where: (h: any, { isNull: isN, and: all }: any) => all(isN(h.releasedAt), isN(h.deletedAt)),
          orderBy: (h: any, { asc }: any) => [asc(h.createdAt)],
        },
        invoices: {
          where: (i: any, { isNull: isN }: any) => isN(i.deletedAt),
        },
      },
    });
    return order ? withCustomerName(order) : order;
  }

  // ================================================================
  // Create order with lines
  // ================================================================

  async create(companyId: string, input: CreateOrderInput, opts: CreateOrderOptions = {}) {
    const orderNumber = await this.generateOrderNumber(companyId);

    // Calculate totals
    let orderTotal = 0;
    let taxTotal = 0;
    const gross = opts.grossPricing;
    const lineData = input.lines.map((line) => {
      const lineTotal = roundMoney(line.quantity * line.pricePerUnit);
      // Gross pricing (opt-in): prices include VAT, as storefront orders store
      // them, and the VAT is the part inside the price. Otherwise VAT on top.
      const taxValue = gross
        ? roundMoney(lineTotal - lineTotal / (1 + (line.taxRate ?? 0) / 100))
        : roundMoney(lineTotal * ((line.taxRate ?? 20) / 100));
      orderTotal += lineTotal;
      taxTotal += taxValue;
      return {
        ...line,
        lineTotal,
        taxValue,
        taxName: `VAT ${line.taxRate}%`,
      };
    });

    const deliveryCharge = input.deliveryCharge ?? 0;
    if (gross) taxTotal = roundMoney(taxTotal + (deliveryCharge - deliveryCharge / (1 + gross.deliveryTaxRate / 100)));
    const grandTotal = gross ? roundMoney(orderTotal + deliveryCharge) : roundMoney(orderTotal + taxTotal + deliveryCharge);

    // One transaction for the order, its lines and the order.created event: the
    // event must never exist for an order that failed to save, and an order
    // must never exist without the event that gets it a pick note.
    const order = await this.db.transaction(async (tx) => {
    const [order] = await tx
      .insert(customerOrders)
      .values({
        companyId,
        orderNumber,
        customerId: input.customerId,
        contactId: input.contactId,
        invoiceAddressId: input.invoiceAddressId,
        deliveryAddressId: input.deliveryAddressId,
        warehouseId: input.warehouseId,
        currencyCode: input.currencyCode,
        deliveryCharge: deliveryCharge.toString(),
        orderTotal: orderTotal.toString(),
        taxTotal: taxTotal.toString(),
        grandTotal: grandTotal.toString(),
        status: 'CONFIRMED',
        paymentMethod: input.paymentMethod,
        orderDate: input.orderDate,
        deliveryDate: input.deliveryDate,
        taxInclusive: input.taxInclusive,
        vatTreatment: input.vatTreatment,
        sourceChannel: input.sourceChannel,
        customerOrderNumber: input.customerOrderNumber,
        factoryOrderNumber: input.factoryOrderNumber,
        integrationMetadata: input.integrationMetadata,
        ...(opts.extra?.thirdPartyOrderId !== undefined ? { thirdPartyOrderId: opts.extra.thirdPartyOrderId } : {}),
        ...(opts.extra?.salesChannelId !== undefined ? { salesChannelId: opts.extra.salesChannelId } : {}),
        ...(opts.extra?.courierName !== undefined ? { courierName: opts.extra.courierName } : {}),
      })
      .returning();

    // Insert lines
    const lineInserts = lineData.map((line, i) => ({
      orderId: order.id,
      productId: line.productId,
      quantity: line.quantity,
      pricePerUnit: line.pricePerUnit.toString(),
      taxName: line.taxName,
      taxRate: line.taxRate,
      taxValue: line.taxValue.toString(),
      lineTotal: line.lineTotal.toString(),
      numberShipped: 0,
      remainingQuantity: Math.ceil(line.quantity),
      ...(opts.lineExtras?.[i] ?? {}),
    }));

    const insertedLines = await tx.insert(orderLines).values(lineInserts).returning({ id: orderLines.id, productId: orderLines.productId });

    // Before order.created, so the pick note that event asks for finds the hold.
    await new OrderHoldService().applyChecks(tx, {
      id: order.id,
      companyId,
      orderNumber,
      warehouseId: order.warehouseId,
      customerId: order.customerId,
      sourceChannel: order.sourceChannel,
      grandTotal: order.grandTotal,
    });

    await emitDomainEvent(tx, {
      companyId,
      eventType: 'order.created',
      aggregateType: 'order',
      aggregateId: order.id,
      payload: { orderId: order.id, orderNumber, source: input.sourceChannel ?? 'MANUAL' },
    });
    // A caller's own writes that must stand or fall with the order (opt-in).
    if (opts.inTransaction) await opts.inTransaction(tx, { id: order.id, orderNumber }, insertedLines);
    return order;
    });

    return this.getById(order.id, companyId);
  }

  // ================================================================
  // Update order header
  // ================================================================

  async update(id: string, companyId: string, input: Record<string, unknown>) {
    const [updated] = await this.db
      .update(customerOrders)
      .set({ ...input, updatedAt: new Date() })
      .where(and(eq(customerOrders.id, id), eq(customerOrders.companyId, companyId), isNull(customerOrders.deletedAt)))
      .returning();
    return updated;
  }

  // ================================================================
  // Change status
  // ================================================================

  async changeStatus(id: string, companyId: string, status: string) {
    const order = await this.db.query.customerOrders.findFirst({
      where: and(eq(customerOrders.id, id), eq(customerOrders.companyId, companyId)),
    });
    if (!order) return null;

    // If cancelling, deallocate any allocated stock
    if (status === 'CANCELLED' && (order.status === 'ALLOCATED' || order.status === 'PARTIALLY_ALLOCATED')) {
      await this.stockService.deallocateFromOrder(companyId, id);
    }

    const shippedDate = status === 'SHIPPED' ? new Date().toISOString().slice(0, 10) : order.shippedDate;

    const [updated] = await this.db
      .update(customerOrders)
      .set({ status: status as any, shippedDate, updatedAt: new Date() })
      .where(eq(customerOrders.id, id))
      .returning();
    return updated;
  }

  // ================================================================
  // Allocate stock to order (FIFO per line)
  // ================================================================

  async allocateStock(id: string, companyId: string, warehouseId: string) {
    const order = await this.db.query.customerOrders.findFirst({
      where: and(eq(customerOrders.id, id), eq(customerOrders.companyId, companyId)),
      with: { lines: { where: isNull(orderLines.deletedAt) } },
    });
    if (!order) throw new OrderValidationError('Order not found');

    // Stock the order already holds counts towards each line first, so
    // pressing Allocate again on a part-allocated order only tops it up.
    const held = await this.stockService.allocatedToOrder(companyId, id);

    let totalAllocated = 0;
    let newlyAllocated = 0;
    let totalShortfall = 0;

    for (const line of order.lines) {
      const needed = Math.ceil(line.quantity - (line.numberShipped ?? 0));
      if (needed <= 0) continue;

      const alreadyHeld = Math.min(held.get(line.productId) ?? 0, needed);
      held.set(line.productId, (held.get(line.productId) ?? 0) - alreadyHeld);
      totalAllocated += alreadyHeld;
      if (alreadyHeld === needed) continue;

      const result = await this.stockService.allocateToOrder(
        companyId, id, line.productId, warehouseId, needed - alreadyHeld,
      );
      totalAllocated += result.allocated;
      newlyAllocated += result.allocated;
      totalShortfall += result.shortfall;
    }

    // Update order status based on allocation result
    const newStatus = totalShortfall === 0
      ? 'ALLOCATED'
      : totalAllocated > 0
        ? 'PARTIALLY_ALLOCATED'
        : 'BACK_ORDERED';

    // The status and the event that announces full allocation land together:
    // an order must never read ALLOCATED without the event that can get it a
    // label, nor the other way round.
    await this.db.transaction(async (tx) => {
      await tx
        .update(customerOrders)
        .set({ status: newStatus, updatedAt: new Date() })
        .where(eq(customerOrders.id, id));
      if (newStatus === 'ALLOCATED') {
        await emitDomainEvent(tx, {
          companyId,
          eventType: 'order.allocated',
          aggregateType: 'order',
          aggregateId: id,
          payload: { orderId: id, orderNumber: order.orderNumber, source: order.sourceChannel },
        });
      }
    });

    // totalAllocated is what the order holds now; newlyAllocated is this call's share.
    return { totalAllocated, newlyAllocated, totalShortfall, status: newStatus };
  }

  // ================================================================
  // Deallocate stock from order
  // ================================================================

  async deallocateStock(id: string, companyId: string) {
    const result = await this.stockService.deallocateFromOrder(companyId, id);

    await this.db
      .update(customerOrders)
      .set({ status: 'CONFIRMED', updatedAt: new Date() })
      .where(eq(customerOrders.id, id));

    return result;
  }

  // ================================================================
  // Soft delete
  // ================================================================

  async delete(id: string, companyId: string) {
    // Deallocate stock first
    await this.stockService.deallocateFromOrder(companyId, id);

    const result = await this.db
      .update(customerOrders)
      .set({ deletedAt: new Date(), status: 'CANCELLED' })
      .where(and(eq(customerOrders.id, id), eq(customerOrders.companyId, companyId), isNull(customerOrders.deletedAt)));
    return (result.rowCount ?? 0) > 0;
  }

  // ================================================================
  // Notes
  // ================================================================

  async addNote(orderId: string, userId: string, input: {
    note: string; attachmentUrl?: string; isMarked?: boolean; isPickingNote?: boolean;
  }) {
    const [noteRow] = await this.db.insert(orderNotes).values({ orderId, userId, ...input }).returning();
    return noteRow;
  }

  async updateNote(noteId: string, input: { note?: string; isMarked?: boolean; isPickingNote?: boolean }) {
    const [updated] = await this.db
      .update(orderNotes)
      .set({ ...input, updatedAt: new Date() })
      .where(and(eq(orderNotes.id, noteId), isNull(orderNotes.deletedAt)))
      .returning();
    return updated;
  }

  // ================================================================
  // Order number generation
  // ================================================================

  private async generateOrderNumber(companyId: string): Promise<string> {
    const result = await this.db
      .select({ count: count() })
      .from(customerOrders)
      .where(eq(customerOrders.companyId, companyId));
    const num = Number(result[0]?.count ?? 0) + 1;
    return `SO-${String(num).padStart(6, '0')}`;
  }
}

export class OrderValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderValidationError';
  }
}
