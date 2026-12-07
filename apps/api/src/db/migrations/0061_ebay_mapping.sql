CREATE TABLE "ebay_category_map" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"category_id" uuid NOT NULL,
	"ebay_category_id" varchar(30) NOT NULL,
	"ebay_category_name" varchar(300),
	"condition" varchar(40) DEFAULT 'NEW' NOT NULL,
	"default_aspects" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"size_map" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"size_aspect_name" varchar(100),
	"aspects" jsonb,
	"aspects_fetched_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "channel_delivery_costs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"destination" varchar(3) NOT NULL,
	"currency" varchar(3) NOT NULL,
	"kind" varchar(20) NOT NULL,
	"supplier_id" uuid,
	"max_weight_kg" numeric(10, 3),
	"cost" numeric(10, 2) NOT NULL,
	"additional_item_cost" numeric(10, 2),
	"fulfilment_policy_id" varchar(100),
	"policy_hash" varchar(64),
	"policy_pushed_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "ebay_category_map" ADD CONSTRAINT "ebay_category_map_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ebay_category_map" ADD CONSTRAINT "ebay_category_map_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_delivery_costs" ADD CONSTRAINT "channel_delivery_costs_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_delivery_costs" ADD CONSTRAINT "channel_delivery_costs_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ebay_category_map_channel_category_unq" ON "ebay_category_map" USING btree ("channel_id","category_id");--> statement-breakpoint
CREATE INDEX "channel_delivery_costs_channel_idx" ON "channel_delivery_costs" USING btree ("channel_id","destination");--> statement-breakpoint
CREATE UNIQUE INDEX "channel_delivery_costs_supplier_unq" ON "channel_delivery_costs" USING btree ("channel_id","destination","supplier_id") WHERE kind = 'supplier' AND deleted_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "channel_delivery_costs_band_unq" ON "channel_delivery_costs" USING btree ("channel_id","destination","max_weight_kg") WHERE kind = 'weight_band' AND deleted_at IS NULL;