import { createPostgresClient } from './postgresClient';

describe('PostgreSQL connection configuration', () => {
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
