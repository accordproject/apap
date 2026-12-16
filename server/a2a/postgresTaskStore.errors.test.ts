
import { Task } from '@a2a-js/sdk';
import type { ServerCallContext } from '@a2a-js/sdk/server';
import type { Database } from '../db/client';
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
});
