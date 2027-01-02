import { ITemplateRetriever } from './ITemplateRetriever';
import { buildValidatedUrl } from './allowlist';
import { InvalidPayloadError } from '../../services/errors';

export const MAX_TEMPLATE_FILE_SIZE = 10 * 1024 * 1024; // 10MB limit (matches POST /templates/archive)

async function readTemplateBody(response: Response): Promise<Buffer> {
    const contentLength = response.headers?.get ? response.headers.get('content-length') : null;
    if (contentLength && Number(contentLength) > MAX_TEMPLATE_FILE_SIZE) {
        await response.body?.cancel().catch((): void => undefined);
        throw templateTooLarge();
    }

    if (!response.body) {
        return Buffer.alloc(0);
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let byteCount = 0;

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            if (!value) {
                continue;
            }

            byteCount += value.byteLength;
            if (byteCount > MAX_TEMPLATE_FILE_SIZE) {
                await reader.cancel().catch((): void => undefined);
                throw templateTooLarge();
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }

    return Buffer.concat(chunks, byteCount);
}

export class HttpTemplateRetriever implements ITemplateRetriever {
    public getURISchemes(): string[] {
        return ['https'];
    }

    async fetch(uri: string): Promise<Buffer> {
        const { host, url: finalUrl } = buildValidatedUrl(uri);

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
                throw new Error(`Failed to fetch template from ${finalUrl}: ${response.statusText} (${response.status})`);
            }

            return await readTemplateBody(response);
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
