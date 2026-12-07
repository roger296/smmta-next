import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import jwt from '@fastify/jwt';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { getEnv } from './config/env.js';
import { initSentry } from './shared/observability/sentry.js';
import { errorHandler } from './shared/middleware/error-handler.js';
import { productRoutes } from './modules/products/product.routes.js';
import { productGroupRoutes } from './modules/products/product-group.routes.js';
import { stockItemRoutes } from './modules/products/stock-item.routes.js';
import { referenceRoutes } from './modules/products/reference.routes.js';
import { supplierRoutes } from './modules/purchasing/supplier.routes.js';
import { purchasingRoutes } from './modules/purchasing/purchasing.routes.js';
import { customerRoutes } from './modules/customers/customer.routes.js';
import { orderRoutes } from './modules/orders/order.routes.js';
import { integrationRoutes } from './modules/orders/integration.routes.js';
import { orderFeedRoutes } from './modules/orders/order-feed.routes.js';
import { apiKeyAdminRoutes } from './modules/admin/api-keys.routes.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { channelRoutes } from './modules/channels/channel.routes.js';
import { dropshipSupplierRoutes } from './modules/suppliers/supplier-dropship.routes.js';
import { supplierOrdersRoutes } from './modules/suppliers/supplier-orders.routes.js';
import {
  storefrontReadRoutes,
  storefrontWriteRoutes,
} from './modules/storefront/storefront.routes.js';
import { notifyMeRoutes } from './modules/storefront/notify-me.routes.js';
import { analyticsCollectRoutes } from './modules/analytics/collect.routes.js';
import { analyticsAdminRoutes } from './modules/analytics/analytics-admin.routes.js';
import { emailPublicRoutes } from './modules/email/public/public.routes.js';
import { emailCartLinkRoutes } from './modules/email/public/cart-link.routes.js';
import { emailMcpRoutes } from './modules/email/mcp/server.js';
import { connectorOAuthRoutes } from './modules/mcp/oauth.routes.js';
import { recordRoute } from './modules/mcp/catalogue.js';
import { emailAdminRoutes } from './modules/email/admin/email-admin.routes.js';
import { messagingAdminRoutes } from './modules/messaging/messaging-admin.routes.js';
import { twilioWebhookRoutes } from './modules/messaging/twilio.routes.js';
import { storefrontEmailRoutes } from './modules/email/public/storefront-email.routes.js';
import { registerStorefrontRequestId } from './modules/storefront/log.js';
import { identityRoutes } from './modules/identity/identity.routes.js';
import { inboundRoutes } from './modules/inbound/inbound.routes.js';
import { poolsRoutes } from './modules/inbound/pools.routes.js';
import { interestRoutes } from './modules/interest/interest.routes.js';
import { comingSoonRoutes } from './modules/interest/coming-soon.routes.js';
import { prospectiveRoutes } from './modules/interest/prospective.routes.js';
import {
  preorderStorefrontRoutes,
  preorderAdminRoutes,
  mollieWebhookRoutes,
} from './modules/payments/payment.routes.js';
import { chatRoutes } from './modules/agent/chat.routes.js';
import { chatbotAdminRoutes } from './modules/agent/chatbot-admin.routes.js';
import { sendgridWebhookRoutes, unsubscribeRoutes } from './modules/messaging/messaging.routes.js';
import {
  productImageUploadRoutes,
  uploadsDir,
  MAX_UPLOAD_BYTES,
} from './modules/products/image-upload.routes.js';
import { outboxRoutes } from './modules/messaging/outbox.routes.js';
import { approvalRoutes } from './modules/approval/approval.routes.js';
import { subscriptionRoutes, subscriptionAdminRoutes } from './modules/subscriptions/subscription.routes.js';
import { healthRoutes } from './modules/health/health.routes.js';
import { digestRoutes } from './modules/digest/digest.routes.js';
import { ebayPublicRoutes, ebayRoutes } from './modules/ebay/ebay.routes.js';
import { ebayWebhookRoutes } from './modules/ebay/webhook.routes.js';
import { ebayMappingRoutes } from './modules/ebay/mapping.routes.js';
import { ebayListingRoutes } from './modules/ebay/listing.routes.js';
import { ebayOrderRoutes } from './modules/ebay/ebay-orders.routes.js';
import { ebayOpsRoutes } from './modules/ebay/ops.routes.js';

import { installApiExtensions } from './shared/extensions/load.js';

export async function buildApp() {
  const env = getEnv();
  initSentry('api');

  const app = Fastify({
    logger: {
      level: env.NODE_ENV === 'production' ? 'info' : 'debug',
      transport: env.NODE_ENV !== 'production'
        ? { target: 'pino-pretty', options: { colorize: true } }
        : undefined,
    },
  });

  // Plugins
  // @fastify/cors 11 allows only GET, HEAD and POST unless told otherwise, which
  // blocks every PUT, PATCH and DELETE from an admin app served on another origin
  // (local development; production serves both from one origin).
  await app.register(cors, { origin: true, methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] });

  // Product image uploads. The limit is enforced per-file at the route too;
  // this is the transport-level backstop so an oversized body is rejected
  // before it is buffered.
  await app.register(multipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } });

  // Serve uploaded images. Public: these are product photographs shown to
  // customers, and the storefront fetches them without a token. `decorateReply`
  // is off because @fastify/swagger-ui also registers @fastify/static, and two
  // registrations both decorating `reply.sendFile` would collide.
  // @fastify/static refuses to register against a missing root, and on a fresh
  // volume the directory does not exist until the first upload.
  await mkdir(resolve(uploadsDir()), { recursive: true });
  await app.register(fastifyStatic, {
    root: resolve(uploadsDir()),
    prefix: '/uploads/',
    decorateReply: false,
    // Filenames are content-addressed UUIDs, so a given URL never changes.
    cacheControl: true,
    maxAge: '365d',
    immutable: true,
  });
  await app.register(jwt, { secret: env.JWT_SECRET });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'SMMTA-Next API',
        description: 'Stock Control & Order Handling — integrated with Luca General Ledger',
        version: '0.1.0',
      },
      servers: [{ url: `http://localhost:${env.PORT}` }],
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  // Global error handler
  app.setErrorHandler(errorHandler);

  // Health check
  app.get('/health', async () => ({
    status: 'ok',
    timestamp: new Date().toISOString(),
    version: '0.1.0',
  }));

  // Every /api/v1 route, for the admin MCP connector's catalogue
  // (modules/mcp/catalogue.ts). Must be added before any route.
  app.addHook('onRoute', (r) => recordRoute(r.method, r.url));

  // Phase 2: Products & Stock
  await app.register(productRoutes, { prefix: '/api/v1' });
  await app.register(productImageUploadRoutes, { prefix: '/api/v1' });
  await app.register(productGroupRoutes, { prefix: '/api/v1' });
  await app.register(stockItemRoutes, { prefix: '/api/v1' });
  await app.register(referenceRoutes, { prefix: '/api/v1' });

  // Phase 3: Purchasing & Suppliers
  await app.register(supplierRoutes, { prefix: '/api/v1' });
  await app.register(purchasingRoutes, { prefix: '/api/v1' });

  // Phase 4: Customers & Orders
  await app.register(customerRoutes, { prefix: '/api/v1' });
  await app.register(orderRoutes, { prefix: '/api/v1' });

  // Phase 5: Integrations, Bulk Ops, Year-End
  await app.register(integrationRoutes, { prefix: '/api/v1' });
  // The order feed: orders posted by an external system with an API key.
  await app.register(orderFeedRoutes, { prefix: '/api/v1' });

  // Admin: service API key management (Prompt 2 of buldmeawebstore.md).
  await app.register(apiKeyAdminRoutes, { prefix: '/api/v1' });

  // Auth: email/password login. Issues the same JWT shape every other
  // route already consumes; only the issuance path is new.
  await app.register(authRoutes, { prefix: '/api/v1' });

  // Channels: per-product channel availability + per-channel pricing.
  await app.register(channelRoutes, { prefix: '/api/v1' });

  // Drop-ship suppliers: list/edit, test connection, poll-now, per-product mapping.
  await app.register(dropshipSupplierRoutes, { prefix: '/api/v1' });

  // Drop-ship: supplier-orders dashboard (admin: retry / cancel / mark-shipped).
  await app.register(supplierOrdersRoutes, { prefix: '/api/v1' });

  // Per-request requestId hook for storefront routes — binds an
  // X-Request-Id off the inbound headers (or mints one) and mirrors
  // it back on the response so the storefront can correlate logs +
  // Sentry events end to end. Registered before the storefront
  // routes so the hook runs ahead of every handler.
  await registerStorefrontRequestId(app);

  // Storefront: public read surface, gated by apiKeyAuth(['storefront:read']) (Prompt 4).
  await app.register(storefrontReadRoutes, { prefix: '/api/v1' });

  // Storefront: write surface (reservations, order commit, status, cancel),
  // gated by apiKeyAuth(['storefront:write']) (Prompt 5).
  await app.register(storefrontWriteRoutes, { prefix: '/api/v1' });

  // Storefront: notify-me when back in stock.
  await app.register(notifyMeRoutes, { prefix: '/api/v1' });
  await app.register(analyticsCollectRoutes, { prefix: '/api/v1' });

  // Storefront: customer identity (guest capture, provider resolution) + consent
  // (Prompt 3). Gated by the storefront api-key.
  await app.register(identityRoutes, { prefix: '/api/v1' });

  // Inbound shipments & presale stock pools (Prompt 4). Admin/operator surface.
  await app.register(inboundRoutes, { prefix: '/api/v1' });

  // Storefront-facing stock + pre-order pools for a SKU (PDP). Api-key gated.
  await app.register(poolsRoutes, { prefix: '/api/v1' });

  // Interest flags / demand-signal registry (Prompt 7). Storefront api-key gated.
  await app.register(interestRoutes, { prefix: '/api/v1' });
  await app.register(comingSoonRoutes, { prefix: '/api/v1' });
  await app.register(prospectiveRoutes, { prefix: '/api/v1' });

  // Pre-order payments (Prompt 6): storefront place/cancel, admin mark-paid,
  // and the thin Mollie webhook.
  await app.register(preorderStorefrontRoutes, { prefix: '/api/v1' });
  await app.register(preorderAdminRoutes, { prefix: '/api/v1' });
  await app.register(mollieWebhookRoutes, { prefix: '/api/v1' });

  // Sales agent chat (Prompt 8): SSE, storefront api-key gated.
  await app.register(chatRoutes, { prefix: '/api/v1' });
  await app.register(chatbotAdminRoutes, { prefix: '/api/v1' });

  // Email pipeline (Prompt 9): SendGrid event webhook + one-click unsubscribe.
  await app.register(outboxRoutes, { prefix: '/api/v1' });
  await app.register(sendgridWebhookRoutes, { prefix: '/api/v1' });
  // The email runbook's address for the same webhook (one handler, one check).
  await app.register(sendgridWebhookRoutes, { prefix: '/api' });
  // Twilio: SMS delivery reports and STOP / START replies (signature-checked).
  await app.register(twilioWebhookRoutes, { prefix: '/api/v1' });
  await app.register(twilioWebhookRoutes, { prefix: '/api' });
  await app.register(unsubscribeRoutes, { prefix: '/api/v1' });
  // Email system: public unsubscribe / preferences pages (no login; the token
  // is the key). At /email/* for the storefront's proxy, and /api/email/* so
  // they also work through the admin host.
  await app.register(emailPublicRoutes);
  await app.register(emailPublicRoutes, { prefix: '/api' });
  // Signed add-to-cart links in emails, resolved for the storefront.
  await app.register(emailCartLinkRoutes, { prefix: '/api/v1' });
  // The admin's MCP server (email tools): POST /api/mcp, key scope email:mcp.
  await app.register(emailMcpRoutes, { prefix: '/api' });
  // Sign-in for the Claude connector (OAuth for claude.ai): /.well-known/* and /oauth/*.
  await app.register(connectorOAuthRoutes);
  // Admin Messaging section (JWT).
  await app.register(emailAdminRoutes, { prefix: '/api/v1' });
  // Messaging: shops, lists, audiences, contact channels (JWT).
  await app.register(messagingAdminRoutes, { prefix: '/api/v1' });
  await app.register(analyticsAdminRoutes, { prefix: '/api/v1' });
  // Storefront → email system: checkout consent, newsletter signup, baskets.
  await app.register(storefrontEmailRoutes, { prefix: '/api/v1' });

  // Approval queue (Prompt 10): owner's inbox — approve/edit/reject, groups,
  // graduation, escalations. JWT-gated.
  await app.register(approvalRoutes, { prefix: '/api/v1' });

  // Subscriptions (Prompt 13): signup/pause/resume, apply credit. Storefront-gated.
  await app.register(subscriptionRoutes, { prefix: '/api/v1' });
  await app.register(subscriptionAdminRoutes, { prefix: '/api/v1' });

  // Health (Prompt 15): /healthz for nginx / monitoring / systemd.
  await app.register(healthRoutes);

  // Admin digest (Prompt 15): the operator cockpit on demand. JWT-gated.
  await app.register(digestRoutes, { prefix: '/api/v1' });

  // eBay integration (docs/ebay/SPEC.md): admin routes (JWT), and the public
  // consent callback eBay sends the browser to, outside /api/v1.
  await app.register(ebayRoutes, { prefix: '/api/v1' });
  await app.register(ebayMappingRoutes, { prefix: '/api/v1' });
  await app.register(ebayListingRoutes, { prefix: '/api/v1' });
  await app.register(ebayOrderRoutes, { prefix: '/api/v1' });
  await app.register(ebayOpsRoutes, { prefix: '/api/v1' });
  await app.register(ebayPublicRoutes, { prefix: '/api' });
  // eBay notifications (signature-checked, no sign-in), at both webhook prefixes.
  await app.register(ebayWebhookRoutes, { prefix: '/api' });
  await app.register(ebayWebhookRoutes, { prefix: '/api/v1' });

  // A deployment's own additions (apps/api/src/extensions). None upstream.
  await installApiExtensions(app);

  return app;
}
