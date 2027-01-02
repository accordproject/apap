
/**
 * Utility code to merge an Open API document (generated for Concerto resources)
 * with a fragment of an Open API document that defines additional paths.
 */
const { applyCollectionSchemas } = require('./collection-schemas');
const { orderSchemas } = require('./schema-order');
const fs = require('fs');

const base = fs.readFileSync('./output/openapi.json', 'utf8');
const baseJson = JSON.parse(base);

const extra = fs.readFileSync('./openapi-extra-paths.json', 'utf8');
const extraJson = JSON.parse(extra);

const mergedPaths = {};

Object.keys(baseJson.paths).forEach(pathKey => {
    mergedPaths[pathKey] = baseJson.paths[pathKey];
});

Object.keys(extraJson.paths).forEach(pathKey => {
    // Keep generated operations unless the fragment defines the same method.
    mergedPaths[pathKey] = {
        ...mergedPaths[pathKey],
        ...extraJson.paths[pathKey]
    };
});

const merged = {
    ...baseJson
};

merged.paths = mergedPaths;
merged.info.title = 'Accord Protocol';
merged.info.description = 'API for document generation and agreement automation';

applyCollectionSchemas(merged);

if (merged.components?.schemas) {
    orderSchemas(merged, fs.readFileSync('./model/protocol.cto', 'utf8'));
}

const templateLookup = merged.paths['/templates/{uri}']?.get;
if (templateLookup) {
    templateLookup.responses['404'] ??= {
        description: 'Template not found',
        content: {
            'application/json': {
                schema: {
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
                }
            }
        }
    };
}

fs.writeFileSync('./openapi.json', JSON.stringify(merged, null, 2));
