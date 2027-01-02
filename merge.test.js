
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

test('merges methods on shared paths and lets explicit operations override generated ones', (t) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'apap-openapi-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    fs.mkdirSync(path.join(cwd, 'output'));

    const jsonResponse = {
        '200': {
            description: 'OK',
            content: {
                'application/json': {
                    schema: { type: 'array' }
                }
            }
        }
    };

    const list = {
        operationId: 'listTemplates',
        responses: jsonResponse
    };

    const generatedCreate = {
        operationId: 'createTemplate',
        summary: 'Generated create'
    };

    const create = {
        operationId: 'createTemplate',
        requestBody: { required: true }
    };

    const remove = { operationId: 'deleteTemplate' };
    const execute = { operationId: 'executeTemplate' };

    const listAgreements = {
        operationId: 'listAgreements',
        responses: jsonResponse
    };

    const listSharedModels = {
        operationId: 'listSharedModels',
        responses: jsonResponse
    };

    fs.writeFileSync(path.join(cwd, 'output', 'openapi.json'), JSON.stringify({
        info: {},
        paths: {
            '/templates': { get: list, post: generatedCreate },
            '/templates/{uri}': { get: { operationId: 'getTemplate', responses: jsonResponse } },
            '/agreements': { get: listAgreements },
            '/sharedmodels': { get: listSharedModels }
        }
    }));

    fs.writeFileSync(path.join(cwd, 'openapi-extra-paths.json'), JSON.stringify({
        paths: {
            '/templates': { post: create, delete: remove },
            '/templates/execute': { post: execute }
        }
    }));

    execFileSync(process.execPath, [path.join(__dirname, 'merge.js')], { cwd });

    const merged = JSON.parse(
        fs.readFileSync(path.join(cwd, 'openapi.json'), 'utf8')
    );

    assert.equal(
        merged.paths['/templates'].get.operationId,
        'listTemplates'
    );

    assert.deepEqual(merged.paths['/templates'].post, create);
    assert.deepEqual(merged.paths['/templates'].delete, remove);
    const lookup = merged.paths['/templates/{uri}'].get;
    assert.deepEqual(lookup.responses['200'], jsonResponse['200']);
    assert.deepEqual(lookup.responses['404'].content['application/json'].schema, {
        type: 'object',
        properties: {
            error: {
                type: 'object',
                properties: {
                    code: { type: 'string', enum: ['TEMPLATE_NOT_FOUND'] },
                    message: { type: 'string' },
                    details: {
                        type: 'object',
                        properties: { identifier: { type: 'string' } }
                    }
                },
                required: ['code', 'message']
            }
        },
        required: ['error']
    });

    assert.equal(
        merged.paths['/agreements'].get.operationId,
        'listAgreements'
    );

    assert.equal(
        merged.paths['/sharedmodels'].get.operationId,
        'listSharedModels'
    );

    assert.deepEqual(
        merged.paths['/templates/execute'].post,
        execute
    );
});

test('writes the same openapi.json whatever order the generator emitted the schemas in', (t) => {
    const runMerge = (schemaNames) => {
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'apap-openapi-'));
        t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
        fs.mkdirSync(path.join(cwd, 'output'));
        fs.mkdirSync(path.join(cwd, 'model'));
        fs.copyFileSync(path.join(__dirname, 'model', 'protocol.cto'), path.join(cwd, 'model', 'protocol.cto'));

        const collection = { responses: { '200': { content: { 'application/json': { schema: { type: 'array' } } } } } };
        fs.writeFileSync(path.join(cwd, 'output', 'openapi.json'), JSON.stringify({
            info: {},
            paths: {
                '/templates': { get: collection },
                '/agreements': { get: collection },
                '/sharedmodels': { get: collection }
            },
            components: { schemas: Object.fromEntries(schemaNames.map((name) => [name, { title: name }])) }
        }));
        fs.writeFileSync(path.join(cwd, 'openapi-extra-paths.json'), JSON.stringify({ paths: {} }));

        execFileSync(process.execPath, [path.join(__dirname, 'merge.js')], { cwd });
        return fs.readFileSync(path.join(cwd, 'openapi.json'), 'utf8');
    };

    const protocol = ['org.accordproject.protocol@1.0.0.Template', 'org.accordproject.protocol@1.0.0.Agreement'];
    const party = ['org.accordproject.party@0.2.0.Party'];
    const metamodel = ['concerto.metamodel@0.4.0.Model'];
    const commonmark = ['org.accordproject.commonmark@0.5.0.Document'];

    const first = runMerge([...protocol, ...party, ...metamodel, ...commonmark]);
    const second = runMerge([...protocol, ...commonmark, ...party, ...metamodel]);

    assert.equal(first, second);
    assert.deepEqual(Object.keys(JSON.parse(first).components.schemas), [
        ...protocol, ...metamodel, ...commonmark, ...party
    ]);
});
