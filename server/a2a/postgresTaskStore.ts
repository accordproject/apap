import {
    Task,
    TaskState,
    type ListTasksRequest,
    type ListTasksResponse,
} from '@a2a-js/sdk';
import type {
    OwnerResolver,
    ServerCallContext,
    TaskStore,
} from '@a2a-js/sdk/server';
import { RequestMalformedError } from '@a2a-js/sdk/errors';
import {
    and,
    count,
    eq,
    inArray,
    not,
    sql,
} from 'drizzle-orm';
import type { Database } from '../db/client';
import { A2ATask } from '../db/taskSchema';
import type { Principal } from '../auth/types';
import { ServiceError } from '../services/errors';
import {
    recordPersistenceFailure,
    requiresOutcomeUncertaintyWarning,
} from './executionLifecycle';

export interface PostgresTaskStoreOptions {
    maxTasks: number;
    maxPayloadBytes: number;
    retentionMs: number;
}

export const DEFAULT_TASK_STORE_OPTIONS: Readonly<PostgresTaskStoreOptions> = {
    maxTasks: 1000,
    maxPayloadBytes: 1024 * 1024,
    retentionMs: 24 * 60 * 60 * 1000,
};

const TERMINAL_STATES = [
    TaskState.TASK_STATE_COMPLETED,
    TaskState.TASK_STATE_FAILED,
    TaskState.TASK_STATE_CANCELED,
    TaskState.TASK_STATE_REJECTED,
].map(String);

// Every instance sharing this table must use the same write-lock namespace.
const LOCK_NAMESPACE = 412;
const LOCK_RESOURCE = 1;

export class PostgresTaskStore implements TaskStore {
    private readonly options: PostgresTaskStoreOptions;

    constructor(
        private readonly db: Database,
        private readonly ownerResolver: OwnerResolver,
        options: Partial<PostgresTaskStoreOptions> = {},
    ) {
        this.options = { ...DEFAULT_TASK_STORE_OPTIONS, ...options };

        for (const value of Object.values(this.options)) {
            if (!Number.isSafeInteger(value) || value <= 0) {
                throw new ServiceError(
                    'INVALID_TASKSTORE_CONFIGURATION',
                    500,
                    'TaskStore limits must be positive safe integers.',
                );
            }
        }
    }

    private scope(context: ServerCallContext) {
        const principal = context.user as Principal | undefined;

        if (!principal || typeof principal.sub !== 'string' || !principal.sub) {
            throw new ServiceError(
                'TASKSTORE_OWNER_REQUIRED',
                500,
                'Task storage requires a resolved principal.',
            );
        }

        return {
            tenantKey: context.tenant ?? '',
            ownerKey: this.ownerResolver(context),
        };
    }

    private scopeCondition(scope: {
        tenantKey: string;
        ownerKey: string;
    }) {
        return and(
            eq(A2ATask.tenantKey, scope.tenantKey),
            eq(A2ATask.ownerKey, scope.ownerKey),
        );
    }

    private expiredCondition() {
        return and(
            inArray(A2ATask.state, TERMINAL_STATES),
            sql`${A2ATask.updatedAt} <=
                clock_timestamp() -
                (${this.options.retentionMs}::double precision *
                interval '1 millisecond')`,
        )!;
    }

    async save(task: Task, context: ServerCallContext): Promise<void> {
        try {
            await this.persist(task, context);
        } catch (error) {
            recordPersistenceFailure();
            const known = error instanceof ServiceError;
            const reason = known
                ? error.message
                : 'Task persistence failed.';
            const suffix = requiresOutcomeUncertaintyWarning()
                ? '. The operation outcome may be uncertain. ' +
                  'Check the task and agreement state before retrying.'
                : '.';
            // A storage error is not proof that the underlying agreement
            // operation was rolled back. Never expose raw SQL parameters.
            throw new ServiceError(
                known ? error.code : 'TASKSTORE_WRITE_FAILED',
                known ? error.statusCode : 500,
                reason + ' Task ID: ' + task.id + suffix,
                known ? error.details : undefined,
            );
        }
    }

    private async persist(task: Task, context: ServerCallContext): Promise<void> {
        const scope = this.scope(context);
        const payload = Task.toJSON(task);
        const serialized = JSON.stringify(payload);

        if (Buffer.byteLength(serialized, 'utf8') > this.options.maxPayloadBytes) {
            throw new ServiceError(
                'TASKSTORE_PAYLOAD_TOO_LARGE',
                500,
                'Task payload exceeds the configured storage limit.',
            );
        }

        await this.db.transaction(async tx => {
            // Serialize cleanup, capacity checks and writes across replicas.
            await tx.execute(sql`
                SELECT pg_advisory_xact_lock(
                    ${LOCK_NAMESPACE}::integer,
                    ${LOCK_RESOURCE}::integer
                )
            `);

            await tx.delete(A2ATask).where(this.expiredCondition());

            const key = and(
                this.scopeCondition(scope),
                eq(A2ATask.taskId, task.id),
            );

            const existing = await tx
                .select({ taskId: A2ATask.taskId })
                .from(A2ATask)
                .where(key)
                .limit(1);

            // Updating an existing task does not consume an extra slot.
            if (existing.length === 0) {
                const [usage] = await tx
                    .select({ total: count() })
                    .from(A2ATask);

                if (usage.total >= this.options.maxTasks) {
                    throw new ServiceError(
                        'TASKSTORE_CAPACITY_EXCEEDED',
                        503,
                        'Task storage capacity has been reached.',
                    );
                }
            }

            const values = {
                ...scope,
                taskId: task.id,
                contextId: task.contextId,
                state: task.status
                    ? String(task.status.state)
                    : '',
                statusTimestamp: task.status?.timestamp ?? '',
                payload,
                updatedAt: sql`clock_timestamp()`,
            };

            await tx.insert(A2ATask)
                .values(values)
                .onConflictDoUpdate({
                    target: [
                        A2ATask.tenantKey,
                        A2ATask.ownerKey,
                        A2ATask.taskId,
                    ],
                    set: {
                        contextId: values.contextId,
                        state: values.state,
                        statusTimestamp: values.statusTimestamp,
                        payload: values.payload,
                        updatedAt: values.updatedAt,
                    },
                });
        }, { isolationLevel: 'read committed' });
    }

    async load(
        taskId: string,
        context: ServerCallContext,
    ): Promise<Task | undefined> {
        try {
            return await this.readTask(taskId, context);
        } catch (error) {
            recordPersistenceFailure();
            if (error instanceof ServiceError) throw error;
            throw new ServiceError(
                'TASKSTORE_READ_FAILED',
                500,
                'Task storage could not be read. Check the operation outcome before retrying.',
            );
        }
    }

    private async readTask(
        taskId: string,
        context: ServerCallContext,
    ): Promise<Task | undefined> {
        const rows = await this.db
            .select({ payload: A2ATask.payload })
            .from(A2ATask)
            .where(and(
                this.scopeCondition(this.scope(context)),
                eq(A2ATask.taskId, taskId),
                not(this.expiredCondition()),
            ))
            .limit(1);

        return rows.length
            ? Task.fromJSON(rows[0].payload)
            : undefined;
    }

    async list(
        params: ListTasksRequest,
        context: ServerCallContext,
    ): Promise<ListTasksResponse> {
        try {
            return await this.listTasks(params, context);
        } catch (error) {
            if (
                error instanceof ServiceError ||
                error instanceof RequestMalformedError
            ) throw error;
            throw new ServiceError(
                'TASKSTORE_READ_FAILED',
                500,
                'Task storage could not be read.',
            );
        }
    }

    private async listTasks(
        params: ListTasksRequest,
        context: ServerCallContext,
    ): Promise<ListTasksResponse> {
        const scope = this.scope(context);
        const pageSize = params.pageSize ?? 50;

        if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
            throw new RequestMalformedError(
                'Page size must be an integer between 1 and 100.',
            );
        }

        return this.db.transaction(async tx => {
            // Fetch only bounded, scoped metadata before pagination.
            let records = await tx.select({
                taskId: A2ATask.taskId,
                statusTimestamp: A2ATask.statusTimestamp,
            })
                .from(A2ATask)
                .where(and(
                    this.scopeCondition(scope),
                    not(this.expiredCondition()),
                    params.contextId
                        ? eq(A2ATask.contextId, params.contextId)
                        : undefined,
                    params.status !== undefined
                        ? eq(A2ATask.state, String(params.status))
                        : undefined,
                ));

            if (params.statusTimestampAfter) {
                const cutoff = Date.parse(params.statusTimestampAfter);

                records = records.filter(record =>
                    Date.parse(record.statusTimestamp) > cutoff,
                );
            }

            // Preserve the pinned SDK's string-based ordering semantics.
            records.sort((a, b) =>
                b.statusTimestamp.localeCompare(a.statusTimestamp)
                || b.taskId.localeCompare(a.taskId),
            );

            const totalSize = records.length;

            if (params.pageToken) {
                const cursor = Buffer.from(
                    params.pageToken,
                    'base64',
                ).toString('utf8');

                const separator = cursor.indexOf('|');

                if (separator < 0) {
                    throw new RequestMalformedError(
                        'Invalid page token format.',
                    );
                }

                const timestamp = cursor.slice(0, separator);
                const id = cursor.slice(separator + 1);

                const position = records.findIndex(record =>
                    record.taskId === id
                    && record.statusTimestamp === timestamp,
                );

                records = position < 0
                    ? []
                    : records.slice(position + 1);
            }

            const page = records.slice(0, pageSize);

            if (page.length === 0) {
                return {
                    tasks: [],
                    nextPageToken: '',
                    pageSize,
                    totalSize,
                };
            }

            // Retrieve full payloads only for the selected page.
            const rows = await tx
                .select({
                    taskId: A2ATask.taskId,
                    payload: A2ATask.payload,
                })
                .from(A2ATask)
                .where(and(
                    this.scopeCondition(scope),
                    inArray(
                        A2ATask.taskId,
                        page.map(record => record.taskId),
                    ),
                ));

            const byId = new Map(
                rows.map(row => [row.taskId, row.payload]),
            );

            const tasks = page.map(record => {
                const task = Task.fromJSON(byId.get(record.taskId));

                if (!params.includeArtifacts) {
                    task.artifacts = [];
                }

                return task;
            });

            const last = page[page.length - 1];

            const nextPageToken = records.length > page.length
                ? Buffer.from(
                    last.statusTimestamp + '|' + last.taskId,
                ).toString('base64')
                : '';

            return {
                tasks,
                nextPageToken,
                pageSize,
                totalSize,
            };
        }, {
            isolationLevel: 'repeatable read',
            accessMode: 'read only',
        });
    }
}
