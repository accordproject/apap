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

    const list = { operationId: 'listTemplates' };
    const generatedCreate = { operationId: 'createTemplate', summary: 'Generated create' };
    const create = { operationId: 'createTemplate', requestBody: { required: true } };
    const remove = { operationId: 'deleteTemplate' };
    const execute = { operationId: 'executeTemplate' };
    const listAgreements = { operationId: 'listAgreements' };

    fs.writeFileSync(path.join(cwd, 'output', 'openapi.json'), JSON.stringify({
        info: {},
        paths: {
            '/templates': { get: list, post: generatedCreate },
            '/agreements': { get: listAgreements }
        }
    }));
    fs.writeFileSync(path.join(cwd, 'openapi-extra-paths.json'), JSON.stringify({
        paths: {
            '/templates': { post: create, delete: remove },
            '/templates/execute': { post: execute }
        }
    }));

    execFileSync(process.execPath, [path.join(__dirname, 'merge.js')], { cwd });
    const merged = JSON.parse(fs.readFileSync(path.join(cwd, 'openapi.json'), 'utf8'));
    assert.deepEqual(merged.paths, {
        '/templates': { get: list, post: create, delete: remove },
        '/agreements': { get: listAgreements },
        '/templates/execute': { post: execute }
    });
});
