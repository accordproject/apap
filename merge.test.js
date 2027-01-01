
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

test('keeps an explicit write response, even one without a body', (t) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'apap-openapi-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    fs.mkdirSync(path.join(cwd, 'output'));

    const collection = { responses: { '200': { content: { 'application/json': { schema: { type: 'array' } } } } } };
    const generated = { responses: { '204': { description: 'Successful response.' } } };
    const explicit = { responses: { '204': { description: 'Deleted.', headers: { 'X-Request-Id': { schema: { type: 'string' } } } } } };

    fs.writeFileSync(path.join(cwd, 'output', 'openapi.json'), JSON.stringify({
        info: {},
        paths: {
            '/templates': { get: collection },
            '/agreements': { get: collection },
            '/sharedmodels': { get: collection },
            '/templates/{uri}': { delete: generated },
            '/agreements/{uri}': { delete: generated }
        }
    }));
    fs.writeFileSync(path.join(cwd, 'openapi-extra-paths.json'), JSON.stringify({
        paths: { '/templates/{uri}': { delete: explicit } }
    }));

    execFileSync(process.execPath, [path.join(__dirname, 'merge.js')], { cwd });

    const { paths } = JSON.parse(fs.readFileSync(path.join(cwd, 'openapi.json'), 'utf8'));
    assert.deepEqual(paths['/templates/{uri}'].delete, explicit);
    assert.deepEqual(Object.keys(paths['/agreements/{uri}'].delete.responses), ['200']);
});

test('the checked-in openapi.json describes the write responses the server sends', () => {
    const { paths } = JSON.parse(fs.readFileSync(path.join(__dirname, 'openapi.json'), 'utf8'));
    const types = { '/templates': 'Template', '/sharedmodels': 'SharedModel', '/agreements': 'Agreement' };
    const success = (operation) => Object.keys(operation.responses).filter((status) => status.startsWith('2'));
    const schema = (operation) => operation.responses['200'].content['application/json'].schema;

    for (const [collection, type] of Object.entries(types)) {
        const entity = { $ref: `#/components/schemas/org.accordproject.protocol@1.0.0.${type}` };
        const { put, delete: remove } = paths[`${collection}/{uri}`];

        assert.deepEqual(success(put), ['200'], `PUT ${collection}/{uri}`);
        assert.deepEqual(schema(put), entity);
        assert.deepEqual(success(remove), ['200'], `DELETE ${collection}/{uri}`);
        assert.deepEqual(schema(remove).properties, { status: { type: 'string', enum: ['deleted'] } });
    }

    for (const collection of ['/templates', '/sharedmodels']) {
        const { post } = paths[collection];
        assert.deepEqual(success(post), ['200'], `POST ${collection}`);
        assert.deepEqual(schema(post), {
            $ref: `#/components/schemas/org.accordproject.protocol@1.0.0.${types[collection]}`
        });
    }
});
