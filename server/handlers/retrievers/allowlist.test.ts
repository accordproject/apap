import {
    assertAllowedUrl,
    buildValidatedUrl,
    ExternalModelBudget,
    HTTP_FILE_LOADER_TIMEOUT_MS,
    installHttpFileLoaderGuard,
    MAX_EXTERNAL_MODEL_BYTES,
    MAX_EXTERNAL_MODEL_FILES,
    MAX_EXTERNAL_MODEL_TOTAL_BYTES,
    runWithExternalModelBudget,
} from './allowlist';
import { DefaultFileLoader, FileDownloader, GitHubFileLoader, HTTPFileLoader } from '@accordproject/concerto-util';
import { ExternalModelLimitError } from '../../services/errors';
import { jest } from '@jest/globals';

describe('assertAllowedUrl SSRF guard', () => {
    it('accepts valid https URLs from models.accordproject.org', () => {
        const result = assertAllowedUrl('https://models.accordproject.org/patron/model.cto');
        expect(result).toEqual({
            host: 'models.accordproject.org',
            pathname: '/patron/model.cto',
            search: ''
        });
    });

    it('accepts valid https URLs from templates.accordproject.org', () => {
        const result = assertAllowedUrl('https://templates.accordproject.org/latedeliveryandpenalty@0.1.0.cta');
        expect(result).toEqual({
            host: 'templates.accordproject.org',
            pathname: '/latedeliveryandpenalty@0.1.0.cta',
            search: ''
        });
    });

    it('accepts valid https URLs from raw.githubusercontent.com under accordproject org', () => {
        const result = assertAllowedUrl('https://raw.githubusercontent.com/accordproject/cicero-template-library/main/archives/latedeliveryandpenalty.cta');
        expect(result).toEqual({
            host: 'raw.githubusercontent.com',
            pathname: '/accordproject/cicero-template-library/main/archives/latedeliveryandpenalty.cta',
            search: ''
        });
    });

    it('preserves query search parameters on valid URLs', () => {
        const result = assertAllowedUrl('https://models.accordproject.org/patron/model.cto?version=1.0');
        expect(result.search).toBe('?version=1.0');
    });

    it('accepts uppercase and mixed-case https scheme spellings (RFC 3986 §3.1)', () => {
        const result = assertAllowedUrl('HTTPS://models.accordproject.org/patron/model.cto');
        expect(result).toEqual({
            host: 'models.accordproject.org',
            pathname: '/patron/model.cto',
            search: ''
        });
        expect(() => assertAllowedUrl('HtTpS://templates.accordproject.org/test.cta')).not.toThrow();
    });

    it('canonicalizes an uppercase https input to a lowercase outbound URL', () => {
        const { host, url } = buildValidatedUrl('HTTPS://models.accordproject.org/patron/model.cto');
        expect(host).toBe('models.accordproject.org');
        expect(url).toBe('https://models.accordproject.org/patron/model.cto');
    });

    it('rejects non-https schemes regardless of case', () => {
        expect(() => assertAllowedUrl('HTTP://templates.accordproject.org/test.cta'))
            .toThrow('Invalid URI scheme. Only https is allowed.');
        expect(() => assertAllowedUrl('FiLe:///etc/passwd'))
            .toThrow('Invalid URI scheme. Only https is allowed.');
    });

    it('still rejects uppercase https URLs by host, not by scheme', () => {
        expect(() => assertAllowedUrl('HTTPS://evil.com/malicious.cta'))
            .toThrow('SSRF Prevention: Domain not in allowlist.');
        expect(() => assertAllowedUrl('HTTPS://169.254.169.254/latest/meta-data/'))
            .toThrow('SSRF Prevention: Domain not in allowlist.');
    });

    it('rejects plaintext http scheme', () => {
        expect(() => assertAllowedUrl('http://templates.accordproject.org/test.cta'))
            .toThrow('Invalid URI scheme. Only https is allowed.');
    });

    it('rejects file://, ftp://, or other non-https schemes', () => {
        expect(() => assertAllowedUrl('file:///etc/passwd'))
            .toThrow('Invalid URI scheme. Only https is allowed.');
        expect(() => assertAllowedUrl('ftp://templates.accordproject.org/test.cta'))
            .toThrow('Invalid URI scheme. Only https is allowed.');
    });

    it('rejects malformed URLs', () => {
        expect(() => assertAllowedUrl('https://'))
            .toThrow('Malformed URL provided.');
    });

    it('rejects URLs containing user credentials, including encoded userinfo variants', () => {
        expect(() => assertAllowedUrl('https://admin:secret@templates.accordproject.org/test.cta'))
            .toThrow('SSRF Prevention: User credentials in URL are not allowed.');
        expect(() => assertAllowedUrl('https://templates.accordproject.org%00@evil.com/test.cta'))
            .toThrow('SSRF Prevention: User credentials in URL are not allowed.');
    });

    it('rejects URLs using custom non-443 ports', () => {
        expect(() => assertAllowedUrl('https://templates.accordproject.org:8443/test.cta'))
            .toThrow('SSRF Prevention: Custom ports are not allowed.');
        expect(() => assertAllowedUrl('https://templates.accordproject.org:80/test.cta'))
            .toThrow('SSRF Prevention: Custom ports are not allowed.');
    });

    it('allows default port 443 explicitly or implicitly', () => {
        expect(() => assertAllowedUrl('https://templates.accordproject.org:443/test.cta'))
            .not.toThrow();
        expect(() => assertAllowedUrl('https://templates.accordproject.org/test.cta'))
            .not.toThrow();
    });

    it('rejects arbitrary external domains not in allowlist', () => {
        expect(() => assertAllowedUrl('https://evil.com/malicious.cta'))
            .toThrow('SSRF Prevention: Domain not in allowlist.');
        expect(() => assertAllowedUrl('https://169.254.169.254/latest/meta-data/'))
            .toThrow('SSRF Prevention: Domain not in allowlist.');
        expect(() => assertAllowedUrl('https://localhost:443/test.cta'))
            .toThrow('SSRF Prevention: Domain not in allowlist.');
    });

    it('rejects raw.githubusercontent.com URLs outside the accordproject organization', () => {
        expect(() => assertAllowedUrl('https://raw.githubusercontent.com/malicious-user/repo/main/exploit.cta'))
            .toThrow('SSRF Prevention: Only official accordproject GitHub repositories are allowed.');
    });

    it('rejects literal and percent-encoded path traversal segments across allowlisted hosts', () => {
        expect(() => assertAllowedUrl('https://raw.githubusercontent.com/accordproject/%2e%2e/evil/repo/main/exploit.cta'))
            .toThrow('SSRF Prevention: Only official accordproject GitHub repositories are allowed.');
        expect(() => assertAllowedUrl('https://raw.githubusercontent.com/accordproject/.%2E/evil/repo/main/exploit.cta'))
            .toThrow('SSRF Prevention: Only official accordproject GitHub repositories are allowed.');
        expect(() => assertAllowedUrl('https://raw.githubusercontent.com/accordproject/..%2fevil/repo/main/exploit.cta'))
            .toThrow('SSRF Prevention: Path traversal is not allowed.');
        expect(() => assertAllowedUrl('https://raw.githubusercontent.com/accordproject/%252e%252e/evil/repo/main/exploit.cta'))
            .toThrow('SSRF Prevention: Path traversal is not allowed.');
        expect(() => assertAllowedUrl('https://models.accordproject.org/a%2fb/model.cto'))
            .toThrow('SSRF Prevention: Path traversal is not allowed.');
        expect(() => assertAllowedUrl('https://models.accordproject.org/a%5cb/model.cto'))
            .toThrow('SSRF Prevention: Path traversal is not allowed.');
    });

    it('allows normal percent-encoded characters such as spaces in paths', () => {
        const result = assertAllowedUrl('https://templates.accordproject.org/my%20template@1.0.0.cta');
        expect(result.pathname).toBe('/my%20template@1.0.0.cta');
    });

    it.each([
        'https://raw.githubusercontent.com/accordproject/%2e%2e/torvalds/linux/master/README',
        'https://raw.githubusercontent.com/accordproject/%2E%2E/torvalds/linux/master/README',
        'https://raw.githubusercontent.com/accordproject/.%2e/torvalds/linux/master/README',
        'https://raw.githubusercontent.com/accordproject/%2e./torvalds/linux/master/README',
        // Rejected by the explicit decoded-path check in assertAllowedUrl
        'https://raw.githubusercontent.com/accordproject/%252e%252e/torvalds/linux/master/README',
        'https://raw.githubusercontent.com/accordproject/a/%2e%2e%2f%2e%2e%2ftorvalds/linux/master/README',
        'https://raw.githubusercontent.com/accordproject/a/%2e%2e%5c%2e%2e%5ctorvalds/linux/master/README',
        'https://raw.githubusercontent.com/accordproject/a/%252E%252e/b/c.cto',
        'https://models.accordproject.org/a/%252e%252e/b.cto',
    ])('rejects encoded dot segments: %s', (uri) => {
        expect(() => assertAllowedUrl(uri))
            .toThrow('SSRF Prevention:');
    });

    it.each([
        'https://raw.githubusercontent.com/accordproject/%25252e%25252e/torvalds/linux/master/README',
        'https://raw.githubusercontent.com/accordproject/a/%25252e%25252e%25255c%25252e%25252e%25255c/b.cto',
    ])('rejects repeatedly encoded dot segments: %s', (uri) => {
        expect(() => assertAllowedUrl(uri))
            .toThrow('SSRF Prevention: Path traversal is not allowed.');
    });

    it('accepts percent-encoded path characters that do not form dot segments', () => {
        const uri = 'https://raw.githubusercontent.com/accordproject/models/main/my%20model%401.0.0.cto';
        const result = assertAllowedUrl(uri);
        expect(result.pathname).toBe('/accordproject/models/main/my%20model%401.0.0.cto');
        expect(result.search).toBe('');
    });

    it('accepts a literal percent sign in a file name', () => {
        expect(() => assertAllowedUrl('https://raw.githubusercontent.com/accordproject/models/main/100%25.cto'))
            .not.toThrow();
    });
});

describe('installHttpFileLoaderGuard', () => {
    let originalFetch: typeof globalThis.fetch;

    beforeEach(() => {
        originalFetch = globalThis.fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    it('is idempotent and marks prototype as patched', () => {
        expect((HTTPFileLoader.prototype as any).__apap_allowlist_patched).toBe(true);
        const originalFn = HTTPFileLoader.prototype.load;
        installHttpFileLoaderGuard();
        expect(HTTPFileLoader.prototype.load).toBe(originalFn);
    });

    it('intercepts HTTPFileLoader.load and rejects non-allowlisted domains', async () => {
        const loader = new HTTPFileLoader((name, text) => text);
        await expect(loader.load('https://attacker.example.com/model.cto', {}))
            .rejects.toThrow('SSRF Prevention: Domain not in allowlist.');
    });

    it('intercepts HTTPFileLoader.load and rejects non-https schemes', async () => {
        const loader = new HTTPFileLoader((name, text) => text);
        await expect(loader.load('http://127.0.0.1:8080/model.cto', {}))
            .rejects.toThrow('Invalid URI scheme. Only https is allowed.');
    });

    it('blocks GitHubFileLoader traversal attempts before calling fetch', async () => {
        const fetchMock = jest.fn();
        globalThis.fetch = fetchMock as any;
        const loader = new GitHubFileLoader((_name, text) => text);

        await expect(loader.load('github://accordproject/..%2fattacker/repo/main/model.cto', {}))
            .rejects.toThrow('SSRF Prevention: Path traversal is not allowed.');
        await expect(loader.load('github://accordproject/%2e%2e/attacker/repo/main/model.cto', {}))
            .rejects.toThrow('SSRF Prevention: Only official accordproject GitHub repositories are allowed.');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('enforces redirect: error and AbortSignal on HTTPFileLoader.load', async () => {
        const fetchMock = jest.fn<any>().mockResolvedValue({
            ok: true,
            status: 200,
            headers: new Headers(),
            text: async () => 'namespace org.test@1.0.0',
        });
        globalThis.fetch = fetchMock;
        const loader = new HTTPFileLoader((name, text) => ({ name, text }));

        const result = await loader.load('https://models.accordproject.org/test/model.cto', {
            redirect: 'follow',
        } as any);

        expect(result).toEqual({
            name: '@models.accordproject.org.test.model.cto',
            text: 'namespace org.test@1.0.0',
        });
        expect(fetchMock).toHaveBeenCalledWith(
            'https://models.accordproject.org/test/model.cto',
            expect.objectContaining({
                method: 'GET',
                redirect: 'error',
                signal: expect.any(AbortSignal),
            }),
        );
    });

    it('rejects 302 redirect responses from HTTPFileLoader.load', async () => {
        globalThis.fetch = jest.fn<any>().mockResolvedValue({
            ok: false,
            status: 302,
            headers: new Headers(),
        });
        const loader = new HTTPFileLoader((_name, text) => text);

        await expect(loader.load('https://models.accordproject.org/redirect.cto', {}))
            .rejects.toThrow('HTTP request failed with status: 302');
    });

    it('aborts stalled HTTPFileLoader.load requests after the timeout', async () => {
        jest.useFakeTimers();
        globalThis.fetch = jest.fn((_url: string, options: any) => {
            return new Promise((_resolve, reject) => {
                options.signal.addEventListener('abort', () => {
                    const abortError = new Error('The operation was aborted');
                    abortError.name = 'AbortError';
                    reject(abortError);
                });
            });
        }) as any;

        const loader = new HTTPFileLoader((_name, text) => text);
        const promise = loader.load('https://models.accordproject.org/slow.cto', {});
        jest.advanceTimersByTime(HTTP_FILE_LOADER_TIMEOUT_MS + 1);

        await expect(promise).rejects.toThrow('The operation was aborted');
    });

    it('rejects HTTPFileLoader.load responses exceeding the 1MB Content-Length limit', async () => {
        globalThis.fetch = jest.fn<any>().mockResolvedValue({
            ok: true,
            status: 200,
            headers: new Headers({ 'content-length': String(MAX_EXTERNAL_MODEL_BYTES + 1) }),
            text: async () => 'small',
        });
        const loader = new HTTPFileLoader((_name, text) => text);

        await expect(loader.load('https://models.accordproject.org/huge.cto', {}))
            .rejects.toThrow('Model file exceeds the 1MB size limit.');
    });

    it('cancels and rejects oversized streamed responses in HTTPFileLoader.load', async () => {
        const cancelMock = jest.fn().mockResolvedValue(undefined as never);
        const oversizedChunk = new Uint8Array(MAX_EXTERNAL_MODEL_BYTES + 1);
        globalThis.fetch = jest.fn<any>().mockResolvedValue({
            ok: true,
            status: 200,
            headers: new Headers(),
            body: {
                getReader() {
                    return {
                        read: async () => ({ done: false, value: oversizedChunk }),
                        cancel: cancelMock,
                    };
                },
            },
        });
        const loader = new HTTPFileLoader((_name, text) => text);

        await expect(loader.load('https://models.accordproject.org/huge-stream.cto', {}))
            .rejects.toThrow('Model file exceeds the 1MB size limit during download.');
        expect(cancelMock).toHaveBeenCalled();
    });

    it('rejects oversized .text() fallback responses in HTTPFileLoader.load', async () => {
        globalThis.fetch = jest.fn<any>().mockResolvedValue({
            ok: true,
            status: 200,
            headers: new Headers(),
            text: async () => 'a'.repeat(MAX_EXTERNAL_MODEL_BYTES + 1),
        });
        const loader = new HTTPFileLoader((_name, text) => text);

        await expect(loader.load('https://models.accordproject.org/huge-text.cto', {}))
            .rejects.toThrow('Model file exceeds the 1MB size limit.');
    });

    it('intercepts HTTPFileLoader.load and rejects encoded dot segments on raw.githubusercontent.com', async () => {
        const loader = new HTTPFileLoader((name, text) => text);
        await expect(loader.load('https://raw.githubusercontent.com/accordproject/%2e%2e/torvalds/linux/master/README', {}))
            .rejects.toThrow('SSRF Prevention:');
        await expect(loader.load('https://raw.githubusercontent.com/accordproject/%252e%252e/torvalds/linux/master/README', {}))
            .rejects.toThrow('SSRF Prevention:');
    });
});

describe('ExternalModelBudget and operation-scoped fan-out limits', () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    it('rejects non-positive or non-integer budget limits', () => {
        expect(() => new ExternalModelBudget({ maxFiles: 0 })).toThrow('maxFiles must be a positive integer');
        expect(() => new ExternalModelBudget({ maxFiles: -1 })).toThrow('maxFiles must be a positive integer');
        expect(() => new ExternalModelBudget({ maxFiles: 1.5 })).toThrow('maxFiles must be a positive integer');
        expect(() => new ExternalModelBudget({ maxTotalBytes: 0 })).toThrow('maxTotalBytes must be a positive integer');
        expect(() => new ExternalModelBudget({ maxTotalBytes: -10 })).toThrow('maxTotalBytes must be a positive integer');
        expect(() => new ExternalModelBudget({ maxTotalBytes: 2.5 })).toThrow('maxTotalBytes must be a positive integer');
    });

    it('bounds file count on HTTPFileLoader.load and stops issuing fetch calls once exhausted', async () => {
        const fetchMock = jest.fn<any>().mockResolvedValue({
            ok: true,
            status: 200,
            headers: new Headers(),
            text: async () => 'namespace org.example@1.0.0',
        });
        globalThis.fetch = fetchMock;

        const loader = new HTTPFileLoader((_name, text) => text);
        const budget = new ExternalModelBudget({ maxFiles: 3, maxTotalBytes: MAX_EXTERNAL_MODEL_TOTAL_BYTES });

        await runWithExternalModelBudget(budget, async () => {
            await loader.load('https://models.accordproject.org/a.cto', {});
            await loader.load('https://models.accordproject.org/b.cto', {});
            await loader.load('https://models.accordproject.org/c.cto', {});

            await expect(loader.load('https://models.accordproject.org/d.cto', {}))
                .rejects.toThrow(ExternalModelLimitError);
        });

        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('enforces a single shared budget across mixed https:// and github:// imports in FileDownloader', async () => {
        const fetchMock = jest.fn<any>().mockResolvedValue({
            ok: true,
            status: 200,
            headers: new Headers(),
            text: async () => 'namespace org.example@1.0.0',
        });
        globalThis.fetch = fetchMock;

        const defaultLoader = new DefaultFileLoader((name, text) => ({ name, text }));
        const downloader = new FileDownloader(defaultLoader, (file: any) => file.imports ?? {}, 2);
        const seed = [{
            imports: {
                'org.a@1.0.0': 'https://models.accordproject.org/a.cto',
                'org.b@1.0.0': 'github://accordproject/models/main/b.cto',
                'org.c@1.0.0': 'https://models.accordproject.org/c.cto',
                'org.d@1.0.0': 'github://accordproject/models/main/d.cto',
            },
        }];

        const budget = new ExternalModelBudget({ maxFiles: 3, maxTotalBytes: MAX_EXTERNAL_MODEL_TOTAL_BYTES });
        await expect(
            runWithExternalModelBudget(budget, () => downloader.downloadExternalDependencies(seed)),
        ).rejects.toThrow('External model fetch limit exceeded: maximum of 3 files per operation.');

        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('cancels streamed responses early when cumulative bytes exceed the operation budget', async () => {
        const cancelMock = jest.fn().mockResolvedValue(undefined as never);
        let callIndex = 0;
        globalThis.fetch = jest.fn<any>().mockImplementation(async () => {
            callIndex += 1;
            const payload = new Uint8Array(600);
            let readOnce = false;
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                body: {
                    getReader() {
                        return {
                            read: async () => {
                                if (!readOnce) {
                                    readOnce = true;
                                    return { done: false, value: payload };
                                }
                                return { done: true, value: undefined };
                            },
                            cancel: cancelMock,
                        };
                    },
                },
            };
        });

        const loader = new HTTPFileLoader((_name, text) => text);
        const budget = new ExternalModelBudget({ maxFiles: 10, maxTotalBytes: 1000 });

        await runWithExternalModelBudget(budget, async () => {
            await loader.load('https://models.accordproject.org/first.cto', {});
            await expect(loader.load('https://models.accordproject.org/second.cto', {}))
                .rejects.toThrow('External model cumulative size limit exceeded: maximum of 1000 bytes per operation.');
        });

        expect(callIndex).toBe(2);
        expect(cancelMock).toHaveBeenCalledTimes(1);
    });

    it('rejects upfront via Content-Length when remaining cumulative byte budget would be exceeded', async () => {
        const readerMock = jest.fn();
        globalThis.fetch = jest.fn<any>()
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                headers: new Headers({ 'content-length': '600' }),
                text: async () => 'a'.repeat(600),
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                headers: new Headers({ 'content-length': '500' }),
                body: { getReader: readerMock },
            });

        const loader = new HTTPFileLoader((_name, text) => text);
        const budget = new ExternalModelBudget({ maxFiles: 10, maxTotalBytes: 1000 });

        await runWithExternalModelBudget(budget, async () => {
            await loader.load('https://models.accordproject.org/first.cto', {});
            await expect(loader.load('https://models.accordproject.org/second.cto', {}))
                .rejects.toThrow('External model cumulative size limit exceeded: maximum of 1000 bytes per operation.');
        });

        expect(readerMock).not.toHaveBeenCalled();
    });

    it('isolates budgets across concurrent FileDownloader operations', async () => {
        const fetchMock = jest.fn<any>().mockImplementation(async () => {
            await new Promise((resolve) => setTimeout(resolve, 2));
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                text: async () => 'namespace org.example@1.0.0',
            };
        });
        globalThis.fetch = fetchMock;

        const makeSeed = (prefix: string, count: number) => {
            const imports: Record<string, string> = {};
            for (let i = 0; i < count; i++) {
                imports[`org.${prefix}${i}@1.0.0`] = `https://models.accordproject.org/${prefix}-${i}.cto`;
            }
            return [{ imports }];
        };

        const perOpCount = Math.floor(MAX_EXTERNAL_MODEL_FILES * 0.6); // 30 each -> 60 total > 50
        const downloaderA = new FileDownloader(
            new DefaultFileLoader((name, text) => ({ name, text })),
            (file: any) => file.imports ?? {},
            10,
        );
        const downloaderB = new FileDownloader(
            new DefaultFileLoader((name, text) => ({ name, text })),
            (file: any) => file.imports ?? {},
            10,
        );

        const [resA, resB] = await Promise.all([
            downloaderA.downloadExternalDependencies(makeSeed('reqA', perOpCount)),
            downloaderB.downloadExternalDependencies(makeSeed('reqB', perOpCount)),
        ]);

        expect(resA).toHaveLength(perOpCount);
        expect(resB).toHaveLength(perOpCount);
        expect(fetchMock).toHaveBeenCalledTimes(perOpCount * 2);
    });

    it('caches downloaded models per URL within a budget so repeated imports do not re-fetch or re-count', async () => {
        const fetchMock = jest.fn<any>().mockImplementation(async () => ({
            ok: true,
            status: 200,
            headers: new Headers(),
            text: async () => 'namespace org.example@1.0.0',
        }));
        globalThis.fetch = fetchMock;

        const loader = new HTTPFileLoader((_name, text) => text);
        const budget = new ExternalModelBudget({ maxFiles: 22, maxTotalBytes: 22 * 100 });

        await runWithExternalModelBudget(budget, async () => {
            // Simulate 20 models each importing the same 2 shared models (60 loads, 22 unique URLs)
            const urls: string[] = [];
            for (let i = 0; i < 20; i++) {
                urls.push(`https://models.accordproject.org/model-${i}.cto`);
                urls.push('https://models.accordproject.org/shared-a.cto');
                urls.push('https://models.accordproject.org/shared-b.cto');
            }
            await Promise.all(urls.map((u) => loader.load(u, {})));
            // Second pass (simulating unawaited validate() re-fetching the same 22 URLs)
            await Promise.all(urls.map((u) => loader.load(u, {})));
        });

        expect(fetchMock).toHaveBeenCalledTimes(22);
        expect(budget.fileCount).toBe(22);
    });
});
