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

import path from 'path';
import express from 'express';
import request from 'supertest';
import { jest } from '@jest/globals';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Template as ApTemplate } from '@accordproject/cicero-core';
import sharedModelsRouter from './sharedmodels';
import templatesRouter from './templates';
import { extractTemplateForDatabase } from './templatebuilder';
import { buildCrudRouter } from './crud';
import { globalErrorHandler } from '../middleware/errorHandler';
import { SharedModel, Template } from '../db/schema';
import {
    createTemplate,
    lockSharedModelForTemplate,
} from '../services/templateService';
import { SharedModelNotFoundError } from '../services/errors';
import { createLegacyPolicyContext } from '../services/policy';
import { SHARED_MODEL_RELATIONSHIP_PREFIX } from '../services/templateUri';

jest.mock('./concertovalidation', () => ({
    __esModule: true,
    concertoValidation: jest.fn(async (typeName: string, body: any) => ({
        success: true,
        data: { $class: `org.accordproject.protocol@1.0.0.${typeName}`, ...body },
    })),
}));

const dialect = new PgDialect();
const FIXTURE = path.join(__dirname, '../test/archives/latedeliveryandpenalty-typescript');

type Row = Record<string, any>;
type LockMode = 'key share' | 'update';

interface LockState {
    mode: LockMode | null;
    holders: number;
    waiters: Array<{ mode: LockMode; grant: () => void }>;
}

/**
 * In-memory PostgreSQL row-lock model with READ COMMITTED visibility:
 * - Multiple `key share` holders coexist without blocking each other.
 * - `update` conflicts with both `key share` and `update`.
 * - After waiting for a lock, matching rows are re-read from current state.
 */
class LockAwareTestDb {
    public tables: Record<string, Row[]> = {
        SharedModel: [],
        Template: [],
        Agreement: [],
    };
    private nextId: Record<string, number> = {
        SharedModel: 1,
        Template: 1,
        Agreement: 1,
    };
    private locks = new Map<string, LockState>();
    public events: string[] = [];
    public onLockWait?: (key: string, mode: LockMode) => void;
    public onSelect?: (info: {
        tableName: string;
        inTx: boolean;
        lockMode?: LockMode;
        orderedBy?: string;
        rows: Row[];
    }) => Promise<void>;

    private getLockState(key: string): LockState {
        let state = this.locks.get(key);
        if (!state) {
            state = { mode: null, holders: 0, waiters: [] };
            this.locks.set(key, state);
        }
        return state;
    }

    private canGrant(state: LockState, mode: LockMode): boolean {
        if (state.holders === 0) return true;
        return state.mode === 'key share' && mode === 'key share';
    }

    private async acquireLock(key: string, mode: LockMode): Promise<void> {
        const state = this.getLockState(key);
        if (state.waiters.length === 0 && this.canGrant(state, mode)) {
            state.mode = mode;
            state.holders += 1;
            return;
        }
        await new Promise<void>((resolve) => {
            state.waiters.push({ mode, grant: resolve });
        });
    }

    private releaseLock(key: string): void {
        const state = this.locks.get(key);
        if (!state || state.holders === 0) return;
        state.holders -= 1;
        if (state.holders === 0) {
            state.mode = null;
        }
        // Grant the head waiter (and any compatible `key share` waiters behind it).
        while (state.waiters.length > 0 && this.canGrant(state, state.waiters[0].mode)) {
            const next = state.waiters.shift()!;
            state.mode = next.mode;
            state.holders += 1;
            next.grant();
        }
    }

    private matchWhere(row: Row, whereSql?: SQL): boolean {
        if (!whereSql) return true;
        const { sql: query, params } = dialect.sqlToQuery(whereSql);
        if (/"id"\s*=\s*\$1/.test(query) && params.length === 1) {
            return row.id === params[0];
        }
        if (/"(?:template_model|templateModel)"->>'sharedModel'/i.test(query)) {
            const ref = row.templateModel?.sharedModel;
            return typeof ref === 'string' && params.includes(ref);
        }
        if (/"(?:template_model|templateModel)"::text\s+like\s+'%"sharedModel"%'/i.test(query)) {
            return JSON.stringify(row.templateModel ?? null).includes('"sharedModel"');
        }
        if (/"uri"\s*=\s*\$1/.test(query) && params.length === 1) {
            return row.uri === params[0];
        }
        if (/"uri"\s+in\s*\(/i.test(query)) {
            return params.includes(row.uri);
        }
        throw new Error(`Unsupported WHERE clause in LockAwareTestDb: ${query}`);
    }

    private makeExecutor(inTx: boolean, heldLocks: string[]) {
        const self = this;

        const makeSelect = () => {
            let tableName = '';
            let whereSql: SQL | undefined;
            let lockMode: LockMode | undefined;
            let orderedBy: string | undefined;
            let limitCount: number | undefined;

            const run = async (): Promise<Row[]> => {
                const matching = self.tables[tableName]
                    .filter((row) => self.matchWhere(row, whereSql));
                const sorted = orderedBy && orderedBy.includes('"id"')
                    ? [...matching].sort((a, b) => a.id - b.id)
                    : matching;
                const sliced = limitCount !== undefined ? sorted.slice(0, limitCount) : sorted;

                let result: Row[];
                if (lockMode && inTx) {
                    result = [];
                    for (const candidate of sliced) {
                        const key = `${tableName}:${candidate.id}`;
                        self.events.push(`lock:wait:${key}:${lockMode}`);
                        self.onLockWait?.(key, lockMode);
                        await self.acquireLock(key, lockMode);
                        heldLocks.push(key);
                        self.events.push(`lock:got:${key}:${lockMode}`);
                        // READ COMMITTED re-check after acquiring the lock.
                        const fresh = self.tables[tableName].find((row) => row.id === candidate.id);
                        if (fresh && self.matchWhere(fresh, whereSql)) {
                            result.push(structuredClone(fresh));
                        }
                    }
                } else {
                    result = sliced.map((row) => structuredClone(row));
                }

                if (self.onSelect) {
                    await self.onSelect({ tableName, inTx, lockMode, orderedBy, rows: result });
                }
                return result;
            };

            const builder: any = {
                from(table: any) {
                    tableName = getTableName(table);
                    return builder;
                },
                where(expr?: SQL) {
                    whereSql = expr;
                    return builder;
                },
                orderBy(expr: SQL) {
                    orderedBy = dialect.sqlToQuery(expr).sql;
                    return builder;
                },
                for(mode: LockMode) {
                    lockMode = mode;
                    return builder;
                },
                limit(n: number) {
                    limitCount = n;
                    return builder;
                },
                then(resolve: any, reject: any) {
                    return run().then(resolve, reject);
                },
            };
            return builder;
        };

        return {
            select: () => makeSelect(),
            insert: (table: any) => {
                const tableName = getTableName(table);
                return {
                    values: (val: Row) => ({
                        returning: async () => {
                            const row = { id: self.nextId[tableName]++, ...JSON.parse(JSON.stringify(val)) };
                            self.tables[tableName].push(row);
                            self.events.push(`insert:${tableName}:${row.id}`);
                            return [structuredClone(row)];
                        },
                    }),
                };
            },
            update: (table: any) => {
                const tableName = getTableName(table);
                return {
                    set: (updates: Row) => ({
                        where: (whereSql?: SQL) => ({
                            returning: async () => {
                                const updated: Row[] = [];
                                for (let i = 0; i < self.tables[tableName].length; i++) {
                                    if (self.matchWhere(self.tables[tableName][i], whereSql)) {
                                        self.tables[tableName][i] = {
                                            ...self.tables[tableName][i],
                                            ...JSON.parse(JSON.stringify(updates)),
                                        };
                                        updated.push(structuredClone(self.tables[tableName][i]));
                                    }
                                }
                                return updated;
                            },
                        }),
                    }),
                };
            },
            delete: (table: any) => {
                const tableName = getTableName(table);
                return {
                    where: (whereSql?: SQL) => ({
                        returning: async () => {
                            const kept: Row[] = [];
                            const deleted: Row[] = [];
                            for (const row of self.tables[tableName]) {
                                if (self.matchWhere(row, whereSql)) {
                                    deleted.push(structuredClone(row));
                                    self.events.push(`delete:${tableName}:${row.id}`);
                                } else {
                                    kept.push(row);
                                }
                            }
                            self.tables[tableName] = kept;
                            return deleted;
                        },
                    }),
                };
            },
            transaction: async <T>(cb: (tx: any) => Promise<T>): Promise<T> => {
                const txLocks: string[] = [];
                const tx = self.makeExecutor(true, txLocks);
                try {
                    return await cb(tx);
                } finally {
                    for (const key of txLocks) {
                        self.events.push(`lock:release:${key}`);
                        self.releaseLock(key);
                    }
                }
            },
        };
    }

    public asDrizzle(): any {
        return this.makeExecutor(false, []);
    }
}

function buildApp(db: LockAwareTestDb) {
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use((_req, res, next) => {
        res.locals.db = db.asDrizzle();
        next();
    });
    app.use('/sharedmodels', sharedModelsRouter);
    app.use('/templates', templatesRouter);
    app.use(globalErrorHandler);
    return app;
}

function sendLater(req: request.Test): Promise<request.Response> {
    return new Promise((resolve, reject) => {
        req.end((err, res) => (err ? reject(err) : resolve(res)));
    });
}

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
        resolve = r;
    });
    return { promise, resolve };
}

let extractedTemplate: any;

beforeAll(async () => {
    const apTemplate = await ApTemplate.fromDirectory(FIXTURE, { offline: true });
    extractedTemplate = extractTemplateForDatabase(apTemplate as any, 'ap://late-shared@0.1.0', apTemplate.getHash());
}, 60000);

function sharedModelBody(uri = 'ap://shared-late-delivery@0.1.0') {
    return {
        $class: 'org.accordproject.protocol@1.0.0.SharedModel',
        uri,
        model: extractedTemplate.templateModel.model,
    };
}

function templateBody(sharedModelRef: string, uri = 'ap://late-shared@0.1.0') {
    return {
        $class: 'org.accordproject.protocol@1.0.0.Template',
        uri,
        author: extractedTemplate.author,
        version: extractedTemplate.version,
        license: extractedTemplate.license,
        description: extractedTemplate.description,
        metadata: {
            $class: 'org.accordproject.protocol@1.0.0.TemplateMetadata',
            ...extractedTemplate.metadata,
        },
        templateModel: {
            $class: 'org.accordproject.protocol@1.0.0.TemplateModel',
            typeName: extractedTemplate.templateModel.typeName,
            sharedModel: sharedModelRef,
        },
        text: {
            $class: 'org.accordproject.protocol@1.0.0.Text',
            ...extractedTemplate.text,
        },
        logic: {
            $class: 'org.accordproject.protocol@1.0.0.Logic',
            stateType: extractedTemplate.logic.stateType,
            codes: extractedTemplate.logic.codes.map((c: any) => ({
                $class: 'org.accordproject.protocol@1.0.0.Code',
                ...c,
            })),
        },
        sampleRequest: extractedTemplate.sampleRequest,
    };
}

describe('SharedModel delete vs Template create concurrency', () => {
    const smUri = 'ap://shared-late-delivery@0.1.0';
    const smRef = `${SHARED_MODEL_RELATIONSHIP_PREFIX}${smUri}`;

    it('rejects DELETE /sharedmodels/:id sequentially after POST /templates', async () => {
        const db = new LockAwareTestDb();
        const app = buildApp(db);

        expect((await request(app).post('/sharedmodels').send(sharedModelBody(smUri))).status).toBe(200);
        expect((await request(app).post('/templates').send(templateBody(smRef))).status).toBe(200);

        const delRes = await request(app).delete('/sharedmodels/1');
        expect(delRes.status).toBe(409);
        expect(delRes.body.error.code).toBe('SHARED_MODEL_IN_USE');
        expect(db.tables.SharedModel).toHaveLength(1);
        expect(db.tables.Template).toHaveLength(1);
    });

    it('blocks DELETE /sharedmodels/:id when POST /templates locks SharedModel first', async () => {
        const db = new LockAwareTestDb();
        const app = buildApp(db);
        expect((await request(app).post('/sharedmodels').send(sharedModelBody(smUri))).status).toBe(200);

        const postLocked = deferred();
        const releasePost = deferred();
        let paused = false;

        db.onSelect = async ({ tableName, inTx, lockMode }) => {
            if (tableName === 'SharedModel' && inTx && lockMode === 'key share' && !paused) {
                paused = true;
                postLocked.resolve();
                await releasePost.promise;
            }
        };

        const postPromise = sendLater(request(app).post('/templates').send(templateBody(smRef)));
        await postLocked.promise;

        const deleteWaiting = deferred();
        db.onLockWait = (key, mode) => {
            if (key === 'SharedModel:1' && mode === 'update') {
                deleteWaiting.resolve();
            }
        };

        const deletePromise = sendLater(request(app).delete('/sharedmodels/1'));
        // Wait deterministically until DELETE reaches FOR UPDATE while POST holds FOR KEY SHARE.
        await deleteWaiting.promise;
        expect(db.events).toContain('lock:wait:SharedModel:1:update');
        expect(db.events).not.toContain('lock:got:SharedModel:1:update');

        releasePost.resolve();
        const [postRes, deleteRes] = await Promise.all([postPromise, deletePromise]);

        expect(postRes.status).toBe(200);
        expect(deleteRes.status).toBe(409);
        expect(deleteRes.body.error.code).toBe('SHARED_MODEL_IN_USE');
        expect(db.tables.SharedModel).toHaveLength(1);
        expect(db.tables.Template).toHaveLength(1);
        expect(db.events.indexOf('insert:Template:1')).toBeLessThan(db.events.indexOf('lock:got:SharedModel:1:update'));
    });

    it('rejects POST /templates with 404 when DELETE removes the SharedModel between validation and insert', async () => {
        const db = new LockAwareTestDb();
        const app = buildApp(db);
        expect((await request(app).post('/sharedmodels').send(sharedModelBody(smUri))).status).toBe(200);

        const afterValidationLookup = deferred();
        const releasePost = deferred();
        let paused = false;

        db.onSelect = async ({ tableName, inTx }) => {
            if (tableName === 'SharedModel' && !inTx && !paused) {
                paused = true;
                afterValidationLookup.resolve();
                await releasePost.promise;
            }
        };

        const postPromise = sendLater(request(app).post('/templates').send(templateBody(smRef)));
        await afterValidationLookup.promise;

        // DELETE runs in the exact window between templateValidation's lookup and the insert transaction.
        const deleteRes = await request(app).delete('/sharedmodels/1');
        expect(deleteRes.status).toBe(200);

        releasePost.resolve();
        const postRes = await postPromise;

        expect(postRes.status).toBe(404);
        expect(postRes.body.error.code).toBe('SHARED_MODEL_NOT_FOUND');
        expect(db.tables.SharedModel).toHaveLength(0);
        expect(db.tables.Template).toHaveLength(0);
    });

    it('rejects POST /templates with 404 when it waits on DELETE holding FOR UPDATE', async () => {
        const db = new LockAwareTestDb();
        const app = buildApp(db);
        expect((await request(app).post('/sharedmodels').send(sharedModelBody(smUri))).status).toBe(200);

        const deleteLocked = deferred();
        const releaseDelete = deferred();
        let pausedDelete = false;

        db.onSelect = async ({ tableName, inTx, lockMode }) => {
            if (tableName === 'SharedModel' && inTx && lockMode === 'update' && !pausedDelete) {
                pausedDelete = true;
                deleteLocked.resolve();
                await releaseDelete.promise;
            }
        };

        const deletePromise = sendLater(request(app).delete('/sharedmodels/1'));
        await deleteLocked.promise;

        const postWaiting = deferred();
        db.onLockWait = (key, mode) => {
            if (key === 'SharedModel:1' && mode === 'key share') {
                postWaiting.resolve();
            }
        };

        // Start POST /templates while DELETE holds FOR UPDATE.
        const postPromise = sendLater(request(app).post('/templates').send(templateBody(smRef)));
        await postWaiting.promise;
        expect(db.events).toContain('lock:wait:SharedModel:1:key share');
        expect(db.events).not.toContain('lock:got:SharedModel:1:key share');
        expect(db.events).not.toContain('insert:Template:1');

        releaseDelete.resolve();
        const [deleteRes, postRes] = await Promise.all([deletePromise, postPromise]);

        expect(deleteRes.status).toBe(200);
        expect(postRes.status).toBe(404);
        expect(postRes.body.error.code).toBe('SHARED_MODEL_NOT_FOUND');
        expect(db.tables.SharedModel).toHaveLength(0);
        expect(db.tables.Template).toHaveLength(0);
    });

    it('allows concurrent POST /templates calls sharing the same SharedModel via FOR KEY SHARE', async () => {
        const db = new LockAwareTestDb();
        const app = buildApp(db);
        expect((await request(app).post('/sharedmodels').send(sharedModelBody(smUri))).status).toBe(200);

        const bothLocked = deferred();
        let keyShareHolders = 0;
        db.onSelect = async ({ tableName, inTx, lockMode }) => {
            if (tableName === 'SharedModel' && inTx && lockMode === 'key share') {
                keyShareHolders += 1;
                if (keyShareHolders === 2) {
                    bothLocked.resolve();
                } else {
                    await bothLocked.promise;
                }
            }
        };

        const [res1, res2] = await Promise.all([
            request(app).post('/templates').send(templateBody(smRef, 'ap://late-shared-a@0.1.0')),
            request(app).post('/templates').send(templateBody(smRef, 'ap://late-shared-b@0.1.0')),
        ]);

        expect(res1.status).toBe(200);
        expect(res2.status).toBe(200);
        expect(db.tables.Template).toHaveLength(2);
    });
});

describe('lockSharedModelForTemplate & createTemplate', () => {
    it.each([
        ['bare URI', 'https://models.accordproject.org/late model.cto', 'https://models.accordproject.org/late model.cto'],
        [
            'encodeURIComponent spelling',
            'https://models.accordproject.org/late model.cto',
            `${SHARED_MODEL_RELATIONSHIP_PREFIX}${encodeURIComponent('https://models.accordproject.org/late model.cto')}`,
        ],
        [
            'encodeURI spelling',
            'https://models.accordproject.org/late model.cto',
            `${SHARED_MODEL_RELATIONSHIP_PREFIX}${encodeURI('https://models.accordproject.org/late model.cto')}`,
        ],
    ])('locks matching SharedModel with FOR KEY SHARE ordered by id for %s', async (_label, storedUri, ref) => {
        const db = new LockAwareTestDb();
        db.tables.SharedModel.push({ id: 7, uri: storedUri, model: extractedTemplate.templateModel.model });

        let observed: any;
        db.onSelect = async (info) => {
            observed = info;
        };

        await db.asDrizzle().transaction((tx: any) =>
            lockSharedModelForTemplate({ templateModel: { typeName: 'org.example.T', sharedModel: ref } }, tx),
        );

        expect(observed).toMatchObject({
            tableName: 'SharedModel',
            inTx: true,
            lockMode: 'key share',
        });
        expect(observed.orderedBy).toContain('"id"');
    });

    it.each([
        ['inline model only', { typeName: 'org.example.T', model: { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: [] } }],
        ['inline model and sharedModel', { typeName: 'org.example.T', model: { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: [] }, sharedModel: `${SHARED_MODEL_RELATIONSHIP_PREFIX}missing` }],
        ['whitespace-only sharedModel', { typeName: 'org.example.T', sharedModel: '   ' }],
    ])('skips locking for %s', async (_label, templateModel) => {
        const db = new LockAwareTestDb();
        let queried = false;
        db.onSelect = async () => {
            queried = true;
        };

        await lockSharedModelForTemplate({ templateModel }, db.asDrizzle());
        expect(queried).toBe(false);
    });

    it('createTemplate rejects a missing SharedModel without inserting', async () => {
        const db = new LockAwareTestDb();
        const { templateModel, ...rest } = extractedTemplate;

        await expect(
            createTemplate(createLegacyPolicyContext(db.asDrizzle()), {
                ...rest,
                uri: 'ap://direct-dangling@0.1.0',
                templateModel: {
                    typeName: templateModel.typeName,
                    sharedModel: `${SHARED_MODEL_RELATIONSHIP_PREFIX}ap://missing@0.1.0`,
                },
            } as any),
        ).rejects.toBeInstanceOf(SharedModelNotFoundError);

        expect(db.tables.Template).toHaveLength(0);
    });

    it('createTemplate locks an existing SharedModel inside a transaction before inserting', async () => {
        const db = new LockAwareTestDb();
        const smUri = 'ap://shared-direct@0.1.0';
        db.tables.SharedModel.push({ id: 1, uri: smUri, model: extractedTemplate.templateModel.model });
        const { templateModel, ...rest } = extractedTemplate;

        const created = await createTemplate(createLegacyPolicyContext(db.asDrizzle()), {
            ...rest,
            uri: 'ap://direct-ok@0.1.0',
            templateModel: {
                typeName: templateModel.typeName,
                sharedModel: `${SHARED_MODEL_RELATIONSHIP_PREFIX}${smUri}`,
            },
        } as any);

        expect(created.id).toBe(1);
        expect(db.events.indexOf('lock:got:SharedModel:1:key share')).toBeGreaterThanOrEqual(0);
        expect(db.events.indexOf('lock:got:SharedModel:1:key share')).toBeLessThan(db.events.indexOf('insert:Template:1'));
    });

    it('createTemplate skips transaction for inline-model templates', async () => {
        const insertMock: any = {
            insert: jest.fn().mockReturnThis(),
            values: jest.fn().mockReturnThis(),
            returning: jest.fn<any>().mockResolvedValue([{ id: 9, ...extractedTemplate }]),
            transaction: jest.fn(),
        };

        await createTemplate(createLegacyPolicyContext(insertMock), {
            ...extractedTemplate,
            uri: 'ap://inline@0.1.0',
        } as any);

        expect(insertMock.transaction).not.toHaveBeenCalled();
        expect(insertMock.insert).toHaveBeenCalledWith(Template);
    });

    it('buildCrudRouter runs guardCreate inside the transaction after transformRequest and before insert', async () => {
        const calls: string[] = [];
        const db = new LockAwareTestDb();
        const router = buildCrudRouter({
            table: SharedModel,
            typeName: 'SharedModel',
            transformRequest: (req) => {
                calls.push('transform');
                return { ...req.body, transformed: true };
            },
            guardCreate: async (body, tx) => {
                calls.push(`guard:${body.transformed}`);
                await tx.select().from(SharedModel).limit(1);
            },
        });

        const app = express();
        app.use(express.json());
        app.use((_req, res, next) => {
            res.locals.db = db.asDrizzle();
            next();
        });
        app.use('/items', router);
        app.use(globalErrorHandler);

        const res = await request(app).post('/items').send({ uri: 'ap://x', model: {} });
        expect(res.status).toBe(200);
        expect(calls).toEqual(['transform', 'guard:true']);
    });
});
