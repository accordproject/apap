import 'dotenv/config';
import { drizzle } from 'drizzle-orm/postgres-js';
import { createPostgresClient } from '../db/postgresClient';
import * as schema from '../db/schema';
import { pruneTriggerReceipts } from '../services/triggerReceipts';

async function main() {
    const client = createPostgresClient(process.env);
    try {
        const db = drizzle({ client, schema, casing: 'snake_case' });
        const removed = await pruneTriggerReceipts(db);
        console.info(`Deleted ${removed} expired trigger execution receipt(s).`);
    } finally {
        await client.end();
    }
}

main().catch(() => {
    // Driver errors can contain database connection details.
    console.error('Could not prune trigger execution receipts. Check database configuration and migrations.');
    process.exitCode = 1;
});
