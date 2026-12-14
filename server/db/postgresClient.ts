import postgres from 'postgres';

const REQUIRED_ENV = [
  'POSTGRES_USER',
  'POSTGRES_PASSWORD',
  'POSTGRES_HOST',
  'POSTGRES_PORT',
  'POSTGRES_DATABASE',
];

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
    port: Number(env.POSTGRES_PORT),
    user: env.POSTGRES_USER,
    password: env.POSTGRES_PASSWORD,
    database: env.POSTGRES_DATABASE,
  });
}
