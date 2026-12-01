import { HTTPFileLoader } from '@accordproject/concerto-util';
import { AllowlistError } from '../../services/errors';

export function assertAllowedUrl(uri: string): { host: string; pathname: string; search: string } {
    if (!uri.startsWith('https://')) {
        throw new AllowlistError(`Invalid URI scheme. Only https is allowed.`);
    }

    let safeUrl: URL;
    try {
        safeUrl = new URL(uri);
    } catch (e) {
        throw new AllowlistError(`Malformed URL provided.`);
    }

    if (safeUrl.username || safeUrl.password) {
        throw new AllowlistError(`SSRF Prevention: User credentials in URL are not allowed.`);
    }

    if (safeUrl.port !== '' && safeUrl.port !== '443') {
        throw new AllowlistError(`SSRF Prevention: Custom ports are not allowed.`);
    }

    const host = safeUrl.hostname;

    if (
        host !== 'models.accordproject.org' &&
        host !== 'templates.accordproject.org' &&
        host !== 'raw.githubusercontent.com'
    ) {
        throw new AllowlistError(`SSRF Prevention: Domain not in allowlist.`);
    }

    if (host === 'raw.githubusercontent.com' && !safeUrl.pathname.startsWith('/accordproject/')) {
        throw new AllowlistError(`SSRF Prevention: Only official accordproject GitHub repositories are allowed.`);
    }

    return { host: safeUrl.host, pathname: safeUrl.pathname, search: safeUrl.search };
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


