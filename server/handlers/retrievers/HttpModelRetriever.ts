import { IModelRetriever } from './IModelRetriever';
import {
    buildValidatedUrl,
    EXTERNAL_FETCH_TIMEOUT_MS,
    ExternalModelBudget,
    MAX_EXTERNAL_MODEL_BYTES,
    readBoundedTextResponse,
} from './allowlist';
import { ServiceError } from '../../services/errors';

export const MAX_FILE_SIZE = MAX_EXTERNAL_MODEL_BYTES; // 1MB limit for CTO models

export class HttpModelRetriever implements IModelRetriever {
    public getURISchemes(): string[] {
        return ['https'];
    }

    async fetchModel(uri: string, budget?: ExternalModelBudget): Promise<string> {
        const { host, url: validatedUrl } = buildValidatedUrl(uri);

        const headers: Record<string, string> = {};
        // Only attach auth token to raw.githubusercontent.com under official accordproject org
        if (host === 'raw.githubusercontent.com' && process.env.EXTERNAL_TEMPLATE_TOKEN) {
            headers['Authorization'] = `Bearer ${process.env.EXTERNAL_TEMPLATE_TOKEN}`;
        }

        if (budget) {
            return await budget.getOrLoad(validatedUrl, async () => {
                budget.reserveFile();
                return await this.fetchValidatedUrl(validatedUrl, headers, budget);
            });
        }

        return await this.fetchValidatedUrl(validatedUrl, headers, budget);
    }

    private async fetchValidatedUrl(
        validatedUrl: string,
        headers: Record<string, string>,
        budget?: ExternalModelBudget,
    ): Promise<string> {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), EXTERNAL_FETCH_TIMEOUT_MS);

        try {
            // SSRF guard: buildValidatedUrl validates scheme (https-only), port (443-only),
            // host (explicit allowlist), userinfo (rejected), traversal (rejected), and
            // reconstructs the destination from static origin literals.
            const response = await fetch(validatedUrl, {
                headers,
                signal: controller.signal,
                redirect: 'error',
            });

            if (!response.ok) {
                throw new Error(`Failed to fetch model from ${validatedUrl}: ${response.statusText} (${response.status})`);
            }

            return await readBoundedTextResponse(response, MAX_FILE_SIZE, budget);
        } catch (error: any) {
            if (
                error instanceof ServiceError ||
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
