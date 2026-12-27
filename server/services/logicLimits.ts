import { spawn, type SpawnOptions } from 'child_process';
import path from 'path';
import { JavaScriptEvaluator } from '@accordproject/template-engine/lib/JavaScriptEvaluator';

/**
 * Limits the time and memory that a template's own code can use.
 *
 * template-engine runs template logic and text formulas through
 * `JavaScriptEvaluator.evalDangerously`, on the server's main thread and with no
 * time limit, so one endless loop stops the whole server. This module replaces
 * that method with one that uses a short-lived child process per evaluation. A
 * worker thread would not do: running out of memory in one ends the server too.
 *
 * This is NOT a complete sandbox: the code can still use the network, and the
 * memory limit covers JavaScript objects but not the contents of typed arrays.
 * Only let people you trust create templates.
 */

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 2_147_483_647; // Node's largest timer delay
const MAX_HEAP_MB = 256;
const MAX_PROCESSES = 8;

export function parseLogicTimeout(raw: string | undefined): number {
    if (raw === undefined) return DEFAULT_TIMEOUT_MS;
    const value = Number(raw);
    if (!Number.isInteger(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
        throw new Error(`Configuration error: TEMPLATE_LOGIC_TIMEOUT_MS must be a positive integer no greater than ${MAX_TIMEOUT_MS}.`);
    }
    return value;
}

const LOGIC_TIMEOUT_MS = parseLogicTimeout(process.env.TEMPLATE_LOGIC_TIMEOUT_MS);

// Formula results go through JSON, as the engine does with them anyway: dayjs
// objects can't be sent between processes. Logic results keep their Dates.
const CHILD_SOURCE = `
const [dayjsPath, jsonpathPath] = process.argv.slice(1);
// The permission model doesn't cover signals, so the code could stop the server.
for (const name of ['kill', '_kill', '_debugProcess', 'binding']) {
    Object.defineProperty(process, name, { value: undefined });
}
async function evaluate(request) {
    if (request.templateLogic) {
        const module = await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(request.code));
        return await new module.default()[request.functionName](...request.arguments);
    }
    const formula = new Function('dayjs', 'jp', ...request.argumentNames, request.code);
    const json = JSON.stringify(formula(require(dayjsPath), require(jsonpathPath), ...request.arguments));
    return json === undefined ? undefined : JSON.parse(json);
}
process.once('message', (request) => evaluate(request)
    .then((result) => process.send({ result }))
    .catch((err) => process.send({ error: err instanceof Error ? err.message : String(err) })));
`;

const enginePath = path.dirname(require.resolve('@accordproject/template-engine'));
const formulaModules = ['dayjs', 'jsonpath'].map((name) => require.resolve(name, { paths: [enginePath] }));
const nodeModules = `${path.sep}node_modules${path.sep}`;

export const CHILD_ARGUMENTS = [
    `--max-old-space-size=${MAX_HEAP_MB}`,
    // Blocks files, child processes and worker threads. Node 22.13 renamed the flag.
    process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission',
    // A Set, because Node 22.12 and 22.13 abort when a path is given twice.
    ...new Set(formulaModules.map((file) => `--allow-fs-read=${file.slice(0, file.indexOf(nodeModules) + nodeModules.length)}*`)),
    '--no-warnings',
    '--eval', CHILD_SOURCE,
    '--', ...formulaModules,
];

const running = new Set<ReturnType<typeof spawn>>();

/** Stops all running template code. A looping child would otherwise outlive the server. */
export function stopTemplateCode(): void {
    running.forEach((child) => child.kill('SIGKILL'));
}
process.on('exit', stopTemplateCode);

function runInChild(request: any, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const { templateLogic, functionName, code, argumentNames } = request;
        const child = spawn(process.execPath, CHILD_ARGUMENTS, {
            env: process.env.TZ ? { TZ: process.env.TZ } : {},
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'], // so a loop can't fill the server's log
            serialization: 'advanced', // keeps Dates
        } as SpawnOptions);
        running.add(child);
        let finished = false;
        const finish = (settle: () => void) => {
            finished = true;
            clearTimeout(timer);
            settle();
            child.kill('SIGKILL');
        };
        // The engine JSON-stringifies formula errors, which would empty an Error.
        const fail = (message: string) => finish(() => reject(templateLogic ? new Error(message) : { message }));
        const timer = setTimeout(() => fail(`Template code exceeded the time limit of ${timeoutMs} ms`), timeoutMs);

        child.on('message', (reply: any) => (reply?.error === undefined ? finish(() => resolve(reply?.result)) : fail(String(reply.error))));
        child.on('error', (err) => fail(`Template code could not be run: ${err.message}`));
        child.on('close', (exitCode, signal) => {
            running.delete(child);
            if (finished) return;
            console.error({ type: 'template_code_stopped', exitCode, signal });
            fail('Template code stopped before returning a result');
        });
        child.send({ templateLogic, functionName, code, argumentNames, arguments: request.arguments }, () => undefined);
    });
}

let active = 0;
const waiting: Array<() => void> = [];

/** Evaluates one request, waiting for a turn when MAX_PROCESSES are already running. */
export async function evaluateWithLimits(request: any, timeoutMs = LOGIC_TIMEOUT_MS): Promise<{ result: any; elapsed: number }> {
    if (active < MAX_PROCESSES) {
        active += 1;
    } else {
        await new Promise<void>((resolve) => waiting.push(resolve)); // takes over a finished one's place
    }
    const start = Date.now();
    try {
        return { result: await runInChild(request, timeoutMs), elapsed: Date.now() - start };
    } finally {
        const next = waiting.shift();
        if (next) next();
        else active -= 1;
    }
}

// Refuse to start, rather than silently lose the limits, if an engine upgrade
// moves or renames the method.
if (typeof JavaScriptEvaluator?.prototype?.evalDangerously !== 'function') {
    throw new Error('template-engine no longer exposes JavaScriptEvaluator.evalDangerously; template code would run without limits');
}
JavaScriptEvaluator.prototype.evalDangerously = (request: any) => evaluateWithLimits(request);
