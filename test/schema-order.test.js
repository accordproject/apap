
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { namespaceOrder, orderSchemas } = require('../schema-order');

const MODEL = `namespace org.example.main@1.0.0

import b.second@1.0.0.{One,Two} from https://example.com/second.cto
import a.first@2.0.0.Thing from https://example.com/first.cto
import c.third@0.1.0.* from https://example.com/third.cto
`;

test('reads the model namespace, then imports in declaration order', () => {
    assert.deepEqual(namespaceOrder(MODEL), [
        'org.example.main@1.0.0',
        'b.second@1.0.0',
        'a.first@2.0.0',
        'c.third@0.1.0',
    ]);
});

test('reads the protocol model the generator compiles', () => {
    const model = fs.readFileSync(path.join(__dirname, '..', 'model', 'protocol.cto'), 'utf8');
    assert.deepEqual(namespaceOrder(model), [
        'org.accordproject.protocol@1.0.0',
        'concerto.metamodel@0.4.0',
        'org.accordproject.commonmark@0.5.0',
        'org.accordproject.party@0.2.0',
    ]);
});

test('orders schemas by namespace and keeps the generated order within one', () => {
    const openapi = {
        components: {
            schemas: {
                'zz.unknown@1.0.0.Z': {},
                'a.first@2.0.0.Thing': {},
                'org.example.main@1.0.0.Beta': {},
                'b.second@1.0.0.Two': {},
                'aa.unknown@1.0.0.A': {},
                'org.example.main@1.0.0.Alpha': {},
                'b.second@1.0.0.One': {},
            },
        },
    };

    orderSchemas(openapi, MODEL);

    assert.deepEqual(Object.keys(openapi.components.schemas), [
        'org.example.main@1.0.0.Beta',
        'org.example.main@1.0.0.Alpha',
        'b.second@1.0.0.Two',
        'b.second@1.0.0.One',
        'a.first@2.0.0.Thing',
        'aa.unknown@1.0.0.A',
        'zz.unknown@1.0.0.Z',
    ]);
});

test('gives the same order whichever import finished downloading first', () => {
    // The generator emits each namespace as one block; only the block order varies.
    const blocks = {
        main: ['org.example.main@1.0.0.A', 'org.example.main@1.0.0.B'],
        first: ['a.first@2.0.0.X'],
        second: ['b.second@1.0.0.Y', 'b.second@1.0.0.W'],
        third: ['c.third@0.1.0.Z'],
    };
    const runs = [
        ['main', 'first', 'second', 'third'],
        ['main', 'third', 'second', 'first'],
        ['main', 'second', 'third', 'first'],
    ].map((blockOrder) => {
        const keys = blockOrder.flatMap((block) => blocks[block]);
        const openapi = { components: { schemas: Object.fromEntries(keys.map((k) => [k, { title: k }])) } };
        orderSchemas(openapi, MODEL);
        return JSON.stringify(openapi);
    });

    assert.equal(new Set(runs).size, 1);
});

test('leaves a document without schemas alone', () => {
    const openapi = { paths: {} };
    orderSchemas(openapi, MODEL);
    assert.deepEqual(openapi, { paths: {} });
});
