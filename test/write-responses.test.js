const test = require('node:test');
const assert = require('node:assert/strict');

const { applyWriteResponses, writeOperations } = require('../write-responses');

test('replaces every generated bodyless response with 200 and a JSON body', () => {
    const openapi = { paths: {} };
    for (const [path, method, status] of writeOperations) {
        openapi.paths[path] = {
            ...openapi.paths[path],
            [method]: { responses: { [status]: { description: 'Successful response.' }, '404': { description: 'Not found.' } } }
        };
    }

    applyWriteResponses(openapi);

    for (const [path, method, , schema] of writeOperations) {
        const { responses } = openapi.paths[path][method];
        assert.deepEqual(Object.keys(responses).sort(), ['200', '404'], `${method} ${path}`);
        assert.deepEqual(responses['200'].content['application/json'].schema, schema);
        assert.equal(responses['404'].description, 'Not found.');
    }
});

test('leaves missing operations and responses with their own body alone', () => {
    const own = { responses: { '201': { description: 'Own.', content: { 'application/json': { schema: {} } } } } };
    const openapi = { paths: { '/templates': { post: own, get: { responses: {} } } } };
    const before = structuredClone(openapi);

    applyWriteResponses(openapi);

    assert.deepEqual(openapi, before);
    assert.deepEqual(applyWriteResponses({}), {});
});
