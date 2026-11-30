CREATE TYPE "public"."address_deliverability" AS ENUM('ok', 'soft_bounce', 'hard_bounce', 'complained', 'invalid', 'blocked');--> statement-breakpoint
CREATE TYPE "public"."message_channel" AS ENUM('email', 'sms', 'whatsapp');--> statement-breakpoint
CREATE TYPE "public"."message_consent_status" AS ENUM('none', 'transactional_only', 'all', 'never');--> statement-breakpoint
CREATE TABLE "contact_addresses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"channel" "message_channel" NOT NULL,
	"address" varchar(320) NOT NULL,
	"is_primary" boolean DEFAULT true NOT NULL,
	"deliverability" "address_deliverability" DEFAULT 'ok' NOT NULL,
	"source" varchar(64) NOT NULL,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "contact_brand_optouts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"brand_id" uuid NOT NULL,
	"channel" "message_channel" NOT NULL,
	"source" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "contact_brands" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"brand_id" uuid NOT NULL,
	"via" varchar(32) NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"is_customer" boolean DEFAULT false NOT NULL,
	"order_count" integer DEFAULT 0 NOT NULL,
	"first_order_at" timestamp with time zone,
	"last_order_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "contact_channel_consent" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"channel" "message_channel" NOT NULL,
	"status" "message_consent_status" DEFAULT 'none' NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" varchar(64) NOT NULL,
	"evidence" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "contact_consent_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"channel" "message_channel" NOT NULL,
	"from_status" "message_consent_status",
	"to_status" "message_consent_status" NOT NULL,
	"source" text NOT NULL,
	"actor" text NOT NULL,
	"reason" text,
	"ip" varchar(64),
	"user_agent" text,
	"evidence" jsonb,
	"txid" bigint DEFAULT txid_current() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "contact_lists" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"name" varchar(60) NOT NULL,
	"default_brand_id" uuid,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "message_brands" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"display_name" varchar(120) NOT NULL,
	"from_name" varchar(120) NOT NULL,
	"from_email" varchar(320) NOT NULL,
	"reply_to" varchar(320) NOT NULL,
	"base_url" text NOT NULL,
	"logo_url" text,
	"theme" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"footer_note" text,
	"digest_enabled" boolean DEFAULT false NOT NULL,
	"digest_kind" varchar(32) DEFAULT 'categories' NOT NULL,
	"sms_sender" varchar(64),
	"whatsapp_sender" varchar(64),
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "customer_orders" ADD COLUMN "sales_channel_id" uuid;--> statement-breakpoint
ALTER TABLE "stock_reservations" ADD COLUMN "sales_channel_id" uuid;--> statement-breakpoint
ALTER TABLE "newsletter_subscribers" ADD COLUMN "sales_channel_id" uuid;--> statement-breakpoint
ALTER TABLE "stock_notifications" ADD COLUMN "sales_channel_id" uuid;--> statement-breakpoint
ALTER TABLE "email_campaigns" ADD COLUMN "brand_id" uuid;--> statement-breakpoint
ALTER TABLE "email_campaigns" ADD COLUMN "channel" "message_channel" DEFAULT 'email' NOT NULL;--> statement-breakpoint
ALTER TABLE "email_carts" ADD COLUMN "sales_channel_id" uuid;--> statement-breakpoint
ALTER TABLE "email_events" ADD COLUMN "channel" "message_channel" DEFAULT 'email' NOT NULL;--> statement-breakpoint
ALTER TABLE "email_sends" ADD COLUMN "provider_message_id" varchar(200);--> statement-breakpoint
ALTER TABLE "email_sends" ADD COLUMN "channel" "message_channel" DEFAULT 'email' NOT NULL;--> statement-breakpoint
ALTER TABLE "email_sends" ADD COLUMN "brand_id" uuid;--> statement-breakpoint
ALTER TABLE "email_sends" ADD COLUMN "address" varchar(320);--> statement-breakpoint
ALTER TABLE "contact_addresses" ADD CONSTRAINT "contact_addresses_contact_id_email_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."email_contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_brand_optouts" ADD CONSTRAINT "contact_brand_optouts_contact_id_email_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."email_contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_brand_optouts" ADD CONSTRAINT "contact_brand_optouts_brand_id_message_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."message_brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_brands" ADD CONSTRAINT "contact_brands_contact_id_email_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."email_contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_brands" ADD CONSTRAINT "contact_brands_brand_id_message_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."message_brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_channel_consent" ADD CONSTRAINT "contact_channel_consent_contact_id_email_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."email_contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_consent_events" ADD CONSTRAINT "contact_consent_events_contact_id_email_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."email_contacts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_lists" ADD CONSTRAINT "contact_lists_default_brand_id_message_brands_id_fk" FOREIGN KEY ("default_brand_id") REFERENCES "public"."message_brands"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_brands" ADD CONSTRAINT "message_brands_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "contact_addresses_channel_address_unq" ON "contact_addresses" USING btree ("channel","address");--> statement-breakpoint
CREATE INDEX "contact_addresses_contact_idx" ON "contact_addresses" USING btree ("contact_id","channel");--> statement-breakpoint
CREATE UNIQUE INDEX "contact_brand_optouts_unq" ON "contact_brand_optouts" USING btree ("contact_id","brand_id","channel");--> statement-breakpoint
CREATE UNIQUE INDEX "contact_brands_pair_unq" ON "contact_brands" USING btree ("contact_id","brand_id");--> statement-breakpoint
CREATE INDEX "contact_brands_brand_idx" ON "contact_brands" USING btree ("brand_id","is_customer");--> statement-breakpoint
CREATE UNIQUE INDEX "contact_channel_consent_pair_unq" ON "contact_channel_consent" USING btree ("contact_id","channel");--> statement-breakpoint
CREATE INDEX "contact_consent_events_contact_idx" ON "contact_consent_events" USING btree ("contact_id","channel","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "contact_lists_name_unq" ON "contact_lists" USING btree ("name");--> statement-breakpoint
CREATE UNIQUE INDEX "message_brands_channel_unq" ON "message_brands" USING btree ("channel_id");--> statement-breakpoint
ALTER TABLE "customer_orders" ADD CONSTRAINT "customer_orders_sales_channel_id_channels_id_fk" FOREIGN KEY ("sales_channel_id") REFERENCES "public"."channels"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_reservations" ADD CONSTRAINT "stock_reservations_sales_channel_id_channels_id_fk" FOREIGN KEY ("sales_channel_id") REFERENCES "public"."channels"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "newsletter_subscribers" ADD CONSTRAINT "newsletter_subscribers_sales_channel_id_channels_id_fk" FOREIGN KEY ("sales_channel_id") REFERENCES "public"."channels"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_notifications" ADD CONSTRAINT "stock_notifications_sales_channel_id_channels_id_fk" FOREIGN KEY ("sales_channel_id") REFERENCES "public"."channels"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_carts" ADD CONSTRAINT "email_carts_sales_channel_id_channels_id_fk" FOREIGN KEY ("sales_channel_id") REFERENCES "public"."channels"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- SMS / WhatsApp consent evidence is append-only, like email_consent_events
-- (an erasure sets email.purge = 'on' for its own transaction).
CREATE FUNCTION contact_consent_events_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('email.purge', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'contact_consent_events is append-only (consent evidence); % is not permitted', TG_OP;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER contact_consent_events_no_update BEFORE UPDATE ON contact_consent_events FOR EACH ROW EXECUTE FUNCTION contact_consent_events_append_only();--> statement-breakpoint
CREATE TRIGGER contact_consent_events_no_delete BEFORE DELETE ON contact_consent_events FOR EACH ROW EXECUTE FUNCTION contact_consent_events_append_only();--> statement-breakpoint
-- A channel's consent row only takes a status through a consent event for the
-- same contact, channel and status, written earlier in the same transaction.
CREATE FUNCTION contact_channel_consent_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT EXISTS (
      SELECT 1 FROM contact_consent_events e
      WHERE e.contact_id = NEW.contact_id
        AND e.channel = NEW.channel
        AND e.to_status = NEW.status
        AND e.txid = txid_current()
    ) THEN
      RAISE EXCEPTION 'contact_channel_consent.status may only change through a consent event (contact %, %)', NEW.contact_id, NEW.channel;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER contact_channel_consent_guard BEFORE INSERT OR UPDATE ON contact_channel_consent FOR EACH ROW EXECUTE FUNCTION contact_channel_consent_guard();--> statement-breakpoint
-- The two shops that exist today (D2). Brands follow their sales channel row;
-- a deployment without these channels gets none and adds shops in the admin.
INSERT INTO message_brands (company_id, channel_id, display_name, from_name, from_email, reply_to, base_url, theme, digest_enabled, digest_kind)
SELECT COALESCE((SELECT company_id FROM email_contacts LIMIT 1), (SELECT company_id FROM customers LIMIT 1), '11111111-1111-4111-8111-111111111111'),
       c.id,
       v.display_name, v.display_name, 'sales@cleverdeals.net', 'sales@cleverdeals.net', v.base_url, v.theme::jsonb, v.digest_enabled, v.digest_kind
FROM channels c
JOIN (VALUES
  ('filament-store', 'CleverDeals Filament Shop', 'https://filament.cleverdeals.net', '{"accent":"#3B5266","ink":"#15161A","paper":"#ECECE8"}', true, 'materials'),
  ('clothes-shop', 'CleverDeals Clothes Shop', 'https://clothes.shop.cleverdeals.net', '{"accent":"#E8537A","ink":"#1F1B2E","paper":"#FFFCF6"}', false, 'categories')
) AS v(slug, display_name, base_url, theme, digest_enabled, digest_kind) ON v.slug = c.slug
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- Every campaign so far was the Filament Shop's.
UPDATE email_campaigns SET brand_id = (SELECT b.id FROM message_brands b JOIN channels c ON c.id = b.channel_id WHERE c.slug = 'filament-store')
WHERE brand_id IS NULL;--> statement-breakpoint
-- Register the lists contacts already carry.
INSERT INTO contact_lists (company_id, name)
SELECT DISTINCT company_id, l FROM email_contacts, unnest(lists) l
ON CONFLICT (name) DO NOTHING;--> statement-breakpoint
-- Each contact's email address, as an address row.
INSERT INTO contact_addresses (company_id, contact_id, channel, address, source, deliverability)
SELECT company_id, id, 'email', email, 'email_contact',
       CASE deliverability::text WHEN 'hard_bounce' THEN 'hard_bounce' WHEN 'complained' THEN 'complained' WHEN 'invalid' THEN 'invalid' WHEN 'soft_bounce' THEN 'soft_bounce' ELSE 'ok' END::address_deliverability
FROM email_contacts
ON CONFLICT (channel, address) DO NOTHING;
