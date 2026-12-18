import { ModelManager } from '@accordproject/concerto-core';
import { concertoValidation, getDefaultModelManager } from './concertovalidation';

describe('Concerto model manager initialization', () => {
    afterEach(() => jest.restoreAllMocks());

    it('uses a supplied ModelManager without loading the default model', async () => {
        const modelManager = new ModelManager({ addMetamodel: true });
        modelManager.addCTOModel('namespace org.accordproject.protocol@1.0.0\nconcept Simple { o String name }', 'simple.cto');
        const updateExternalModels = jest.spyOn(ModelManager.prototype, 'updateExternalModels');

        const result = await concertoValidation('Simple', { name: 'ok' }, modelManager);

        expect(result.success).toBe(true);
        expect(updateExternalModels).not.toHaveBeenCalled();
    });

    it('rejects a failed default load and retries with a fresh manager on the next call', async () => {
        const managers: ModelManager[] = [];
        const updateExternalModels = jest.spyOn(ModelManager.prototype, 'updateExternalModels')
            .mockImplementationOnce(function (this: ModelManager) {
                managers.push(this);
                return Promise.reject(new Error('fetch failed'));
            })
            .mockImplementationOnce(function (this: ModelManager) {
                managers.push(this);
                return Promise.resolve(undefined as any);
            });

        // A model load failure is a server error, not an invalid request body.
        await expect(concertoValidation('Agreement', {})).rejects.toThrow('fetch failed');

        // The rejection is not cached: the next call retries on a fresh instance.
        await expect(getDefaultModelManager()).resolves.toBeInstanceOf(ModelManager);
        expect(updateExternalModels).toHaveBeenCalledTimes(2);
        expect(managers[1]).not.toBe(managers[0]);

        // Once loaded, the manager is reused without another fetch.
        await expect(getDefaultModelManager()).resolves.toBeInstanceOf(ModelManager);
        expect(updateExternalModels).toHaveBeenCalledTimes(2);
    });
});

describe('Agreement JSON scalar normalization', () => {
    const createAgreementModelManager = () => {
        const modelManager = new ModelManager({ addMetamodel: true });
        modelManager.addCTOModel(
            'namespace org.accordproject.protocol@1.0.0\nscalar JSON extends String\nconcept Agreement { o JSON data o JSON state optional }',
            'agreement.cto'
        );
        return modelManager;
    };

    it('preserves valid JSON string data and state without double-encoding', async () => {
        const modelManager = createAgreementModelManager();
        const body = {
            data: '{"price":10,"currency":"USD"}',
            state: '{"status":"active"}'
        };

        const result = await concertoValidation('Agreement', body, modelManager);

        expect(result.success).toBe(true);
        expect(body.data).toBe('{"price":10,"currency":"USD"}');
        expect(body.state).toBe('{"status":"active"}');
        expect(result.data).toEqual({
            $class: 'org.accordproject.protocol@1.0.0.Agreement',
            data: '{"price":10,"currency":"USD"}',
            state: '{"status":"active"}'
        });
    });

    it('stringifies object data and state once', async () => {
        const modelManager = createAgreementModelManager();
        const body: Record<string, unknown> = {
            data: { price: 10 },
            state: ['pending']
        };

        const result = await concertoValidation('Agreement', body, modelManager);

        expect(result.success).toBe(true);
        expect(body.data).toBe('{"price":10}');
        expect(body.state).toBe('["pending"]');
    });

    it('rejects malformed JSON strings for Agreement.data and Agreement.state', async () => {
        const modelManager = createAgreementModelManager();

        const badData = await concertoValidation('Agreement', { data: 'not-valid-json' }, modelManager);
        expect(badData.success).toBe(false);
        expect(badData.error).toEqual({
            errors: [{ message: 'Invalid JSON string for Agreement.data' }]
        });

        const badState = await concertoValidation('Agreement', { data: '{"ok":true}', state: '{broken' }, modelManager);
        expect(badState.success).toBe(false);
        expect(badState.error).toEqual({
            errors: [{ message: 'Invalid JSON string for Agreement.state' }]
        });
    });

    it('leaves falsy data and state values unchanged and handles non-object bodies', async () => {
        const modelManager = createAgreementModelManager();

        const emptyStringBody: Record<string, unknown> = { data: '', state: null };
        await concertoValidation('Agreement', emptyStringBody, modelManager);
        expect(emptyStringBody.data).toBe('');
        expect(emptyStringBody.state).toBeNull();

        const nullBodyResult = await concertoValidation('Agreement', null, modelManager);
        expect(nullBodyResult.success).toBe(false);
    });
});
