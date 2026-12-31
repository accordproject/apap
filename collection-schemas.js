
const collectionItemSchemas = {
    '/templates': '#/components/schemas/org.accordproject.protocol@1.0.0.Template',
    '/agreements': '#/components/schemas/org.accordproject.protocol@1.0.0.Agreement',
    '/sharedmodels': '#/components/schemas/org.accordproject.protocol@1.0.0.SharedModel'
};

function applyCollectionSchemas(openapi) {
    for (const [path, itemRef] of Object.entries(collectionItemSchemas)) {
        const operation = openapi.paths?.[path]?.get;
        const response = operation?.responses?.['200'];
        const jsonContent = response?.content?.['application/json'];

        if (!jsonContent) {
            throw new Error(`Missing application/json response for GET ${path}`);
        }

        jsonContent.schema = {
            type: 'object',
            properties: {
                items: {
                    type: 'array',
                    items: { $ref: itemRef }
                },
                total: { type: 'integer' },
                page: { type: 'integer' },
                limit: { type: 'integer' },
                totalPages: { type: 'integer' }
            },
            required: ['items', 'total', 'page', 'limit', 'totalPages']
        };

        response.description =
            'Successful response - returns a paginated collection of entities.';
    }

    return openapi;
}

module.exports = { applyCollectionSchemas };
