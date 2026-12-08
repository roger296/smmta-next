/**
 * Domain-event taxonomy (SPEC §12.2, §12.4, §16.4).
 *
 * Events are past-tense FACTS, never commands. The full union below is the
 * single source of truth for what may be emitted; `emitDomainEvent` and the
 * dispatcher's handler registry are both keyed on it, so a typo in an event
 * name is a compile error.
 */

export const DOMAIN_EVENT_TYPES = [
  // Commerce
  'order.placed',
  // An order was created with its lines (admin, API or marketplace import).
  'order.created',
  // Items were added to, removed from or changed on an existing order.
  'order.lines_changed',
  // Every line of the order now has stock allocated to it.
  'order.allocated',
  // A hold was placed on the order, or its last hold was released.
  'order.held',
  'order.released',
  'order.paid',
  'order.dispatched',
  'order.cancelled',
  'order.refunded',
  'order.awaiting_payment',
  'order.payment_received',
  'order.payment_overdue',
  'order.lapsed_unpaid',
  'basket.abandoned',
  // Inbound shipments
  'shipment.created',
  'shipment.eta_changed',
  'shipment.arrived',
  'shipment.short_shipped',
  // Stock & pricing
  'stock.replenished',
  'stock.allocation_broken',
  'price.changed',
  // Interest / demand signals
  'interest.flag_created',
  'interest.threshold_crossed',
  'interest.deposit_paid',
  // Customers / consent
  'user.created',
  'user.merged',
  'consent.granted',
  'consent.revoked',
  'suppression.updated',
  // Subscriptions
  'subscription.created',
  'subscription.cancelled',
  'subscription.renewal_upcoming',
  'subscription.payment_failed',
  'subscription.modified',
  // Messaging / agents
  'draft.created',
  'draft.approved',
  'draft.rejected',
  'message.sent',
  'message.failed',
  // Email system: a contact was created from something a person did
  // (checkout, a form, a request) and should be address-verified.
  'email.contact_created',
  // eBay integration (docs/ebay/SPEC.md): a verified webhook event was stored
  // in the ebay_notifications inbox and waits to be processed.
  'ebay.notification_received',
  // eBay: the listing engine wants a listing created, changed or ended.
  'ebay.listing_publish_requested',
  // Free stock of these products may have fallen (a checkout reservation, an
  // allocation, a write-off, a supplier poll). Emitted, never computed, so the
  // paths that change stock stay fast; consumers work out what changed.
  'stock.level_changed',
  // eBay: an order should be imported (from the ORDER_CONFIRMATION webhook).
  'ebay.order_import_requested',
  // eBay: tell eBay about shipped parcels of an order (a supplier parcel
  // shipped, or Send again on the order page). order.dispatched also does.
  'ebay.fulfilment_push_requested',
  // eBay: check one imported order's cancellation (from the
  // ORDER_CANCELLATION_ACTIVITY webhook); the poll checks inline.
  'ebay.cancellation_check_requested',
] as const;

export type DomainEventType = (typeof DOMAIN_EVENT_TYPES)[number];

/** Aggregate the event is about — powers the per-entity event history index. */
export type AggregateType =
  | 'order'
  | 'shipment'
  | 'stock'
  | 'user'
  | 'interest'
  | 'prospective'
  | 'subscription'
  | 'draft'
  | 'consent'
  | 'email_contact'
  | 'ebay_notification'
  | 'ebay_listing'
  | 'ebay_order';

export interface EmitDomainEventInput {
  eventType: DomainEventType;
  aggregateType?: AggregateType;
  aggregateId?: string;
  payload: Record<string, unknown>;
  /** Defaults to the singleton company id. */
  companyId?: string;
}
