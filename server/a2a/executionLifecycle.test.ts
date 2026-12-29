import {
    getExecutionPhase,
    markExecutionStarted,
    recordPersistenceFailure,
    requiresOutcomeUncertaintyWarning,
    withExecutionLifecycle,
} from './executionLifecycle';

describe('execution lifecycle', () => {
    it('uses conservative semantics outside a scope', () => {
        expect(getExecutionPhase()).toBe('UNKNOWN');
        expect(requiresOutcomeUncertaintyWarning()).toBe(true);
        expect(markExecutionStarted()).toBe(false);
    });

    it('starts each request before execution', () => {
        withExecutionLifecycle(() => {
            expect(getExecutionPhase()).toBe('BEFORE_EXECUTION');
            expect(requiresOutcomeUncertaintyWarning()).toBe(false);
        });

        expect(getExecutionPhase()).toBe('UNKNOWN');
    });

    it('prevents execution after a pre-execution persistence failure', () => {
        withExecutionLifecycle(() => {
            recordPersistenceFailure();

            expect(getExecutionPhase())
                .toBe('PERSISTENCE_FAILED_BEFORE_EXECUTION');

            expect(markExecutionStarted()).toBe(false);
            expect(requiresOutcomeUncertaintyWarning()).toBe(false);
        });
    });

    it('preserves uncertainty after execution begins', () => {
        withExecutionLifecycle(() => {
            expect(markExecutionStarted()).toBe(true);

            recordPersistenceFailure();

            expect(getExecutionPhase()).toBe('EXECUTION_STARTED');
            expect(requiresOutcomeUncertaintyWarning()).toBe(true);
        });
    });

    it('preserves failure state across asynchronous boundaries', async () => {
        await withExecutionLifecycle(async () => {
            recordPersistenceFailure();

            await Promise.resolve();

            expect(markExecutionStarted()).toBe(false);
        });
    });

    it('isolates concurrent request lifecycles', async () => {
        await Promise.all(
            Array.from({ length: 100 }, (_, index) =>
                withExecutionLifecycle(async () => {
                    if (index % 2 === 0) {
                        recordPersistenceFailure();
                    }

                    await Promise.resolve();

                    expect(markExecutionStarted())
                        .toBe(index % 2 !== 0);

                    expect(requiresOutcomeUncertaintyWarning())
                        .toBe(index % 2 !== 0);
                }),
            ),
        );

        expect(getExecutionPhase()).toBe('UNKNOWN');
    });

    it('restores the outer lifecycle after rejection', async () => {
        await expect(
            withExecutionLifecycle(async () => {
                recordPersistenceFailure();
                throw new Error('Controlled failure');
            }),
        ).rejects.toThrow('Controlled failure');

        expect(getExecutionPhase()).toBe('UNKNOWN');
    });

    it('does not carry a failed phase into the next request', () => {
        withExecutionLifecycle(() => {
            recordPersistenceFailure();
        });

        withExecutionLifecycle(() => {
            expect(markExecutionStarted()).toBe(true);
        });
    });
});

describe('execution eligibility', () => {
    it('preserves direct executor compatibility', () => {
        const { canBeginExecution } = require('./executionLifecycle');

        expect(canBeginExecution()).toBe(true);
        expect(requiresOutcomeUncertaintyWarning()).toBe(true);
    });

    it('blocks execution after recorded persistence failure', () => {
        const { canBeginExecution } = require('./executionLifecycle');

        withExecutionLifecycle(() => {
            recordPersistenceFailure();
            expect(canBeginExecution()).toBe(false);
        });
    });

    it('allows execution within a healthy lifecycle', () => {
        const { canBeginExecution } = require('./executionLifecycle');

        withExecutionLifecycle(() => {
            expect(canBeginExecution()).toBe(true);
            expect(markExecutionStarted()).toBe(true);
        });
    });
});
