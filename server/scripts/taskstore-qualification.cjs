if (process.env.APAP_TASKSTORE_DISPOSABLE !== '1') {
    throw new Error('Use only a dedicated disposable qualification database.');
}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const postgres = require('postgres');
const { drizzle } = require('drizzle-orm/postgres-js');
const { migrate } = require('drizzle-orm/postgres-js/migrator');

const {
    Task,
    TaskState,
} = require('@a2a-js/sdk');

const {
    ServerCallContext,
    InMemoryTaskStore,
} = require('@a2a-js/sdk/server');

const {
    PostgresTaskStore,
} = require('../dist/a2a/postgresTaskStore.js');

const {
    AuthenticatedPrincipal,
} = require('../dist/auth/types.js');

const schema = require('../dist/db/schema.js');

const evidence = process.env.APAP_TASKSTORE_EVIDENCE;
const freshUrl = process.env.POSTGRES_URL;
const parsedUrl = new URL(freshUrl);

assert.equal(parsedUrl.hostname, '127.0.0.1');
assert.equal(parsedUrl.pathname, '/apap_fresh');
assert.equal(parsedUrl.username, 'apap_test');

const results = [];
const clients = new Set();

function connect(database = 'apap_fresh') {
    assert.ok([
        'apap_fresh',
        'apap_push',
        'apap_upgrade',
    ].includes(database));

    const url = new URL(freshUrl);
    url.pathname = '/' + database;

    const client = postgres(url.toString(), {
        max: 1,
        connect_timeout: 5,
    });

    clients.add(client);

    return {
        client,
        db: drizzle({
            client,
            schema,
            casing: 'snake_case',
        }),
    };
}

async function close(connection) {
    await connection.client.end({ timeout: 5 });
    clients.delete(connection.client);
}

async function test(name, fn) {
    const started = Date.now();

    try {
        await fn();

        results.push({
            name,
            status: 'PASS',
            durationMs: Date.now() - started,
        });

        console.log('PASS:', name);
    } catch (error) {
        results.push({
            name,
            status: 'FAIL',
            message: error.message,
            durationMs: Date.now() - started,
        });

        console.error('FAIL:', name);
        throw error;
    }
}

const ownerResolver = context => JSON.stringify([
    context.user.orgId ?? null,
    context.user.sub,
]);

function context(sub = 'agent-a', org = 'org-a', tenant = 'tenant-a') {
    return new ServerCallContext({
        user: new AuthenticatedPrincipal(sub, org, [], [], {}),
        tenant,
    });
}

const owner = context();
const otherSubject = context('agent-b');
const otherOrg = context('agent-a', 'org-b');
const otherTenant = context('agent-a', 'org-a', 'tenant-b');

function task(
    id,
    state = 'TASK_STATE_COMPLETED',
    timestamp = '2026-12-15T10:00:00Z',
    contextId = 'conversation-1',
) {
    return Task.fromJSON({
        id,
        contextId,
        status: {
            state,
            timestamp,
        },
        history: [{
            messageId: 'message-' + id,
            role: 'ROLE_USER',
            parts: [{ text: 'Example request' }],
        }],
        artifacts: [{
            artifactId: 'artifact-' + id,
            parts: [
                { text: 'Example result' },
                { data: { verified: true } },
            ],
        }],
        metadata: { label: id },
    });
}

function listParams(overrides = {}) {
    return {
        tenant: '',
        contextId: '',
        status: undefined,
        pageSize: 50,
        pageToken: '',
        statusTimestampAfter: undefined,
        includeArtifacts: true,
        ...overrides,
    };
}

function store(connection, options = {}) {
    return new PostgresTaskStore(
        connection.db,
        ownerResolver,
        options,
    );
}

async function reset(connection) {
    // Only runs against the disposable qualification database.
    await connection.client`TRUNCATE TABLE "A2ATask"`;
}

async function inspectTaskSchema(connection) {
    const columns = await connection.client`
        SELECT column_name, data_type, is_nullable
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'A2ATask'
        ORDER BY ordinal_position
    `;

    const indexes = await connection.client`
        SELECT indexname, indexdef
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND tablename = 'A2ATask'
        ORDER BY indexname
    `;

    assert.equal(columns.length, 8);
    assert.equal(indexes.length, 3);

    assert.ok(indexes.some(
        i => i.indexdef.includes('UNIQUE')
            && i.indexdef.includes('tenant_key, owner_key, task_id')
    ));

    const featureTypes = await connection.client`
        SELECT e.enumlabel
        FROM pg_enum e
        JOIN pg_type t ON t.oid = e.enumtypid
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public' AND t.typname = 'FeatureType'
        ORDER BY e.enumsortorder
    `;
    assert.ok(featureTypes.some(
        e => e.enumlabel === 'AGREEMENT_LEGAL_CONTEXT'
    ));
    return { columns, indexes, featureTypes };
}

async function main() {
    let a = connect();
    const b = connect();

    await test('Fresh migration and schema push create equivalent task tables', async () => {
        const pushed = connect('apap_push');

        try {
            assert.deepEqual(
                await inspectTaskSchema(a),
                await inspectTaskSchema(pushed),
            );
        } finally {
            await close(pushed);
        }
    });

    await test('Upgrade existing database preserves existing rows', async () => {
        const upgrade = connect('apap_upgrade');
        const folder = fs.mkdtempSync(
            path.join(os.tmpdir(), 'apap-old-migrations-')
        );

        try {
            const journal = JSON.parse(
                fs.readFileSync('drizzle/meta/_journal.json', 'utf8')
            );

            const taskStoreMigrations = journal.entries.filter(
                entry => /^\d+_a2a_task_store$/.test(entry.tag)
            );

            assert.equal(
                taskStoreMigrations.length,
                1,
                'Expected exactly one TaskStore migration.',
            );

            const taskStoreIndex = journal.entries.indexOf(
                taskStoreMigrations[0]
            );

            assert.ok(
                taskStoreIndex > 0,
                'Expected migrations preceding the TaskStore migration.',
            );

            const oldEntries = journal.entries.slice(0, taskStoreIndex);

            fs.mkdirSync(path.join(folder, 'meta'));

            fs.writeFileSync(
                path.join(folder, 'meta', '_journal.json'),
                JSON.stringify({
                    ...journal,
                    entries: oldEntries,
                }),
            );

            for (const entry of oldEntries) {
                fs.copyFileSync(
                    path.join('drizzle', entry.tag + '.sql'),
                    path.join(folder, entry.tag + '.sql'),
                );
            }

            await migrate(upgrade.db, {
                migrationsFolder: folder,
            });

            const model = { test: true };

            await upgrade.client`
                INSERT INTO "SharedModel" ("uri", "model")
                VALUES (
                    'urn:test:preserve-existing-row',
                    ${JSON.stringify(model)}::json
                )
            `;

            await migrate(upgrade.db, {
                migrationsFolder: 'drizzle',
            });

            const rows = await upgrade.client`
                SELECT uri, model FROM "SharedModel"
                WHERE uri = 'urn:test:preserve-existing-row'
            `;

            assert.equal(rows.length, 1);
            assert.deepEqual(rows[0].model, model);

            assert.deepEqual(
                await inspectTaskSchema(upgrade),
                await inspectTaskSchema(a),
            );
        } finally {
            fs.rmSync(folder, { recursive: true, force: true });
            await close(upgrade);
        }
    });

    await test('Save and load preserve complete task data', async () => {
        const value = task('persistent-task');

        await store(a).save(value, owner);

        assert.deepEqual(
            await store(a).load(value.id, owner),
            value,
        );
    });

    await test('Task survives connection closure and reconnection', async () => {
        await close(a);
        a = connect();

        assert.deepEqual(
            await store(a).load('persistent-task', owner),
            task('persistent-task'),
        );
    });

    await test('Independent connection retrieves persisted task', async () => {
        assert.deepEqual(
            await store(b).load('persistent-task', owner),
            task('persistent-task'),
        );
    });

    await test('Subject, organization and tenant isolation', async () => {
        for (const scope of [
            otherSubject,
            otherOrg,
            otherTenant,
        ]) {
            assert.equal(
                await store(b).load('persistent-task', scope),
                undefined,
            );

            const response = await store(b).list(
                listParams(),
                scope,
            );

            assert.equal(response.totalSize, 0);
            assert.deepEqual(response.tasks, []);
        }
    });

    await test('Same task ID under different owners does not overwrite original', async () => {
        const value = task('persistent-task');

        value.metadata = { differentOwner: true };

        await store(b).save(value, otherSubject);

        assert.deepEqual(
            await store(a).load(value.id, owner),
            task(value.id),
        );

        assert.deepEqual(
            await store(b).load(value.id, otherSubject),
            value,
        );
    });

    await test('Existing task update replaces payload without adding a row', async () => {
        const value = task(
            'persistent-task',
            'TASK_STATE_FAILED',
        );

        await store(a).save(value, owner);

        assert.deepEqual(
            await store(b).load(value.id, owner),
            value,
        );

        const [row] = await a.client`
            SELECT count(*)::integer AS count
            FROM "A2ATask"
        `;

        assert.equal(row.count, 2);
    });

    await test('Missing principal is rejected', async () => {
        await assert.rejects(
            store(a).load(
                'persistent-task',
                new ServerCallContext(),
            ),
            { code: 'TASKSTORE_OWNER_REQUIRED' },
        );
    });

    await test('Returned task mutations do not modify stored data', async () => {
        const loaded = await store(a).load(
            'persistent-task',
            owner,
        );

        loaded.metadata = { modified: true };

        const reloaded = await store(a).load(
            'persistent-task',
            owner,
        );

        assert.notDeepEqual(loaded, reloaded);
    });

    await test('SDK binary artifact serialization', async () => {
        const value = Task.fromJSON({
            id: 'binary-task',
            contextId: 'binary-context',
            status: { state: 'TASK_STATE_COMPLETED' },
            artifacts: [{
                artifactId: 'binary-artifact',
                parts: [{
                    raw: 'AAEC/w==',
                    mediaType: 'application/octet-stream',
                }],
            }],
        });

        const part = value.artifacts[0].parts[0];

        assert.ok(
            part.content,
            'SDK did not decode binary fixture'
        );

        assert.ok(
            part.content.value instanceof Uint8Array,
            'Fixture must contain binary bytes'
        );

        assert.deepEqual(
            Array.from(part.content.value),
            [0, 1, 2, 255],
        );

        await store(a).save(value, owner);

        assert.deepEqual(
            await store(b).load(value.id, owner),
            value,
        );
    });

    await reset(a);

    await test('List filtering and pagination match SDK in-memory store', async () => {
        const memory = new InMemoryTaskStore(ownerResolver);
        const persistent = store(a);

        const fixtures = [
            task('a'),
            task('b'),
            task(
                'c',
                'TASK_STATE_WORKING',
                '2026-12-15T11:00:00Z',
            ),
            task(
                'd',
                'TASK_STATE_FAILED',
                '2026-12-15T09:00:00Z',
                'conversation-2',
            ),
        ];

        for (const value of fixtures) {
            await memory.save(value, owner);
            await persistent.save(value, owner);
        }

        const cases = [
            {},
            { includeArtifacts: false },
            { contextId: 'conversation-2' },
            { status: TaskState.TASK_STATE_COMPLETED },
            { status: TaskState.TASK_STATE_WORKING },
            {
                statusTimestampAfter:
                    '2026-12-15T10:00:00Z',
            },
            { pageSize: 1 },
            { pageSize: 2 },
            { pageSize: undefined },
            { contextId: 'missing-context' },
        ];

        for (const overrides of cases) {
            const params = listParams(overrides);

            assert.deepEqual(
                await persistent.list(params, owner),
                await memory.list(params, owner),
            );
        }

        let token = '';
        const visited = [];

        do {
            const params = listParams({
                pageSize: 1,
                pageToken: token,
            });

            const actual = await persistent.list(params, owner);
            const expected = await memory.list(params, owner);

            assert.deepEqual(actual, expected);
            assert.equal(actual.totalSize, 4);

            visited.push(...actual.tasks.map(t => t.id));
            token = actual.nextPageToken;

            assert.ok(visited.length <= fixtures.length);
        } while (token);

        assert.deepEqual(visited, ['c', 'b', 'a', 'd']);

        const staleCursor = Buffer.from(
            '2026-12-15T10:00:00Z|missing-task'
        ).toString('base64');

        assert.deepEqual(
            await persistent.list(
                listParams({ pageToken: staleCursor }),
                owner,
            ),
            await memory.list(
                listParams({ pageToken: staleCursor }),
                owner,
            ),
        );
    });

    await test('Malformed cursor and invalid page sizes rejected', async () => {
        const persistent = store(a);

        await assert.rejects(
            persistent.list(
                listParams({
                    pageToken: Buffer.from(
                        'no-separator'
                    ).toString('base64'),
                }),
                owner,
            ),
            /Invalid page token/,
        );

        for (const pageSize of [0, -1, 101, 1.5]) {
            await assert.rejects(
                persistent.list(
                    listParams({ pageSize }),
                    owner,
                ),
                /Page size/,
            );
        }
    });

    await reset(a);

    await test('Terminal retention hides expired tasks and preserves active tasks', async () => {
        const persistent = store(a);

        const terminalStates = [
            'TASK_STATE_COMPLETED',
            'TASK_STATE_FAILED',
            'TASK_STATE_CANCELED',
            'TASK_STATE_REJECTED',
        ];

        const activeStates = [
            'TASK_STATE_SUBMITTED',
            'TASK_STATE_WORKING',
            'TASK_STATE_INPUT_REQUIRED',
            'TASK_STATE_AUTH_REQUIRED',
        ];

        for (const state of [...terminalStates, ...activeStates]) {
            await persistent.save(task(state, state), owner);
        }

        await a.client`
            UPDATE "A2ATask"
            SET updated_at = now() - interval '2 days'
        `;

        for (const state of terminalStates) {
            assert.equal(
                await persistent.load(state, owner),
                undefined,
            );
        }

        for (const state of activeStates) {
            assert.ok(await persistent.load(state, owner));
        }

        assert.equal(
            (await persistent.list(listParams(), owner)).totalSize,
            4,
        );

        await persistent.save(task('cleanup-trigger'), owner);

        const [row] = await a.client`
            SELECT count(*)::integer AS count
            FROM "A2ATask"
        `;

        assert.equal(row.count, 5);
    });

    await reset(a);

    await test('Payload size limit rejects oversized UTF-8 data', async () => {
        const persistent = store(a, {
            maxPayloadBytes: 1024,
        });

        const value = task('large-payload');

        value.metadata = {
            data: '\u20ac'.repeat(1024),
        };

        await assert.rejects(
            persistent.save(value, owner),
            { code: 'TASKSTORE_PAYLOAD_TOO_LARGE' },
        );

        assert.equal(
            await persistent.load(value.id, owner),
            undefined,
        );
    });

    await reset(a);

    await test('Capacity limit rejects new tasks but permits updates', async () => {
        const persistent = store(a, {
            maxTasks: 2,
        });

        await persistent.save(task('one'), owner);
        await persistent.save(task('two'), owner);

        await assert.rejects(
            persistent.save(task('three'), owner),
            { code: 'TASKSTORE_CAPACITY_EXCEEDED' },
        );

        const updated = task('one', 'TASK_STATE_FAILED');

        await persistent.save(updated, owner);

        assert.deepEqual(
            await persistent.load('one', owner),
            updated,
        );

        const [row] = await a.client`
            SELECT count(*)::integer AS count
            FROM "A2ATask"
        `;

        assert.equal(row.count, 2);
    });

    await reset(a);

    await test('Concurrent independent connections cannot exceed capacity', async () => {
        const first = store(a, { maxTasks: 1 });
        const second = store(b, { maxTasks: 1 });

        const outcomes = await Promise.allSettled([
            first.save(task('race-a'), owner),
            second.save(task('race-b'), otherTenant),
        ]);

        const successful = outcomes.filter(
            r => r.status === 'fulfilled'
        );

        const rejected = outcomes.filter(
            r => r.status === 'rejected'
        );

        assert.equal(successful.length, 1);
        assert.equal(rejected.length, 1);

        assert.equal(
            rejected[0].reason.code,
            'TASKSTORE_CAPACITY_EXCEEDED',
        );

        const [row] = await a.client`
            SELECT count(*)::integer AS count
            FROM "A2ATask"
        `;

        assert.equal(row.count, 1);
    });

    await test('Invalid storage configuration rejected', async () => {
        for (const options of [
            { maxTasks: 0 },
            { maxPayloadBytes: -1 },
            { retentionMs: Infinity },
            { maxTasks: 1.5 },
        ]) {
            assert.throws(
                () => store(a, options),
                { code: 'INVALID_TASKSTORE_CONFIGURATION' },
            );
        }
    });
    await reset(a);

    await test('HTTP task persists across independently created applications', async () => {
        const express = require('express');
        const request = require('supertest');
        const { SignJWT } = require('jose');

        const {
            createA2AComponents,
            resolvePrincipalOwner,
        } = require('../dist/handlers/a2a.js');

        const {
            JwtAdapter,
        } = require('../dist/auth/jwtAdapter.js');

        const {
            ApapA2AService,
        } = require('../dist/services/a2aService.js');

        const jwt = {
            secret: 'local-test-secret-at-least-32-characters',
            issuer: 'https://issuer.example.com/',
            audience: 'apap-a2a',
        };

        const config = {
            authAdapter: 'hs256',
            publicBaseUrl: 'https://apap.example.com',
            hs256: jwt,
            rateLimit: { windowMs: 60000, max: 120 },
            trustProxy: false,
            isProduction: false,
        };

        let invocationCount = 0;

        function buildApp(connection, persistent = true, limits = {}, operations = {}) {
            const app = express();

            const service = new ApapA2AService({
                listTemplates: async () => {
                    invocationCount++;
                    return [{ id: 1 }];
                },
                ...operations,
            });

            const components = createA2AComponents(
                connection.db,
                require('../dist/config.js').loadA2AConfig({
                    NODE_ENV: 'test',
                    AUTH_ADAPTER: 'hs256',
                    PUBLIC_BASE_URL: config.publicBaseUrl,
                    A2A_JWT_SECRET: jwt.secret,
                    A2A_JWT_ISSUER: jwt.issuer,
                    A2A_JWT_AUDIENCE: jwt.audience,
                    A2A_TASK_STORE: persistent ? 'postgres' : 'memory',
                    ...limits,
                }),
                new JwtAdapter(jwt),
                {
                    service,

                },
            );

            app.set('trust proxy', false);
            app.use('/a2a', components.router);

            return app;
        }

        async function bearer(sub, orgId, scope = 'apap:templates:read') {
            const token = await new SignJWT({
                scope,
                orgId,
            })
                .setProtectedHeader({ alg: 'HS256' })
                .setSubject(sub)
                .setIssuer(jwt.issuer)
                .setAudience(jwt.audience)
                .setIssuedAt()
                .setExpirationTime('5m')
                .sign(Buffer.from(jwt.secret));

            return 'Bearer ' + token;
        }

        async function rpc(app, token, method, params) {
            return request(app)
                .post('/a2a')
                .set('Authorization', token)
                .set('A2A-Version', '1.0')
                .send({
                    jsonrpc: '2.0',
                    id: 'qualification-request',
                    method,
                    params,
                });
        }

        const token = await bearer('http-agent', 'http-org');

        const send = {
            message: {
                messageId: 'http-message',
                role: 'ROLE_USER',
                parts: [{
                    data: {
                        skillId: 'list-templates',
                        input: {},
                    },
                    mediaType: 'application/json',
                }],
            },
        };

        const created = await rpc(
            buildApp(a),
            token,
            'SendMessage',
            send,
        );

        assert.equal(created.status, 200);

        assert.equal(
            created.body.result?.task?.status?.state,
            'TASK_STATE_COMPLETED',
            JSON.stringify(created.body),
        );

        const id = created.body.result.task.id;

        assert.ok(id);
        assert.equal(invocationCount, 1);

        // Destroy the original database client and create
        // another application with an independent connection.
        await close(a);
        a = connect();

        const restarted = buildApp(a);

        const retrieved = await rpc(
            restarted,
            token,
            'GetTask',
            { id },
        );

        assert.equal(retrieved.status, 200);
        assert.equal(retrieved.body.result?.id, id);

        assert.equal(
            retrieved.body.result.status.state,
            'TASK_STATE_COMPLETED',
        );

        assert.deepEqual(
            retrieved.body.result.artifacts,
            created.body.result.task.artifacts,
        );

        assert.equal(invocationCount, 1);

        for (const foreignToken of [
            await bearer('different-agent', 'http-org'),
            await bearer('http-agent', 'different-org'),
        ]) {
            const denied = await rpc(
                restarted,
                foreignToken,
                'GetTask',
                { id },
            );

            assert.ok(denied.body.error);
            assert.equal(denied.body.result, undefined);
        }

        // Omitting the override must retain the original
        // process-local in-memory behavior.
        const defaultApp = buildApp(b, false);

        const defaultLookup = await rpc(
            defaultApp,
            token,
            'GetTask',
            { id },
        );

        assert.ok(defaultLookup.body.error);
        assert.equal(defaultLookup.body.result, undefined);

        console.log('HTTP persistence, authorization and default-store compatibility verified.');

        // Actual PostgreSQL capacity rejection.
        await reset(a);

        await store(a, { maxTasks: 1 }).save(
            task('occupied-capacity'),
            owner,
        );

        let mutationCalls = 0;

        const triggerToken = await bearer(
            'http-agent',
            'http-org',
            'apap:trigger:invoke',
        );

        const trigger = {
            message: {
                messageId: 'trigger-safety-test',
                role: 'ROLE_USER',
                parts: [{
                    data: {
                        skillId: 'trigger-agreement',
                        input: {
                            id: 3,
                            request: {
                                $class: 'org.example.Request',
                                amount: 10,
                            },
                        },
                    },
                    mediaType: 'application/json',
                }],
            },
        };

        const rejected = await rpc(
            buildApp(a, true, {
                A2A_TASK_STORE_MAX_TASKS: '1',
            }, {
                triggerAgreement: async () => {
                    mutationCalls++;
                    return { response: 'ok', state: {} };
                },
            }),
            triggerToken,
            'SendMessage',
            trigger,
        );

        assert.equal(mutationCalls, 0);
        assert.ok(rejected.body.error, JSON.stringify(rejected.body));

        const [capacityRow] = await a.client`
            SELECT count(*)::integer AS count FROM "A2ATask"
        `;

        assert.equal(capacityRow.count, 1);

        console.log('Real capacity rejection prevents mutation: PASS');

        // Actual PostgreSQL oversized result rejection.
        await reset(a);

        const oversized = await rpc(
            buildApp(a, true, {
                A2A_TASK_STORE_MAX_PAYLOAD_BYTES: '4096',
            }, {
                triggerAgreement: async () => {
                    mutationCalls++;
                    return {
                        response: 'x'.repeat(16384),
                        state: {},
                    };
                },
            }),
            triggerToken,
            'SendMessage',
            trigger,
        );

        assert.equal(mutationCalls, 1);

        assert.ok(
            oversized.body.error,
            JSON.stringify(oversized.body),
        );

        assert.match(
            oversized.body.error.message,
            /before retrying/,
        );

        const rows = await a.client`
            SELECT task_id, state FROM "A2ATask"
        `;

        assert.equal(rows.length, 1);

        assert.ok(
            oversized.body.error.message.includes(rows[0].task_id),
            'The error must identify the persisted task.',
        );

        assert.notEqual(
            rows[0].state,
            String(TaskState.TASK_STATE_COMPLETED),
        );

        console.log('Real result rejection reports uncertain outcome: PASS');

        await reset(a);
    });

}

(async () => {
    let failed = false;

    try {
        await main();
    } catch (error) {
        failed = true;
        console.error(error);
    } finally {
        const cleanup = await Promise.allSettled(
            Array.from(clients).map(
                client => client.end({ timeout: 5 })
            )
        );

        if (cleanup.some(r => r.status === 'rejected')) {
            failed = true;
            console.error('Database client cleanup failed.');
        }

        const summary = {
            passed: results.filter(r => r.status === 'PASS').length,
            failed: results.filter(r => r.status === 'FAIL').length,
            complete: !failed,
            results,
        };

        fs.writeFileSync(
            path.join(evidence, 'taskstore-qualification.json'),
            JSON.stringify(summary, null, 2),
        );

        console.log(JSON.stringify(summary, null, 2));

        if (failed) process.exitCode = 1;
    }
})();