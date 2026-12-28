const PROTOCOL = '#/components/schemas/org.accordproject.protocol@1.0.0.';

const deleted = {
    type: 'object',
    properties: { status: { type: 'string', enum: ['deleted'] } },
    required: ['status']
};

const template = { $ref: `${PROTOCOL}Template` };
const sharedModel = { $ref: `${PROTOCOL}SharedModel` };
const agreement = { $ref: `${PROTOCOL}Agreement` };

// [path, method, status that Concerto generates, schema of the body the server sends]
const writeOperations = [
    ['/templates', 'post', '201', template],
    ['/templates/{uri}', 'put', '202', template],
    ['/templates/{uri}', 'delete', '204', deleted],
    ['/sharedmodels', 'post', '201', sharedModel],
    ['/sharedmodels/{uri}', 'put', '202', sharedModel],
    ['/sharedmodels/{uri}', 'delete', '204', deleted],
    ['/agreements/{uri}', 'put', '202', agreement],
    ['/agreements/{uri}', 'delete', '204', deleted]
];

const descriptions = {
    post: 'Successful response - returns the created entity.',
    put: 'Successful response - returns the updated entity.',
    delete: 'Successful response - the entity was deleted.'
};

/**
 * Concerto generates 201, 202 and 204 responses without a body for write
 * operations. The server answers them with 200 and a JSON body, so describe
 * that instead. Operations that are missing are left alone. Call this before
 * merging openapi-extra-paths.json, so that its operations are kept as written.
 */
function applyWriteResponses(openapi) {
    for (const [path, method, generatedStatus, schema] of writeOperations) {
        const operation = openapi.paths?.[path]?.[method];
        const generated = operation?.responses?.[generatedStatus];

        if (!generated || generated.content) continue;

        const { [generatedStatus]: _generated, ...others } = operation.responses;
        operation.responses = {
            '200': {
                content: { 'application/json': { schema } },
                description: descriptions[method]
            },
            ...others
        };
    }

    return openapi;
}

module.exports = { applyWriteResponses, writeOperations };
