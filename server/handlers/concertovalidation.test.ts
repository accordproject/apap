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
            state: { status: 'pending' }
        };

        const result = await concertoValidation('Agreement', body, modelManager);

        expect(result.success).toBe(true);
        expect(body.data).toBe('{"price":10}');
        expect(body.state).toBe('{"status":"pending"}');
    });

    it.each([
        ['array', [1, 2]],
        ['number', 123],
        ['boolean', true],
    ])('rejects non-object %s values for Agreement.data and Agreement.state', async (_label, invalidValue) => {
        const modelManager = createAgreementModelManager();

        const badData = await concertoValidation('Agreement', { data: invalidValue }, modelManager);
        expect(badData.success).toBe(false);
        expect(badData.error).toEqual({
            errors: [{ message: 'Agreement.data must be a JSON object' }]
        });

        const badState = await concertoValidation(
            'Agreement',
            { data: { ok: true }, state: invalidValue },
            modelManager,
        );
        expect(badState.success).toBe(false);
        expect(badState.error).toEqual({
            errors: [{ message: 'Agreement.state must be a JSON object' }]
        });
    });

    it.each([
        ['array string', '["pending"]'],
        ['empty array string', '[]'],
        ['null string', 'null'],
        ['number string', '123'],
        ['boolean string', 'true'],
        ['quoted string', '"hello"'],
        ['double-encoded object string', JSON.stringify(JSON.stringify({ ok: true }))],
    ])('rejects JSON-encoded non-object %s for Agreement.data and Agreement.state', async (_label, rawValue) => {
        const modelManager = createAgreementModelManager();

        const badData = await concertoValidation('Agreement', { data: rawValue }, modelManager);
        expect(badData.success).toBe(false);
        expect(badData.error).toEqual({
            errors: [{ message: 'Agreement.data must deserialize to a JSON object' }]
        });

        const badState = await concertoValidation(
            'Agreement',
            { data: { ok: true }, state: rawValue },
            modelManager,
        );
        expect(badState.success).toBe(false);
        expect(badState.error).toEqual({
            errors: [{ message: 'Agreement.state must deserialize to a JSON object' }]
        });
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

describe('Concerto $class discriminator enforcement', () => {
    const createMultiConceptModelManager = () => {
        const modelManager = new ModelManager({ addMetamodel: true });
        modelManager.addCTOModel(
            [
                'namespace org.accordproject.protocol@1.0.0',
                'concept Agreement { o String uri }',
                'concept KeyValue { o String key o String value }',
            ].join('\n'),
            'protocol.cto',
        );
        modelManager.addCTOModel(
            [
                'namespace io.example.custom@1.0.0',
                'concept CustomRequest { o String payload }',
                'concept OtherRequest { o String other }',
            ].join('\n'),
            'custom.cto',
        );
        return modelManager;
    };

    it('rejects a caller-supplied $class that points to a different valid concept', async () => {
        const modelManager = createMultiConceptModelManager();

        const result = await concertoValidation(
            'Agreement',
            { $class: 'org.accordproject.protocol@1.0.0.KeyValue', key: 'k', value: 'v' },
            modelManager,
        );

        expect(result.success).toBe(false);
        expect(result.error?.errors?.[0]?.message).toMatch(/org\.accordproject\.protocol@1\.0\.0\.Agreement/);
    });

    it.each([null, 123, '', {}])('rejects invalid non-matching $class value %p', async (badClass) => {
        const modelManager = createMultiConceptModelManager();

        const result = await concertoValidation(
            'Agreement',
            { $class: badClass, uri: 'apap://agreements/1' },
            modelManager,
        );

        expect(result.success).toBe(false);
    });

    it('accepts a matching explicit $class or an omitted $class', async () => {
        const modelManager = createMultiConceptModelManager();

        const explicit = await concertoValidation(
            'Agreement',
            { $class: 'org.accordproject.protocol@1.0.0.Agreement', uri: 'apap://agreements/1' },
            modelManager,
        );
        expect(explicit.success).toBe(true);
        expect(explicit.data.$class).toBe('org.accordproject.protocol@1.0.0.Agreement');

        const omitted = await concertoValidation(
            'Agreement',
            { uri: 'apap://agreements/1' },
            modelManager,
        );
        expect(omitted.success).toBe(true);
        expect(omitted.data.$class).toBe('org.accordproject.protocol@1.0.0.Agreement');
    });

    it('supports already-qualified FQN typeName while still rejecting mismatched $class', async () => {
        const modelManager = createMultiConceptModelManager();

        const validWithClass = await concertoValidation(
            'io.example.custom@1.0.0.CustomRequest',
            { $class: 'io.example.custom@1.0.0.CustomRequest', payload: 'hello' },
            modelManager,
        );
        expect(validWithClass.success).toBe(true);
        expect(validWithClass.data.$class).toBe('io.example.custom@1.0.0.CustomRequest');

        const validWithoutClass = await concertoValidation(
            'io.example.custom@1.0.0.CustomRequest',
            { payload: 'hello' },
            modelManager,
        );
        expect(validWithoutClass.success).toBe(true);
        expect(validWithoutClass.data.$class).toBe('io.example.custom@1.0.0.CustomRequest');

        const mismatched = await concertoValidation(
            'io.example.custom@1.0.0.CustomRequest',
            { $class: 'io.example.custom@1.0.0.OtherRequest', other: 'oops' },
            modelManager,
        );
        expect(mismatched.success).toBe(false);
        expect(mismatched.error?.errors?.[0]?.message).toMatch(/io\.example\.custom@1\.0\.0\.CustomRequest/);
    });

    it('normalizes Agreement.data/state and Template.sampleRequest identically for short and FQN typeName', async () => {
        const modelManager = new ModelManager({ addMetamodel: true });
        modelManager.addCTOModel(
            [
                'namespace org.accordproject.protocol@1.0.0',
                'scalar JSON extends String',
                'concept Agreement { o String uri o JSON data optional o JSON state optional }',
                'concept Template { o String uri o JSON sampleRequest optional }',
            ].join('\n'),
            'protocol.cto',
        );

        const shortAgreement = await concertoValidation(
            'Agreement',
            { uri: 'apap://agreements/1', data: { price: 10 }, state: { count: 1 } },
            modelManager,
        );
        const fqnAgreement = await concertoValidation(
            'org.accordproject.protocol@1.0.0.Agreement',
            { uri: 'apap://agreements/1', data: { price: 10 }, state: { count: 1 } },
            modelManager,
        );
        expect(shortAgreement.success).toBe(true);
        expect(fqnAgreement.success).toBe(true);
        expect(fqnAgreement.data).toEqual(shortAgreement.data);

        const shortTemplate = await concertoValidation(
            'Template',
            { uri: 'ap://tmpl@1.0.0#hash', sampleRequest: { hello: 'world' } },
            modelManager,
        );
        const fqnTemplate = await concertoValidation(
            'org.accordproject.protocol@1.0.0.Template',
            { uri: 'ap://tmpl@1.0.0#hash', sampleRequest: { hello: 'world' } },
            modelManager,
        );
        expect(shortTemplate.success).toBe(true);
        expect(fqnTemplate.success).toBe(true);
        expect(fqnTemplate.data).toEqual(shortTemplate.data);
    });
});

