/**
 * Admin routes for the mapping screens (JWT), under /api/v1/ebay/channels/:id.
 *
 * Delivery costs
 *   GET    /delivery-costs                       both tables, supplier rows prefilled
 *   POST   /delivery-costs/bands                 add or change one band (then pushed if allowed)
 *   PUT    /delivery-costs/bands                 replace every band
 *   PUT    /delivery-costs/suppliers/:supplierId set a supplier's cost per order
 *   DELETE /delivery-costs/:rowId
 *   POST   /delivery-costs/:rowId/push           create or update its eBay postage policy
 *   POST   /delivery-costs/push                  push every row
 * Policies and locations
 *   GET    /policies                             the seller's payment and returns policies
 *   GET    /shipping-services                    eBay's service codes for the site
 *   POST   /locations                            create the inventory locations
 * Categories and specifics
 *   GET    /categories
 *   GET    /categories/:categoryId/suggestions?q=
 *   PUT    /categories/:categoryId               map (or change) to an eBay category
 *   DELETE /categories/:categoryId
 *   GET    /categories/:categoryId/aspects?refresh=true
 *   GET    /categories/:categoryId/sizes         our sizes and their eBay values
 *   PUT    /categories/:categoryId/sizes         the size map
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getEbay } from '../../integrations/ebay/index.js';
import { requireAuth } from '../../shared/middleware/auth.js';
import { CategoriesService, CategoryMappingError } from './categories.service.js';
import { DeliveryCostsService, DeliveryCostValidationError, pushPolicy, type PushOutcome } from './delivery-costs.service.js';
import { callContext, EbayChannelNotFoundError, EbayNotConnectedError, loadEbayChannel } from './ebay-channels.js';
import { EbayOutboundRefusedError } from './guard.js';
import { ensureLocations, sellerPolicies } from './setup.service.js';
import { getEbayTokens } from './token.service.js';

const chParams = z.object({ id: z.string().uuid() });
const amount = z.union([z.string().regex(/^\d+(\.\d{1,2})?$/), z.number().nonnegative()]);
const band = z.object({ id: z.string().uuid().optional(), maxWeightKg: z.union([z.string(), z.number()]), cost: amount, additionalItemCost: amount.nullable().optional() });

const costs = new DeliveryCostsService();
const cats = new CategoriesService();

/** Push after a save; a refusal (listing off, paused) or an eBay error leaves the row saved. */
async function tryPush(rowId: string): Promise<{ pushed: PushOutcome | null; reason?: string }> {
  try {
    return { pushed: await pushPolicy(rowId) };
  } catch (err) {
    return { pushed: null, reason: (err as Error).message };
  }
}

export async function ebayMappingRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof EbayChannelNotFoundError) return reply.status(404).send({ success: false, error: err.message });
    if (err instanceof DeliveryCostValidationError || err instanceof CategoryMappingError) return reply.status(400).send({ success: false, error: err.message });
    if (err instanceof EbayOutboundRefusedError || err instanceof EbayNotConnectedError) return reply.status(409).send({ success: false, error: err.message });
    if (err instanceof z.ZodError) return reply.status(400).send({ success: false, error: 'Invalid request', details: err.flatten() });
    throw err;
  });

  // ---- Delivery costs -------------------------------------------------------
  app.get('/ebay/channels/:id/delivery-costs', async (req) => ({ success: true, data: await costs.list(chParams.parse(req.params).id) }));

  app.post('/ebay/channels/:id/delivery-costs/bands', async (req) => {
    const { id } = chParams.parse(req.params);
    const row = await costs.saveBand(id, band.parse(req.body));
    return { success: true, data: { row, ...(await tryPush(row.id)) } };
  });

  app.put('/ebay/channels/:id/delivery-costs/bands', async (req) => {
    const { id } = chParams.parse(req.params);
    const { bands } = z.object({ bands: z.array(band).max(50) }).parse(req.body);
    const rows = await costs.replaceBands(id, bands);
    const pushes = [];
    for (const r of rows) pushes.push({ rowId: r.id, ...(await tryPush(r.id)) });
    return { success: true, data: { rows, pushes } };
  });

  app.put('/ebay/channels/:id/delivery-costs/suppliers/:supplierId', async (req) => {
    const { id } = chParams.parse(req.params);
    const { supplierId } = z.object({ supplierId: z.string().uuid() }).parse(req.params);
    const { cost } = z.object({ cost: amount }).parse(req.body);
    const row = await costs.saveSupplierCost(id, supplierId, cost);
    return { success: true, data: { row, ...(await tryPush(row.id)) } };
  });

  app.delete('/ebay/channels/:id/delivery-costs/:rowId', async (req, reply) => {
    const { id } = chParams.parse(req.params);
    const { rowId } = z.object({ rowId: z.string().uuid() }).parse(req.params);
    if (!(await costs.remove(id, rowId))) return reply.status(404).send({ success: false, error: 'Not found' });
    return { success: true, data: { removed: true } };
  });

  app.post('/ebay/channels/:id/delivery-costs/:rowId/push', async (req) => {
    const { rowId } = z.object({ rowId: z.string().uuid() }).parse(req.params);
    return { success: true, data: { pushed: await pushPolicy(rowId) } };
  });

  app.post('/ebay/channels/:id/delivery-costs/push', async (req) => {
    const { id } = chParams.parse(req.params);
    const view = await costs.list(id);
    const rowIds = [...view.bands.map((b) => b.id), ...view.suppliers.map((s) => s.rowId).filter((x): x is string => !!x)];
    const out = [];
    for (const rowId of rowIds) out.push({ rowId, ...(await tryPush(rowId)) });
    return { success: true, data: out };
  });

  // ---- Policies and locations -------------------------------------------------
  app.get('/ebay/channels/:id/policies', async (req) => ({ success: true, data: await sellerPolicies(await loadEbayChannel(chParams.parse(req.params).id)) }));

  app.get('/ebay/channels/:id/shipping-services', async (req) => {
    const ch = await loadEbayChannel(chParams.parse(req.params).id);
    return { success: true, data: await getEbay(getEbayTokens()).listing.getShippingServices(callContext(ch)) };
  });

  app.post('/ebay/channels/:id/locations', async (req) => ({ success: true, data: await ensureLocations(chParams.parse(req.params).id) }));

  // ---- Categories and specifics ----------------------------------------------
  const catParams = z.object({ id: z.string().uuid(), categoryId: z.string().uuid() });

  app.get('/ebay/channels/:id/categories', async (req) => {
    const { id } = chParams.parse(req.params);
    await loadEbayChannel(id);
    return { success: true, data: await cats.list(id) };
  });

  app.get('/ebay/channels/:id/categories/:categoryId/suggestions', async (req) => {
    const { id, categoryId } = catParams.parse(req.params);
    const { q } = z.object({ q: z.string().max(200).optional() }).parse(req.query ?? {});
    return { success: true, data: await cats.suggestions(id, categoryId, q) };
  });

  app.put('/ebay/channels/:id/categories/:categoryId', async (req) => {
    const { id, categoryId } = catParams.parse(req.params);
    await loadEbayChannel(id);
    const body = z
      .object({
        ebayCategoryId: z.string(),
        ebayCategoryName: z.string().max(300).optional(),
        condition: z.string().max(40).optional(),
        defaultAspects: z.record(z.array(z.string().max(200)).max(30)).optional(),
        sizeAspectName: z.string().max(100).nullable().optional(),
      })
      .parse(req.body);
    return { success: true, data: await cats.setMapping(id, categoryId, body) };
  });

  app.delete('/ebay/channels/:id/categories/:categoryId', async (req) => {
    const { id, categoryId } = catParams.parse(req.params);
    return { success: true, data: { removed: await cats.removeMapping(id, categoryId) } };
  });

  app.get('/ebay/channels/:id/categories/:categoryId/aspects', async (req) => {
    const { id, categoryId } = catParams.parse(req.params);
    const { refresh } = z.object({ refresh: z.enum(['true', 'false']).optional() }).parse(req.query ?? {});
    return { success: true, data: await cats.aspects(id, categoryId, { refresh: refresh === 'true' }) };
  });

  app.get('/ebay/channels/:id/categories/:categoryId/sizes', async (req) => {
    const { id, categoryId } = catParams.parse(req.params);
    return { success: true, data: await cats.sizeReport(id, categoryId) };
  });

  app.put('/ebay/channels/:id/categories/:categoryId/sizes', async (req) => {
    const { id, categoryId } = catParams.parse(req.params);
    const { sizeMap } = z.object({ sizeMap: z.record(z.string().max(60), z.string().max(60)) }).parse(req.body);
    return { success: true, data: await cats.setSizeMap(id, categoryId, sizeMap) };
  });
}
