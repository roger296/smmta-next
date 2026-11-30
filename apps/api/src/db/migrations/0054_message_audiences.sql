CREATE TABLE "message_audiences" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"name" varchar(120) NOT NULL,
	"description" text,
	"tree" jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "message_audiences_name_unq" ON "message_audiences" USING btree ("name");
--> statement-breakpoint
-- The Clothes Shop's buttons in its pink (docs/messaging/SPEC.md D2); the Filament Shop keeps the house ink.
UPDATE "message_brands" SET "theme" = "theme" || '{"button":"#E8537A"}'::jsonb
WHERE "channel_id" IN (SELECT "id" FROM "channels" WHERE "slug" = 'clothes-shop') AND NOT ("theme" ? 'button');
