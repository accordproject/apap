CREATE TABLE "TriggerExecutionReceipt" (
	"agreement_id" integer NOT NULL,
	"owner_key" text NOT NULL,
	"operation_key" varchar(128) NOT NULL,
	"request_fingerprint" varchar(64) NOT NULL,
	"format_version" integer NOT NULL,
	"result" jsonb NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "TriggerExecutionReceipt_agreement_id_owner_key_operation_key_pk" PRIMARY KEY("agreement_id","owner_key","operation_key")
);
--> statement-breakpoint
ALTER TABLE "TriggerExecutionReceipt" ADD CONSTRAINT "TriggerExecutionReceipt_agreement_id_Agreement_id_fk" FOREIGN KEY ("agreement_id") REFERENCES "public"."Agreement"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "trigger_execution_receipt_expiry_idx" ON "TriggerExecutionReceipt" USING btree ("expires_at");