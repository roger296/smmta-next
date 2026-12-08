CREATE TABLE "channel_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" varchar(30) NOT NULL,
	"environment" varchar(20) NOT NULL,
	"external_user_id" varchar(200),
	"display_name" varchar(200),
	"refresh_token_enc" text,
	"access_token_enc" text,
	"access_token_expires_at" timestamp with time zone,
	"scopes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"refresh_expires_at" timestamp with time zone,
	"status" varchar(20) DEFAULT 'disconnected' NOT NULL,
	"last_error" text,
	"connected_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "ebay_alerts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"channel_id" uuid,
	"kind" varchar(60) NOT NULL,
	"cause_key" varchar(300) NOT NULL,
	"severity" varchar(10) DEFAULT 'warning' NOT NULL,
	"message" text NOT NULL,
	"entity_type" varchar(50),
	"entity_id" varchar(200),
	"details" jsonb,
	"count" integer DEFAULT 1 NOT NULL,
	"last_raised_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "ebay_oauth_states" (
	"nonce" varchar(64) PRIMARY KEY NOT NULL,
	"channel_id" uuid,
	"environment" varchar(20) NOT NULL,
	"requested_by" varchar(200),
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ebay_sync_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"channel_id" uuid,
	"account_id" uuid,
	"api" varchar(30) NOT NULL,
	"entity_type" varchar(50) NOT NULL,
	"entity_id" varchar(200) NOT NULL,
	"operation" varchar(80) NOT NULL,
	"idempotency_key" varchar(300) NOT NULL,
	"status" varchar(20) DEFAULT 'in_progress' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"http_status" integer,
	"error" text,
	"request_excerpt" jsonb,
	"response_excerpt" jsonb,
	"result" jsonb,
	"claimed_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "account_id" uuid;--> statement-breakpoint
ALTER TABLE "ebay_alerts" ADD CONSTRAINT "ebay_alerts_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ebay_oauth_states" ADD CONSTRAINT "ebay_oauth_states_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ebay_sync_log" ADD CONSTRAINT "ebay_sync_log_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ebay_sync_log" ADD CONSTRAINT "ebay_sync_log_account_id_channel_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."channel_accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "channel_accounts_provider_env_user_unq" ON "channel_accounts" USING btree ("provider","environment","external_user_id");--> statement-breakpoint
CREATE INDEX "ebay_alerts_cause_idx" ON "ebay_alerts" USING btree ("cause_key");--> statement-breakpoint
CREATE INDEX "ebay_alerts_open_idx" ON "ebay_alerts" USING btree ("resolved_at","sent_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ebay_sync_log_key_unq" ON "ebay_sync_log" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "ebay_sync_log_entity_idx" ON "ebay_sync_log" USING btree ("entity_type","entity_id");--> statement-breakpoint
CREATE INDEX "ebay_sync_log_created_idx" ON "ebay_sync_log" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_account_id_channel_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."channel_accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- One open alert per cause (a resolved cause may be raised again).
CREATE UNIQUE INDEX "ebay_alerts_open_cause_unq" ON "ebay_alerts" ("cause_key") WHERE "resolved_at" IS NULL;
