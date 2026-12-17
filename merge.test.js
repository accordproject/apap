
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
