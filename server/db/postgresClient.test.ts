import { createPostgresClient } from './postgresClient';

describe('PostgreSQL connection configuration', () => {
  it.each(['0', '65536', '5432.5', '0x1538', 'not-a-port'])(
    'rejects invalid discrete port %s before handing it to the driver',
    (POSTGRES_PORT) => {
      expect(() => createPostgresClient({
        POSTGRES_HOST: 'localhost', POSTGRES_PORT, POSTGRES_USER: 'user',
        POSTGRES_PASSWORD: 'password', POSTGRES_DATABASE: 'apap',
      })).toThrow(/POSTGRES_PORT.*1.*65535/);
    },
  );

  it('passes separate credentials literally to the driver', () => {
    const client = createPostgresClient({
      POSTGRES_HOST: 'localhost',
      POSTGRES_PORT: '5544',
      POSTGRES_USER: 'user:name',
      POSTGRES_PASSWORD: 'p@ss#?/word%',
      POSTGRES_DATABASE: 'contracts archive',
    });

    expect(client.options).toMatchObject({
      host: ['localhost'],
      port: [5544],
      user: 'user:name',
      pass: 'p@ss#?/word%',
      database: 'contracts archive',
    });
  });

  it('prefers POSTGRES_URL over the separate settings', () => {
    const client = createPostgresClient({
      POSTGRES_URL: 'postgres://app:password@localhost:5545/url_database',
      POSTGRES_DATABASE: 'other_database',
    });

    expect(client.options).toMatchObject({ database: 'url_database', port: [5545] });
  });

  it('reports missing variable names without echoing credentials', () => {
    expect(() => createPostgresClient({ POSTGRES_PASSWORD: 'configured' }))
      .toThrow(/missing required environment variable\(s\): POSTGRES_USER, POSTGRES_HOST/);
  });
});
