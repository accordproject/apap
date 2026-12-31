
const test = require('node:test');
const assert = require('node:assert/strict');

const { applyCollectionSchemas } = require('../collection-schemas');

const collections = {
    '/templates': '#/components/schemas/org.accordproject.protocol@1.0.0.Template',
    '/agreements': '#/components/schemas/org.accordproject.protocol@1.0.0.Agreement',
    '/sharedmodels': '#/components/schemas/org.accordproject.protocol@1.0.0.SharedModel'
};

function createOpenApiFixture() {
    const paths = {};

    for (const path of Object.keys(collections)) {
        paths[path] = {
            get: {
                responses: {
                    '200': {
                        description: 'Original array response',
                        content: {
                            'application/json': {
                                schema: {
                                    type: 'array',
                                    items: { type: 'string' }
                                }
                            }
                        }
                    }
                }
            }
        };
    }

    return { paths };
}

test('all collection GET responses use pagination envelopes', () => {
    const openapi = createOpenApiFixture();

    applyCollectionSchemas(openapi);

    for (const [path, itemRef] of Object.entries(collections)) {
        const response = openapi.paths[path].get.responses['200'];
        const schema = response.content['application/json'].schema;

        assert.equal(schema.type, 'object');
        assert.deepEqual(schema.properties.items, {
            type: 'array',
            items: { $ref: itemRef }
        });

        assert.deepEqual(
            Object.keys(schema.properties).sort(),
            ['items', 'limit', 'page', 'total', 'totalPages'].sort()
        );

        assert.deepEqual(
            schema.required,
            ['items', 'total', 'page', 'limit', 'totalPages']
        );

        assert.match(response.description, /paginated collection/);
    }
});

test('throws when a collection endpoint is missing', () => {
    const openapi = createOpenApiFixture();
    delete openapi.paths['/templates'];

    assert.throws(
        () => applyCollectionSchemas(openapi),
        /Missing application\/json response for GET \/templates/
    );
});

test('throws when the JSON response is missing', () => {
    const openapi = createOpenApiFixture();
    delete openapi.paths['/agreements'].get.responses['200']
        .content['application/json'];

    assert.throws(
        () => applyCollectionSchemas(openapi),
        /Missing application\/json response for GET \/agreements/
    );
});
