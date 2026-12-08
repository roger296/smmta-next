CREATE INDEX "products_updated_at_idx" ON "products" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "stock_items_product_status_idx" ON "stock_items" USING btree ("product_id","status");--> statement-breakpoint
CREATE INDEX "stock_items_updated_at_idx" ON "stock_items" USING btree ("updated_at");