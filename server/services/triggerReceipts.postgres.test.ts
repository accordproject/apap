import { randomBytes } from 'crypto';
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { ModelManager } from '@accordproject/concerto-core';
import { TemplateArchiveProcessor } from '@accordproject/template-engine';
import { eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { AuthenticatedPrincipal } from '../auth/types';
import type { Database } from '../db/client';
import * as schema from '../db/schema';
import { TriggerExecutionReceipt as Receipt } from '../db/triggerReceiptSchema';
import * as templateBuilder from '../handlers/templatebuilder';
import { triggerAgreement } from './agreementService';
import { createLegacyPolicyContext, createPolicyContext } from './policy';
import { SHARED_MODEL_RELATIONSHIP_PREFIX } from './templateUri';
import { pruneTriggerReceipts } from './triggerReceipts';

const { Agreement, Template } = schema;
const databaseUrl = process.env.APAP_TRIGGER_RECEIPTS_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;
const namespace = 'org.test.receipts@1.0.0';
const request = { $class: namespace + '.Add', delta: 1, order: [1, 2] };

const model = `
namespace ${namespace}
import org.accordproject.contract@0.2.0.Clause from https://models.accordproject.org/accordproject/contract@0.2.0.cto
import org.accordproject.runtime@0.2.0.{Request,Response,State} from https://models.accordproject.org/accordproject/runtime@0.2.0.cto
@template
asset TemplateModel extends Clause { o String name }
asset Counter extends State { o Integer count }
transaction Add extends Request { o Integer delta default=1 o Integer[] order optional o String note optional }
transaction Added extends Response { o Integer count o String note optional }
event Triggered { o Integer count }
`;

const timestamp = '2026-01-01T00:00:00.000Z';
const statefulLogic = `
class CounterLogic extends TemplateLogic<any> {
    async init() {
        return { state: { $class: '${namespace}.Counter', count: 0 } };
    }
    async trigger(_data: any, request: any, state: any) {
        if (request.delta < 0) throw new Error('Negative increment');
        const count = state.count + request.delta;
        return {
            result: { $class: '${namespace}.Added', $timestamp: '${timestamp}', count, note: request.note },
            state: { $class: '${namespace}.Counter', count },
            events: [{ $class: '${namespace}.Triggered', $timestamp: '${timestamp}', count }],
        };
    }
}
export default CounterLogic;
`;

const statelessLogic = `
class StatelessLogic extends TemplateLogic<any> {
    async trigger(_data: any, request: any) {
        return { result: { $class: '${namespace}.Added', $timestamp: '${timestamp}', count: request.delta }, events: [] };
    }
}
export default StatelessLogic;
`;

describePostgres('trigger execution receipts in PostgreSQL', () => {
    jest.setTimeout(60000);
    const clients: ReturnType<typeof postgres>[] = [];
    const agreementIds: number[] = [];
    const templates: string[] = [];
    let db: Database;
    let replica: Database;
    let statefulUri: string;
    let statelessUri: string;

    function connect(): Database {
        const client = postgres(databaseUrl, { max: 1 });
        clients.push(client);
        return drizzle({ client, schema, casing: 'snake_case' });
    }

    function context(database = db, sub = 'alice', org = 'example', scopes = ['apap:trigger:invoke']) {
        return createPolicyContext(database, new AuthenticatedPrincipal(sub, org, [], scopes, {}));
    }

    async function addTemplate(logic: string, stateful: boolean) {
        const uri = 'resource://receipt-' + randomBytes(12).toString('hex');
        const modelsDir = path.join(__dirname, '../test/archives/latedeliveryandpenalty-typescript/model');
        const bundled = readdirSync(modelsDir).filter((name) => name.startsWith('@models')).map((filename) => ({
            filename,
            contents: readFileSync(path.join(modelsDir, filename), 'utf8'),
        }));
        const cto = stateful ? model : model.replace('asset Counter extends State { o Integer count }', '');
        await db.insert(Template).values({
            uri,
            author: 'APAP test',
            version: '1.0.0',
            license: 'Apache-2.0',
            metadata: { runtime: 'typescript', template: 'clause', cicero: '^2.0.0' },
            templateModel: { model: { $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                ctoFiles: [{ filename: 'model.cto', contents: cto }, ...bundled] } },
            text: { templateText: 'Counter {{name}}.' },
            logic: { codes: [{ id: 'logic.ts', value: logic }] },
        });
        templates.push(uri);
        return uri;
    }

    async function addAgreement(
        template = statefulUri,
        state: unknown = null,
        agreementStatus: typeof Agreement.$inferInsert['agreementStatus'] = 'DRAFT',
    ) {
        const [agreement] = await db.insert(Agreement).values({
            uri: 'resource://receipt-agreement-' + randomBytes(12).toString('hex'),
            template,
            agreementStatus,
            data: { $class: namespace + '.TemplateModel', clauseId: 'counter', name: 'Test' },
            state,
        }).returning({ id: Agreement.id });
        agreementIds.push(agreement.id);
        return agreement.id;
    }

    async function stateOf(id: number) {
        const [agreement] = await db.select({ state: Agreement.state }).from(Agreement).where(eq(Agreement.id, id));
        return agreement.state;
    }

    const receiptsFor = (id: number) => db.select().from(Receipt).where(eq(Receipt.agreementId, id));
    const supersede = (id: number) => replica.update(Agreement).set({ agreementStatus: 'SUPERSEDED' })
        .where(eq(Agreement.id, id));

    beforeAll(async () => {
        const url = new URL(databaseUrl!);
        if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
            url.pathname !== '/apap_trigger_receipts_test') {
            throw new Error('Use a dedicated local apap_trigger_receipts_test database with migrations applied.');
        }
        // The archives below contain all required models.
        jest.spyOn(ModelManager.prototype, 'updateExternalModels').mockResolvedValue(undefined as any);
        db = connect();
        replica = connect();
        statefulUri = await addTemplate(statefulLogic, true);
        statelessUri = await addTemplate(statelessLogic, false);
    });

    afterEach(async () => {
        for (const id of agreementIds.splice(0)) {
            await db.delete(Agreement).where(eq(Agreement.id, id));
        }
    });

    afterAll(async () => {
        try {
            for (const uri of templates) {
                await db.delete(Template).where(eq(Template.uri, uri));
            }
        } finally {
            await Promise.all(clients.map((client) => client.end()));
            jest.restoreAllMocks();
        }
    });

    it('serializes equivalent deliveries on independent connections and records the full result once', async () => {
        const id = await addAgreement();
        const key = { operationKey: 'same-delivery' };
        const [first, retry] = await Promise.all([
            triggerAgreement(context(), id, request, key),
            triggerAgreement(context(replica), id, { order: [1, 2], delta: 1, $class: request.$class }, key),
        ]);
        expect(first).toMatchObject({ result: { count: 1 }, state: { count: 1 }, events: [{ count: 1 }] });
        expect(retry).toEqual(first);
        expect(await stateOf(id)).toMatchObject({ count: 1 });
        expect(await receiptsFor(id)).toEqual([expect.objectContaining({ result: first })]);
    });

    it.each(['keyed', 'unkeyed'])('rejects fresh %s execution on a superseded agreement', async (mode) => {
        const id = await addAgreement(statefulUri, null, 'SUPERSEDED');
        const options = mode === 'keyed' ? { operationKey: 'superseded-miss' } : {};
        await expect(triggerAgreement(context(), id, request, options)).rejects.toMatchObject({
            code: 'AGREEMENT_NOT_TRIGGERABLE', statusCode: 409,
        });
        expect(await stateOf(id)).toBeNull();
        expect(await receiptsFor(id)).toHaveLength(0);
    });

    it.each(['keyed', 'unkeyed'])('rechecks %s execution if the agreement is superseded during preparation', async (mode) => {
        const id = await addAgreement(statefulUri, null, 'COMPLETED');
        const options = mode === 'keyed' ? { operationKey: 'superseded-race' } : {};
        const load = templateBuilder.templateFromDatabase;
        const loading = jest.spyOn(templateBuilder, 'templateFromDatabase').mockImplementationOnce(async (...args) => {
            await supersede(id);
            return load(...args);
        });
        try {
            await expect(triggerAgreement(context(), id, request, options)).rejects.toMatchObject({
                code: 'AGREEMENT_NOT_TRIGGERABLE', statusCode: 409,
            });
            expect(loading).toHaveBeenCalledTimes(1);
            expect(await stateOf(id)).toBeNull();
            expect(await receiptsFor(id)).toHaveLength(0);
        } finally {
            loading.mockRestore();
        }
    });

    it('allows authorized replay after supersession while the receipt is live', async () => {
        const id = await addAgreement(statefulUri, null, 'COMPLETED');
        const key = { operationKey: 'superseded-hit' };
        const first = await triggerAgreement(context(), id, request, key);
        const [receipt] = await receiptsFor(id);
        await supersede(id);

        const loading = jest.spyOn(templateBuilder, 'templateFromDatabase');
        try {
            await expect(triggerAgreement(context(db, 'alice', 'example', []), id, request, key))
                .rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE' });
            await expect(triggerAgreement(context(), id, request, key)).resolves.toEqual(first);
            await expect(triggerAgreement(context(), id, { ...request, delta: 5 }, key))
                .rejects.toMatchObject({ code: 'TRIGGER_OPERATION_CONFLICT' });
            expect(await receiptsFor(id)).toEqual([receipt]);

            await db.update(Receipt).set({ expiresAt: sql`statement_timestamp() - interval '1 second'` })
                .where(eq(Receipt.agreementId, id));
            await expect(triggerAgreement(context(), id, request, key))
                .rejects.toMatchObject({ code: 'AGREEMENT_NOT_TRIGGERABLE' });
            expect(loading).not.toHaveBeenCalled();
            expect(await stateOf(id)).toMatchObject({ count: 1 });
            expect(await receiptsFor(id)).toHaveLength(1);
        } finally {
            loading.mockRestore();
        }
    });

    it('recovers at the locked recheck when another caller commits before supersession', async () => {
        const id = await addAgreement(statefulUri, null, 'COMPLETED');
        const key = { operationKey: 'superseded-concurrent-hit' };
        let committed: unknown;
        const load = templateBuilder.templateFromDatabase;
        const loading = jest.spyOn(templateBuilder, 'templateFromDatabase').mockImplementationOnce(async (...args) => {
            committed = await triggerAgreement(context(replica), id, request, key);
            await supersede(id);
            return load(...args);
        });
        try {
            const replay = await triggerAgreement(context(), id, request, key);
            expect(committed).toMatchObject({ state: { count: 1 } });
            expect(replay).toEqual(committed);
            expect(await stateOf(id)).toMatchObject({ count: 1 });
            expect(await receiptsFor(id)).toHaveLength(1);
        } finally {
            loading.mockRestore();
        }
    });

    it('loads outside the agreement lock and prepares again when the agreement is rebound', async () => {
        const id = await addAgreement();
        const load = templateBuilder.templateFromDatabase;
        const loading = jest.spyOn(templateBuilder, 'templateFromDatabase').mockImplementation(async (...args) => {
            await replica.transaction(async (tx) => {
                await tx.select({ id: Agreement.id }).from(Agreement).where(eq(Agreement.id, id))
                    .for('update', { noWait: true });
                if (args[0].uri === statefulUri) {
                    await tx.update(Agreement).set({ template: statelessUri }).where(eq(Agreement.id, id));
                }
            });
            return load(...args);
        });
        try {
            const result = await triggerAgreement(context(), id, request, { operationKey: 'rebound' });
            expect(loading.mock.calls.map(([row]) => row.uri)).toEqual([statefulUri, statelessUri]);
            expect(result).toMatchObject({ result: { count: 1 }, events: [] });
            expect(result).not.toHaveProperty('state');
            expect(await stateOf(id)).toBeNull();
            expect(await receiptsFor(id)).toHaveLength(1);
        } finally {
            loading.mockRestore();
        }
    });

    it('rechecks an unchanged binding when a preferred shared model appears', async () => {
        const template = await addTemplate(statelessLogic, false);
        const [row] = await db.select({ model: Template.templateModel }).from(Template).where(eq(Template.uri, template));
        const { model: fallback } = row.model as { model: { ctoFiles: { filename: string; contents: string }[] } };
        const preferred = {
            ...fallback,
            ctoFiles: fallback.ctoFiles.map((file) => file.filename === 'model.cto'
                ? { ...file, contents: file.contents.replace('delta default=1', 'delta default=2') }
                : file),
        };
        const modelUri = 'resource://receipt-model-' + randomBytes(12).toString('hex');
        const exact = SHARED_MODEL_RELATIONSHIP_PREFIX + modelUri;
        await db.insert(schema.SharedModel).values({ uri: modelUri, model: fallback });
        try {
            await db.update(Template).set({ templateModel: { sharedModel: exact } }).where(eq(Template.uri, template));
            const id = await addAgreement(template);
            const load = templateBuilder.templateFromDatabase;
            const loading = jest.spyOn(templateBuilder, 'templateFromDatabase').mockImplementationOnce(async (...args) => {
                await replica.insert(schema.SharedModel).values({ uri: exact, model: preferred });
                return load(...args);
            });
            try {
                const result = await triggerAgreement(context(), id, { $class: request.$class },
                    { operationKey: 'shared-model-selection' });
                expect(loading).toHaveBeenCalledTimes(2);
                expect(result).toMatchObject({ result: { count: 2 }, events: [] });
                expect(await receiptsFor(id)).toHaveLength(1);
            } finally {
                loading.mockRestore();
            }
        } finally {
            await db.delete(schema.SharedModel).where(inArray(schema.SharedModel.uri, [modelUri, exact]));
        }
    });

    it('returns a retryable conflict after repeated template changes without executing', async () => {
        const id = await addAgreement();
        const load = templateBuilder.templateFromDatabase;
        const loading = jest.spyOn(templateBuilder, 'templateFromDatabase').mockImplementation(async (...args) => {
            const next = args[0].uri === statefulUri ? statelessUri : statefulUri;
            await replica.update(Agreement).set({ template: next }).where(eq(Agreement.id, id));
            return load(...args);
        });
        try {
            await expect(triggerAgreement(context(), id, request, { operationKey: 'changing-template' }))
                .rejects.toMatchObject({ code: 'TRIGGER_TEMPLATE_CHANGED', statusCode: 409 });
            expect(loading).toHaveBeenCalledTimes(3);
            expect(await stateOf(id)).toBeNull();
            expect(await receiptsFor(id)).toHaveLength(0);
        } finally {
            loading.mockRestore();
        }
    });

    it('recovers a concurrent commit when this caller cannot load the template', async () => {
        const id = await addAgreement();
        const key = { operationKey: 'preflight-failure' };
        let committed: unknown;
        const loading = jest.spyOn(templateBuilder, 'templateFromDatabase').mockImplementationOnce(async () => {
            committed = await triggerAgreement(context(replica), id, request, key);
            throw new Error('Template loader unavailable');
        });
        try {
            const result = await triggerAgreement(context(), id, request, key);
            expect(committed).toMatchObject({ state: { count: 1 } });
            expect(result).toEqual(committed);
            expect(await stateOf(id)).toMatchObject({ count: 1 });
            expect(await receiptsFor(id)).toHaveLength(1);
        } finally {
            loading.mockRestore();
        }
    });

    it('treats distinct keys and unkeyed calls as separate operations', async () => {
        const id = await addAgreement();
        for (const operationKey of ['first', 'second', undefined, undefined]) {
            await triggerAgreement(operationKey ? context() : createLegacyPolicyContext(db), id, request, { operationKey });
        }
        expect(await stateOf(id)).toMatchObject({ count: 4 });
        expect(await receiptsFor(id)).toHaveLength(2);
    });

    it('conflicts on changed input, including array order and an explicitly supplied default', async () => {
        const id = await addAgreement();
        const key = { operationKey: 'request-shape' };
        await triggerAgreement(context(), id, { $class: request.$class, order: [1, 2] }, key);
        for (const payload of [request, { $class: request.$class, order: [2, 1] }]) {
            await expect(triggerAgreement(context(), id, payload, key))
                .rejects.toMatchObject({ code: 'TRIGGER_OPERATION_CONFLICT', statusCode: 409 });
        }
        expect(await stateOf(id)).toMatchObject({ count: 1 });
    });

    it('fingerprints and executes the same snapshot when caller input changes during template loading', async () => {
        const id = await addAgreement();
        const key = { operationKey: 'request-snapshot' };
        const mutableRequest = { ...request, order: [...request.order] };
        const load = templateBuilder.templateFromDatabase;
        const loading = jest.spyOn(templateBuilder, 'templateFromDatabase').mockImplementationOnce(async (...args) => {
            mutableRequest.delta = 2;
            mutableRequest.order[0] = 9;
            return load(...args);
        });

        const trigger = jest.spyOn(TemplateArchiveProcessor.prototype, 'trigger');
        try {
            const first = await triggerAgreement(context(), id, mutableRequest, key);
            expect(trigger.mock.calls[0][1]).toEqual(request);
            expect(first).toMatchObject({ result: { count: 1 }, state: { count: 1 } });
            await expect(triggerAgreement(context(replica), id, request, key)).resolves.toEqual(first);
            await expect(triggerAgreement(context(replica), id, mutableRequest, key))
                .rejects.toMatchObject({ code: 'TRIGGER_OPERATION_CONFLICT' });
            expect(trigger).toHaveBeenCalledTimes(1);
            expect(await stateOf(id)).toMatchObject({ count: 1 });
        } finally {
            trigger.mockRestore();
            loading.mockRestore();
        }
    });

    it('recovers the original outcome using a fresh connection after a later commit and template loss', async () => {
        const id = await addAgreement();
        const key = { operationKey: 'lost-result' };
        const first = await triggerAgreement(context(), id, request, key);
        await triggerAgreement(context(), id, { ...request, delta: 5 });
        await db.update(Agreement).set({ template: 'resource://unavailable' }).where(eq(Agreement.id, id));
        expect(await triggerAgreement(context(connect()), id, request, key)).toEqual(first);
        expect(await stateOf(id)).toMatchObject({ count: 6 });
        await expect(triggerAgreement(context(), id, request, { operationKey: 'new' }))
            .rejects.toMatchObject({ code: 'TEMPLATE_NOT_FOUND' });
    });

    it('reauthorizes replays and scopes keys to subject, organization, and agreement', async () => {
        const id = await addAgreement();
        const other = await addAgreement();
        const key = { operationKey: 'tenant-local' };
        await triggerAgreement(context(), id, request, key);
        await expect(triggerAgreement(context(db, 'alice', 'example', []), id, request, key))
            .rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE' });
        await expect(triggerAgreement(createLegacyPolicyContext(db), id, request, key))
            .rejects.toMatchObject({ code: 'TRIGGER_OPERATION_IDENTITY_REQUIRED' });
        await expect(triggerAgreement(context(db, 'bob'), id, request, key))
            .resolves.toMatchObject({ state: { count: 2 } });
        await expect(triggerAgreement(context(db, 'alice', 'other'), id, request, key))
            .resolves.toMatchObject({ state: { count: 3 } });
        await expect(triggerAgreement(context(), other, request, key))
            .resolves.toMatchObject({ state: { count: 1 } });
        expect(await receiptsFor(id)).toHaveLength(3);
    });

    it('rejects malformed keys and non-JSON requests without persisting a receipt', async () => {
        const id = await addAgreement();
        for (const operationKey of ['', '123\n', 'x'.repeat(129)]) {
            await expect(triggerAgreement(context(), id, request, { operationKey }))
                .rejects.toMatchObject({ code: 'INVALID_PAYLOAD' });
        }
        for (const payload of [null, { ...request, delta: Infinity }, { ...request, nested: { item: undefined as unknown } }]) {
            await expect(triggerAgreement(context(), id, payload, { operationKey: 'bad-request' }))
                .rejects.toMatchObject({ statusCode: 400 });
        }
        expect(await receiptsFor(id)).toHaveLength(0);
        expect(await stateOf(id)).toBeNull();
    });

    it('rolls back a logic failure and allows the same key to succeed later', async () => {
        const id = await addAgreement();
        const key = { operationKey: 'try-again' };
        await expect(triggerAgreement(context(), id, { ...request, delta: -1 }, key))
            .rejects.toMatchObject({ code: 'AGREEMENT_TRIGGER_FAILED' });
        expect(await stateOf(id)).toBeNull();
        expect(await receiptsFor(id)).toHaveLength(0);
        await expect(triggerAgreement(context(), id, request, key)).resolves.toMatchObject({ state: { count: 1 } });
    });

    it('rolls back the state update when a PostgreSQL constraint rejects the receipt', async () => {
        const id = await addAgreement();
        await triggerAgreement(context(), id, request);
        const constraint = sql.identifier('receipt_review_reject_insert');
        await db.execute(sql`alter table ${Receipt} add constraint ${constraint} check (operation_key <> 'receipt-fails')`);
        try {
            await expect(triggerAgreement(context(), id, request, { operationKey: 'receipt-fails' }))
                .rejects.toMatchObject({ cause: { code: '23514' } });
            expect(await stateOf(id)).toMatchObject({ count: 1 });
            expect(await receiptsFor(id)).toHaveLength(0);
        } finally {
            await db.execute(sql`alter table ${Receipt} drop constraint ${constraint}`);
        }
    });

    it.each([['NUL', '\u0000'], ['a lone surrogate', '\ud800']])(
        'preserves a trigger result containing %s on the first call and replay',
        async (_name, note) => {
            const id = await addAgreement();
            const unkeyedId = await addAgreement();
            const input = { ...request, note };
            const key = { operationKey: 'escaped-result' };
            const unkeyed = await triggerAgreement(context(), unkeyedId, input);
            const first = await triggerAgreement(context(), id, input, key);
            const replay = await triggerAgreement(context(replica), id, input, key);
            expect(first).toEqual(unkeyed);
            expect(first.result.note).toBe(note);
            expect(replay).toEqual(first);
            expect(JSON.stringify(replay)).toBe(JSON.stringify(first));
            expect(await stateOf(id)).toMatchObject({ count: 1 });
        },
    );

    it('rolls back a result that exceeds the maximum receipt size', async () => {
        const id = await addAgreement();
        await expect(triggerAgreement(context(), id, { ...request, note: 'x'.repeat(1024 * 1024) },
            { operationKey: 'too-large' })).rejects.toMatchObject({ code: 'TRIGGER_RESULT_TOO_LARGE' });
        expect(await stateOf(id)).toBeNull();
        expect(await receiptsFor(id)).toHaveLength(0);
    });

    it('records and replays a stateless success without rewriting existing state', async () => {
        const id = await addAgreement(statelessUri, { retained: true });
        const trigger = jest.spyOn(TemplateArchiveProcessor.prototype, 'trigger');
        try {
            const key = { operationKey: 'stateless' };
            const [first, retry] = await Promise.all([
                triggerAgreement(context(), id, request, key),
                triggerAgreement(context(replica), id, request, key),
            ]);
            expect(first).not.toHaveProperty('state');
            expect(retry).toEqual(first);
            expect(trigger).toHaveBeenCalledTimes(1);
            expect(await stateOf(id)).toEqual({ retained: true });
            expect(await receiptsFor(id)).toHaveLength(1);
        } finally {
            trigger.mockRestore();
        }
    });

    it('keeps a fixed window, reuses expired keys, prunes only expired rows, and cascades on deletion', async () => {
        const id = await addAgreement();
        const other = await addAgreement();
        const key = { operationKey: 'expires' };
        const expire = (agreementId: number) => db.update(Receipt)
            .set({ expiresAt: sql`statement_timestamp() - interval '1 second'` })
            .where(eq(Receipt.agreementId, agreementId));
        const first = await triggerAgreement(context(), id, request, key);
        const [receipt] = await receiptsFor(id);
        expect(receipt.expiresAt.getTime() - receipt.recordedAt.getTime()).toBe(86400000);
        const loading = jest.spyOn(templateBuilder, 'templateFromDatabase');
        try {
            expect(await triggerAgreement(context(), id, request, key)).toEqual(first);
            expect(loading).not.toHaveBeenCalled();
        } finally {
            loading.mockRestore();
        }
        expect(await receiptsFor(id)).toEqual([receipt]);
        await triggerAgreement(context(), other, request, key);
        await expire(id);
        await expire(other);
        await expect(triggerAgreement(context(), id, { ...request, delta: 2 }, key))
            .resolves.toMatchObject({ state: { count: 3 } });
        expect(await pruneTriggerReceipts(db)).toBe(1);
        expect(await receiptsFor(other)).toHaveLength(0);
        expect(await receiptsFor(id)).toHaveLength(1);
        await db.delete(Agreement).where(eq(Agreement.id, id));
        expect(await receiptsFor(id)).toHaveLength(0);
        await expect(triggerAgreement(context(), id, request, key))
            .rejects.toMatchObject({ code: 'AGREEMENT_NOT_FOUND' });
    });
});
