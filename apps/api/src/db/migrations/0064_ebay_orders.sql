CREATE TABLE "ebay_order_errors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"channel_id" uuid,
	"ebay_order_id" varchar(60) NOT NULL,
	"reason" text NOT NULL,
	"attempts" integer DEFAULT 1 NOT NULL,
	"last_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolution" varchar(30),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "ebay_order_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"ebay_order_id" varchar(60) NOT NULL,
	"line_items" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"buyer_username" varchar(120),
	"ship_by" timestamp with time zone,
	"currency" varchar(3) NOT NULL,
	"tax_collected_by_ebay" boolean DEFAULT false NOT NULL,
	"overseas" boolean DEFAULT false NOT NULL,
	"cancel_state" varchar(30),
	"fulfilment_pushed_at" timestamp with time zone,
	"last_modified_on_ebay" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "ebay_order_errors" ADD CONSTRAINT "ebay_order_errors_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ebay_order_links" ADD CONSTRAINT "ebay_order_links_order_id_customer_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."customer_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ebay_order_links" ADD CONSTRAINT "ebay_order_links_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ebay_order_errors_order_idx" ON "ebay_order_errors" USING btree ("ebay_order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ebay_order_links_channel_order_unq" ON "ebay_order_links" USING btree ("channel_id","ebay_order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ebay_order_links_order_unq" ON "ebay_order_links" USING btree ("order_id");--> statement-breakpoint
-- One open error row per eBay order.
CREATE UNIQUE INDEX "ebay_order_errors_open_unq" ON "ebay_order_errors" ("ebay_order_id") WHERE "resolved_at" IS NULL;
