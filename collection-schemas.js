
const collectionItemSchemas = {
    '/templates': '#/components/schemas/org.accordproject.protocol@1.0.0.Template',
    '/agreements': '#/components/schemas/org.accordproject.protocol@1.0.0.Agreement',
    '/sharedmodels': '#/components/schemas/org.accordproject.protocol@1.0.0.SharedModel'
};

const paginationQueryParameters = [
    {
        name: 'page',
        in: 'query',
        required: false,
        description: 'Page number (1-indexed).',
        schema: {
            type: 'integer',
            format: 'int64',
            minimum: 1,
            default: 1
        }
    },
    {
        name: 'limit',
        in: 'query',
        required: false,
        description: 'Maximum number of items per page.',
        schema: {
            type: 'integer',
            format: 'int32',
            minimum: 1,
            maximum: 100,
            default: 100
        }
    }
];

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

        const existingParameters = Array.isArray(operation.parameters)
            ? operation.parameters
            : [];
        const existingQueryNames = new Set(
            existingParameters
                .filter((param) => param?.in === 'query')
                .map((param) => param.name)
        );
        const addedParameters = paginationQueryParameters
            .filter((param) => !existingQueryNames.has(param.name))
            .map((param) => ({
                ...param,
                schema: { ...param.schema }
            }));

        operation.parameters = [...existingParameters, ...addedParameters];
    }

    return openapi;
}

module.exports = { applyCollectionSchemas };
