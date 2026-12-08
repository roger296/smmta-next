/**
 * Admin routes for eBay orders (JWT), under /api/v1/ebay.
 *
 *   GET  /ebay/order-errors?includeResolved=true   orders that could not be imported
 *   POST /ebay/order-errors/:id/retry              import it again now
 *   POST /ebay/order-errors/:id/resolve            mark it dealt with by hand
 *   GET  /ebay/orders/:orderId                     the order page's eBay block (with tracking per parcel)
 *   POST /ebay/orders/:orderId/fulfilment          Send again: upload tracking for shipped parcels now
 *   POST /ebay/orders/:orderId/cancel              Cancel on eBay (seller cancellation with a reason)
 *   POST /ebay/channels/:id/orders/poll            run the order poll now
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../../shared/middleware/auth.js';
import { EbayChannelNotFoundError, loadEbayChannel } from './ebay-channels.js';
import { fulfilmentStatus, pushFulfilment } from './fulfilment.service.js';
import { cancelOnEbay } from './cancellation.service.js';
import { EbayOrderImportError, linkForOrder, listOrderErrors, markErrorResolved, pollOrders, retryImport } from './order-import.service.js';

const idParams = z.object({ id: z.string().uuid() });

export async function ebayOrderRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof EbayChannelNotFoundError) return reply.status(404).send({ success: false, error: err.message });
    if (err instanceof EbayOrderImportError) return reply.status(400).send({ success: false, error: err.message });
    if (err instanceof z.ZodError) return reply.status(400).send({ success: false, error: 'Invalid request', details: err.flatten() });
    throw err;
  });

  app.get('/ebay/order-errors', async (req) => {
    const { includeResolved } = z.object({ includeResolved: z.enum(['true', 'false']).optional() }).parse(req.query ?? {});
    return { success: true, data: await listOrderErrors({ includeResolved: includeResolved === 'true' }) };
  });

  app.post('/ebay/order-errors/:id/retry', async (req) => {
    const { id } = idParams.parse(req.params);
    return { success: true, data: await retryImport(id) };
  });

  app.post('/ebay/order-errors/:id/resolve', async (req, reply) => {
    const { id } = idParams.parse(req.params);
    if (!(await markErrorResolved(id))) return reply.status(404).send({ success: false, error: 'Not found' });
    return { success: true, data: { resolved: true } };
  });

  app.get('/ebay/orders/:id', async (req) => {
    const { id } = idParams.parse(req.params);
    const link = await linkForOrder(id);
    if (!link) return { success: true, data: null };
    return {
      success: true,
      data: {
        ebayOrderId: link.ebayOrderId,
        buyerUsername: link.buyerUsername,
        shipBy: link.shipBy,
        overseas: link.overseas,
        taxCollectedByEbay: link.taxCollectedByEbay,
        cancelState: link.cancelState,
        fulfilmentPushedAt: link.fulfilmentPushedAt,
        lines: link.lineItems.map((l) => ({ lineItemId: l.lineItemId, sku: l.sku, quantity: l.quantity })),
        parcels: (await fulfilmentStatus(id)) ?? [],
      },
    };
  });

  app.post('/ebay/orders/:id/fulfilment', async (req, reply) => {
    const { id } = idParams.parse(req.params);
    try {
      const out = await pushFulfilment(id);
      if (out.status === 'not-ebay') return reply.status(404).send({ success: false, error: 'Not an eBay order' });
      return { success: true, data: out };
    } catch (err) {
      // Unknown outcome or eBay trouble: recorded; the next try reads eBay back first.
      return reply.status(502).send({ success: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/ebay/orders/:id/cancel', async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const { reason } = z.object({ reason: z.enum(['BUYER_REQUESTED', 'OUT_OF_STOCK', 'SHIPPING_ADDRESS_ISSUES', 'UNPAID_CONTRACT']) }).parse(req.body ?? {});
    const out = await cancelOnEbay(id, reason);
    if (out.status === 'refused') return reply.status(409).send({ success: false, error: out.reason });
    return { success: true, data: out };
  });

  app.post('/ebay/channels/:id/orders/poll', async (req) => {
    const { id } = idParams.parse(req.params);
    await loadEbayChannel(id);
    return { success: true, data: await pollOrders(id) };
  });
}
