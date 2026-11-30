import {
  pgTable, varchar, decimal, boolean, integer, text, uuid,
  jsonb, doublePrecision, date as pgDate, timestamp, index, uniqueIndex,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import {
  pk, companyId, auditTimestamps, oldId,
  orderStatusEnum, sourceChannelEnum, invoiceStatusEnum,
  creditNoteStatusEnum, allocationItemTypeEnum, vatTreatmentEnum,
  fulfilmentSourceEnum, shippingLabelStatusEnum, pickNoteStatusEnum,
} from './common.js';
import { customers, customerContacts, customerDeliveryAddresses, customerInvoiceAddresses } from './customers.js';
import { products } from './products.js';
import { warehouses } from './reference.js';
import { channels } from './channels.js';

// ============================================================
// Custom Order Statuses
// ============================================================

export const customOrderStatuses = pgTable('custom_order_statuses', {
  id: pk(),
  companyId: companyId(),
  name: varchar('name', { length: 100 }).notNull(),
  oldId: oldId(),
  ...auditTimestamps,
});

// ============================================================
// Customer Orders
// ============================================================

export const customerOrders = pgTable('customer_orders', {
  id: pk(),
  companyId: companyId(),
  orderNumber: varchar('order_number', { length: 100 }).notNull(),
  customerId: uuid('customer_id').notNull().references(() => customers.id),
  contactId: uuid('contact_id').references(() => customerContacts.id),
  invoiceAddressId: uuid('invoice_address_id').references(() => customerInvoiceAddresses.id),
  deliveryAddressId: uuid('delivery_address_id').references(() => customerDeliveryAddresses.id),
  warehouseId: uuid('warehouse_id').references(() => warehouses.id),
  currencyCode: varchar('currency_code', { length: 3 }).notNull().default('GBP'),
  deliveryCharge: decimal('delivery_charge', { precision: 18, scale: 2 }).default('0'),
  orderTotal: decimal('order_total', { precision: 18, scale: 2 }).default('0'),
  taxTotal: decimal('tax_total', { precision: 18, scale: 2 }).default('0'),
  grandTotal: decimal('grand_total', { precision: 18, scale: 2 }).default('0'),
  status: orderStatusEnum('status').notNull().default('DRAFT'),
  customStatusId: uuid('custom_status_id').references(() => customOrderStatuses.id),
  paymentMethod: varchar('payment_method', { length: 100 }),
  orderDate: pgDate('order_date').notNull(),
  deliveryDate: pgDate('delivery_date'),
  shippedDate: pgDate('shipped_date'),
  taxInclusive: boolean('tax_inclusive').notNull().default(false),
  vatTreatment: vatTreatmentEnum('vat_treatment').notNull().default('STANDARD_VAT_20'),
  sourceChannel: sourceChannelEnum('source_channel').notNull().default('MANUAL'),
  /** The shop (sales channel) this came from, when a storefront sent it
   *  (docs/messaging/SPEC.md 4.2). Null for other sources. */
  salesChannelId: uuid('sales_channel_id').references(() => channels.id),
  integrationMetadata: jsonb('integration_metadata'),
  trackingNumber: varchar('tracking_number', { length: 200 }),
  trackingLink: varchar('tracking_link', { length: 500 }),
  courierName: varchar('courier_name', { length: 100 }),
  /**
   * The order goes out with a label made outside this system, so no label is
   * bought for it. The courier and tracking number above were typed in by the
   * dispatcher, and stand in for the label when the order is shipped.
   */
  ownLabel: boolean('own_label').notNull().default(false),
  revenue: decimal('revenue', { precision: 18, scale: 2 }).default('0'),
  cogs: decimal('cogs', { precision: 18, scale: 2 }).default('0'),
  margin: decimal('margin', { precision: 18, scale: 2 }).default('0'),
  thirdPartyOrderId: varchar('third_party_order_id', { length: 100 }),
  customerOrderNumber: varchar('customer_order_number', { length: 100 }),
  factoryOrderNumber: varchar('factory_order_number', { length: 100 }),
  isProblemOrder: boolean('is_problem_order').notNull().default(false),
  problemType: varchar('problem_type', { length: 50 }),
  /** Email attribution (docs/email): the most recent email the customer
   *  clicked within 5 days before the order, and its campaign. Set once, by
   *  the worker, when the email system has seen the order. */
  emailSendId: uuid('email_send_id'),
  emailCampaignId: uuid('email_campaign_id'),
  emailProcessedAt: timestamp('email_processed_at', { withTimezone: true }),
  oldId: oldId(),
  ...auditTimestamps,
}, (t) => ({
  // Email reports join orders to the campaign / send they are credited to.
  emailCampaignIdx: index('customer_orders_email_campaign_idx').on(t.emailCampaignId),
  emailSendIdx: index('customer_orders_email_send_idx').on(t.emailSendId),
}));

// ============================================================
// Order Lines
// ============================================================

export const orderLines = pgTable('order_lines', {
  id: pk(),
  orderId: uuid('order_id').notNull().references(() => customerOrders.id),
  productId: uuid('product_id').notNull().references(() => products.id),
  quantity: doublePrecision('quantity').notNull(),
  pricePerUnit: decimal('price_per_unit', { precision: 18, scale: 2 }).notNull(),
  taxName: varchar('tax_name', { length: 150 }),
  taxRate: doublePrecision('tax_rate').default(0),
  taxValue: decimal('tax_value', { precision: 18, scale: 2 }).default('0'),
  lineTotal: decimal('line_total', { precision: 18, scale: 2 }).notNull(),
  numberShipped: doublePrecision('number_shipped').default(0),
  remainingQuantity: integer('remaining_quantity').default(0),
  thirdPartyProductId: varchar('third_party_product_id', { length: 100 }),
  /** WAREHOUSE = standard reserve-from-stock flow.
   *  SUPPLIER = drop-ship; no warehouse reservation, supplier order
   *  placed by the placer worker on payment confirmation. */
  fulfilmentSource: fulfilmentSourceEnum('fulfilment_source')
    .notNull()
    .default('WAREHOUSE'),
  /** When fulfilmentSource=SUPPLIER, the supplier the line was routed
   *  to (chosen by `pickSupplierForProduct` at checkout-start). NULL
   *  for warehouse lines. */
  supplierId: uuid('supplier_id'),
  oldId: oldId(),
  ...auditTimestamps,
});

// ============================================================
// Invoices
// ============================================================

export const invoices = pgTable('invoices', {
  id: pk(),
  companyId: companyId(),
  orderId: uuid('order_id').references(() => customerOrders.id),
  customerId: uuid('customer_id').notNull().references(() => customers.id),
  contactId: uuid('contact_id').references(() => customerContacts.id),
  invoiceAddressId: uuid('invoice_address_id').references(() => customerInvoiceAddresses.id),
  deliveryAddressId: uuid('delivery_address_id').references(() => customerDeliveryAddresses.id),
  currencyCode: varchar('currency_code', { length: 3 }).notNull().default('GBP'),
  invoiceNumber: varchar('invoice_number', { length: 50 }),
  deliveryCharge: decimal('delivery_charge', { precision: 18, scale: 2 }).default('0'),
  lineTotal: decimal('line_total', { precision: 18, scale: 2 }).default('0'),
  taxTotal: decimal('tax_total', { precision: 18, scale: 2 }).default('0'),
  grandTotal: decimal('grand_total', { precision: 18, scale: 2 }).notNull(),
  amountOutstanding: decimal('amount_outstanding', { precision: 18, scale: 2 }).notNull(),
  status: invoiceStatusEnum('status').notNull().default('DRAFT'),
  vatTreatment: vatTreatmentEnum('vat_treatment').notNull().default('STANDARD_VAT_20'),
  dateOfInvoice: pgDate('date_of_invoice').notNull(),
  dueDateOfInvoice: pgDate('due_date_of_invoice'),
  pdfUrl: varchar('pdf_url', { length: 500 }),
  oldId: oldId(),
  ...auditTimestamps,
});

// ============================================================
// Invoice Lines
// ============================================================

export const invoiceLines = pgTable('invoice_lines', {
  id: pk(),
  invoiceId: uuid('invoice_id').notNull().references(() => invoices.id),
  productId: uuid('product_id').notNull().references(() => products.id),
  quantity: doublePrecision('quantity').notNull(),
  pricePerUnit: decimal('price_per_unit', { precision: 18, scale: 2 }).notNull(),
  taxName: varchar('tax_name', { length: 100 }),
  taxRate: doublePrecision('tax_rate').default(0),
  taxValue: decimal('tax_value', { precision: 18, scale: 2 }).default('0'),
  lineTotal: decimal('line_total', { precision: 18, scale: 2 }).notNull(),
  returnQty: doublePrecision('return_qty').default(0),
  oldId: oldId(),
  ...auditTimestamps,
});

// ============================================================
// Credit Notes
// ============================================================

export const creditNotes = pgTable('credit_notes', {
  id: pk(),
  companyId: companyId(),
  invoiceId: uuid('invoice_id').references(() => invoices.id),
  customerId: uuid('customer_id').notNull().references(() => customers.id),
  contactId: uuid('contact_id').references(() => customerContacts.id),
  addressId: uuid('address_id').references(() => customerInvoiceAddresses.id),
  currencyCode: varchar('currency_code', { length: 3 }).notNull().default('GBP'),
  creditNoteNumber: varchar('credit_note_number', { length: 50 }),
  deliveryCharge: decimal('delivery_charge', { precision: 18, scale: 2 }).default('0'),
  lineTotal: decimal('line_total', { precision: 18, scale: 2 }).default('0'),
  taxTotal: decimal('tax_total', { precision: 18, scale: 2 }).default('0'),
  creditNoteTotal: decimal('credit_note_total', { precision: 18, scale: 2 }).notNull(),
  amountOutstanding: decimal('amount_outstanding', { precision: 18, scale: 2 }).notNull(),
  status: creditNoteStatusEnum('status').notNull().default('DRAFT'),
  vatTreatment: vatTreatmentEnum('vat_treatment').notNull().default('STANDARD_VAT_20'),
  dateOfCreditNote: pgDate('date_of_credit_note').notNull(),
  pdfUrl: varchar('pdf_url', { length: 500 }),
  oldId: oldId(),
  ...auditTimestamps,
});

// ============================================================
// Credit Note Lines
// ============================================================

export const creditNoteLines = pgTable('credit_note_lines', {
  id: pk(),
  creditNoteId: uuid('credit_note_id').notNull().references(() => creditNotes.id),
  productId: uuid('product_id').notNull().references(() => products.id),
  description: text('description'),
  quantity: doublePrecision('quantity').notNull(),
  pricePerUnit: decimal('price_per_unit', { precision: 18, scale: 2 }).notNull(),
  taxRate: doublePrecision('tax_rate').default(0),
  taxValue: decimal('tax_value', { precision: 18, scale: 2 }).default('0'),
  lineTotal: decimal('line_total', { precision: 18, scale: 2 }).notNull(),
  oldId: oldId(),
  ...auditTimestamps,
});

// ============================================================
// Allocations (payment/credit note matching)
// ============================================================

export const allocations = pgTable('allocations', {
  id: pk(),
  companyId: companyId(),
  firstItemId: uuid('first_item_id').notNull(),
  firstItemType: allocationItemTypeEnum('first_item_type').notNull(),
  secondItemId: uuid('second_item_id').notNull(),
  secondItemType: allocationItemTypeEnum('second_item_type').notNull(),
  amount: decimal('amount', { precision: 18, scale: 2 }).notNull(),
  allocationDate: pgDate('allocation_date').notNull(),
  voided: boolean('voided').notNull().default(false),
  createdBy: uuid('created_by'),
  oldId: oldId(),
  ...auditTimestamps,
});

// ============================================================
// Order Notes
// ============================================================

export const orderNotes = pgTable('order_notes', {
  id: pk(),
  orderId: uuid('order_id').notNull().references(() => customerOrders.id),
  note: text('note').notNull(),
  userId: uuid('user_id'),
  attachmentUrl: varchar('attachment_url', { length: 500 }),
  isMarked: boolean('is_marked').notNull().default(false),
  isPickingNote: boolean('is_picking_note').notNull().default(false),
  oldId: oldId(),
  ...auditTimestamps,
});

// ============================================================
// Relations
// ============================================================

export const customerOrdersRelations = relations(customerOrders, ({ one, many }) => ({
  customer: one(customers, { fields: [customerOrders.customerId], references: [customers.id] }),
  contact: one(customerContacts, { fields: [customerOrders.contactId], references: [customerContacts.id] }),
  invoiceAddress: one(customerInvoiceAddresses, { fields: [customerOrders.invoiceAddressId], references: [customerInvoiceAddresses.id] }),
  deliveryAddress: one(customerDeliveryAddresses, { fields: [customerOrders.deliveryAddressId], references: [customerDeliveryAddresses.id] }),
  warehouse: one(warehouses, { fields: [customerOrders.warehouseId], references: [warehouses.id] }),
  lines: many(orderLines),
  notes: many(orderNotes),
  invoices: many(invoices),
  shippingLabels: many(shippingLabels),
  pickNotes: many(pickNotes),
  holds: many(orderHolds),
}));

export const orderLinesRelations = relations(orderLines, ({ one }) => ({
  order: one(customerOrders, { fields: [orderLines.orderId], references: [customerOrders.id] }),
  product: one(products, { fields: [orderLines.productId], references: [products.id] }),
}));

export const invoicesRelations = relations(invoices, ({ one, many }) => ({
  order: one(customerOrders, { fields: [invoices.orderId], references: [customerOrders.id] }),
  customer: one(customers, { fields: [invoices.customerId], references: [customers.id] }),
  lines: many(invoiceLines),
  creditNotes: many(creditNotes),
}));

export const invoiceLinesRelations = relations(invoiceLines, ({ one }) => ({
  invoice: one(invoices, { fields: [invoiceLines.invoiceId], references: [invoices.id] }),
  product: one(products, { fields: [invoiceLines.productId], references: [products.id] }),
}));

export const creditNotesRelations = relations(creditNotes, ({ one, many }) => ({
  invoice: one(invoices, { fields: [creditNotes.invoiceId], references: [invoices.id] }),
  customer: one(customers, { fields: [creditNotes.customerId], references: [customers.id] }),
  lines: many(creditNoteLines),
}));

export const creditNoteLinesRelations = relations(creditNoteLines, ({ one }) => ({
  creditNote: one(creditNotes, { fields: [creditNoteLines.creditNoteId], references: [creditNotes.id] }),
  product: one(products, { fields: [creditNoteLines.productId], references: [products.id] }),
}));

export const orderNotesRelations = relations(orderNotes, ({ one }) => ({
  order: one(customerOrders, { fields: [orderNotes.orderId], references: [customerOrders.id] }),
}));

// ============================================================
// Order Holds
// ============================================================

/**
 * A reason an order may not go to the warehouse yet.
 *
 * A held order is an ordinary order in every other way: it keeps its status and
 * stock is allocated to it as usual. While it has a hold that is not released it
 * gets no pick note and no shipping label, and cannot be shipped. Releasing the
 * last hold emits order.released, which makes the documents it was denied.
 *
 * holderKey names who placed the hold and is the only party that should release
 * it: 'manual' for a person using the order page, or the key of an extension
 * (apps/api/src/extensions) that holds orders for its own reasons. One live hold
 * per holder per order; a holder changes its reason by updating its hold.
 */
export const orderHolds = pgTable('order_holds', {
  id: pk(),
  companyId: companyId(),
  orderId: uuid('order_id').notNull().references(() => customerOrders.id, { onDelete: 'cascade' }),
  holderKey: varchar('holder_key', { length: 60 }).notNull(),
  /** Shown to the dispatcher, e.g. "Waiting for the customer's purchase order". */
  reason: varchar('reason', { length: 300 }).notNull(),
  placedBy: uuid('placed_by'),
  releasedAt: timestamp('released_at', { withTimezone: true }),
  releasedBy: uuid('released_by'),
  ...auditTimestamps,
}, (t) => ({
  orderHoldsLiveUnq: uniqueIndex('order_holds_live_unq').on(t.orderId, t.holderKey).where(sql`${t.releasedAt} IS NULL`),
  orderHoldsOrderIdx: index('order_holds_order_idx').on(t.orderId),
}));

export const orderHoldsRelations = relations(orderHolds, ({ one }) => ({
  order: one(customerOrders, { fields: [orderHolds.orderId], references: [customerOrders.id] }),
}));

// ============================================================
// Shipping Labels
// ============================================================

/**
 * A carrier label bought for an order, and the audit trail of buying it.
 *
 * Modelled on gl_posting_log: one row per (provider, order) keyed by a unique
 * idempotency key, with status, error, retry count and the request/response
 * kept for debugging. The key matters more here than for a GL posting —
 * a duplicate label is money spent twice — so providerOrderCode is written the
 * moment the carrier accepts the shipment, and a retry resumes from it rather
 * than creating another.
 *
 * labelPath is a bare server-generated filename inside LABELS_DIR, never a
 * path, so it cannot be steered outside that directory.
 *
 * ON DELETE CASCADE: orders are soft-deleted in normal use, so this only fires
 * on the hard deletes the seed and test cleanup perform, which would otherwise
 * be blocked by this foreign key.
 */
export interface PreviousShipment {
  providerOrderCode: string | null;
  trackingNumber: string | null;
  errorMessage: string | null;
  replacedAt: string;
}

export const shippingLabels = pgTable('shipping_labels', {
  id: pk(),
  companyId: companyId(),
  orderId: uuid('order_id').notNull().references(() => customerOrders.id, { onDelete: 'cascade' }),
  provider: varchar('provider', { length: 30 }).notNull().default('SMOOTH_PARCEL'),
  idempotencyKey: varchar('idempotency_key', { length: 200 }).notNull().unique(),
  status: shippingLabelStatusEnum('status').notNull().default('PENDING'),
  providerOrderCode: varchar('provider_order_code', { length: 100 }),
  trackingNumber: varchar('tracking_number', { length: 100 }),
  labelPath: varchar('label_path', { length: 255 }),
  errorMessage: text('error_message'),
  retryCount: integer('retry_count').notNull().default(0),
  /**
   * 1 for the order's first shipment. Each "create new shipment" adds one, and
   * shipments after the first are sent as <orderNumber>-<attempt>, because
   * Smooth Parcel refuses a transaction reference it has already seen.
   */
  shipmentAttempt: integer('shipment_attempt').notNull().default(1),
  /** Shipments this label replaced, so they can be found and deleted in the Smooth Parcel portal. */
  previousShipments: jsonb('previous_shipments').$type<PreviousShipment[]>().notNull().default([]),
  requestPayload: jsonb('request_payload'),
  responsePayload: jsonb('response_payload'),
  ...auditTimestamps,
});

export const shippingLabelsRelations = relations(shippingLabels, ({ one }) => ({
  order: one(customerOrders, { fields: [shippingLabels.orderId], references: [customerOrders.id] }),
}));

// ============================================================
// Pick Notes
// ============================================================

/**
 * The current pick note for an order: one row per order, re-pointed at a new
 * file each time the note is re-created.
 *
 * contentHash fingerprints what the stored PDF lists. When the order's items no
 * longer produce the same hash, the note is stale and is re-created before it
 * is served, so an out-of-date list can never be printed.
 *
 * filePath is a bare server-generated filename inside LABELS_DIR/pick-notes,
 * never a path. ON DELETE CASCADE for the same reason as shipping_labels: it
 * only fires on the hard deletes the seed and tests perform.
 */
export const pickNotes = pgTable('pick_notes', {
  id: pk(),
  companyId: companyId(),
  orderId: uuid('order_id').notNull().unique().references(() => customerOrders.id, { onDelete: 'cascade' }),
  status: pickNoteStatusEnum('status').notNull().default('PENDING'),
  filePath: varchar('file_path', { length: 255 }),
  contentHash: varchar('content_hash', { length: 64 }),
  lineCount: integer('line_count').notNull().default(0),
  unitCount: doublePrecision('unit_count').notNull().default(0),
  errorMessage: text('error_message'),
  generatedAt: timestamp('generated_at', { withTimezone: true }),
  ...auditTimestamps,
});

export const pickNotesRelations = relations(pickNotes, ({ one }) => ({
  order: one(customerOrders, { fields: [pickNotes.orderId], references: [customerOrders.id] }),
}));
