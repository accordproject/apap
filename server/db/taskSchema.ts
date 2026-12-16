/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {
    index,
    jsonb,
    pgTable,
    primaryKey,
    text,
    timestamp,
} from 'drizzle-orm/pg-core';

/**
 * Internal A2A persistence, deliberately separate from the generated
 * Concerto protocol resource schema.
 */
export const A2ATask = pgTable('A2ATask', {
    tenantKey: text().notNull(),
    ownerKey: text().notNull(),
    taskId: text().notNull(),
    contextId: text().notNull(),
    state: text().notNull(),
    statusTimestamp: text().notNull(),
    payload: jsonb().notNull(),
    updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
}, table => [
    primaryKey({
        columns: [table.tenantKey, table.ownerKey, table.taskId],
    }),
    index('a2a_task_scope_order_idx').on(
        table.tenantKey,
        table.ownerKey,
        table.statusTimestamp,
        table.taskId,
    ),
    index('a2a_task_retention_idx').on(table.updatedAt),
]);
