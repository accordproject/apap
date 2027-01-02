import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(new URL('../../server/package.json', import.meta.url));
const express = require('express');
const request = require('supertest');
const { PgDialect } = require('drizzle-orm/pg-core');

test('a client can refresh its template list after a stale URI returns 404', async () => {
    const { default: templatesRouter } = require('./dist/handlers/templates.js');
    const { globalErrorHandler } = require('./dist/middleware/errorHandler.js');
    const replacement = {
        uri: 'https://example.test/templates/active@1.0.0',
        author: 'Test fixture',
        version: '1.0.0',
        license: 'Apache-2.0',
        metadata: {},
        templateModel: {},
        text: {},
    };
    const dialect = new PgDialect();
    const app = express();
    app.use((req, res, next) => {
        res.locals.db = {
            select(fields) {
                return {
                    from: () => ({
                        where(condition) {
                            if (fields) return Promise.resolve([{ count: 1 }]);
                            const rows = !condition ||
                                dialect.sqlToQuery(condition).params.includes(replacement.uri)
                                ? [replacement] : [];
                            return {
                                limit: () => Object.assign(Promise.resolve(rows), {
                                    offset: async () => rows,
                                }),
                                orderBy: () => ({
                                    limit: () => ({ offset: async () => rows }),
                                }),
                            };
                        },
                    }),
                };
            },
        };
        next();
    });
    app.use('/templates', templatesRouter);
    app.use(globalErrorHandler);
    const client = request(app);
    const lookup = uri => client.get('/templates/' + encodeURIComponent(uri));

    const retiredUri = 'https://example.test/templates/retired@1.0.0';
    const missing = await lookup(retiredUri).expect(404);
    assert.equal(missing.body.error.code, 'TEMPLATE_NOT_FOUND');
    assert.equal(missing.body.error.details.identifier, retiredUri);

    const refreshed = await client.get('/templates').expect(200);
    assert.equal(refreshed.body.items.length, 1);
    assert.equal(refreshed.body.items[0].uri, replacement.uri);

    const recovered = await lookup(refreshed.body.items[0].uri).expect(200);
    assert.equal(recovered.body.uri, replacement.uri);
});
