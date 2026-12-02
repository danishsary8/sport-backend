CREATE TABLE "store_credit_ledger" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"delta_cents" integer NOT NULL,
	"reason" text NOT NULL,
	"order_id" uuid,
	"rma_id" uuid,
	"note" text,
	"actor_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "store_credit_reason_check" CHECK ("store_credit_ledger"."reason" in ('rma', 'admin', 'order_spend', 'order_restore')),
	CONSTRAINT "store_credit_delta_check" CHECK ("store_credit_ledger"."delta_cents" <> 0)
);
--> statement-breakpoint
ALTER TABLE "orders" DROP CONSTRAINT "orders_money_check";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "credit_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "store_credit_ledger" ADD CONSTRAINT "store_credit_ledger_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "store_credit_ledger" ADD CONSTRAINT "store_credit_ledger_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "store_credit_ledger" ADD CONSTRAINT "store_credit_ledger_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "store_credit_user_idx" ON "store_credit_ledger" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "store_credit_order_reason_idx" ON "store_credit_ledger" USING btree ("order_id","reason") WHERE "store_credit_ledger"."order_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "store_credit_rma_idx" ON "store_credit_ledger" USING btree ("rma_id") WHERE "store_credit_ledger"."rma_id" is not null;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_money_check" CHECK ("orders"."merchandise_cents" >= 0 and "orders"."discount_cents" >= 0 and "orders"."shipping_cents" >= 0 and "orders"."total_cents" >= 0 and "orders"."credit_cents" >= 0
        and "orders"."total_cents" = "orders"."merchandise_cents" - "orders"."discount_cents" + "orders"."shipping_cents" - "orders"."credit_cents");