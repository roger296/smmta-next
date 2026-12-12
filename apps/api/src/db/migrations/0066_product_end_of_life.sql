ALTER TABLE "product_groups" ADD COLUMN "retired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "end_of_life" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "end_of_life_reason" varchar(40);--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "end_of_life_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "retired_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "products_end_of_life_idx" ON "products" USING btree ("end_of_life") WHERE "products"."end_of_life" OR "products"."retired_at" IS NOT NULL;