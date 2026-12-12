import { describe, expect, it, jest, beforeEach } from '@jest/globals';

describe('concertoValidation initialization and recovery', () => {
    beforeEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
    });

    it('recovers after a failed initial updateExternalModels() call without poisoning DEFAULT_MODEL_MANAGER', async () => {
        const updateExternalModelsMock = jest
            .fn<() => Promise<unknown[]>>()
            .mockRejectedValueOnce(new Error('Network timeout fetching external models'))
            .mockResolvedValueOnce([]);
        const addCTOModelMock = jest.fn();
        const fromJSONMock = jest
            .fn()
            .mockReturnValue({ $class: 'org.accordproject.protocol@1.0.0.Template' });
        const toJSONMock = jest
            .fn()
            .mockReturnValue({ $class: 'org.accordproject.protocol@1.0.0.Template', uri: 'apap://test' });

        jest.doMock('@accordproject/concerto-core', () => ({
            ModelManager: jest.fn().mockImplementation(() => ({
                addCTOModel: addCTOModelMock,
                updateExternalModels: updateExternalModelsMock,
            })),
            Factory: jest.fn().mockImplementation(() => ({})),
            Serializer: jest.fn().mockImplementation(() => ({
                fromJSON: fromJSONMock,
                toJSON: toJSONMock,
            })),
        }));

        const { concertoValidation } = await import('./concertovalidation');

        // 1. First call fails during external model load and returns a clean validation failure
        const firstResult = await concertoValidation('Template', { uri: 'apap://test' });
        expect(firstResult.success).toBe(false);
        if (!firstResult.success) {
            expect(firstResult.error.errors[0].message).toContain('Network timeout fetching external models');
        }
        expect(updateExternalModelsMock).toHaveBeenCalledTimes(1);

        // 2. Second call retries initialization on a fresh ModelManager and succeeds
        const secondResult = await concertoValidation('Template', { uri: 'apap://test' });
        expect(secondResult.success).toBe(true);
        expect(updateExternalModelsMock).toHaveBeenCalledTimes(2);
        expect(fromJSONMock).toHaveBeenCalledTimes(1);
        expect(toJSONMock).toHaveBeenCalledTimes(1);

        // 3. Third call reuses the cached DEFAULT_MODEL_MANAGER without calling updateExternalModels again
        const thirdResult = await concertoValidation('Template', { uri: 'apap://test' });
        expect(thirdResult.success).toBe(true);
        expect(updateExternalModelsMock).toHaveBeenCalledTimes(2);
    });

    it('deduplicates concurrent initialization calls so updateExternalModels runs once', async () => {
        let resolveExternal!: (value: unknown[]) => void;
        const externalPromise = new Promise<unknown[]>((resolve) => {
            resolveExternal = resolve;
        });

        const updateExternalModelsMock = jest
            .fn<() => Promise<unknown[]>>()
            .mockImplementationOnce(() => externalPromise);

        jest.doMock('@accordproject/concerto-core', () => ({
            ModelManager: jest.fn().mockImplementation(() => ({
                addCTOModel: jest.fn(),
                updateExternalModels: updateExternalModelsMock,
            })),
            Factory: jest.fn().mockImplementation(() => ({})),
            Serializer: jest.fn().mockImplementation(() => ({
                fromJSON: jest.fn().mockReturnValue({}),
                toJSON: jest.fn().mockReturnValue({ ok: true }),
            })),
        }));

        const { concertoValidation } = await import('./concertovalidation');

        const call1 = concertoValidation('Template', { uri: 'apap://one' });
        const call2 = concertoValidation('Template', { uri: 'apap://two' });

        await Promise.resolve();
        expect(updateExternalModelsMock).toHaveBeenCalledTimes(1);

        resolveExternal([]);
        const [res1, res2] = await Promise.all([call1, call2]);
        expect(res1.success).toBe(true);
        expect(res2.success).toBe(true);
        expect(updateExternalModelsMock).toHaveBeenCalledTimes(1);
    });

    it('uses a custom modelManager when provided without initializing DEFAULT_MODEL_MANAGER', async () => {
        const ModelManagerMock = jest.fn();

        jest.doMock('@accordproject/concerto-core', () => ({
            ModelManager: ModelManagerMock,
            Factory: jest.fn().mockImplementation(() => ({})),
            Serializer: jest.fn().mockImplementation(() => ({
                fromJSON: jest.fn().mockReturnValue({}),
                toJSON: jest.fn().mockReturnValue({ uri: 'apap://custom' }),
            })),
        }));

        const { concertoValidation } = await import('./concertovalidation');
        const customManager = {} as any;
        const result = await concertoValidation('Template', { uri: 'apap://custom' }, customManager);

        expect(result.success).toBe(true);
        expect(ModelManagerMock).not.toHaveBeenCalled();
    });
});
