
import { Task } from '@a2a-js/sdk';
import type { ServerCallContext } from '@a2a-js/sdk/server';
import type { Database } from '../db/client';
import { ServiceError } from '../services/errors';
import {
    canBeginExecution,
    getExecutionPhase,
    markExecutionStarted,
    requiresOutcomeUncertaintyWarning,
    withExecutionLifecycle,
} from './executionLifecycle';
import { PostgresTaskStore } from './postgresTaskStore';

const context = {
    user: { sub: 'test-agent' },
    tenant: '',
} as unknown as ServerCallContext;

const task = Task.fromJSON({
    id: 'test-task',
    contextId: 'test-context',
    status: { state: 'TASK_STATE_SUBMITTED' },
});

describe('PostgresTaskStore error handling', () => {
    test('reports an uncertain operation outcome without leaking database errors', async () => {
        const db = {
            transaction: jest.fn().mockRejectedValue(
                new Error('private SQL parameters'),
            ),
        } as unknown as Database;

        const store = new PostgresTaskStore(db, () => 'owner');

        await expect(store.save(task, context)).rejects.toMatchObject({
            code: 'TASKSTORE_WRITE_FAILED',
            message: expect.stringContaining('before retrying'),
        });

        await expect(store.save(task, context)).rejects.not.toThrow(
            /private SQL parameters/,
        );
    });

    test('preserves the oversized-payload error code', async () => {
        const store = new PostgresTaskStore(
            {} as Database,
            () => 'owner',
            { maxPayloadBytes: 1 },
        );

        await expect(store.save(task, context)).rejects.toMatchObject({
            code: 'TASKSTORE_PAYLOAD_TOO_LARGE',
            message: expect.stringContaining('test-task'),
        });
    });

    test('omits uncertainty warning and blocks execution on pre-execution persistence failure', async () => {
        const db = {
            transaction: jest.fn().mockRejectedValue(
                new Error('private SQL parameters'),
            ),
        } as unknown as Database;

        const store = new PostgresTaskStore(db, () => 'owner');

        await withExecutionLifecycle(async () => {
            await expect(store.save(task, context)).rejects.toMatchObject({
                code: 'TASKSTORE_WRITE_FAILED',
                statusCode: 500,
                message: 'Task persistence failed. Task ID: test-task.',
            });

            expect(getExecutionPhase()).toBe('PERSISTENCE_FAILED_BEFORE_EXECUTION');
            expect(canBeginExecution()).toBe(false);
            expect(requiresOutcomeUncertaintyWarning()).toBe(false);
        });
    });

    test('preserves structured ServiceError code, statusCode, and details on pre-execution failure', async () => {
        const structured = new ServiceError(
            'TASKSTORE_CAPACITY_EXCEEDED',
            503,
            'Task storage capacity has been reached.',
            { limit: 10 },
        );
        const db = {
            transaction: jest.fn().mockRejectedValue(structured),
        } as unknown as Database;

        const store = new PostgresTaskStore(db, () => 'owner');

        await withExecutionLifecycle(async () => {
            await expect(store.save(task, context)).rejects.toMatchObject({
                code: 'TASKSTORE_CAPACITY_EXCEEDED',
                statusCode: 503,
                message: 'Task storage capacity has been reached. Task ID: test-task.',
                details: { limit: 10 },
            });

            expect(getExecutionPhase()).toBe('PERSISTENCE_FAILED_BEFORE_EXECUTION');
            expect(canBeginExecution()).toBe(false);
        });
    });

    test('preserves conservative uncertainty warning on post-execution persistence failure', async () => {
        const db = {
            transaction: jest.fn().mockRejectedValue(
                new Error('connection dropped'),
            ),
        } as unknown as Database;

        const store = new PostgresTaskStore(db, () => 'owner');

        await withExecutionLifecycle(async () => {
            expect(markExecutionStarted()).toBe(true);

            await expect(store.save(task, context)).rejects.toMatchObject({
                code: 'TASKSTORE_WRITE_FAILED',
                statusCode: 500,
                message:
                    'Task persistence failed. Task ID: test-task.' +
                    ' The operation outcome may be uncertain.' +
                    ' Check the task and agreement state before retrying.',
            });

            expect(getExecutionPhase()).toBe('EXECUTION_STARTED');
            expect(requiresOutcomeUncertaintyWarning()).toBe(true);
        });
    });

    test('classifies concurrent pre-execution and post-execution failures independently', async () => {
        const db = {
            transaction: jest.fn().mockRejectedValue(
                new Error('transient write failure'),
            ),
        } as unknown as Database;

        const store = new PostgresTaskStore(db, () => 'owner');

        const [preExec, postExec] = await Promise.all([
            withExecutionLifecycle(async () => {
                await Promise.resolve();
                try {
                    await store.save(task, context);
                    throw new Error('expected rejection');
                } catch (err) {
                    return { err, phase: getExecutionPhase(), canRun: canBeginExecution() };
                }
            }),
            withExecutionLifecycle(async () => {
                expect(markExecutionStarted()).toBe(true);
                await Promise.resolve();
                try {
                    await store.save(task, context);
                    throw new Error('expected rejection');
                } catch (err) {
                    return { err, phase: getExecutionPhase(), canRun: canBeginExecution() };
                }
            }),
        ]);

        expect(preExec.err).toMatchObject({
            code: 'TASKSTORE_WRITE_FAILED',
            message: 'Task persistence failed. Task ID: test-task.',
        });
        expect(preExec.phase).toBe('PERSISTENCE_FAILED_BEFORE_EXECUTION');
        expect(preExec.canRun).toBe(false);

        expect(postExec.err).toMatchObject({
            code: 'TASKSTORE_WRITE_FAILED',
            message: expect.stringContaining('The operation outcome may be uncertain.'),
        });
        expect(postExec.phase).toBe('EXECUTION_STARTED');
        expect(postExec.canRun).toBe(true);
    });

    test('records pre-execution read failure so subsequent execution is blocked', async () => {
        const db = {
            select: jest.fn().mockReturnValue({
                from: jest.fn().mockReturnValue({
                    where: jest.fn().mockReturnValue({
                        limit: jest.fn().mockRejectedValue(
                            new Error('private SQL read error'),
                        ),
                    }),
                }),
            }),
        } as unknown as Database;

        const store = new PostgresTaskStore(db, () => 'owner');

        await withExecutionLifecycle(async () => {
            await expect(store.load('test-task', context)).rejects.toMatchObject({
                code: 'TASKSTORE_READ_FAILED',
                statusCode: 500,
            });
            expect(getExecutionPhase()).toBe('PERSISTENCE_FAILED_BEFORE_EXECUTION');
            expect(canBeginExecution()).toBe(false);
        });
    });

    test('preserves EXECUTION_STARTED and uncertainty when read fails after execution starts', async () => {
        const db = {
            select: jest.fn().mockReturnValue({
                from: jest.fn().mockReturnValue({
                    where: jest.fn().mockReturnValue({
                        limit: jest.fn().mockRejectedValue(
                            new Error('private SQL read error'),
                        ),
                    }),
                }),
            }),
        } as unknown as Database;

        const store = new PostgresTaskStore(db, () => 'owner');

        await withExecutionLifecycle(async () => {
            expect(markExecutionStarted()).toBe(true);
            await expect(store.load('test-task', context)).rejects.toMatchObject({
                code: 'TASKSTORE_READ_FAILED',
                statusCode: 500,
            });
            expect(getExecutionPhase()).toBe('EXECUTION_STARTED');
            expect(requiresOutcomeUncertaintyWarning()).toBe(true);
        });
    });

    test('does not leak internal database details on read failure outside lifecycle scope', async () => {
        const db = {
            select: jest.fn().mockReturnValue({
                from: jest.fn().mockReturnValue({
                    where: jest.fn().mockReturnValue({
                        limit: jest.fn().mockRejectedValue(
                            new Error('private SQL read error'),
                        ),
                    }),
                }),
            }),
        } as unknown as Database;

        const store = new PostgresTaskStore(db, () => 'owner');

        await expect(store.load('test-task', context)).rejects.toMatchObject({
            code: 'TASKSTORE_READ_FAILED',
            statusCode: 500,
        });
        await expect(store.load('test-task', context)).rejects.not.toThrow(
            /private SQL read error/,
        );
        expect(getExecutionPhase()).toBe('UNKNOWN');
    });
});
