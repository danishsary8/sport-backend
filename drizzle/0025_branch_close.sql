CREATE TABLE "branch_closes" (
	"branch_id" text NOT NULL,
	"day" date NOT NULL,
	"closure" jsonb NOT NULL,
	CONSTRAINT "branch_closes_branch_id_day_pk" PRIMARY KEY("branch_id","day")
);
--> statement-breakpoint
ALTER TABLE "branch_closes" ADD CONSTRAINT "branch_closes_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "counter_sales_day" ON "counter_sales" USING btree ("branch_id","created_at");