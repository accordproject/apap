import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import path from 'path';
import { Template } from '@accordproject/cicero-core';
import { TemplateArchiveProcessor } from '@accordproject/template-engine';
import { CachingTemplateProcessor, clearLogicCache, MAX_CACHED_TEMPLATES } from './logicCache';

const LOGIC = 'logic/logic.ts';
const compiled = (label: string): any => ({ [LOGIC]: { code: label } });

/** The parts of a template that compilation reads. */
function fakeTemplate({ logic = 'a', model = 'm', typeName = 'T' } = {}): any {
    return {
        getTemplateModel: () => ({ getFullyQualifiedName: () => typeName }),
        getModelManager: () => ({
            getModelFiles: () => [{ getNamespace: () => 'ns', getDefinitions: () => model, getAst: () => ({}) }],
        }),
        getLogicManager: () => ({
            getScriptManager: () => ({
                getScriptsForTarget: () => [{ getIdentifier: () => LOGIC, getContents: () => logic }],
            }),
        }),
    };
}

const compile = (options?: Parameters<typeof fakeTemplate>[0]) =>
    new CachingTemplateProcessor(fakeTemplate(options)).compileLogic();

describe('CachingTemplateProcessor', () => {
    let engineCompile: any;

    beforeEach(() => {
        clearLogicCache();
        engineCompile = jest.spyOn(TemplateArchiveProcessor.prototype, 'compileLogic');
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('cache behaviour', () => {
        beforeEach(() => {
            let n = 0;
            engineCompile.mockImplementation(async () => compiled(String(n++)));
        });

        it('compiles once for separate processors of the same template', async () => {
            expect(await compile()).toBe(await compile());
            expect(engineCompile).toHaveBeenCalledTimes(1);
        });

        it('compiles once when requests arrive together', async () => {
            await Promise.all([compile(), compile(), compile()]);
            expect(engineCompile).toHaveBeenCalledTimes(1);
        });

        it.each([
            ['logic', { logic: 'b' }],
            ['model', { model: 'n' }],
            ['template type', { typeName: 'U' }],
        ])('compiles again when the %s differs', async (_what, change) => {
            const before = await compile();
            expect(await compile(change)).not.toBe(before);
            expect(engineCompile).toHaveBeenCalledTimes(2);
        });

        it('does not remember a failed compilation', async () => {
            engineCompile.mockRejectedValueOnce(new Error('bad logic'));
            await expect(compile()).rejects.toThrow('bad logic');
            await expect(compile()).resolves.toBeDefined();
            expect(engineCompile).toHaveBeenCalledTimes(2);
        });

        it('drops the least recently used template when full', async () => {
            await compile({ logic: 'oldest' });
            await compile({ logic: 'second' });
            for (let i = 2; i < MAX_CACHED_TEMPLATES; i++) await compile({ logic: `fill ${i}` });
            await compile({ logic: 'oldest' });
            await compile({ logic: 'one more' });
            engineCompile.mockClear();

            await compile({ logic: 'oldest' });
            expect(engineCompile).not.toHaveBeenCalled();
            await compile({ logic: 'second' });
            expect(engineCompile).toHaveBeenCalledTimes(1);
        });
    });

    it('compiles again when a pending compilation was evicted, and still answers the first request', async () => {
        let finishFirst!: (value: any) => void;
        engineCompile
            .mockImplementation(async () => compiled('other'))
            .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }));
        const first = compile({ logic: 'slow' });
        for (let i = 0; i < MAX_CACHED_TEMPLATES; i++) await compile({ logic: `fill ${i}` });

        engineCompile.mockClear();
        await expect(compile({ logic: 'slow' })).resolves.toEqual(compiled('other'));
        expect(engineCompile).toHaveBeenCalledTimes(1);

        finishFirst(compiled('slow'));
        await expect(first).resolves.toEqual(compiled('slow'));
    });

    describe('with a real template', () => {
        const NS = 'io.clause.latedeliveryandpenalty@0.1.0';
        const duration = (amount: number, unit: string) => ({ $class: 'org.accordproject.time@0.3.0.Duration', amount, unit });
        const data = {
            $class: `${NS}.TemplateModel`, $identifier: 'c1', clauseId: 'c1', forceMajeure: true,
            penaltyDuration: duration(9, 'days'), penaltyPercentage: 7, capPercentage: 2,
            termination: duration(2, 'weeks'), fractionalPart: 'days',
        };
        const request = (goodsValue: number) => ({
            $class: `${NS}.LateDeliveryAndPenaltyRequest`, $timestamp: '2026-01-01T00:00:00.000Z', forceMajeure: false,
            agreedDelivery: '2017-12-01T03:24:00Z', deliveredAt: '2017-12-20T03:24:00Z', goodsValue,
        });
        let template: any;

        beforeAll(async () => {
            template = await Template.fromDirectory(
                path.join(__dirname, '../test/archives/latedeliveryandpenalty-typescript'), { offline: true } as any);
        });

        it('compiles once across init and triggers, and carries only the state it is given', async () => {
            const state: any = (await new CachingTemplateProcessor(template).init(data)).state;
            const first: any = await new CachingTemplateProcessor(template).trigger(data, request(200), state);
            const second: any = await new CachingTemplateProcessor(template).trigger(data, request(1000), first.state);
            const fromStart: any = await new CachingTemplateProcessor(template).trigger(data, request(200), state);

            expect(engineCompile).toHaveBeenCalledTimes(1);
            expect([first.result.penalty, second.result.penalty]).toEqual([4, 20]);
            expect([first.state.count, second.state.count, fromStart.state.count]).toEqual([1, 2, 1]);
        });
    });
});
