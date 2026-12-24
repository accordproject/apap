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

    it.each([0, false])('stringifies falsy JSON scalar %p for data and state', async (value) => {
        const modelManager = createAgreementModelManager();
        const body: Record<string, unknown> = { data: value, state: value };
        const expected = JSON.stringify(value);

        const result = await concertoValidation('Agreement', body, modelManager);

        expect(result.success).toBe(true);
        expect(body.data).toBe(expected);
        expect(body.state).toBe(expected);
        expect(result.data).toMatchObject({ data: expected, state: expected });
    });

    it.each(['data', 'state'])('rejects an empty-string JSON scalar for Agreement.%s', async (field) => {
        const modelManager = createAgreementModelManager();
        const body: Record<string, unknown> = { data: { ok: true } };
        body[field] = '';

        const result = await concertoValidation('Agreement', body, modelManager);

        expect(result.success).toBe(false);
        expect(result.error).toEqual({
            errors: [{ message: `Invalid JSON string for Agreement.${field}` }]
        });
    });

    it('treats null data as absent and rejects it as missing required data', async () => {
        const modelManager = createAgreementModelManager();
        const body: Record<string, unknown> = { data: null };

        const result = await concertoValidation('Agreement', body, modelManager);

        expect(result.success).toBe(false);
        expect(result.error.errors[0].message).toContain('is missing the required field "data"');
        expect(body.data).toBeNull();
    });

    it('treats optional state null as absent', async () => {
        const modelManager = createAgreementModelManager();
        const body: Record<string, unknown> = { data: { ok: true }, state: null };

        const result = await concertoValidation('Agreement', body, modelManager);

        expect(result.success).toBe(true);
        expect(result.data).toEqual({
            $class: 'org.accordproject.protocol@1.0.0.Agreement',
            data: '{"ok":true}'
        });
    });

    it('handles non-object bodies', async () => {
        const modelManager = createAgreementModelManager();

        const nullBodyResult = await concertoValidation('Agreement', null, modelManager);
        expect(nullBodyResult.success).toBe(false);
    });
});

describe('Template sampleRequest JSON scalar normalization', () => {
    const uri = 'apap://templates/1';

    const createTemplateModelManager = () => {
        const modelManager = new ModelManager({ addMetamodel: true });
        modelManager.addCTOModel(
            'namespace org.accordproject.protocol@1.0.0\nscalar JSON extends String\nconcept Template { o String uri o JSON sampleRequest optional }',
            'template.cto'
        );
        return modelManager;
    };

    it('stringifies object sampleRequest once', async () => {
        const modelManager = createTemplateModelManager();
        const body: Record<string, unknown> = {
            uri,
            sampleRequest: { name: 'Ada', nested: { active: true } }
        };

        const result = await concertoValidation('Template', body, modelManager);

        expect(result.success).toBe(true);
        expect(body.sampleRequest).toBe('{"name":"Ada","nested":{"active":true}}');
        expect(result.data).toEqual({
            $class: 'org.accordproject.protocol@1.0.0.Template',
            uri,
            sampleRequest: '{"name":"Ada","nested":{"active":true}}'
        });
    });

    it('stringifies array sampleRequest once', async () => {
        const modelManager = createTemplateModelManager();
        const body: Record<string, unknown> = {
            uri,
            sampleRequest: [{ line: 1 }, { line: 2 }]
        };

        const result = await concertoValidation('Template', body, modelManager);

        expect(result.success).toBe(true);
        expect(body.sampleRequest).toBe('[{"line":1},{"line":2}]');
        expect(result.data).toEqual({
            $class: 'org.accordproject.protocol@1.0.0.Template',
            uri,
            sampleRequest: '[{"line":1},{"line":2}]'
        });
    });

    it('preserves a valid JSON string without double-encoding', async () => {
        const modelManager = createTemplateModelManager();
        const sampleRequest = '{"name":"Ada"}';
        const body: Record<string, unknown> = { uri, sampleRequest };

        const result = await concertoValidation('Template', body, modelManager);

        expect(result.success).toBe(true);
        expect(body.sampleRequest).toBe(sampleRequest);
        expect(result.data).toEqual({
            $class: 'org.accordproject.protocol@1.0.0.Template',
            uri,
            sampleRequest
        });
    });

    it('preserves legacy non-JSON string sampleRequest values', async () => {
        const modelManager = createTemplateModelManager();
        const sampleRequest = 'legacy sample text';
        const body: Record<string, unknown> = { uri, sampleRequest };

        const result = await concertoValidation('Template', body, modelManager);

        expect(result.success).toBe(true);
        expect(body.sampleRequest).toBe(sampleRequest);
        expect(result.data).toEqual({
            $class: 'org.accordproject.protocol@1.0.0.Template',
            uri,
            sampleRequest
        });
    });

    it('leaves null and undefined sampleRequest unchanged', async () => {
        const modelManager = createTemplateModelManager();

        const nullBody: Record<string, unknown> = { uri, sampleRequest: null };
        const nullResult = await concertoValidation('Template', nullBody, modelManager);
        expect(nullResult.success).toBe(true);
        expect(nullBody.sampleRequest).toBeNull();

        const absentBody: Record<string, unknown> = { uri };
        const absentResult = await concertoValidation('Template', absentBody, modelManager);
        expect(absentResult.success).toBe(true);
        expect(absentBody).not.toHaveProperty('sampleRequest');
    });

    it('still rejects a non-object body', async () => {
        const modelManager = createTemplateModelManager();

        const result = await concertoValidation('Template', null, modelManager);

        expect(result.success).toBe(false);
    });
});

