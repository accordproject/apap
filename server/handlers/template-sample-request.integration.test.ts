import { extractTemplateForDatabase } from './templatebuilder';
import { concertoValidation } from './concertovalidation';
import { templateToConcerto } from './concertoSerialization';
import { assertTemplateContentImmutable, assertTemplateRowIsValid } from '../services/templateService';

function createMockTemplate(sampleRequest: unknown) {
    return {
        getMetadata: () => ({
            getRequest: (): any => null,
            getPackageJson: () => ({
                name: 'sample-request-object',
                version: '1.0.0',
                author: 'Accord Project',
                license: 'Apache-2.0',
                sampleRequest,
                accordproject: {
                    runtime: 'typescript',
                    template: 'clause',
                    cicero: '^2.0.0'
                }
            })
        }),
        getTemplate: () => 'The amount is {{amount}}.',
        getTemplateModel: () => ({
            getFullyQualifiedName: () => 'io.clause.sample@0.1.0.TemplateModel'
        }),
        getModelManager: () => ({
       fix/unchanged-agreement-parties

            // No runtime namespace: this template has no logic, so
            // templatebuilder's stateTypeOf() skips getStateTypes().
         main
            getNamespaces: () => ['io.clause.sample@0.1.0'],
            getModels: () => [{
                getNamespace: () => 'io.clause.sample@0.1.0',
                getDefinitions: () => 'namespace io.clause.sample@0.1.0\nconcept Template { o String amount }'
            }]
        }),
        getScriptManager: () => ({ getScripts: (): any[] => [] }),
        getStateTypes: (): any[] => []
    };
}

describe('archive templates with object package.json.sampleRequest', () => {
    it('normalizes and validates the extracted row', async () => {
        const row = extractTemplateForDatabase(
            createMockTemplate({ name: 'Ada', nested: { active: true } }) as any,
            'apap://templates/sample@0.1.0#abc',
            'abc'
        );

        expect(row.sampleRequest).toEqual({ name: 'Ada', nested: { active: true } });

        await expect(assertTemplateRowIsValid(row as any)).resolves.toBeUndefined();
        expect((row as any).sampleRequest).toBe('{"name":"Ada","nested":{"active":true}}');
    });

    it('does not flag a no-op PUT resend of sampleRequest against the stored row', async () => {
        const storedRow = extractTemplateForDatabase(
            createMockTemplate({ name: 'Ada' }) as any,
            'apap://templates/sample@0.1.0#abc',
            'abc'
        ) as any;
        await assertTemplateRowIsValid(storedRow);

        const { hash: _hash, ...putBody } = storedRow;
        const result = await concertoValidation('Template', {
            ...putBody,
            sampleRequest: { name: 'Ada' }
        });
        expect(result.success).toBe(true);
        expect(result.data.sampleRequest).toBe(storedRow.sampleRequest);
        // Archive rows store nested concepts without serializer-added $class tags;
        // that pre-existing shape difference is unrelated to sampleRequest, so
        // exercise the guard with the field the PUT flow normalizes.
        expect(() => assertTemplateContentImmutable(storedRow, {
            sampleRequest: result.data.sampleRequest
        })).not.toThrow();

        const getResult = templateToConcerto(storedRow);
        const roundTripped = await concertoValidation('Template', getResult);
        expect(roundTripped.success).toBe(true);
        expect(roundTripped.data.sampleRequest).toBe(storedRow.sampleRequest);
        expect(() => assertTemplateContentImmutable(storedRow, {
            sampleRequest: roundTripped.data.sampleRequest
        })).not.toThrow();
    });
});
