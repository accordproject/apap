// Compatibility adapter for the repository's legacy Node declarations.
interface AsyncLocalStorageInstance<T> {
    run<R>(store: T, callback: () => R): R;
    getStore(): T | undefined;
}

interface AsyncLocalStorageConstructor {
    new <T>(): AsyncLocalStorageInstance<T>;
}

const { AsyncLocalStorage } = require('node:async_hooks') as {
    AsyncLocalStorage: AsyncLocalStorageConstructor;
};

export type ExecutionPhase =
    | 'UNKNOWN'
    | 'BEFORE_EXECUTION'
    | 'PERSISTENCE_FAILED_BEFORE_EXECUTION'
    | 'EXECUTION_STARTED';

interface ExecutionLifecycle {
    phase: Exclude<ExecutionPhase, 'UNKNOWN'>;
}

const storage = new AsyncLocalStorage<ExecutionLifecycle>();

export function withExecutionLifecycle<T>(
    operation: () => T,
): T {
    return storage.run(
        { phase: 'BEFORE_EXECUTION' },
        operation,
    );
}

export function getExecutionPhase(): ExecutionPhase {
    return storage.getStore()?.phase ?? 'UNKNOWN';
}

export function markExecutionStarted(): boolean {
    const lifecycle = storage.getStore();

    if (!lifecycle ||
        lifecycle.phase === 'PERSISTENCE_FAILED_BEFORE_EXECUTION') {
        return false;
    }

    lifecycle.phase = 'EXECUTION_STARTED';
    return true;
}

export function recordPersistenceFailure(): void {
    const lifecycle = storage.getStore();

    if (lifecycle?.phase === 'BEFORE_EXECUTION') {
        lifecycle.phase = 'PERSISTENCE_FAILED_BEFORE_EXECUTION';
    }
}

export function requiresOutcomeUncertaintyWarning(): boolean {
    const phase = getExecutionPhase();

    return phase === 'UNKNOWN' ||
        phase === 'EXECUTION_STARTED';
}

/**
 * Direct executor callers may not have a transport lifecycle.
 * Preserve their existing behavior while retaining conservative
 * persistence error semantics outside a known request scope.
 */
export function canBeginExecution(): boolean {
    return getExecutionPhase() !==
        'PERSISTENCE_FAILED_BEFORE_EXECUTION';
}
