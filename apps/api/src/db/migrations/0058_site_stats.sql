CREATE TABLE "web_daily_stats" (
	"day" date NOT NULL,
	"channel_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"visitors" integer DEFAULT 0 NOT NULL,
	"page_views" integer DEFAULT 0 NOT NULL,
	"product_views" integer DEFAULT 0 NOT NULL,
	"add_to_carts" integer DEFAULT 0 NOT NULL,
	"purchases" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "web_daily_stats_day_channel_id_product_id_pk" PRIMARY KEY("day","channel_id","product_id")
);
--> statement-breakpoint
CREATE TABLE "web_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"channel_id" uuid,
	"kind" varchar(24) NOT NULL,
	"visitor" varchar(32) NOT NULL,
	"path" varchar(512) NOT NULL,
	"product_id" uuid,
	"group_id" uuid,
	"order_id" uuid,
	"device" varchar(8) NOT NULL,
	"source" varchar(12) NOT NULL,
	"referrer_host" varchar(255),
	"utm_source" varchar(120),
	"utm_medium" varchar(120),
	"utm_campaign" varchar(120),
	"email_send_id" uuid,
	"email_campaign_id" uuid
);
--> statement-breakpoint
CREATE TABLE "web_salts" (
	"day" date PRIMARY KEY NOT NULL,
	"salt" varchar(64) NOT NULL
);
--> statement-breakpoint
CREATE INDEX "web_events_channel_time_idx" ON "web_events" USING btree ("channel_id","occurred_at");--> statement-breakpoint
CREATE INDEX "web_events_time_idx" ON "web_events" USING btree ("occurred_at");--> statement-breakpoint
CREATE INDEX "web_events_visitor_idx" ON "web_events" USING btree ("visitor","occurred_at");--> statement-breakpoint
CREATE INDEX "web_events_product_idx" ON "web_events" USING btree ("product_id","occurred_at");--> statement-breakpoint
CREATE INDEX "web_events_campaign_idx" ON "web_events" USING btree ("email_campaign_id");