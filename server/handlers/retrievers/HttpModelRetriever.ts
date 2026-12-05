import { IModelRetriever } from './IModelRetriever';
import { assertAllowedUrl } from './allowlist';

export const MAX_FILE_SIZE = 1024 * 1024; // 1MB limit for CTO models

export class HttpModelRetriever implements IModelRetriever {
    public getURISchemes(): string[] {
        return ['https'];
    }

    async fetchModel(uri: string): Promise<string> {
        const { host, pathname, search } = assertAllowedUrl(uri);

        // Reconstruct from static origin literals and guard each branch with a direct
        // positive startsWith() check so CodeQL's HostnameSanitizerGuard tracks each
        // validated URL into the fetch helper without compound boolean ambiguity.
        if (host === 'templates.accordproject.org') {
            const validatedUrl = `https://templates.accordproject.org${pathname}${search}`;
            if (validatedUrl.startsWith('https://templates.accordproject.org/')) {
                return await this.fetchValidatedUrl(validatedUrl, {});
            }
        } else if (host === 'models.accordproject.org') {
            const validatedUrl = `https://models.accordproject.org${pathname}${search}`;
            if (validatedUrl.startsWith('https://models.accordproject.org/')) {
                return await this.fetchValidatedUrl(validatedUrl, {});
            }
        } else if (host === 'raw.githubusercontent.com') {
            const validatedUrl = `https://raw.githubusercontent.com${pathname}${search}`;
            // Only attach auth token to raw.githubusercontent.com under official accordproject org
            if (validatedUrl.startsWith('https://raw.githubusercontent.com/accordproject/')) {
                const headers: Record<string, string> = {};
                if (process.env.EXTERNAL_TEMPLATE_TOKEN) {
                    headers['Authorization'] = `Bearer ${process.env.EXTERNAL_TEMPLATE_TOKEN}`;
                }
                return await this.fetchValidatedUrl(validatedUrl, headers);
            }
        } else {
            // Intentional defense in depth; unreachable in practice after assertAllowedUrl
            throw new Error('SSRF Prevention: Domain not in allowlist.');
        }

        throw new Error('SSRF Prevention: URL does not match allowed origin prefix.');
    }

    private async fetchValidatedUrl(
        validatedUrl: string,
        headers: Record<string, string>,
    ): Promise<string> {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);

        try {
            // SSRF guard: assertAllowedUrl validates scheme (https-only), port (443-only),
            // host (explicit allowlist), and userinfo (rejected) and the caller enforces
            // explicit origin prefix checks before calling this method.
            const response = await fetch(validatedUrl, {
                headers,
                signal: controller.signal,
                redirect: 'error',
            });

            if (!response.ok) {
                throw new Error(`Failed to fetch model from ${validatedUrl}: ${response.statusText} (${response.status})`);
            }

            const contentLength = response.headers?.get ? response.headers.get('content-length') : null;
            if (contentLength && parseInt(contentLength, 10) > MAX_FILE_SIZE) {
                throw new Error('Model file exceeds the 1MB size limit.');
            }

            if (!response.body) {
                throw new Error('Response body is empty.');
            }

            const reader = response.body.getReader();
            const decoder = new TextDecoder('utf-8');
            let text = '';
            let byteCount = 0;

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value) {
                    byteCount += value.length;
                    if (byteCount > MAX_FILE_SIZE) {
                        await reader.cancel();
                        throw new Error('Model file exceeds the 1MB size limit during download.');
                    }
                    text += decoder.decode(value, { stream: true });
                }
            }
            text += decoder.decode();

            return text;
        } catch (error: any) {
            if (
                error?.message?.startsWith('SSRF Prevention:') ||
                error?.message?.includes('exceeds the 1MB size limit') ||
                error?.name === 'AbortError' ||
                error?.message?.startsWith('Failed to fetch model from')
            ) {
                throw error;
            }
            console.error('[HttpModelRetriever Error]:', error);
            throw new Error(`Failed to securely fetch the external model: ${error?.message || 'Unknown error'}`);
        } finally {
            clearTimeout(timeoutId);
        }
    }
}
