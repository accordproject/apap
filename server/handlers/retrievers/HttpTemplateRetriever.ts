import { ITemplateRetriever } from './ITemplateRetriever';
import { assertAllowedUrl } from './allowlist';
import { AllowlistError, ExternalResourceFetchError, InvalidPayloadError, ServiceError } from '../../services/errors';

export const MAX_TEMPLATE_FILE_SIZE = 10 * 1024 * 1024; // 10MB limit (matches POST /templates/archive)

export class HttpTemplateRetriever implements ITemplateRetriever {
    public getURISchemes(): string[] {
        return ['https'];
    }

    async fetch(uri: string): Promise<Buffer> {
        const { host, pathname, search } = assertAllowedUrl(uri);

        // Map allowed host to trusted static origin literal to untaint destination for static analyzers (CodeQL)
        let baseUrl: string;
        if (host === 'templates.accordproject.org') {
            baseUrl = 'https://templates.accordproject.org';
        } else if (host === 'models.accordproject.org') {
            baseUrl = 'https://models.accordproject.org';
        } else if (host === 'raw.githubusercontent.com') {
            baseUrl = 'https://raw.githubusercontent.com';
        } else {
            // Intentional defense in depth; unreachable in practice after assertAllowedUrl
            throw new AllowlistError(`SSRF Prevention: Domain not in allowlist.`);
        }

        const finalUrl = `${baseUrl}${pathname}${search}`;

        // Explicit prefix check untaints destination URL for CodeQL static analysis
        if (
            !finalUrl.startsWith('https://templates.accordproject.org/') &&
            !finalUrl.startsWith('https://models.accordproject.org/') &&
            !finalUrl.startsWith('https://raw.githubusercontent.com/accordproject/')
        ) {
            throw new AllowlistError(`SSRF Prevention: URL does not match allowed origin prefix.`);
        }

        console.log(`[HttpTemplateRetriever] Fetching template from: ${finalUrl}`);
        
        const headers: Record<string, string> = {};

        // Only attach auth token to raw.githubusercontent.com under official accordproject org
        if (host === 'raw.githubusercontent.com' && process.env.EXTERNAL_TEMPLATE_TOKEN) {
            console.log(`[HttpTemplateRetriever] Attaching Authorization header for secure fetch.`);
            headers['Authorization'] = `Bearer ${process.env.EXTERNAL_TEMPLATE_TOKEN}`;
        }

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);

        try {
            // SSRF guard: assertAllowedUrl validates scheme (https-only), port (443-only),
            // host (explicit allowlist), and userinfo (rejected) before this fetch.
            // Do not remove assertAllowedUrl, add redirect following, or expand the
            // allowlist without re-reviewing the security posture.
            // codeql[js/request-forgery]
            const response = await fetch(finalUrl, {
                headers,
                signal: controller.signal,
                redirect: 'error'
            });
            
            if (!response.ok) {
                throw new ExternalResourceFetchError(
                    `Failed to fetch template from ${finalUrl}: ${response.statusText} (${response.status})`,
                    502,
                    { url: finalUrl, httpStatus: response.status },
                );
            }

            const contentLength = response.headers?.get ? response.headers.get('content-length') : null;
            if (contentLength && parseInt(contentLength, 10) > MAX_TEMPLATE_FILE_SIZE) {
                throw templateTooLarge();
            }

            if (!response.body) {
                return Buffer.alloc(0);
            }

            // Count bytes as they arrive so an oversized body (e.g. chunked, with no
            // Content-Length) is cut off at the limit instead of being buffered in full.
            const reader = response.body.getReader();
            const chunks: Uint8Array[] = [];
            let received = 0;
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value) continue;
                received += value.byteLength;
                if (received > MAX_TEMPLATE_FILE_SIZE) {
                    await reader.cancel();
                    throw templateTooLarge();
                }
                chunks.push(value);
            }

            return Buffer.concat(chunks);
        } catch (err: unknown) {
            if (err instanceof ServiceError) {
                throw err;
            }
            const reason = err instanceof Error ? err.message : String(err);
            throw new ExternalResourceFetchError(
                `Failed to fetch template from ${finalUrl}: ${reason}`,
                502,
                { url: finalUrl },
            );
        } finally {
            clearTimeout(timeoutId);
        }
    }
}

function templateTooLarge(): InvalidPayloadError {
    return new InvalidPayloadError('Template file exceeds the 10MB size limit.', {
        maxBytes: MAX_TEMPLATE_FILE_SIZE
    });
}
