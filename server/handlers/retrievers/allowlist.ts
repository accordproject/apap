import { HTTPFileLoader } from '@accordproject/concerto-util';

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

function assertNoPathTraversal(pathname: string): void {
    // Reject percent-encoded dots/slashes (including double-encoded forms such as %252e)
    // before decoding, since new URL() does not normalize %2e%2e segments.
    if (ENCODED_TRAVERSAL_RX.test(pathname)) {
        throw new Error('SSRF Prevention: Path traversal is not allowed.');
    }

    const decodedSegments = pathname.split('/').map((segment) => {
        let decoded: string;
        try {
            decoded = decodeURIComponent(segment);
        } catch {
            throw new Error('Malformed URL provided.');
        }
        if (ENCODED_TRAVERSAL_RX.test(decoded)) {
            throw new Error('SSRF Prevention: Path traversal is not allowed.');
        }
        return decoded;
    });

    if (decodedSegments.includes('..') || decodedSegments.includes('.')) {
        throw new Error('SSRF Prevention: Path traversal is not allowed.');
    }
}

export function assertAllowedUrl(uri: string): { host: string; pathname: string; search: string } {
    if (!uri.startsWith('https://')) {
        throw new Error(`Invalid URI scheme. Only https is allowed.`);
    }

    let safeUrl: URL;
    try {
        safeUrl = new URL(uri);
    } catch (e) {
        throw new Error(`Malformed URL provided.`);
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

// Enforce Invariant 3 on Concerto's default HTTP file loader:
// prevent transitive model imports inside templates and archives from making
// unconstrained outbound network calls (SSRF) without allowlist validation.
// Specifically protects `Template.fromArchive()` in `@accordproject/cicero-core`,
// which unconditionally invokes `this.modelManager.updateExternalModels()` using
// the default HTTPFileLoader during archive extraction.
export function installHttpFileLoaderGuard(): void {
    const proto = HTTPFileLoader.prototype as any;
    if (proto.__apap_allowlist_patched) {
        return;
    }
    const originalLoad = proto.load;
    proto.load = async function(this: any, ...args: any[]) {
        const [requestUrl] = args;
        if (typeof requestUrl === 'string') {
            assertAllowedUrl(requestUrl);
        }
        return originalLoad.apply(this, args);
    };
    proto.__apap_allowlist_patched = true;
}

// Install idempotently on module initialization
installHttpFileLoaderGuard();


