import { index, integer, jsonb, pgTable, primaryKey, text, timestamp, varchar } from 'drizzle-orm/pg-core';
import { Agreement } from './schema';

// RI storage. This table is intentionally outside the generated protocol schema.
export const TriggerExecutionReceipt = pgTable('TriggerExecutionReceipt', {
    agreementId: integer().notNull().references(() => Agreement.id, { onDelete: 'cascade' }),
    ownerKey: text().notNull(),
    operationKey: varchar({ length: 128 }).notNull(),
    requestFingerprint: varchar({ length: 64 }).notNull(),
    formatVersion: integer().notNull(),
    result: jsonb().$type<Record<string, unknown>>().notNull(),
    recordedAt: timestamp({ withTimezone: true }).notNull(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
}, (table) => [
    primaryKey({ columns: [table.agreementId, table.ownerKey, table.operationKey] }),
    index('trigger_execution_receipt_expiry_idx').on(table.expiresAt),
]);
