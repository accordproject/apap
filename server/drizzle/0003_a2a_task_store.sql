ALTER TYPE "public"."FeatureType" ADD VALUE IF NOT EXISTS 'AGREEMENT_LEGAL_CONTEXT' BEFORE 'AGREEMENT_SIGNING';--> statement-breakpoint
CREATE TABLE "A2ATask" (
	"tenant_key" text NOT NULL,
	"owner_key" text NOT NULL,
	"task_id" text NOT NULL,
	"context_id" text NOT NULL,
	"state" text NOT NULL,
	"status_timestamp" text NOT NULL,
	"payload" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "A2ATask_tenant_key_owner_key_task_id_pk" PRIMARY KEY("tenant_key","owner_key","task_id")
);
--> statement-breakpoint
CREATE INDEX "a2a_task_scope_order_idx" ON "A2ATask" USING btree ("tenant_key","owner_key","status_timestamp","task_id");--> statement-breakpoint
CREATE INDEX "a2a_task_retention_idx" ON "A2ATask" USING btree ("updated_at");