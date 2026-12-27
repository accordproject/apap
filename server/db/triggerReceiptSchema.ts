import { index, integer, json, pgTable, text, timestamp, uniqueIndex, varchar } from 'drizzle-orm/pg-core';
import { Agreement } from './schema';

// RI storage. This table is intentionally outside the generated protocol schema.
export const TriggerExecutionReceipt = pgTable('TriggerExecutionReceipt', {
    agreementId: integer().notNull().references(() => Agreement.id, { onDelete: 'cascade' }),
    ownerKey: text().notNull(),
    operationKey: varchar({ length: 128 }).notNull(),
    requestFingerprint: varchar({ length: 64 }).notNull(),
    formatVersion: integer().notNull(),
    // Match Agreement.state so JSON string escapes survive storage and replay.
    result: json().$type<Record<string, unknown>>().notNull(),
    recordedAt: timestamp({ withTimezone: true }).notNull(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
}, (table) => [
    // A unique index enforces the same non-null key without PostgreSQL 18 push churn.
    uniqueIndex('trigger_execution_receipt_key_idx').on(table.agreementId, table.ownerKey, table.operationKey),
    index('trigger_execution_receipt_expiry_idx').on(table.expiresAt),
]);
