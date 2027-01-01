import * as asyncHooks from 'async_hooks';
import { FileDownloader, HTTPFileLoader } from '@accordproject/concerto-util';
import { ExternalModelLimitError } from '../../services/errors';

const SAFE_PATH_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/_.@%~+-';
const SAFE_QUERY_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789&=_.%~+-:@,';
const ENCODED_TRAVERSAL_RX = /(%2e|%2f|%5c)/i;

/**
 * Reconstructs a URL path or query component character-by-character from an explicit
 * allowlist constant. This prevents control/injection characters from reaching fetch()
 * and cleanly breaks static-analysis taint propagation from the user-supplied URI.
 */
function sanitizeWithAllowlist(input: string, allowedChars: string, label: string): string {
    let sanitized = '';
    for (let i = 0; i < input.length; i++) {
        const index = allowedChars.indexOf(input.charAt(i));
        if (index === -1) {
            throw new Error(`SSRF Prevention: Disallowed character in URL ${label}.`);
        }
        sanitized += allowedChars.charAt(index);
    }
    return sanitized;
}

// Upper bound on how many times a path is percent-decoded while looking for dot
// segments. A path that is still encoded after this many passes is rejected.
const MAX_PATH_DECODE_PASSES = 5;

/**
 * Rejects `.` and `..` path segments, including ones hidden by percent-encoding
 * (`%252e%252e`, `%2e%2e%2f`, `%2e%2e%5c`) and deeper repeated encodings such as
 * `%25252e%25252e`.
 *
 * `new URL()` removes `..`, `.%2e`, `%2e.` and `%2e%2e` segments on its own, but
 * the `/accordproject/` boundary must not rest on that alone, so the path is
 * decoded repeatedly here until nothing is left that decodes.
 */
function assertNoPathTraversal(pathname: string): void {
    let segments = pathname.split(/[\\/]/);
    for (let pass = 0; pass < MAX_PATH_DECODE_PASSES; pass++) {
        // Reject percent-encoded dots/slashes (including double-encoded forms such as
        // %252e) at any decoding depth, and any segment that is `.` or `..` after decoding.
        if (
            segments.some((segment) => ENCODED_TRAVERSAL_RX.test(segment)) ||
            segments.includes('.') ||
            segments.includes('..')
        ) {
            throw new Error('SSRF Prevention: Path traversal is not allowed.');
        }

        let changed = false;
        const decodedSegments: string[] = [];
        for (const segment of segments) {
            let decoded: string;
            try {
                decoded = decodeURIComponent(segment);
            } catch {
                if (pass === 0) {
                    throw new Error('Malformed URL provided.');
                }
                // A remaining literal `%` (for example from %25) cannot hide a further encoding.
                decodedSegments.push(segment);
                continue;
            }
            if (decoded !== segment) {
                changed = true;
            }
            decodedSegments.push(...decoded.split(/[\\/]/));
        }
        segments = decodedSegments;
        if (!changed) {
            return;
        }
    }
    // Still decodable after the pass limit is treated as hostile rather than safe.
    throw new Error('SSRF Prevention: Path traversal is not allowed.');
}

export function assertAllowedUrl(uri: string): { host: string; pathname: string; search: string } {
    let safeUrl: URL;
    try {
        safeUrl = new URL(uri);
    } catch (e) {
        throw new Error(`Malformed URL provided.`);
    }

    // RFC 3986 §3.1: schemes are case-insensitive and `new URL()` lowercases
    // `protocol`, so any case spelling of https is accepted — the same
    // parse-then-check pattern as `assertAbsoluteHttpsUrl` in services/lcpService.ts.
    if (safeUrl.protocol !== 'https:') {
        throw new Error(`Invalid URI scheme. Only https is allowed.`);
    }

    if (safeUrl.username || safeUrl.password) {
        throw new Error(`SSRF Prevention: User credentials in URL are not allowed.`);
    }

    if (safeUrl.port !== '' && safeUrl.port !== '443') {
        throw new Error(`SSRF Prevention: Custom ports are not allowed.`);
    }

    assertNoPathTraversal(safeUrl.pathname);

    const host = safeUrl.hostname;

    if (
        host !== 'models.accordproject.org' &&
        host !== 'templates.accordproject.org' &&
        host !== 'raw.githubusercontent.com'
    ) {
        throw new Error(`SSRF Prevention: Domain not in allowlist.`);
    }

    if (host === 'raw.githubusercontent.com' && !safeUrl.pathname.startsWith('/accordproject/')) {
        throw new Error(`SSRF Prevention: Only official accordproject GitHub repositories are allowed.`);
    }

    return { host: safeUrl.host, pathname: safeUrl.pathname, search: safeUrl.search };
}

/**
 * Validates and reconstructs an allowlisted outbound URL from static origin literals
 * and character-allowlisted path/query components.
 */
export function buildValidatedUrl(uri: string): { host: string; url: string } {
    const { host, pathname, search } = assertAllowedUrl(uri);

    const safePath = sanitizeWithAllowlist(pathname, SAFE_PATH_CHARS, 'path');
    const safeQuery = search
        ? `?${sanitizeWithAllowlist(search.slice(1), SAFE_QUERY_CHARS, 'query')}`
        : '';

    let validatedUrl: string;
    if (host === 'templates.accordproject.org') {
        validatedUrl = `https://templates.accordproject.org${safePath}${safeQuery}`;
        if (!validatedUrl.startsWith('https://templates.accordproject.org/')) {
            throw new Error('SSRF Prevention: URL does not match allowed origin prefix.');
        }
    } else if (host === 'models.accordproject.org') {
        validatedUrl = `https://models.accordproject.org${safePath}${safeQuery}`;
        if (!validatedUrl.startsWith('https://models.accordproject.org/')) {
            throw new Error('SSRF Prevention: URL does not match allowed origin prefix.');
        }
    } else if (host === 'raw.githubusercontent.com') {
        validatedUrl = `https://raw.githubusercontent.com${safePath}${safeQuery}`;
        if (!validatedUrl.startsWith('https://raw.githubusercontent.com/accordproject/')) {
            throw new Error('SSRF Prevention: URL does not match allowed origin prefix.');
        }
    } else {
        throw new Error('SSRF Prevention: Domain not in allowlist.');
    }

    return { host, url: validatedUrl };
}

export const MAX_EXTERNAL_MODEL_BYTES = 1024 * 1024; // 1MB limit for external CTO models
export const MAX_EXTERNAL_MODEL_FILES = 50; // Maximum external CTO files fetched per operation
export const MAX_EXTERNAL_MODEL_TOTAL_BYTES = 10 * 1024 * 1024; // 10MB cumulative limit per operation
export const EXTERNAL_FETCH_TIMEOUT_MS = 5000;
// ModelManager.updateExternalModels() fans out multiple concurrent transitive fetches
// during archive loading and startup; 15s prevents false aborts under parallel load
// while still bounding stalled connections.
export const HTTP_FILE_LOADER_TIMEOUT_MS = 15000;

export interface ExternalModelBudgetOptions {
    maxFiles?: number;
    maxTotalBytes?: number;
}

/**
 * Tracks per-operation external model fetch fan-out and cumulative downloaded
 * bytes so concurrent requests remain isolated while bounding outbound network
 * calls and heap buffering during `ModelManager.updateExternalModels()`.
 */
export class ExternalModelBudget {
    public readonly maxFiles: number;
    public readonly maxTotalBytes: number;
    private filesFetched = 0;
    private bytesDownloaded = 0;
    private readonly cachedTexts = new Map<string, Promise<string>>();
    private limitExceededError: ExternalModelLimitError | null = null;

    constructor(options: ExternalModelBudgetOptions = {}) {
        const maxFiles = options.maxFiles ?? MAX_EXTERNAL_MODEL_FILES;
        const maxTotalBytes = options.maxTotalBytes ?? MAX_EXTERNAL_MODEL_TOTAL_BYTES;
        if (!Number.isInteger(maxFiles) || maxFiles < 1) {
            throw new Error('ExternalModelBudget maxFiles must be a positive integer.');
        }
        if (!Number.isInteger(maxTotalBytes) || maxTotalBytes < 1) {
            throw new Error('ExternalModelBudget maxTotalBytes must be a positive integer.');
        }
        this.maxFiles = maxFiles;
        this.maxTotalBytes = maxTotalBytes;
    }

    get fileCount(): number {
        return this.filesFetched;
    }

    get totalBytes(): number {
        return this.bytesDownloaded;
    }

    get lastLimitError(): ExternalModelLimitError | null {
        return this.limitExceededError;
    }

    remainingBytes(): number {
        return Math.max(0, this.maxTotalBytes - this.bytesDownloaded);
    }

    /**
     * Deduplicates concurrent and repeated fetches for the same URL within a
     * single budget so each unique external model is downloaded and counted once.
     */
    getOrLoad(cacheKey: string, loader: () => Promise<string>): Promise<string> {
        const existing = this.cachedTexts.get(cacheKey);
        if (existing) {
            return existing;
        }
        let pending: Promise<string>;
        try {
            pending = loader();
        } catch (err) {
            return Promise.reject(err);
        }
        const wrapped = pending.catch((err) => {
            if (this.cachedTexts.get(cacheKey) === wrapped) {
                this.cachedTexts.delete(cacheKey);
            }
            throw err;
        });
        this.cachedTexts.set(cacheKey, wrapped);
        return wrapped;
    }

    /**
     * Synchronously reserves one outbound model fetch slot before `fetch()` is
     * issued, preventing concurrent workers from exceeding `maxFiles`.
     */
    reserveFile(): void {
        if (this.filesFetched >= this.maxFiles) {
            const err = new ExternalModelLimitError(
                `External model fetch limit exceeded: maximum of ${this.maxFiles} files per operation.`,
                { maxFiles: this.maxFiles, filesFetched: this.filesFetched },
            );
            this.limitExceededError = err;
            throw err;
        }
        this.filesFetched += 1;
    }

    /**
     * Checks whether `byteLength` fits within the remaining cumulative byte
     * budget without mutating the counter (used for upfront Content-Length checks).
     */
    assertCanAcceptBytes(byteLength: number): void {
        if (byteLength <= 0) {
            return;
        }
        if (this.bytesDownloaded + byteLength > this.maxTotalBytes) {
            const err = new ExternalModelLimitError(
                `External model cumulative size limit exceeded: maximum of ${this.maxTotalBytes} bytes per operation.`,
                {
                    maxTotalBytes: this.maxTotalBytes,
                    bytesDownloaded: this.bytesDownloaded,
                    attemptedBytes: byteLength,
                },
            );
            this.limitExceededError = err;
            throw err;
        }
    }

    /**
     * Charges `byteLength` against the cumulative byte budget as response
     * chunks arrive, aborting immediately if the operation ceiling is crossed.
     */
    consumeBytes(byteLength: number): void {
        if (byteLength <= 0) {
            return;
        }
        if (this.bytesDownloaded + byteLength > this.maxTotalBytes) {
            const err = new ExternalModelLimitError(
                `External model cumulative size limit exceeded: maximum of ${this.maxTotalBytes} bytes per operation.`,
                {
                    maxTotalBytes: this.maxTotalBytes,
                    bytesDownloaded: this.bytesDownloaded,
                    attemptedBytes: byteLength,
                },
            );
            this.limitExceededError = err;
            throw err;
        }
        this.bytesDownloaded += byteLength;
    }
}

interface AsyncLocalStorageLike<T> {
    getStore(): T | undefined;
    run<R>(store: T, callback: () => R): R;
}

const AsyncLocalStorageCtor = (asyncHooks as unknown as {
    AsyncLocalStorage: new <T>() => AsyncLocalStorageLike<T>;
}).AsyncLocalStorage;

const externalModelBudgetStorage: AsyncLocalStorageLike<ExternalModelBudget> =
    new AsyncLocalStorageCtor<ExternalModelBudget>();
const loaderInstanceBudgets = new WeakMap<object, ExternalModelBudget>();

export function runWithExternalModelBudget<T>(
    budget: ExternalModelBudget,
    fn: () => T,
): T {
    return externalModelBudgetStorage.run(budget, fn);
}

export function getActiveExternalModelBudget(): ExternalModelBudget | undefined {
    return externalModelBudgetStorage.getStore();
}

function getOrCreateLoaderBudget(loaderInstance: object): ExternalModelBudget {
    const active = externalModelBudgetStorage.getStore();
    if (active) {
        return active;
    }
    let budget = loaderInstanceBudgets.get(loaderInstance);
    if (!budget) {
        budget = new ExternalModelBudget();
        loaderInstanceBudgets.set(loaderInstance, budget);
    }
    return budget;
}

/**
 * Reads an HTTP text response up to `maxBytes` (and within an optional
 * operation-scoped `budget`), aborting chunked or oversized streams early to
 * prevent unbounded memory buffering.
 */
export async function readBoundedTextResponse(
    response: globalThis.Response,
    maxBytes: number = MAX_EXTERNAL_MODEL_BYTES,
    budget?: ExternalModelBudget,
): Promise<string> {
    const contentLength = response.headers?.get ? response.headers.get('content-length') : null;
    if (contentLength) {
        const parsedLength = parseInt(contentLength, 10);
        if (!Number.isNaN(parsedLength)) {
            if (parsedLength > maxBytes) {
                throw new Error('Model file exceeds the 1MB size limit.');
            }
            if (budget) {
                budget.assertCanAcceptBytes(parsedLength);
            }
        }
    }

    if (response.body?.getReader) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let text = '';
        let byteCount = 0;

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            byteCount += value.byteLength;
            if (byteCount > maxBytes) {
                await reader.cancel();
                throw new Error('Model file exceeds the 1MB size limit during download.');
            }
            if (budget) {
                try {
                    budget.consumeBytes(value.byteLength);
                } catch (err) {
                    await reader.cancel();
                    throw err;
                }
            }
            text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
        return text;
    }

    // Fallback for test doubles or runtimes that provide .text() without a ReadableStream body
    if (typeof (response as any).text === 'function') {
        const text: string = await (response as any).text();
        const byteLength = Buffer.byteLength(text, 'utf8');
        if (byteLength > maxBytes) {
            throw new Error('Model file exceeds the 1MB size limit.');
        }
        if (budget) {
            budget.consumeBytes(byteLength);
        }
        return text;
    }

    throw new Error('Response body is empty.');
}

// Enforce Invariant 3 on Concerto's default HTTP file loader:
// prevent transitive model imports inside templates and archives from making
// unconstrained outbound network calls (SSRF), following HTTP redirects,
// hanging without a timeout, or buffering unbounded responses.
// Specifically protects `Template.fromArchive()` in `@accordproject/cicero-core`
// and `ModelManager.updateExternalModels()`.
export function installHttpFileLoaderGuard(): void {
    const downloaderProto = FileDownloader.prototype as any;
    if (!downloaderProto.__apap_budget_patched) {
        const originalDownload = downloaderProto.downloadExternalDependencies;
        downloaderProto.downloadExternalDependencies = function(this: any, files: any, options?: any) {
            if (externalModelBudgetStorage.getStore()) {
                return originalDownload.call(this, files, options);
            }
            const budget = new ExternalModelBudget();
            return externalModelBudgetStorage.run(budget, () => originalDownload.call(this, files, options));
        };
        downloaderProto.__apap_budget_patched = true;
    }

    const proto = HTTPFileLoader.prototype as any;
    if (proto.__apap_allowlist_patched) {
        return;
    }
    proto.load = async function(this: any, requestUrl: string, options?: RequestInit) {
        if (typeof requestUrl !== 'string') {
            throw new Error('Malformed URL provided.');
        }
        const { url: validatedUrl } = buildValidatedUrl(requestUrl);
        const budget = getOrCreateLoaderBudget(this);

        const callerHeaders = (
            options &&
            typeof options === 'object' &&
            options.headers &&
            typeof options.headers === 'object' &&
            !Array.isArray(options.headers)
        )
            ? (options.headers as Record<string, string>)
            : {};

        const text = await budget.getOrLoad(validatedUrl, async () => {
            budget.reserveFile();

            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), HTTP_FILE_LOADER_TIMEOUT_MS);

            try {
                const response = await fetch(validatedUrl, {
                    method: 'GET',
                    headers: {
                        'Content-Type': 'text/plain',
                        ...callerHeaders,
                    },
                    signal: controller.signal,
                    redirect: 'error',
                });

                if (!response.ok) {
                    throw new Error(`HTTP request failed with status: ${response.status}`);
                }

                return await readBoundedTextResponse(response, MAX_EXTERNAL_MODEL_BYTES, budget);
            } finally {
                clearTimeout(timeoutId);
            }
        });
        const parsedUrl = new URL(validatedUrl);
        const name = '@' + (parsedUrl.host + parsedUrl.pathname).replace(/\//g, '.');
        return this.processFile(name, text);
    };
    proto.__apap_allowlist_patched = true;
}

// Install idempotently on module initialization
installHttpFileLoaderGuard();


