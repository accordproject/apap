import { loadA2AConfig, localHttpOrigin, parseHttpPort } from './config';

describe('loadA2AConfig', () => {
    test.each(['9000junk', '65536', '0', '9000.5'])('rejects invalid HTTP port %s', (PORT) => {
        expect(() => loadA2AConfig({ NODE_ENV: 'test', AUTH_ADAPTER: 'none', PORT }))
            .toThrow(/PORT.*1.*65535/);
    });

    test('uses the same decimal port in the public URL that the HTTP listener binds', () => {
        expect(loadA2AConfig({
            NODE_ENV: 'test', AUTH_ADAPTER: 'none', PORT: ' 09001 ',
        }).publicBaseUrl).toBe('http://localhost:9001');
    });

    test('uses the explicit local unauthenticated development configuration', () => {
        expect(loadA2AConfig({ NODE_ENV: 'development', AUTH_ADAPTER: 'none' })).toMatchObject({
            authAdapter: 'none',
            publicBaseUrl: 'http://localhost:9000',
            isProduction: false,
        });
    });

    test.each([undefined, 'none'])('fails closed in production when AUTH_ADAPTER is %s', (adapter) => {
        expect(() => loadA2AConfig({
            NODE_ENV: 'production',
            PUBLIC_BASE_URL: 'https://apap.example.com',
            ...(adapter && { AUTH_ADAPTER: adapter }),
        })).toThrow(/AUTH_ADAPTER must be explicitly set|allowed only/);
    });

    test('requires an explicit adapter and confines none to development or test', () => {
        expect(() => loadA2AConfig({})).toThrow(/AUTH_ADAPTER must be explicitly set/);
        expect(() => loadA2AConfig({ AUTH_ADAPTER: 'none' })).toThrow(/development or test/);
        expect(loadA2AConfig({ NODE_ENV: 'test', AUTH_ADAPTER: 'none' }).authAdapter).toBe('none');
    });

    test('requires a stable public URL in production', () => {
        expect(() => loadA2AConfig({ NODE_ENV: 'production', AUTH_ADAPTER: 'custom' }))
            .toThrow(/PUBLIC_BASE_URL is required/);
        expect(() => loadA2AConfig({
            NODE_ENV: 'production',
            AUTH_ADAPTER: 'custom',
            PUBLIC_BASE_URL: 'http://apap.example.com',
        })).toThrow(/must use HTTPS/);
    });

    test.each([
        'https://apap.example.com/apap?version=1',
        'https://apap.example.com/apap?',
    ])('rejects PUBLIC_BASE_URL query strings and empty delimiters: %s', (PUBLIC_BASE_URL) => {
        expect(() => loadA2AConfig({
            NODE_ENV: 'test',
            AUTH_ADAPTER: 'none',
            PUBLIC_BASE_URL,
        })).toThrow(/PUBLIC_BASE_URL must not contain a query string/);
    });

    test.each([
        'https://apap.example.com/apap#section',
        'https://apap.example.com/apap#',
    ])('rejects PUBLIC_BASE_URL fragments and empty delimiters: %s', (PUBLIC_BASE_URL) => {
        expect(() => loadA2AConfig({
            NODE_ENV: 'test',
            AUTH_ADAPTER: 'none',
            PUBLIC_BASE_URL,
        })).toThrow(/PUBLIC_BASE_URL must not contain a fragment/);
    });

    test.each(['ftp://apap.example.com', 'file:///tmp/apap', 'mailto:apap@example.com'])(
        'rejects an unusable A2A HTTP endpoint in PUBLIC_BASE_URL: %s',
        (PUBLIC_BASE_URL) => {
            expect(() => loadA2AConfig({ NODE_ENV: 'test', AUTH_ADAPTER: 'none', PUBLIC_BASE_URL }))
                .toThrow(/PUBLIC_BASE_URL must use HTTP or HTTPS/);
        },
    );

    test('allows an explicit HTTP base URL for local development', () => {
        expect(loadA2AConfig({
            NODE_ENV: 'development',
            AUTH_ADAPTER: 'none',
            PUBLIC_BASE_URL: 'http://localhost:9000/apap/',
        }).publicBaseUrl).toBe('http://localhost:9000/apap');
    });

    test('allows percent-encoded query and fragment delimiters in path prefixes', () => {
        expect(loadA2AConfig({
            NODE_ENV: 'test',
            AUTH_ADAPTER: 'none',
            PUBLIC_BASE_URL: 'https://apap.example.com/apap%3Ftenant%23one',
        }).publicBaseUrl).toBe('https://apap.example.com/apap%3Ftenant%23one');
    });

    test('preserves fallback HOST and PORT configuration', () => {
        expect(loadA2AConfig({
            NODE_ENV: 'test',
            AUTH_ADAPTER: 'none',
            HOST: '127.0.0.1',
            PORT: '9100',
        }).publicBaseUrl).toBe('http://127.0.0.1:9100');
    });

    test('preserves path prefixes and removes trailing slashes', () => {
        expect(loadA2AConfig({
            NODE_ENV: 'test',
            AUTH_ADAPTER: 'none',
            PUBLIC_BASE_URL: 'https://apap.example.com/apap///',
        }).publicBaseUrl).toBe('https://apap.example.com/apap');
    });

    test('defaults the in-process rate limit and accepts overrides', () => {
        expect(loadA2AConfig({ NODE_ENV: 'test', AUTH_ADAPTER: 'none' }).rateLimit)
            .toEqual({ windowMs: 60_000, max: 120 });
        expect(loadA2AConfig({
            NODE_ENV: 'test',
            AUTH_ADAPTER: 'none',
            A2A_RATE_LIMIT_WINDOW_MS: '1000',
            A2A_RATE_LIMIT_MAX: '5',
        }).rateLimit).toEqual({ windowMs: 1000, max: 5 });
    });

    test('rejects a non-positive rate limit', () => {
        for (const A2A_RATE_LIMIT_MAX of ['0', '-1', 'lots', '1.5']) {
            expect(() => loadA2AConfig({ NODE_ENV: 'test', AUTH_ADAPTER: 'none', A2A_RATE_LIMIT_MAX }))
                .toThrow(/A2A_RATE_LIMIT_MAX must be a positive integer/);
        }
    });

    test('rejects a rate limit window beyond the Node timer range', () => {
        expect(() => loadA2AConfig({
            NODE_ENV: 'test',
            AUTH_ADAPTER: 'none',
            A2A_RATE_LIMIT_WINDOW_MS: '2147483648',
        })).toThrow(/A2A_RATE_LIMIT_WINDOW_MS/);
        expect(loadA2AConfig({
            NODE_ENV: 'test',
            AUTH_ADAPTER: 'none',
            A2A_RATE_LIMIT_WINDOW_MS: '2147483647',
        }).rateLimit.windowMs).toBe(2147483647);
    });

    test('rejects a request limit outside the safe integer range', () => {
        expect(() => loadA2AConfig({
            NODE_ENV: 'test',
            AUTH_ADAPTER: 'none',
            A2A_RATE_LIMIT_MAX: '9007199254740993',
        })).toThrow(/A2A_RATE_LIMIT_MAX/);
    });

    test('parses TRUST_PROXY into an Express trust-proxy setting', () => {
        const load = (TRUST_PROXY?: string) =>
            loadA2AConfig({ NODE_ENV: 'test', AUTH_ADAPTER: 'none', ...(TRUST_PROXY !== undefined && { TRUST_PROXY }) }).trustProxy;

        expect(load()).toBe(false);
        expect(load('false')).toBe(false);
        expect(load('')).toBe(false);
        expect(load('true')).toBe(true);
        expect(load('1')).toBe(1);
        expect(load('loopback')).toBe('loopback');
        expect(load('10.0.0.0/8, 192.168.0.0/16')).toBe('10.0.0.0/8, 192.168.0.0/16');
    });

    test('validates JWT configuration eagerly', () => {
        expect(() => loadA2AConfig({ AUTH_ADAPTER: 'hs256' })).toThrow(/requires A2A_JWT_SECRET/);
        expect(() => loadA2AConfig({
            AUTH_ADAPTER: 'hs256',
            A2A_JWT_SECRET: 'short',
            A2A_JWT_ISSUER: 'issuer',
            A2A_JWT_AUDIENCE: 'audience',
        })).toThrow(/at least 32 characters/);
    });

    test.each([
        ['spaces', ' '.repeat(32)],
        ['tabs and newlines', '\t\n\r '.repeat(10)],
    ])('rejects whitespace-only A2A_JWT_SECRET (%s) in production', (_label, A2A_JWT_SECRET) => {
        expect(() => loadA2AConfig({
            NODE_ENV: 'production',
            AUTH_ADAPTER: 'hs256',
            PUBLIC_BASE_URL: 'https://apap.example.com',
            A2A_JWT_SECRET,
            A2A_JWT_ISSUER: 'issuer',
            A2A_JWT_AUDIENCE: 'audience',
        })).toThrow(/A2A_JWT_SECRET must not be blank/);
    });

    test('preserves intentional whitespace in a non-blank A2A_JWT_SECRET', () => {
        const secret = `  ${'a'.repeat(30)}  `;
        expect(loadA2AConfig({
            NODE_ENV: 'production',
            AUTH_ADAPTER: 'hs256',
            PUBLIC_BASE_URL: 'https://apap.example.com',
            A2A_JWT_SECRET: secret,
            A2A_JWT_ISSUER: 'issuer',
            A2A_JWT_AUDIENCE: 'audience',
        }).hs256?.secret).toBe(secret);
    });
});

describe('derived A2A public URL', () => {
    it.each([
        ['::1', '9100', 'http://[::1]:9100'],
        [' ::1 ', '9100', 'http://[::1]:9100'],
        ['127.0.0.1', '9100', 'http://127.0.0.1:9100'],
        [' 127.0.0.1 ', '9100', 'http://127.0.0.1:9100'],
        ['   ', '9000', 'http://localhost:9000'],
        ['', '', 'http://localhost:9000'],
        ['localhost', '   ', 'http://localhost:9000'],
        ['localhost', ' 1 ', 'http://localhost:1'],
        ['localhost', '65535', 'http://localhost:65535'],
    ])('builds a valid URL from HOST=%s and PORT=%s', (host, port, expected) => {
        const config = loadA2AConfig({
            NODE_ENV: 'development',
            AUTH_ADAPTER: 'none',
            HOST: host,
            PORT: port,
        });
        expect(config.publicBaseUrl).toBe(expected);
        expect(localHttpOrigin(host, port)).toBe(expected);
    });

    test.each(['0', '-1', '65536', '9000.5', '0x2328', '1e3', '9000abc', 'not-a-port'])(
        'rejects invalid PORT %s in loadA2AConfig even with PUBLIC_BASE_URL set',
        (PORT) => {
            expect(() => loadA2AConfig({
                NODE_ENV: 'test',
                AUTH_ADAPTER: 'none',
                PORT,
            })).toThrow(/PORT must be a decimal integer from 1 to 65535/);

            expect(() => loadA2AConfig({
                NODE_ENV: 'production',
                AUTH_ADAPTER: 'custom',
                PUBLIC_BASE_URL: 'https://apap.example.com',
                PORT,
            })).toThrow(/PORT must be a decimal integer from 1 to 65535/);
        },
    );
});

describe('parseHttpPort and localHttpOrigin', () => {
    test('falls back to 9000 when PORT is undefined, empty, or whitespace', () => {
        expect(parseHttpPort(undefined)).toBe(9000);
        expect(parseHttpPort('')).toBe(9000);
        expect(parseHttpPort('   ')).toBe(9000);
        expect(localHttpOrigin('localhost', '')).toBe('http://localhost:9000');
    });

    test('accepts valid discrete TCP ports', () => {
        expect(parseHttpPort('1')).toBe(1);
        expect(parseHttpPort(' 65535 ')).toBe(65535);
        expect(parseHttpPort(9100)).toBe(9100);
    });

    test.each([0, -1, 65536, 9000.5, Number.NaN, Number.POSITIVE_INFINITY, '0', '65536', '9000abc', 'not-a-port'])(
        'rejects invalid port value %s',
        (port) => {
            expect(() => parseHttpPort(port)).toThrow(/PORT must be a decimal integer from 1 to 65535/);
            expect(() => localHttpOrigin('localhost', port)).toThrow(/PORT must be a decimal integer from 1 to 65535/);
        },
    );
});
