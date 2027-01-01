import 'dotenv/config';
import { defineConfig } from 'drizzle-kit';
import { parsePostgresPort } from './db/postgresClient';
export default defineConfig({
  out: './drizzle',
  schema: ['./db/schema.ts', './db/triggerReceiptSchema.ts'],
  casing: 'snake_case',
  dialect: 'postgresql',
  dbCredentials: process.env.POSTGRES_URL ? {
    url: process.env.POSTGRES_URL!,
  } : {
    host: process.env.POSTGRES_HOST,
    port: process.env.POSTGRES_PORT ? parsePostgresPort(process.env.POSTGRES_PORT) : undefined,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
    database: process.env.POSTGRES_DATABASE,
    ssl: false,
  },
});
