CREATE TABLE "ebay_notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"notification_id" varchar(120) NOT NULL,
	"topic" varchar(80) NOT NULL,
	"payload" jsonb NOT NULL,
	"event_date" timestamp with time zone,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	"status" varchar(20) DEFAULT 'received' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "marketplace_usernames" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "ebay_notifications_notification_id_unq" ON "ebay_notifications" USING btree ("notification_id");--> statement-breakpoint
CREATE INDEX "ebay_notifications_topic_status_idx" ON "ebay_notifications" USING btree ("topic","status");