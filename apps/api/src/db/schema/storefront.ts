import { pgTable, jsonb, timestamp, varchar, integer, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';
import { pk, companyId, auditTimestamps, sourceChannelEnum, reservationStatusEnum } from './common.js';
import { stockItems } from './products.js';
import { channels } from './channels.js';

// ============================================================
// Stock Reservations
// ------------------------------------------------------------
// Short-lived hold on stock_items for a single customer's checkout.
// Created when checkout starts; converted to ALLOCATED on order
// commit; released on cart abandonment or payment failure; expired
// by a periodic job once `expires_at` passes.
// ============================================================

/** A basket line a supplier will ship. No stock_items are held for it: the
 *  supplier holds the stock, and our stock buffer covers the gap until the
 *  supplier order is placed. */
export interface ReservationSupplierLine {
  productId: string;
  quantity: number;
  supplierId: string;
}

/** One parcel in a delivery quote: warehouse items, or one supplier's items. */
export interface DeliveryParcel {
  /** The supplier that sends it; null for our own warehouse. */
  supplierId: string | null;
  /** The supplier's name when it may be shown to customers, else null. */
  supplierName: string | null;
  /** What the customer pays for this parcel, inc VAT, as "10.50". */
  chargeGbp: string;
  /** The basket products in this parcel. */
  productIds: string[];
}

/** The delivery charge for a basket: one charge per parcel. */
export interface DeliveryQuote {
  totalGbp: string;
  parcels: DeliveryParcel[];
}

export interface ReservationMetadata {
  /** Storefront cart/checkout identifier. */
  checkoutId?: string;
  /** Mollie payment association. */
  mollie?: { paymentId?: string };
  /** Lines to be drop-shipped, decided when the reservation was made. */
  supplierLines?: ReservationSupplierLine[];
  /** The delivery charge quoted with the reservation. When present it is the
   *  charge the order is committed with, whatever the storefront sends. */
  delivery?: DeliveryQuote;
  // Free-form for future use; the storefront can attach anything.
  [key: string]: unknown;
}

export const stockReservations = pgTable('stock_reservations', {
  id: pk(),
  companyId: companyId(),
  sourceChannel: sourceChannelEnum('source_channel').notNull().default('API'),
  /** The shop (sales channel) this came from, when a storefront sent it
   *  (docs/messaging/SPEC.md 4.2). Null for other sources. */
  salesChannelId: uuid('sales_channel_id').references(() => channels.id),
  status: reservationStatusEnum('status').notNull().default('HELD'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  metadata: jsonb('metadata').$type<ReservationMetadata>(),
  ...auditTimestamps,
});

export const stockReservationsRelations = relations(stockReservations, ({ many }) => ({
  stockItems: many(stockItems),
}));

// ============================================================
// Storefront Idempotency
// ------------------------------------------------------------
// Stores `(company_id, idempotency_key) → response` so a retried
// `POST /storefront/orders` returns the original response and never
// creates a second order. Composite unique on (company_id, idempotency_key).
// Rows are insert-once: the response body is captured at the moment
// the original work succeeded (or deterministically failed) and is
// replayed verbatim for any subsequent request with the same key.
// ============================================================

export const storefrontIdempotency = pgTable(
  'storefront_idempotency',
  {
    id: pk(),
    companyId: companyId(),
    idempotencyKey: varchar('idempotency_key', { length: 200 }).notNull(),
    responseStatus: integer('response_status').notNull(),
    responseBody: jsonb('response_body').notNull(),
    ...auditTimestamps,
  },
  (t) => ({
    storefrontIdempotencyCompanyKeyUnq: uniqueIndex(
      'storefront_idempotency_company_id_key_unq',
    ).on(t.companyId, t.idempotencyKey),
  }),
);
