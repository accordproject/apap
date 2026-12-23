import request from 'supertest';
import express from 'express';
import AdmZip from 'adm-zip';
import { Template } from '@accordproject/cicero-core';
import { TemplateArchiveProcessor } from '@accordproject/template-engine';
import capabilitiesRouter, { SERVER_CAPABILITIES } from './capabilities';

function buildApp() {
    const app = express();
    app.use('/capabilities', capabilitiesRouter);
    return app;
}

/**
 * Valid FeatureType enum values defined in model/protocol.cto
 */
const VALID_FEATURE_TYPES = new Set([
    'TEMPLATE_MANAGE',
    'TEMPLATE_VERIFY_SIGNATURES',
    'TEMPLATE_LOGIC',
    'TEMPLATE_STATEFUL',
    'LOGIC_WASM',
    'LOGIC_ES2015',
    'LOGIC_TYPESCRIPT',
    'AGREEMENT_MANAGE',
    'AGREEMENT_TRIGGER',
    'AGREEMENT_STATE',
    'AGREEMENT_CONVERT_HTML',
    'AGREEMENT_LEGAL_CONTEXT',
    'AGREEMENT_SIGNING',
    'SHARED_MODEL_MANAGE',
]);

describe('GET /capabilities', () => {
    it('returns HTTP 200 with application/json', async () => {
        const app = buildApp();
        const res = await request(app).get('/capabilities');

        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(/application\/json/);
    });

    it('returns an object adhering to the Concerto Capabilities concept schema', async () => {
        const app = buildApp();
        const res = await request(app).get('/capabilities');

        expect(res.body).toEqual(SERVER_CAPABILITIES);
        expect(res.body.$class).toBe('org.accordproject.protocol@1.0.0.Capabilities');
        expect(Array.isArray(res.body.features)).toBe(true);
        expect(res.body.features).toEqual(
            expect.arrayContaining([
                'TEMPLATE_MANAGE',
                'SHARED_MODEL_MANAGE',
                'AGREEMENT_MANAGE',
                'AGREEMENT_CONVERT_HTML',
                'AGREEMENT_TRIGGER',
                'AGREEMENT_LEGAL_CONTEXT',
            ]),
        );
    });

    it('contains valid known features defined in protocol.cto FeatureType enum and no duplicates', async () => {
        const app = buildApp();
        const res = await request(app).get('/capabilities');

        const features = res.body.features;
        const uniqueFeatures = new Set(features);
        expect(uniqueFeatures.size).toBe(features.length);
        expect(features.length).toBeGreaterThan(0);
        features.forEach((feature: string) => {
            expect(VALID_FEATURE_TYPES.has(feature)).toBe(true);
        });
    });

    it('advertises support for executing TypeScript template logic', async () => {
        const res = await request(buildApp()).get('/capabilities').expect(200);

        expect(res.body.features).toEqual(expect.arrayContaining([
            'TEMPLATE_LOGIC',
            'LOGIC_TYPESCRIPT',
        ]));
    });

    it('does not advertise ES2015 template logic, which template-engine cannot execute', async () => {
        const zip = new AdmZip();
        zip.addFile('package.json', Buffer.from(JSON.stringify({
            name: 'js-logic',
            version: '1.0.0',
            accordproject: { template: 'clause', cicero: '^2.0.0', runtime: 'es6' },
        })));
        zip.addFile('model/model.cto', Buffer.from(
            'namespace org.test.js@1.0.0\n@template\nconcept TemplateModel { o String name }',
        ));
        zip.addFile('text/grammar.tem.md', Buffer.from('Hello {{name}}.'));
        zip.addFile('logic/logic.js', Buffer.from('class Logic extends TemplateLogic {}'));
        const processor = new TemplateArchiveProcessor(await Template.fromArchive(zip.toBuffer()));

        await expect(processor.compileLogic()).rejects.toThrow('Only TypeScript is supported');

        const res = await request(buildApp()).get('/capabilities').expect(200);
        expect(res.body.features).not.toContain('LOGIC_ES2015');
    });

    it('advertises stateful templates and agreement state', async () => {
        const res = await request(buildApp()).get('/capabilities').expect(200);

        expect(res.body.features).toEqual(expect.arrayContaining([
            'TEMPLATE_STATEFUL',
            'AGREEMENT_STATE',
        ]));
    });
});
