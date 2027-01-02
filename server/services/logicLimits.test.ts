import { describe, expect, it, jest } from '@jest/globals';
import { JavaScriptEvaluator } from '@accordproject/template-engine/lib/JavaScriptEvaluator';
import { CHILD_ARGUMENTS, evaluateWithLimits, parseLogicTimeout, stopTemplateCode } from './logicLimits';

const logicRequest = (body: string, args: unknown[] = []): any => ({
    templateLogic: true,
    functionName: 'trigger',
    code: `export default class { async trigger(data) { ${body} } }`,
    argumentNames: ['data'],
    arguments: args,
});
// Through the engine's own class, to prove that its method was replaced.
const evaluator = new JavaScriptEvaluator();
const logic = async (body: string, args?: unknown[]): Promise<any> =>
    (await evaluator.evalDangerously(logicRequest(body, args))).result;
const formula = async (code: string, data: unknown = {}): Promise<any> =>
    (await evaluator.evalDangerously({ code, argumentNames: ['data'], arguments: [data] } as any)).result;

describe('template code limits', () => {
    it('passes arguments in and keeps dates on the way out', async () => {
        const at = new Date('2026-01-02T03:04:05.000Z');
        const result = await logic('return { at: data.at, total: data.n + 1 };', [{ at, n: 1 }]);
        expect(result.at.toISOString()).toBe(at.toISOString());
        expect(result.total).toBe(2);
    });

    it('gives formulas dayjs and jsonpath', async () => {
        await expect(formula('return dayjs("2026-01-02T00:00:00.000Z");')).resolves.toBe('2026-01-02T00:00:00.000Z');
        await expect(formula('return jp.query(data, "$.a[*]");', { a: [1, 2] })).resolves.toEqual([1, 2]);
        await expect(formula('return undefined;')).resolves.toBeUndefined();
    });

    it('reports errors thrown by logic and formulas', async () => {
        await expect(logic('throw new Error("not yet due");')).rejects.toThrow('not yet due');
        await expect(formula('throw new Error("bad formula");')).rejects.toEqual({ message: 'bad formula' });
        await expect(logic('return { fn() {} };')).rejects.toThrow(/could not be cloned/);
    });

    it('runs more evaluations than it allows processes', async () => {
        const results = await Promise.all(Array.from({ length: 20 }, (_, n) => logic('return data;', [n])));
        expect(results).toEqual(Array.from({ length: 20 }, (_, n) => n));
    });

    it('stops an endless loop without blocking the server', async () => {
        let ticks = 0;
        const ticker = setInterval(() => { ticks += 1; }, 20);
        try {
            await expect(evaluateWithLimits(logicRequest('while (true) {}'), 500)).rejects.toThrow('time limit of 500 ms');
        } finally {
            clearInterval(ticker);
        }
        expect(ticks).toBeGreaterThan(5);
    });

    it('stops code that never answers', async () => {
        await expect(evaluateWithLimits(logicRequest('setInterval(() => {}, 1000); return new Promise(() => {});'), 300))
            .rejects.toThrow('time limit');
    });

    it('stops running code when the server exits, and logs how it ended', async () => {
        const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const looping = evaluateWithLimits(logicRequest('while (true) {}'), 5000);
            setTimeout(stopTemplateCode, 300);
            await expect(looping).rejects.toThrow('stopped before returning');
            expect(log).toHaveBeenCalledWith({ type: 'template_code_stopped', exitCode: null, signal: 'SIGKILL' });
        } finally {
            log.mockRestore();
        }
    });

    // Node 22.12 and 22.13 abort on a repeated --allow-fs-read, and CI runs newer versions.
    it('gives each option to the child process once', () => {
        const options = CHILD_ARGUMENTS.slice(0, CHILD_ARGUMENTS.indexOf('--eval'));
        expect(options).toEqual([...new Set(options)]);
    });

    it('stops code that uses too much memory', async () => {
        await expect(logic('const a = []; while (true) a.push(new Array(1000).fill(a.length));')).rejects.toThrow('stopped before returning');
        await expect(logic('return 1;')).resolves.toBe(1);
    });

    it.each([
        ['the server environment', 'const fs = await import("node:fs"); return fs.readFileSync(`/proc/${process.ppid}/environ`, "utf8");'],
        ['server files', `const fs = await import("node:fs"); return fs.readFileSync(${JSON.stringify(`${process.cwd()}/package.json`)}, "utf8");`],
        ['child processes', 'const cp = await import("node:child_process"); return String(cp.execSync("id"));'],
    ])('keeps code away from %s', async (_what, body) => {
        await expect(logic(body)).rejects.toThrow(/restricted|permission/i);
    });

    it('cannot signal the server', async () => {
        await expect(logic('process.kill(process.ppid, 0);')).rejects.toThrow('is not a function');
    });

    it('survives code that exits, and hides the server environment', async () => {
        await expect(logic('process.exit(0);')).rejects.toThrow('stopped before returning');
        process.env.LOGIC_LIMITS_SECRET = 'secret';
        try {
            await expect(logic('return process.env.LOGIC_LIMITS_SECRET;')).resolves.toBeUndefined();
        } finally {
            delete process.env.LOGIC_LIMITS_SECRET;
        }
    });

    it('validates the configured time limit', () => {
        expect(parseLogicTimeout(undefined)).toBe(10_000);
        expect(parseLogicTimeout('250')).toBe(250);
        for (const bad of ['', '0', '-1', '1.5', 'abc', '2147483648']) {
            expect(() => parseLogicTimeout(bad)).toThrow('TEMPLATE_LOGIC_TIMEOUT_MS');
        }
    });
});
