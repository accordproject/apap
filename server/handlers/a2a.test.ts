import { TaskState } from '@a2a-js/sdk';
import express from 'express';
import request from 'supertest';
import { SignJWT } from 'jose';
import type { AuthAdapter } from '../auth/types';
import { JwtAdapter } from '../auth/jwtAdapter';
import { NoneAdapter } from '../auth/noneAdapter';
import type { A2AConfig } from '../config';
import type { Database } from '../db/client';
import { ApapA2AService } from '../services/a2aService';
import { createA2AComponents } from './a2a';
import { PostgresTaskStore } from '../a2a/postgresTaskStore';

const jwt = {
    secret: 'a-demo-secret-that-is-at-least-32-characters',
    issuer: 'https://issuer.example.com/',
    audience: 'apap-a2a',
};

const config: A2AConfig = {
    authAdapter: 'hs256',
    publicBaseUrl: 'https://apap.example.com',
    hs256: jwt,
    rateLimit: { windowMs: 60_000, max: 120 },
    trustProxy: false,
    isProduction: false,
};

async function bearer(
    subject = 'agent-1',
    orgId?: string,
    scope = 'apap:templates:read',
): Promise<string> {
    const value = await new SignJWT({ scope, ...(orgId && { orgId }) })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(subject)
        .setIssuer(jwt.issuer)
        .setAudience(jwt.audience)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(new TextEncoder().encode(jwt.secret));
    return `Bearer ${value}`;
}

function buildApp(
    adapter: AuthAdapter = new JwtAdapter(jwt),
    service?: unknown,
    configOverrides: Partial<A2AConfig> = {},
) {
    const merged = { ...config, ...configOverrides };
    const components = createA2AComponents({} as Database, merged, adapter, {
        service: (service ?? new ApapA2AService({ listTemplates: async () => [{ id: 1 }] } as any)) as any,
    });
    const app = express();
    // Mirrors index.ts: req.ip, and therefore the limiter's bucket, depends on this.
    app.set('trust proxy', merged.trustProxy);
    app.use('/.well-known/agent-card.json', components.agentCardHandler);
    app.use('/a2a', components.router);
    return app;
}

const sendMessage = {
    jsonrpc: '2.0',
    id: 'request-1',
    method: 'SendMessage',
    params: {
        message: {
            messageId: 'message-1',
            role: 'ROLE_USER',
            parts: [{ data: { skillId: 'list-templates', input: {} }, mediaType: 'application/json' }],
        },
    },
};

describe('A2A Express integration', () => {

    test('wires the configured PostgreSQL store into task admission', async () => {
        const failure = new Error('Test admission failure');
        const save = jest.spyOn(PostgresTaskStore.prototype, 'save')
            .mockRejectedValue(failure);
        const load = jest.spyOn(PostgresTaskStore.prototype, 'load')
            .mockResolvedValue(undefined);
        const listTemplates = jest.fn().mockResolvedValue([]);
        const service = new ApapA2AService({ listTemplates } as any);
        const run = jest.spyOn(service, 'run');

        try {
            const app = buildApp(new JwtAdapter(jwt), service, {
                taskStore: 'postgres',
            });

            await request(app)
                .post('/a2a')
                .set('Authorization', await bearer())
                .set('A2A-Version', '1.0')
                .send(sendMessage);

            expect(save).toHaveBeenCalled();
            expect(save.mock.calls[0][0]).toEqual(
                expect.objectContaining({
                    id: expect.any(String),
                    contextId: expect.any(String),
                    status: expect.objectContaining({
                        state: TaskState.TASK_STATE_SUBMITTED,
                    }),
                }),
            );
            expect(run).not.toHaveBeenCalled();
            expect(listTemplates).not.toHaveBeenCalled();
        } finally {
            save.mockRestore();
            load.mockRestore();
            run.mockRestore();
        }
    });

    test('isolates concurrent HTTP requests when one fails initial PostgreSQL admission', async () => {
        const {
            getExecutionPhase,
            requiresOutcomeUncertaintyWarning,
        } = await import('../a2a/executionLifecycle');
        const { ServiceError } = await import('../services/errors');

        const realSave = PostgresTaskStore.prototype.save;
        const db = {
            transaction: jest.fn().mockRejectedValue(
                new ServiceError(
                    'TASKSTORE_CAPACITY_EXCEEDED',
                    503,
                    'Task storage capacity has been reached.',
                ),
            ),
        } as unknown as Database;

        let capturedAdmissionError: unknown;
        const storedTasks = new Map<string, any>();
        const save = jest.spyOn(PostgresTaskStore.prototype, 'save')
            .mockImplementation(async function (this: PostgresTaskStore, task, callContext) {
                const messageId = task.history?.[0]?.messageId;
                if (messageId === 'fail-msg') {
                    const failingStore = new PostgresTaskStore(db, () => 'owner');
                    try {
                        await realSave.call(failingStore, task, callContext);
                    } catch (err) {
                        capturedAdmissionError = err;
                        expect(getExecutionPhase()).toBe('PERSISTENCE_FAILED_BEFORE_EXECUTION');
                        expect(requiresOutcomeUncertaintyWarning()).toBe(false);
                        throw err;
                    }
                }
                storedTasks.set(task.id, structuredClone(task));
                return undefined;
            });
        const load = jest.spyOn(PostgresTaskStore.prototype, 'load')
            .mockImplementation(async (taskId) => storedTasks.get(taskId));
        const listTemplates = jest.fn().mockResolvedValue([{ id: 1 }]);
        const service = new ApapA2AService({ listTemplates } as any);

        try {
            const app = buildApp(new JwtAdapter(jwt), service, {
                taskStore: 'postgres',
            });
            const token = await bearer();

            const failingReq = request(app)
                .post('/a2a')
                .set('Authorization', token)
                .set('A2A-Version', '1.0')
                .send({
                    ...sendMessage,
                    id: 'req-fail',
                    params: {
                        message: {
                            ...sendMessage.params.message,
                            messageId: 'fail-msg',
                        },
                    },
                });

            const succeedingReq = request(app)
                .post('/a2a')
                .set('Authorization', token)
                .set('A2A-Version', '1.0')
                .send({
                    ...sendMessage,
                    id: 'req-ok',
                    params: {
                        message: {
                            ...sendMessage.params.message,
                            messageId: 'ok-msg',
                        },
                    },
                });

            const [, okResponse] = await Promise.all([failingReq, succeedingReq]);

            expect(capturedAdmissionError).toMatchObject({
                code: 'TASKSTORE_CAPACITY_EXCEEDED',
                statusCode: 503,
            });
            expect((capturedAdmissionError as Error).message)
                .not.toContain('may be uncertain');
            expect(okResponse.status).toBe(200);
            expect(okResponse.body.result.task.status.state).toBe('TASK_STATE_COMPLETED');
            expect(listTemplates).toHaveBeenCalledTimes(1);
        } finally {
            save.mockRestore();
            load.mockRestore();
        }
    });

    test('serves a public card from PUBLIC_BASE_URL without reflecting forwarded host', async () => {
        const response = await request(buildApp())
            .get('/.well-known/agent-card.json')
            .set('X-Forwarded-Host', 'attacker.example');

        expect(response.status).toBe(200);
        expect(response.body.supportedInterfaces[0].url).toBe('https://apap.example.com/a2a');
        expect(JSON.stringify(response.body)).not.toContain('attacker.example');
        expect(response.body.capabilities.streaming).toBe(false);
        expect(response.body.skills.map((skill: any) => skill.id)).not.toContain('create-agreement');
        expect(response.body.skills.find((skill: any) => skill.id === 'get-template').tags)
            .toEqual(['apap', 'templates']);
    });

    test('returns a static card when an adapter card hook fails', async () => {
        const adapter: AuthAdapter = {
            name: 'broken',
            securitySchemeName: 'Broken',
            authenticate: async () => { throw new Error('unused'); },
            describeScheme: () => { throw new Error('broken'); },
        };
        const response = await request(buildApp(adapter)).get('/.well-known/agent-card.json');
        expect(response.status).toBe(200);
        expect(response.body.supportedInterfaces[0].url).toBe('https://apap.example.com/a2a');
    });

    test('rejects unauthenticated requests at the HTTP boundary', async () => {
        const response = await request(buildApp())
            .post('/a2a')
            .set('A2A-Version', '1.0')
            .send(sendMessage);
        expect(response.status).toBe(401);
        expect(response.body).toEqual({
            error: { code: 'MISSING_TOKEN', message: 'A Bearer token is required.' },
        });
        expect(response.headers['www-authenticate']).toContain('invalid_token');
    });

    test('only exposes the documented HTTP methods', async () => {
        const card = await request(buildApp()).post('/.well-known/agent-card.json');
        const rpc = await request(buildApp())
            .get('/a2a')
            .set('Authorization', await bearer());

        expect(card.status).toBe(404);
        expect(rpc.status).toBe(404);
    });

    test('executes a valid authenticated JSON-RPC request to completion', async () => {
        const response = await request(buildApp())
            .post('/a2a')
            .set('Authorization', await bearer())
            .set('A2A-Version', '1.0')
            .send(sendMessage);

        expect(response.status).toBe(200);
        expect(response.body.jsonrpc).toBe('2.0');
        expect(response.body.result.task.status.state).toBe('TASK_STATE_COMPLETED');
        expect(response.body.result.task.artifacts[0].parts[0].data).toEqual([
            expect.objectContaining({ $class: 'org.accordproject.protocol@1.0.0.Template' }),
        ]);
    });

    test.each([
        ['get-template', 'apap:templates:read', 'getTemplateById'],
        ['get-agreement', 'apap:agreements:read', 'getAgreementById'],
        ['trigger-agreement', 'apap:trigger:invoke', 'triggerAgreement'],
    ])('rejects coerced %s identifiers over HTTP before execution', async (skillId, scope, operationName) => {
        const operation = jest.fn().mockResolvedValue({ ok: true });
        const app = buildApp(new JwtAdapter(jwt), new ApapA2AService({ [operationName]: operation } as any));
        const token = await bearer('agent-1', undefined, scope);
        for (const [index, id] of [true, [1], [2]].entries()) {
            const body = { ...sendMessage, id: `invalid-${index}`, params: { message: {
                messageId: `invalid-${skillId}-${index}`, role: 'ROLE_USER',
                parts: [{ data: { skillId, input: { id, ...(skillId === 'trigger-agreement' ? { request: {} } : {}) } }, mediaType: 'application/json' }],
            } } };
            const response = await request(app).post('/a2a').set('Authorization', token).set('A2A-Version', '1.0').send(body);
            expect(response.status).toBe(200);
            expect(response.body.result.task.status.state).toBe('TASK_STATE_REJECTED');
            expect(response.body.result.task.status.message.parts[0].data.error.code).toBe('INVALID_PAYLOAD');
        }
        expect(operation).not.toHaveBeenCalled();
    });

    test('rejects a skill when the principal lacks its exact scope', async () => {
        const response = await request(buildApp(new JwtAdapter(jwt), new ApapA2AService()))
            .post('/a2a')
            .set('Authorization', await bearer('agent-1', undefined, 'apap:agreements:read'))
            .set('A2A-Version', '1.0')
            .send(sendMessage);

        expect(response.status).toBe(200);
        expect(response.body.result.task.status.state).toBe('TASK_STATE_REJECTED');
        expect(response.body.result.task.status.message.parts[0].data.error).toEqual({
            code: 'INSUFFICIENT_SCOPE',
            message: 'The authenticated principal is not authorized for this operation.',
            details: {
                action: 'templates:list',
                requiredScope: 'apap:templates:read',
            },
        });
    });

    test('passes trigger input and authenticated org context to the shared-service facade', async () => {
        const triggerAgreement = jest.fn().mockResolvedValue({ response: 'ok', state: { count: 1 } });
        const service = new ApapA2AService({ triggerAgreement } as any);
        const triggerMessage = structuredClone(sendMessage);
        const triggerInput = { id: 3, request: { $class: 'org.example.Request', amount: 10 } };
        triggerMessage.params.message.parts[0].data = {
            skillId: 'trigger-agreement',
            input: triggerInput,
        };

        const response = await request(buildApp(new JwtAdapter(jwt), service))
            .post('/a2a')
            .set('Authorization', await bearer('agent-7', 'org-4', 'apap:trigger:invoke'))
            .set('A2A-Version', '1.0')
            .send(triggerMessage);

        expect(response.body.result.task.status.state).toBe('TASK_STATE_COMPLETED');
        expect(triggerAgreement).toHaveBeenCalledWith(
            expect.objectContaining({
                principal: expect.objectContaining({ sub: 'agent-7', orgId: 'org-4' }),
            }),
            3,
            triggerInput.request,
        );
    });

    test('isolates stored tasks by principal and organization', async () => {
        const app = buildApp();
        const created = await request(app)
            .post('/a2a')
            .set('Authorization', await bearer('agent-1', 'org-a'))
            .set('A2A-Version', '1.0')
            .send(sendMessage);
        const taskId = created.body.result.task.id;
        const getTaskRequest = {
            jsonrpc: '2.0',
            id: 'get-task-1',
            method: 'GetTask',
            params: { id: taskId },
        };

        const sameOwner = await request(app)
            .post('/a2a')
            .set('Authorization', await bearer('agent-1', 'org-a'))
            .set('A2A-Version', '1.0')
            .send(getTaskRequest);
        expect(sameOwner.body.result.id).toBe(taskId);

        const response = await request(app)
            .post('/a2a')
            .set('Authorization', await bearer('agent-1', 'org-b'))
            .set('A2A-Version', '1.0')
            .send(getTaskRequest);

        expect(response.status).toBe(200);
        expect(response.body.error.code).toBeLessThan(0);
        expect(response.body.result).toBeUndefined();
    });

    test('rejects payloads larger than 1MB', async () => {
        const response = await request(buildApp())
            .post('/a2a')
            .set('Authorization', await bearer())
            .set('Content-Type', 'application/json')
            .send(JSON.stringify({ ...sendMessage, padding: 'x'.repeat(1024 * 1024) }));
        expect(response.status).toBe(413);
    });
    test('keeps task buckets distinct when org and subject could concatenate alike', async () => {
        const app = buildApp();
        const created = await request(app)
            .post('/a2a')
            .set('Authorization', await bearer('acme:agent'))
            .set('A2A-Version', '1.0')
            .send(sendMessage);
        const taskId = created.body.result.task.id;
        expect(taskId).toBeTruthy();

        // {orgId: 'acme', sub: 'agent'} once joined to the same 'acme:agent'
        // key as {sub: 'acme:agent'}, letting this principal read those tasks.
        const collider = await request(app)
            .post('/a2a')
            .set('Authorization', await bearer('agent', 'acme'))
            .set('A2A-Version', '1.0')
            .send({ jsonrpc: '2.0', id: 'get-task-collision', method: 'GetTask', params: { id: taskId } });

        expect(collider.body.result).toBeUndefined();
        expect(collider.body.error.code).toBeLessThan(0);
    });
    test('rate-limits the authenticated route', async () => {
        const app = buildApp(new JwtAdapter(jwt), undefined, { rateLimit: { windowMs: 60_000, max: 2 } });
        const send = async () => request(app)
            .post('/a2a')
            .set('Authorization', await bearer())
            .set('A2A-Version', '1.0')
            .send(sendMessage);

        expect((await send()).status).toBe(200);
        expect((await send()).status).toBe(200);

        const limited = await send();
        expect(limited.status).toBe(429);
        expect(limited.body).toEqual({
            error: { code: 'RATE_LIMITED', message: 'Too many A2A requests.' },
        });
    });

    test('refuses an unauthenticated principal in production', async () => {
        const production = buildApp(new NoneAdapter(), undefined, { authAdapter: 'none', isProduction: true });
        const response = await request(production)
            .post('/a2a')
            .set('A2A-Version', '1.0')
            .send(sendMessage);

        expect(response.status).toBe(401);
        expect(response.body.error.code).toBe('UNAUTHENTICATED_PRINCIPAL');

        // The same adapter stays usable outside production.
        const development = buildApp(new NoneAdapter(), undefined, { authAdapter: 'none' });
        const allowed = await request(development)
            .post('/a2a')
            .set('A2A-Version', '1.0')
            .send(sendMessage);
        expect(allowed.status).toBe(200);
        expect(allowed.body.result.task.status.state).toBe('TASK_STATE_COMPLETED');
    });
    test('keys the rate limit per forwarded client when a proxy is trusted', async () => {
        const app = buildApp(new JwtAdapter(jwt), undefined, {
            rateLimit: { windowMs: 60_000, max: 1 },
            trustProxy: 1,
        });
        const send = async (forwardedFor: string) => request(app)
            .post('/a2a')
            .set('Authorization', await bearer())
            .set('X-Forwarded-For', forwardedFor)
            .set('A2A-Version', '1.0')
            .send(sendMessage);

        expect((await send('203.0.113.1')).status).toBe(200);
        // A different caller behind the same proxy must get its own bucket.
        expect((await send('203.0.113.2')).status).toBe(200);
        expect((await send('203.0.113.1')).status).toBe(429);
    });

    test('shares one bucket when no proxy is trusted', async () => {
        const app = buildApp(new JwtAdapter(jwt), undefined, {
            rateLimit: { windowMs: 60_000, max: 1 },
        });
        const send = async (forwardedFor: string) => request(app)
            .post('/a2a')
            .set('Authorization', await bearer())
            .set('X-Forwarded-For', forwardedFor)
            .set('A2A-Version', '1.0')
            .send(sendMessage);

        expect((await send('203.0.113.1')).status).toBe(200);
        // Untrusted forwarded headers are ignored, so this is the same bucket.
        expect((await send('203.0.113.2')).status).toBe(429);
    });
});
