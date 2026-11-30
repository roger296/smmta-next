CREATE TABLE "whatsapp_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"brand_id" uuid,
	"name" varchar(120) NOT NULL,
	"content_sid" varchar(64) NOT NULL,
	"category" varchar(16) DEFAULT 'marketing' NOT NULL,
	"language" varchar(16) DEFAULT 'en_GB' NOT NULL,
	"body" text NOT NULL,
	"variables" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "email_campaigns" ADD COLUMN "template_id" uuid;--> statement-breakpoint
ALTER TABLE "email_campaigns" ADD COLUMN "template_variables" jsonb;--> statement-breakpoint
ALTER TABLE "contact_addresses" ADD COLUMN "last_inbound_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "whatsapp_templates" ADD CONSTRAINT "whatsapp_templates_brand_id_message_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."message_brands"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_templates_content_sid_unq" ON "whatsapp_templates" USING btree ("content_sid");