import { z } from 'zod';

/**
 * Boolean env var parser.
 *
 * NOT zod's coercing boolean — that calls JavaScript's Boolean(), for which
 * every non-empty string is truthy, so `SENDGRID_SANDBOX=false` silently stayed
 * ON and `LUCA_ENABLED=false` silently stayed enabled. Env vars arrive as
 * strings, so the only useful reading is the textual one.
 */
const envBool = (defaultValue: boolean) =>
  z
    .union([z.boolean(), z.string()])
    .default(defaultValue)
    .transform((v) => {
      if (typeof v === 'boolean') return v;
      const s = v.trim().toLowerCase();
      if (['false', '0', 'no', 'off', ''].includes(s)) return false;
      if (['true', '1', 'yes', 'on'].includes(s)) return true;
      return defaultValue;
    });

/** A channel's send mode. Empty counts as unset: compose passes an unset
 *  variable through as "", which must mean "off", not a failed boot. */
const sendModeSchema = z.preprocess((v) => (v === '' ? undefined : v), z.enum(['sandbox', 'allowlist', 'live']).optional());


/** A strict boolean for the eBay switches: the same spellings as envBool, but
 *  an unrecognised value fails the boot instead of quietly meaning the
 *  default, so a typo can never leave a switch in an unexpected state. */
const strictEnvBool = (defaultValue: boolean) =>
  z
    .union([z.boolean(), z.string()])
    .default(defaultValue)
    .transform((v, ctx) => {
      if (typeof v === 'boolean') return v;
      const s = v.trim().toLowerCase();
      if (s === '') return defaultValue;
      if (['false', '0', 'no', 'off'].includes(s)) return false;
      if (['true', '1', 'yes', 'on'].includes(s)) return true;
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `expected true or false, got "${v}"` });
      return z.NEVER;
    });

/** Empty counts as unset (compose passes unset variables through as ""). */
const emptyAsUnset = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), schema);

const envSchema = z.object({
  // Server
  // Default API port. The storefront (Prompt 7) takes :3000, so the API
  // moves to :8080. Override via PORT env if you're running outside the
  // monorepo conventions.
  PORT: z.coerce.number().default(8080),
  HOST: z.string().default('0.0.0.0'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

  // Database
  DATABASE_URL: z.string().default('postgresql://smmta:smmta@localhost:5432/smmta_next'),

  // Auth
  JWT_SECRET: z.string().default('dev-secret-change-in-production'),

  // Singleton tenant id. smmta-next is single-tenant per deployment;
  // every row's `company_id` is set to this value. Defaults to the
  // Filament Store production UUID so existing deployments keep working
  // without any env change.
  COMPANY_ID: z.string().default('11111111-1111-4111-8111-111111111111'),

  // Luca GL API
  // Luca is an OPTIONAL external GL. It is off by default: a deployment
  // without it must still be able to move stock, and GL posting failures
  // roll back the business transaction that triggered them (see
  // luca-gl.service.post). Set true only when a Luca instance is reachable.
  LUCA_ENABLED: envBool(false),
  LUCA_API_BASE_URL: z.string().default('http://localhost:4000'),
  LUCA_API_TIMEOUT_MS: z.coerce.number().default(10000),

  // Smooth Parcel shipping labels. OFF by default, like Luca: with it off, a
  // paid order records a DISABLED label and nothing is bought. The label API
  // authenticates with the account's API access key, sent as the raw
  // Authorization header — the web login token is refused there. The key is set
  // when the account is created (scripts/register-smooth-parcel-account.ts);
  // the email address and password are that account's login, used to register
  // it and by the connection check. LIVE by default: a label costs nothing
  // unless the parcel is actually sent (BETA is https://api-beta.smoothparcel.com).
  SMOOTH_PARCEL_ENABLED: envBool(false),
  SMOOTH_PARCEL_API_BASE_URL: z.string().default('https://api.smoothparcel.com'),
  SMOOTH_PARCEL_API_KEY: z.string().default(''),
  SMOOTH_PARCEL_USERNAME: z.string().default(''),
  SMOOTH_PARCEL_PASSWORD: z.string().default(''),
  SMOOTH_PARCEL_TIMEOUT_MS: z.coerce.number().default(15000),
  SMOOTH_PARCEL_SENDER_NAME: z.string().default(''),
  // Smooth Parcel requires a phone and email on every shipment and accepts a
  // placeholder when the customer gave none.
  SMOOTH_PARCEL_DEFAULT_PHONE: z.string().default(''),
  SMOOTH_PARCEL_FALLBACK_EMAIL: z.string().default(''),
  // Per spool, used when a product has no weight recorded. Smooth Parcel
  // re-weighs every parcel, so this only needs to be a fair estimate.
  SMOOTH_PARCEL_DEFAULT_WEIGHT_KG: z.coerce.number().default(1.3),
  // Buy the label as soon as an order is fully allocated, whatever route it
  // came in by. OFF by default: a storefront order gets its label on payment
  // and needs nothing more. ON suits a business whose orders arrive by file or
  // API feed and are never "paid" here, so that allocating in the admin is the
  // last thing an operator does before the label prints. Read by the worker.
  SHIPPING_LABEL_ON_ALLOCATION: envBool(false),
  // Label PDFs. PRIVATE — they carry customer names and addresses, so this must
  // never be a directory the static /uploads route serves.
  LABELS_DIR: z.string().default('./labels'),

  // Redis (for BullMQ)
  REDIS_URL: z.string().default('redis://localhost:6379'),

  // Worker / pg-boss. The queue lives in the same Postgres as everything
  // else (SPEC §4.2) in its own schema, so a single pg_dump captures orders,
  // stock, AND pending jobs.
  PGBOSS_SCHEMA: z.string().default('pgboss'),

  // Payments (Mollie, §16). TEST key only during the build. Empty → the
  // in-memory fake is used (dev/test), so the app boots without a key.
  MOLLIE_API_KEY: z.string().default(''),
  APP_BASE_URL: z.string().default('http://localhost:3000'),
  /** The Claude connector's public origin, e.g. https://admin.cleverdeals.net:
   *  the OAuth issuer and the MCP resource are built from it
   *  (docs/MCP-CONNECTOR.md). Empty: APP_BASE_URL. */
  CONNECTOR_PUBLIC_URL: z.string().default(''),

  // LLM (OpenRouter, §4.5). Empty key → the scripted fake is used (dev/test).
  OPENROUTER_API_KEY: z.string().default(''),
  OPENROUTER_MODEL: z.string().default('anthropic/claude-3.5-haiku'),
  /** Comma-separated, tried in order after OPENROUTER_MODEL. Was
   *  google/gemini-flash-1.5 until that was decommissioned and every
   *  chat turn started failing with 'No endpoints found'. */
  OPENROUTER_FALLBACK_MODELS: z.string().default('meta-llama/llama-3.1-8b-instruct'),
  /** Per-day spend ceiling in integer micro-USD (1_000_000 = $1.00). */
  OPENROUTER_DAILY_CAP_MICROUSD: z.coerce.number().int().default(2_000_000),
  /**
   * Stage-1 classifier model. Runs on EVERY user turn, so it wants to be
   * the cheapest thing that can reliably emit a small JSON object —
   * deliberately separate from OPENROUTER_MODEL, which answers the turn
   * and is worth paying more for.
   */
  OPENROUTER_CLASSIFIER_MODEL: z.string().default('anthropic/claude-3.5-haiku'),
  /**
   * Master switch for the stage-1 classifier. Off → every turn goes
   * straight to the sales specialist exactly as it did before the
   * classifier existed, so this can be flipped without a rollback if
   * classification starts misbehaving in production.
   */
  CHAT_CLASSIFIER_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),

  // Email (SendGrid, §4.6). Empty key or SENDGRID_SANDBOX → the fake is used.
  SENDGRID_API_KEY: z.string().default(''),
  SENDGRID_WEBHOOK_KEY: z.string().default('dev-webhook-key'),
  // SendGrid Signed Event Webhook: base64 public verification key (SPKI DER),
  // shown when you enable signing in the Event Webhook settings. Empty means
  // signature checks fail closed (the webhook rejects everything).
  SENDGRID_WEBHOOK_VERIFICATION_KEY: z.string().default(''),
  SENDGRID_FROM_TRANSACTIONAL: z.string().default('sales@cleverdeals.net'),
  SENDGRID_FROM_MARKETING: z.string().default('sales@cleverdeals.net'),
  SENDGRID_SANDBOX: envBool(true),
  /** Signs one-click unsubscribe URLs. */
  UNSUBSCRIBE_SECRET: z.string().default('dev-unsubscribe-secret'),
  /** Marketing frequency cap: max N messages per user per rolling M days. */
  MARKETING_FREQ_CAP_COUNT: z.coerce.number().int().default(3),
  MARKETING_FREQ_CAP_DAYS: z.coerce.number().int().default(7),
  /** Marketing agent: max drafts composed per nightly run. */
  MARKETING_MAX_SENDS_PER_NIGHT: z.coerce.number().int().default(200),

  // Observability (Sentry, §6). Off unless a DSN + flag are set.
  SENTRY_DSN: z.string().default(''),
  SENTRY_ENABLED: envBool(false),
  /** Worker health-check HTTP port (0 disables the server). */
  WORKER_HEALTH_PORT: z.coerce.number().int().default(0),

  // Drop-ship suppliers (worker). Both OFF by default. Polling keeps supplier
  // stock and cost prices current. Order placing sends paid orders' drop-ship
  // lines to the supplier: those are real orders, so it stays off until a test
  // order has been checked end to end.
  SUPPLIER_POLL_ENABLED: envBool(false),
  SUPPLIER_ORDER_PLACING_ENABLED: envBool(false),
  /** Who is emailed when a supplier order fails and needs a person. */
  SUPPLIER_ORDER_ALERT_EMAIL: z.string().default('roger@etailsupport.com'),
  /** The contact email given to suppliers on each order (Uneek asks for one).
   *  Ours, not the customer's: orders go in plain cover under our name. */
  SUPPLIER_ORDER_CONTACT_EMAIL: z.string().default('sales@cleverdeals.net'),

  // Google Merchant Centre product feeds. OFF by default. When on, the worker
  // writes one file per shop into GOOGLE_FEED_DIR each night and Google
  // fetches them over HTTPS, so the directory must be one the API serves
  // (i.e. under UPLOADS_DIR, which is served at /uploads).
  GOOGLE_FEED_ENABLED: envBool(false),
  /** `channel-slug=https://origin` pairs, comma separated, e.g.
   *  `filament-store=https://filament.cleverdeals.net,clothes-shop=https://clothes.cleverdeals.net`.
   *  Empty means no feed is built even when enabled. */
  GOOGLE_FEED_SHOPS: z.string().default(''),
  GOOGLE_FEED_DIR: z.string().default('/app/uploads/feeds'),
  /** Delivery shown in the feed for warehouse items, and for suppliers with
   *  no delivery charge of their own. Matches the storefront's standard rate. */
  GOOGLE_FEED_DEFAULT_SHIPPING_GBP: z.string().default('7.00'),
  // A supplier's delivery-method code lives on its supplier record
  // (`delivery_method_code`, admin Drop-ship tab), not here.

  // Email system (docs/email/SPEC.md). Every store email goes through one gate
  // (modules/email). EMAIL_SEND_MODE decides what the sender does:
  //   sandbox   — SendGrid validates the message and delivers nothing;
  //   allowlist — real sends; marketing and service mail only to
  //               EMAIL_TEST_ALLOWLIST, while mail a customer asked for
  //               (back in stock) or needs for an order goes to everyone;
  //   live      — real sends to everyone the gate allows. Set by a person only.
  // Left unset, the sender refuses to run at all, so nothing goes out until
  // someone has chosen a mode.
  EMAIL_SEND_MODE: sendModeSchema,
  /** Comma-separated addresses that `allowlist` mode and test sends may reach. */
  EMAIL_TEST_ALLOWLIST: z.string().default(''),
  // SMS and WhatsApp (docs/messaging/SPEC.md section 7): each channel has its
  // own switch with the same values as EMAIL_SEND_MODE. Unset = that channel
  // sends nothing. Only a person sets `live`.
  SMS_SEND_MODE: sendModeSchema,
  SMS_TEST_ALLOWLIST: z.string().default(''),
  WHATSAPP_SEND_MODE: sendModeSchema,
  WHATSAPP_TEST_ALLOWLIST: z.string().default(''),
  /** Twilio (docs/messaging/SPEC.md section 8). Secrets live here, never in the DB. */
  TWILIO_ACCOUNT_SID: z.string().default(''),
  TWILIO_AUTH_TOKEN: z.string().default(''),
  /** The public address Twilio calls (/api/webhooks/twilio), exactly as set in
   *  Twilio: it is part of the signature. Empty: built from the request. */
  TWILIO_WEBHOOK_URL: z.string().default(''),
  TWILIO_API_BASE_URL: z.string().default('https://api.twilio.com'),
  EMAIL_FROM_ADDRESS: z.string().default('sales@cleverdeals.net'),
  EMAIL_FROM_NAME: z.string().default('CleverDeals'),
  EMAIL_REPLY_TO: z.string().default('sales@cleverdeals.net'),
  /** Mailbox named in the mailto: half of List-Unsubscribe. */
  EMAIL_UNSUBSCRIBE_MAILTO: z.string().default('unsubscribe@cleverdeals.net'),
  /** Signs add-to-cart deep links. 32+ random bytes. Empty falls back to
   *  UNSUBSCRIBE_SECRET so a deployment without it still works. */
  EMAIL_TOKEN_SECRET: z.string().default(''),
  /** The SendGrid Signed Event Webhook key under the name the email runbook
   *  uses. SENDGRID_WEBHOOK_VERIFICATION_KEY wins when both are set. */
  SENDGRID_WEBHOOK_PUBLIC_KEY: z.string().default(''),
  /** SendGrid allows one Event Webhook per account on smaller plans. When the
   *  account is shared (Bloodhound), point SendGrid at this API and set this
   *  to the other system's webhook URL: every signature-checked batch is
   *  passed on unchanged, signature headers included. Empty = no forwarding. */
  SENDGRID_WEBHOOK_FORWARD_URL: z.string().default(''),
  /** Bouncer address verification. Empty = verification is skipped. */
  BOUNCER_API_KEY: z.string().default(''),
  BOUNCER_API_BASE_URL: z.string().default('https://api.usebouncer.com/v1.1'),
  /** Public origin of the shop the emails link to; the unsubscribe and
   *  preferences pages are served on it (the storefront proxies /email/*). */
  STOREFRONT_BASE_URL: z.string().default('https://filament.cleverdeals.net'),
  ADMIN_BASE_URL: z.string().default('https://admin.cleverdeals.net'),
  /** Where copies of imported contact lists are kept as consent evidence.
   *  PRIVATE (personal data): a mounted volume nothing serves publicly. */
  EMAIL_EVIDENCE_DIR: z.string().default('./var/email-evidence'),
  /** Who is emailed when marketing pauses itself. Empty = SUPPLIER_ORDER_ALERT_EMAIL. */
  EMAIL_ALERT_EMAIL: z.string().default(''),

  // Storefront — used when the API needs to call the storefront's
  // internal email-rendering route (e.g. back-in-stock notifications
  // triggered by a GRN). Empty string disables the call (the queue
  // stays pending and a subsequent trigger retries when the env is set).
  STORE_BASE_URL: z.string().default(''),
  STORE_INTERNAL_API_KEY: z.string().default(''),
  /** The Clothes Shop's internal origin. Shipped emails go to whichever
   *  storefront knows the order: STORE_BASE_URL first, then this. It checks
   *  the same STORE_INTERNAL_API_KEY. Empty skips it. */
  CLOTHES_STORE_INTERNAL_URL: z.string().default(''),

  // eBay integration (docs/ebay/SPEC.md). Everything ships OFF. Only a person
  // sets EBAY_ENV=production or EBAY_LISTING_MODE=live.
  /** Which eBay the client talks to. */
  EBAY_ENV: emptyAsUnset(z.enum(['sandbox', 'production']).default('sandbox')),
  /** Unset: the listing jobs refuse to run. dry-run: everything except the
   *  call, which is logged. live: real listings. */
  EBAY_LISTING_MODE: emptyAsUnset(z.enum(['dry-run', 'live']).optional()),
  EBAY_STOCK_PUSH_ENABLED: strictEnvBool(false),
  EBAY_ORDER_IMPORT_ENABLED: strictEnvBool(false),
  EBAY_FULFILMENT_PUSH_ENABLED: strictEnvBool(false),
  EBAY_CANCEL_AUTO_APPROVE: strictEnvBool(false),
  /** The keyset's App ID, Cert ID and redirect URL name (RuName). Empty
   *  client ID: the in-memory fake is used and nothing reaches eBay. */
  EBAY_CLIENT_ID: z.string().default(''),
  EBAY_CLIENT_SECRET: z.string().default(''),
  EBAY_RU_NAME: z.string().default(''),
  /** Only for scripts/ebay/sandbox-smoke.ts: a sandbox seller's refresh token. */
  EBAY_SANDBOX_REFRESH_TOKEN: z.string().default(''),
  /** The token typed into eBay's notification settings; part of the challenge reply. */
  EBAY_VERIFICATION_TOKEN: z.string().default(''),
  /** Public address of POST /api/webhooks/ebay, exactly as registered with eBay. */
  EBAY_WEBHOOK_PUBLIC_URL: z.string().default(''),
  /** Who is told when the integration needs a person. Empty = SUPPLIER_ORDER_ALERT_EMAIL. */
  EBAY_ALERT_EMAIL: z.string().default(''),
  /** How long an eBay buyer's record is kept after an account-deletion notice,
   *  counted from their newest order (tax records). Six years by default. */
  EBAY_DELETION_RETENTION_DAYS: z.coerce.number().int().positive().default(2190),
});


export type Env = z.infer<typeof envSchema>;

/** Every environment key the app reads. Used by the config-coverage test to
 *  prove `.env.example` documents every variable. */
export const ENV_KEYS: readonly string[] = Object.keys(envSchema.shape);

let _env: Env | undefined;

export function getEnv(): Env {
  if (!_env) {
    _env = envSchema.parse(process.env);
  }
  return _env;
}

/** Test hook: clear the cached env so the next getEnv() re-reads process.env. */
export function resetEnvForTests(): void {
  _env = undefined;
}
