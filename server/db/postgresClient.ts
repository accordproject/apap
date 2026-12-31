import postgres from 'postgres';

const REQUIRED_ENV = [
  'POSTGRES_USER',
  'POSTGRES_PASSWORD',
  'POSTGRES_HOST',
  'POSTGRES_PORT',
  'POSTGRES_DATABASE',
];

/** Parse a discrete PostgreSQL port consistently for the server and migrations. */
export function parsePostgresPort(value: string): number {
  const decimal = value.trim();
  const port = Number(decimal);
  if (!/^\d+$/.test(decimal) || port < 1 || port > 65535) {
    throw new Error('PostgreSQL configuration error: POSTGRES_PORT must be a decimal integer from 1 to 65535.');
  }
  return port;
}

export function createPostgresClient(env: NodeJS.ProcessEnv) {
  if (env.POSTGRES_URL) {
    return postgres(env.POSTGRES_URL);
  }

  const missing = REQUIRED_ENV.filter(name => !env[name]);
  if (missing.length > 0) {
    throw new Error(
      `PostgreSQL configuration error: missing required environment variable(s): ${missing.join(
        ', ',
      )}. Either set POSTGRES_URL, or provide all of: ${REQUIRED_ENV.join(', ')}.`,
    );
  }

  return postgres({
    host: env.POSTGRES_HOST,
    port: parsePostgresPort(env.POSTGRES_PORT!),
    user: env.POSTGRES_USER,
    password: env.POSTGRES_PASSWORD,
    database: env.POSTGRES_DATABASE,
  });
}
