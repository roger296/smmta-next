CREATE TABLE "ebay_listing_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"listing_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"sku" varchar(60) NOT NULL,
	"offer_id" varchar(40),
	"last_pushed_qty" integer,
	"last_pushed_price" numeric(10, 2),
	"currency" varchar(3) NOT NULL,
	"last_pushed_at" timestamp with time zone,
	"state" varchar(12) DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "ebay_listings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"kind" varchar(10) NOT NULL,
	"product_id" uuid,
	"group_id" uuid,
	"split_key" varchar(100) DEFAULT '' NOT NULL,
	"inventory_item_group_key" varchar(100),
	"ebay_listing_id" varchar(40),
	"status" varchar(20) DEFAULT 'not_eligible' NOT NULL,
	"desired_state" varchar(10) DEFAULT 'listed' NOT NULL,
	"ebay_category_id" varchar(30),
	"delivery_cost_id" uuid,
	"content_hash" varchar(64),
	"published_hash" varchar(64),
	"not_ready_reasons" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"revisions_today" integer DEFAULT 0 NOT NULL,
	"revisions_day" date,
	"last_error" text,
	"error_count" integer DEFAULT 0 NOT NULL,
	"out_of_stock_since" timestamp with time zone,
	"end_reason" varchar(60),
	"ended_at" timestamp with time zone,
	"last_evaluated_at" timestamp with time zone,
	"last_published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "channel_listing_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"name" varchar(120) NOT NULL,
	"source" varchar(20) NOT NULL,
	"min_free_stock" integer DEFAULT 0 NOT NULL,
	"max_price" numeric(10, 2),
	"min_price" numeric(10, 2),
	"max_snapshot_age_hours" numeric(8, 2),
	"store_channel_id" uuid,
	"supplier_id" uuid,
	"category_id" uuid,
	"brand" varchar(120),
	"is_active" boolean DEFAULT true NOT NULL,
	"seed_key" varchar(40),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "channel_listing_scopes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"level" varchar(20) NOT NULL,
	"ref_id" varchar(200) DEFAULT '' NOT NULL,
	"action" varchar(10) NOT NULL,
	"note" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "product_group_channels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"group_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"listing_mode" varchar(10) DEFAULT 'auto' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "product_listing_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"product_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"listing_mode" varchar(10),
	"quantity_cap" integer,
	"stock_buffer" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "ebay_listing_items" ADD CONSTRAINT "ebay_listing_items_listing_id_ebay_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."ebay_listings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ebay_listing_items" ADD CONSTRAINT "ebay_listing_items_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ebay_listing_items" ADD CONSTRAINT "ebay_listing_items_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ebay_listings" ADD CONSTRAINT "ebay_listings_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ebay_listings" ADD CONSTRAINT "ebay_listings_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ebay_listings" ADD CONSTRAINT "ebay_listings_group_id_product_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."product_groups"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_listing_rules" ADD CONSTRAINT "channel_listing_rules_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_listing_rules" ADD CONSTRAINT "channel_listing_rules_store_channel_id_channels_id_fk" FOREIGN KEY ("store_channel_id") REFERENCES "public"."channels"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_listing_rules" ADD CONSTRAINT "channel_listing_rules_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_listing_scopes" ADD CONSTRAINT "channel_listing_scopes_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_group_channels" ADD CONSTRAINT "product_group_channels_group_id_product_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."product_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_group_channels" ADD CONSTRAINT "product_group_channels_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_listing_settings" ADD CONSTRAINT "product_listing_settings_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_listing_settings" ADD CONSTRAINT "product_listing_settings_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ebay_listing_items_channel_sku_unq" ON "ebay_listing_items" USING btree ("channel_id","sku") WHERE state <> 'removed';--> statement-breakpoint
CREATE UNIQUE INDEX "ebay_listing_items_channel_product_unq" ON "ebay_listing_items" USING btree ("channel_id","product_id") WHERE state <> 'removed';--> statement-breakpoint
CREATE INDEX "ebay_listing_items_listing_idx" ON "ebay_listing_items" USING btree ("listing_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ebay_listings_single_unq" ON "ebay_listings" USING btree ("channel_id","product_id") WHERE kind = 'single' AND deleted_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "ebay_listings_group_unq" ON "ebay_listings" USING btree ("channel_id","group_id","split_key") WHERE kind = 'group' AND deleted_at IS NULL;--> statement-breakpoint
CREATE INDEX "ebay_listings_status_idx" ON "ebay_listings" USING btree ("channel_id","status");--> statement-breakpoint
CREATE INDEX "channel_listing_rules_channel_idx" ON "channel_listing_rules" USING btree ("channel_id");--> statement-breakpoint
CREATE UNIQUE INDEX "channel_listing_rules_seed_unq" ON "channel_listing_rules" USING btree ("channel_id","seed_key");--> statement-breakpoint
CREATE INDEX "channel_listing_scopes_channel_idx" ON "channel_listing_scopes" USING btree ("channel_id");--> statement-breakpoint
CREATE UNIQUE INDEX "product_group_channels_group_channel_unq" ON "product_group_channels" USING btree ("group_id","channel_id");--> statement-breakpoint
CREATE UNIQUE INDEX "product_listing_settings_product_channel_unq" ON "product_listing_settings" USING btree ("product_id","channel_id");