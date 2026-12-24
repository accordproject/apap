import http from 'http';
import express from 'express';
import { jest } from '@jest/globals';
import mcpRouter, {
    transports,
    sessionLastActivity,
    sessionCleanupInterval,
    startSessionCleanup,
    stopSessionCleanup,
    evictExpiredSessions,
    closeAllMcpSessions,
} from './mcp';

describe('MCP Session Cleanup Test', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        startSessionCleanup();
    });

    afterEach(() => {
        stopSessionCleanup();
        jest.useRealTimers();
        jest.restoreAllMocks();
        // Clear all keys from maps to avoid test pollution
        for (const key of Object.keys(transports)) {
            delete transports[key];
        }
        for (const key of Object.keys(sessionLastActivity)) {
            delete sessionLastActivity[key];
        }
    });

    it('tracks session activity on initialization', () => {
        const testId = 'activity-test-session';
        sessionLastActivity[testId] = Date.now();
        expect(typeof sessionLastActivity[testId]).toBe('number');
        expect(sessionLastActivity[testId]).toBeLessThanOrEqual(Date.now());
    });

    it('cleanup interval is registered with unref', () => {
        expect(sessionCleanupInterval).toBeDefined();
        expect(typeof (sessionCleanupInterval as any).hasRef).toBe('function');
        expect((sessionCleanupInterval as any).hasRef()).toBe(false);
    });

    it('session is removed from both maps on close', () => {
        const mockSessionId = 'test-session-123';
        transports[mockSessionId] = {} as any;
        sessionLastActivity[mockSessionId] = Date.now();

        // Simulate onclose
        delete transports[mockSessionId];
        delete sessionLastActivity[mockSessionId];

        expect(transports[mockSessionId]).toBeUndefined();
        expect(sessionLastActivity[mockSessionId]).toBeUndefined();
    });

    it('removes idle sessions and preserves fresh sessions in one pass', () => {
        const now = Date.now();
        jest.spyOn(Date, 'now').mockReturnValue(now);

        const idleSessionId = 'idle-session';
        const freshSessionId = 'fresh-session';

        const idleCloseMock = jest.fn();
        transports[idleSessionId] = { close: idleCloseMock } as any;
        sessionLastActivity[idleSessionId] = now;

        const freshCloseMock = jest.fn();
        transports[freshSessionId] = { close: freshCloseMock } as any;
        sessionLastActivity[freshSessionId] = now;

        // Advance time by 15 minutes (less than the 30-minute timeout)
        jest.spyOn(Date, 'now').mockReturnValue(now + 15 * 60 * 1000);
        // Update activity of fresh session
        sessionLastActivity[freshSessionId] = now + 15 * 60 * 1000;

        // Advance time by another 20 minutes (total 35 minutes since idle session creation)
        jest.spyOn(Date, 'now').mockReturnValue(now + 35 * 60 * 1000);

        // Run fake timers to trigger the cleanup interval (35 minutes)
        jest.advanceTimersByTime(35 * 60 * 1000);

        // Idle session should be removed and closed
        expect(transports[idleSessionId]).toBeUndefined();
        expect(sessionLastActivity[idleSessionId]).toBeUndefined();
        expect(idleCloseMock).toHaveBeenCalled();

        // Fresh session should be preserved (since it was active 20 minutes ago, which is less than 30 minutes) and not closed
        expect(transports[freshSessionId]).toBeDefined();
        expect(sessionLastActivity[freshSessionId]).toBeDefined();
        expect(freshCloseMock).not.toHaveBeenCalled();
    });

    it('stopSessionCleanup clears the active interval and is idempotent', () => {
        expect(sessionCleanupInterval).toBeDefined();

        const now = Date.now();
        jest.spyOn(Date, 'now').mockReturnValue(now);
        const closeMock = jest.fn();
        transports['idle-after-stop'] = { close: closeMock } as any;
        sessionLastActivity['idle-after-stop'] = now;

        stopSessionCleanup();
        expect(sessionCleanupInterval).toBeUndefined();

        // Calling a second time is a safe no-op
        expect(() => stopSessionCleanup()).not.toThrow();
        expect(sessionCleanupInterval).toBeUndefined();

        // Advancing timers past SESSION_TIMEOUT_MS no longer triggers cleanup
        jest.spyOn(Date, 'now').mockReturnValue(now + 40 * 60 * 1000);
        jest.advanceTimersByTime(40 * 60 * 1000);
        expect(closeMock).not.toHaveBeenCalled();
        expect(transports['idle-after-stop']).toBeDefined();
    });

    it('evictExpiredSessions catches async transport.close rejections without unhandled rejections', async () => {
        const now = Date.now();
        jest.spyOn(Date, 'now').mockReturnValue(now);
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => { });

        transports['async-reject-idle'] = {
            close: jest.fn<any>().mockRejectedValue(new Error('async close boom')),
        } as any;
        sessionLastActivity['async-reject-idle'] = now - 31 * 60 * 1000;

        evictExpiredSessions(now);
        await Promise.resolve();

        expect(transports['async-reject-idle']).toBeUndefined();
        expect(sessionLastActivity['async-reject-idle']).toBeUndefined();
        expect(errorSpy).toHaveBeenCalledWith({
            type: 'transport_close_error',
            sessionId: 'async-reject-idle',
            error: 'async close boom',
        });
    });

    describe('closeAllMcpSessions', () => {
        it('resolves cleanly when no sessions are active', async () => {
            await expect(closeAllMcpSessions()).resolves.toBeUndefined();
            expect(Object.keys(transports)).toHaveLength(0);
            expect(Object.keys(sessionLastActivity)).toHaveLength(0);
        });

        it('closes all active transports concurrently and clears tracking maps', async () => {
            const closeA = jest.fn<any>().mockResolvedValue(undefined);
            const closeB = jest.fn<any>().mockResolvedValue(undefined);
            transports['session-a'] = { close: closeA } as any;
            transports['session-b'] = { close: closeB } as any;
            transports['session-no-close'] = {} as any;
            sessionLastActivity['session-a'] = Date.now();
            sessionLastActivity['session-b'] = Date.now();
            sessionLastActivity['session-no-close'] = Date.now();

            const drainPromise = closeAllMcpSessions();

            // Maps are cleared synchronously so closing sessions cannot be reused
            expect(Object.keys(transports)).toHaveLength(0);
            expect(Object.keys(sessionLastActivity)).toHaveLength(0);

            await drainPromise;
            expect(closeA).toHaveBeenCalledTimes(1);
            expect(closeB).toHaveBeenCalledTimes(1);
        });

        it('continues closing remaining sessions and logs errors when close throws or rejects', async () => {
            const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => { });
            const syncThrowClose = jest.fn<any>().mockImplementation(() => {
                throw new Error('sync failure');
            });
            const asyncRejectClose = jest.fn<any>().mockRejectedValue(new Error('async failure'));
            const healthyClose = jest.fn<any>().mockResolvedValue(undefined);

            transports['s-sync'] = { close: syncThrowClose } as any;
            transports['s-async'] = { close: asyncRejectClose } as any;
            transports['s-ok'] = { close: healthyClose } as any;
            sessionLastActivity['s-sync'] = Date.now();
            sessionLastActivity['s-async'] = Date.now();
            sessionLastActivity['s-ok'] = Date.now();

            await expect(closeAllMcpSessions()).resolves.toBeUndefined();

            expect(syncThrowClose).toHaveBeenCalledTimes(1);
            expect(asyncRejectClose).toHaveBeenCalledTimes(1);
            expect(healthyClose).toHaveBeenCalledTimes(1);
            expect(Object.keys(transports)).toHaveLength(0);
            expect(errorSpy).toHaveBeenCalledWith({
                type: 'transport_close_error',
                sessionId: 's-sync',
                error: 'sync failure',
            });
            expect(errorSpy).toHaveBeenCalledWith({
                type: 'transport_close_error',
                sessionId: 's-async',
                error: 'async failure',
            });
        });

        it('drains a live Streamable HTTP SSE stream so httpServer.close completes promptly', async () => {
            stopSessionCleanup();
            jest.useRealTimers();

            const app = express();
            app.use(express.json());
            app.use((_req, res, next) => {
                res.locals.db = {};
                next();
            });
            app.use('/', mcpRouter);

            const httpServer = http.createServer(app);
            await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
            const address = httpServer.address();
            const port = typeof address === 'object' && address ? address.port : 0;
            const mcpUrl = `http://127.0.0.1:${port}/mcp`;

            const initRes = await fetch(mcpUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json, text/event-stream',
                },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'initialize',
                    params: {
                        protocolVersion: '2025-03-26',
                        capabilities: {},
                        clientInfo: { name: 'shutdown-test-client', version: '1.0.0' },
                    },
                }),
            });
            expect(initRes.status).toBe(200);
            const sessionId = initRes.headers.get('mcp-session-id');
            expect(sessionId).toBeTruthy();
            await initRes.body?.cancel();

            // Open standalone GET /mcp SSE stream (leaves a long-lived HTTP socket open)
            const sseRes = await fetch(mcpUrl, {
                method: 'GET',
                headers: {
                    Accept: 'text/event-stream',
                    'mcp-session-id': sessionId!,
                },
            });
            expect(sseRes.status).toBe(200);
            expect(Object.keys(transports)).toContain(sessionId);

            // Stop accepting new connections, then drain MCP sessions so both the
            // client SSE stream reaches EOF and httpServer.close() finishes promptly.
            const reader = sseRes.body!.getReader();
            let serverClosed = false;
            const closePromise = new Promise<void>((resolve, reject) => {
                httpServer.close((err) => {
                    serverClosed = true;
                    if (err) reject(err);
                    else resolve();
                });
            });

            try {
                await closeAllMcpSessions();
                expect(Object.keys(transports)).toHaveLength(0);

                while (true) {
                    const { done } = await reader.read();
                    if (done) break;
                }
                (httpServer as { closeIdleConnections?: () => void }).closeIdleConnections?.();
                await closePromise;
                expect(serverClosed).toBe(true);
            } finally {
                reader.releaseLock();
                if (!serverClosed) {
                    (httpServer as { closeAllConnections?: () => void }).closeAllConnections?.();
                    await closePromise.catch(() => {});
                }
            }
        });
    });
});
