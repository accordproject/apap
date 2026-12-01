/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { jest } from '@jest/globals';
import { HttpModelRetriever, MAX_FILE_SIZE } from './HttpModelRetriever';
import { AllowlistError, ExternalResourceFetchError, isClientSafeError } from '../../services/errors';

function makeStreamResponse(chunks: Uint8Array[], headers: Record<string, string> = {}, status = 200) {
    let index = 0;
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: new Headers(headers),
        body: {
            getReader: () => ({
                read: async () => {
                    if (index < chunks.length) {
                        return { done: false, value: chunks[index++] };
                    }
                    return { done: true, value: undefined };
                },
                cancel: jest.fn<any>().mockResolvedValue(undefined),
            }),
        },
    };
}

describe('HttpModelRetriever', () => {
    let retriever: HttpModelRetriever;
    let originalFetch: typeof globalThis.fetch;
    const originalEnv = process.env;

    beforeEach(() => {
        retriever = new HttpModelRetriever();
        originalFetch = globalThis.fetch;
        process.env = { ...originalEnv };
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        process.env = originalEnv;
        jest.restoreAllMocks();
    });

    it('declares https as its supported URI scheme', () => {
        expect(retriever.getURISchemes()).toEqual(['https']);
    });

    it('rejects disallowed URLs with AllowlistError (400, clientSafe) before fetching', async () => {
        const fetchMock = jest.fn();
        globalThis.fetch = fetchMock as any;

        await expect(retriever.fetchModel('https://evil.com/model.cto')).rejects.toBeInstanceOf(AllowlistError);
        await expect(retriever.fetchModel('http://models.accordproject.org/model.cto')).rejects.toMatchObject({
            code: 'ALLOWLIST_VIOLATION',
            statusCode: 400,
        });
        await expect(retriever.fetchModel('https://models.accordproject.org:8443/model.cto')).rejects.toBeInstanceOf(AllowlistError);
        await expect(retriever.fetchModel('https://raw.githubusercontent.com/other-org/repo/main/model.cto')).rejects.toBeInstanceOf(AllowlistError);

        try {
            await retriever.fetchModel('https://evil.com/model.cto');
        } catch (err) {
            expect(isClientSafeError(err)).toBe(true);
        }

        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('fetches model text from allowlisted hosts and attaches token only for accordproject GitHub', async () => {
        process.env.EXTERNAL_TEMPLATE_TOKEN = 'secret-token';
        const encoded = new TextEncoder().encode('namespace org.accordproject.test@1.0.0');
        const fetchMock = jest.fn<any>()
            .mockResolvedValueOnce(makeStreamResponse([encoded]))
            .mockResolvedValueOnce(makeStreamResponse([encoded]));
        (globalThis as any).fetch = fetchMock;

        const first = await retriever.fetchModel('https://models.accordproject.org/test.cto');
        expect(first).toBe('namespace org.accordproject.test@1.0.0');
        expect((fetchMock.mock.calls[0] as any)[1].headers['Authorization']).toBeUndefined();

        const second = await retriever.fetchModel('https://raw.githubusercontent.com/accordproject/models/main/test.cto');
        expect(second).toBe('namespace org.accordproject.test@1.0.0');
        expect((fetchMock.mock.calls[1] as any)[1].headers['Authorization']).toBe('Bearer secret-token');
    });

    it('throws ExternalResourceFetchError (413) when Content-Length or stream exceeds 1MB', async () => {
        (globalThis as any).fetch = jest.fn<any>().mockResolvedValue(
            makeStreamResponse([], { 'content-length': String(MAX_FILE_SIZE + 1) })
        );

        await expect(retriever.fetchModel('https://models.accordproject.org/huge.cto')).rejects.toMatchObject({
            name: 'ExternalResourceFetchError',
            code: 'EXTERNAL_RESOURCE_FETCH_FAILED',
            statusCode: 413,
        });

        const hugeChunk = new Uint8Array(MAX_FILE_SIZE + 1);
        (globalThis as any).fetch = jest.fn<any>().mockResolvedValue(makeStreamResponse([hugeChunk]));

        await expect(retriever.fetchModel('https://models.accordproject.org/huge-stream.cto')).rejects.toMatchObject({
            name: 'ExternalResourceFetchError',
            code: 'EXTERNAL_RESOURCE_FETCH_FAILED',
            statusCode: 413,
        });
    });

    it('throws ExternalResourceFetchError (502) on upstream HTTP error, empty body, or network failure', async () => {
        (globalThis as any).fetch = jest.fn<any>().mockResolvedValue({
            ok: false,
            status: 404,
            headers: new Headers(),
        });

        await expect(retriever.fetchModel('https://models.accordproject.org/missing.cto')).rejects.toMatchObject({
            name: 'ExternalResourceFetchError',
            code: 'EXTERNAL_RESOURCE_FETCH_FAILED',
            statusCode: 502,
        });

        (globalThis as any).fetch = jest.fn<any>().mockResolvedValue({
            ok: true,
            status: 200,
            headers: new Headers(),
            body: null,
        });

        await expect(retriever.fetchModel('https://models.accordproject.org/empty.cto')).rejects.toMatchObject({
            name: 'ExternalResourceFetchError',
            statusCode: 502,
        });

        (globalThis as any).fetch = jest.fn<any>().mockRejectedValue(new Error('ECONNRESET'));

        try {
            await retriever.fetchModel('https://models.accordproject.org/reset.cto');
        } catch (err) {
            expect(err).toBeInstanceOf(ExternalResourceFetchError);
            expect((err as ExternalResourceFetchError).statusCode).toBe(502);
            expect(isClientSafeError(err)).toBe(false);
        }
    });
});
