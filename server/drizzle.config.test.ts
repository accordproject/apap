/*
 * SPDX-License-Identifier: Apache-2.0
 */

jest.mock('dotenv/config', () => ({}));

describe('Drizzle PostgreSQL configuration', () => {
    function loadCredentials(env: NodeJS.ProcessEnv) {
        const previousEnv = process.env;
        process.env = env;
        let credentials: unknown;
        try {
            jest.isolateModules(() => {
                const config: { default: { dbCredentials?: unknown } } = require('./drizzle.config');
                credentials = config.default.dbCredentials;
            });
        } finally {
            process.env = previousEnv;
        }
        return credentials;
    }

    test('uses the configured port for discrete PostgreSQL credentials', () => {
        expect(loadCredentials({
            POSTGRES_HOST: 'localhost',
            POSTGRES_PORT: '5433',
        })).toMatchObject({ host: 'localhost', port: 5433 });
    });

    test('keeps the driver default when the port is omitted', () => {
        expect(loadCredentials({ POSTGRES_HOST: 'localhost' })).toHaveProperty('port', undefined);
    });

    test('uses the connection URL in preference to discrete credentials', () => {
        const url = 'postgres://localhost:5434/apap';
        expect(loadCredentials({
            POSTGRES_URL: url,
            POSTGRES_PORT: '5433',
        })).toEqual({ url });
    });

    test.each(['0', '65536', '5432.5', '0x1538'])('rejects invalid port %s for migrations', (POSTGRES_PORT) => {
        expect(() => loadCredentials({ POSTGRES_HOST: 'localhost', POSTGRES_PORT }))
            .toThrow(/POSTGRES_PORT.*1.*65535/);
    });
});
