import 'source-map-support/register';
import { globalErrorHandler } from './middleware/errorHandler';
import Express from 'express';
import morgan from 'morgan';
import path from 'path';
import dotenv from 'dotenv';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import OAuthServer from 'express-oauth-server';
import * as schema from './db/schema';

// Load environment variables from .env file
dotenv.config({ path: path.join(__dirname, '..', '.env') });

// load HTTP route handlers
import templatesRouter from './handlers/templates';
import agreementsRouter from './handlers/agreements';
import sharedModelsRouter from './handlers/sharedmodels';
import capabilitiesRouter from './handlers/capabilities';
import mcpRouter, { startSessionCleanup } from './handlers/mcp';
import authRouter from './handlers/auth';
import lcpRouter from './handlers/lcp';
import { createA2AComponents } from './handlers/a2a';
import { loadA2AConfig } from './config';
import { createLegacyPolicyContext } from './services/policy';
import { createAuthAdapter } from './auth/registry';

const app = Express();
app.use(morgan('combined'));

// Database middleware
const requiredPostgresEnvVars = [
  'POSTGRES_USER',
  'POSTGRES_PASSWORD',
  'POSTGRES_HOST',
  'POSTGRES_PORT',
  'POSTGRES_DATABASE',
];

let dbUrl: string;

if (process.env.POSTGRES_URL) {
  dbUrl = process.env.POSTGRES_URL;
} else {
  const missingVars = requiredPostgresEnvVars.filter((name) => !process.env[name]);
  if (missingVars.length > 0) {
    throw new Error(
      `PostgreSQL configuration error: missing required environment variable(s): ${missingVars.join(
        ', ',
      )}. Either set POSTGRES_URL, or provide all of: ${requiredPostgresEnvVars.join(', ')}.`,
    );
  }
  dbUrl = `postgres://${process.env.POSTGRES_USER}:${process.env.POSTGRES_PASSWORD}` +
    `@${process.env.POSTGRES_HOST}:${process.env.POSTGRES_PORT}/${process.env.POSTGRES_DATABASE}`;
}

// create one shared postgres-js client
const queryClient = postgres(dbUrl);
const db = drizzle({
  client: queryClient,
  casing: 'snake_case',
  schema,
});

// A2A owns its 1MB JSON limit and is mounted before the application's
// default JSON parser. The executor receives this same shared database
// handle and calls services directly; it never loops back over HTTP.
const a2aConfig = loadA2AConfig();
// Express must know how many proxies front this server before anything reads
// req.ip: the A2A rate limiter keys on it, so behind an unconfigured ingress
// every caller would share the proxy's address and one bucket. Defaults to
// false, i.e. direct connections, which is the pre-existing behaviour.
app.set('trust proxy', a2aConfig.trustProxy);
// One adapter instance is shared by every protocol entry point. PR 2 reuses
// this instance when it enables the REST and MCP authentication guards.
const authAdapter = createAuthAdapter(a2aConfig);
const a2a = createA2AComponents(db, a2aConfig, authAdapter);
// The SDK handler is itself a router and constrains this mount to GET /.
app.use('/.well-known/agent-card.json', a2a.agentCardHandler);
app.use('/a2a', a2a.router);

app.use(Express.json());

app.use((req, res, next) => {
  res.locals.db = db;
  // PR 2 replaces this compatibility principal with the shared AuthAdapter
  // result, while service call sites continue receiving the same context.
  res.locals.policyContext = createLegacyPolicyContext(db);
  next();
});

app.get('/health', (_req, res) => res.json({ status: 'ok' }));

app.use('/templates', templatesRouter);
app.use('/agreements', agreementsRouter);
app.use('/sharedmodels', sharedModelsRouter);
app.use('/capabilities', capabilitiesRouter);
app.use('/', mcpRouter);
app.use('/', authRouter);
app.use('/', lcpRouter);

// Start MCP session cleanup
startSessionCleanup();

// Global error handler — registered AFTER all routes
app.use(globalErrorHandler);

const HOST = process.env.HOST || 'localhost';
const PORT = parseInt(process.env.PORT || '9000', 10);
const server = app.listen(PORT, HOST, () => {
  console.info(`API listening at http://${HOST}:${PORT}`);
});


const shutdown = async () => {
  console.info('Shutting down server...');
  server.close(() => console.info('HTTP server closed.'));
  try {
    await queryClient.end({ timeout: 5 }); // postgres-js expects seconds
    console.info('Postgres client closed.');
  } catch (err) {
    console.error('Error closing Postgres client', err);
  }
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
