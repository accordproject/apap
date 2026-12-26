/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import fs from 'fs';
import path from 'path';
import { ModelManager } from '@accordproject/concerto-core';
import { generateDrizzleSchema } from './drizzle-gen';

const PROTOCOL_CTO_PATH = path.resolve(__dirname, '../../model/protocol.cto');
const COMMITTED_SCHEMA_PATH = path.resolve(__dirname, '../db/schema.ts');

describe('scripts/drizzle-gen', () => {
    const protocolCto = fs.readFileSync(PROTOCOL_CTO_PATH, 'utf8');
    const committedSchema = fs.readFileSync(COMMITTED_SCHEMA_PATH, 'utf8');

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('performs zero disk writes and zero network calls when imported', () => {
        const writeFileSpy = jest.spyOn(fs, 'writeFileSync');
        const mkdirSpy = jest.spyOn(fs, 'mkdirSync');
        const updateExternalSpy = jest.spyOn(ModelManager.prototype, 'updateExternalModels');

        jest.isolateModules(() => {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const mod = require('./drizzle-gen');
            expect(typeof mod.generateDrizzleSchema).toBe('function');
        });

        expect(writeFileSpy).not.toHaveBeenCalled();
        expect(mkdirSpy).not.toHaveBeenCalled();
        expect(updateExternalSpy).not.toHaveBeenCalled();
    });

    it('generates Template.hash and Agreement.templateHash offline without disk writes', async () => {
        const writeFileSpy = jest.spyOn(fs, 'writeFileSync');
        const mkdirSpy = jest.spyOn(fs, 'mkdirSync');
        const updateExternalSpy = jest
            .spyOn(ModelManager.prototype, 'updateExternalModels')
            .mockRejectedValue(new Error('Unexpected network call in offline unit test'));

        const generated = await generateDrizzleSchema(protocolCto, {
            updateExternalModels: false,
        });

        expect(writeFileSpy).not.toHaveBeenCalled();
        expect(mkdirSpy).not.toHaveBeenCalled();
        expect(updateExternalSpy).not.toHaveBeenCalled();

        expect(generated).toContain("    varchar,\n");
        expect(generated).toContain(
            '   author: text().notNull(),\n   hash: varchar({ length: 64 }).unique(),\n'
        );
        expect(generated).toContain(
            '   template: text(),\n   templateHash: varchar({ length: 64 }),\n'
        );
    });

    it('normalizes CRLF input to LF before base64-encoding MODEL and emits LF-only output', async () => {
        const updateExternalSpy = jest
            .spyOn(ModelManager.prototype, 'updateExternalModels')
            .mockRejectedValue(new Error('Unexpected network call in offline unit test'));

        const lfCto = protocolCto.replace(/\r\n/g, '\n');
        const crlfCto = lfCto.replace(/\n/g, '\r\n');

        const fromLf = await generateDrizzleSchema(lfCto, { updateExternalModels: false });
        const fromCrlf = await generateDrizzleSchema(crlfCto, { updateExternalModels: false });

        expect(updateExternalSpy).not.toHaveBeenCalled();
        expect(fromCrlf).toBe(fromLf);
        expect(fromCrlf).not.toContain('\r\n');

        const match = fromCrlf.match(/export const MODEL="([^"]+)"/);
        expect(match).not.toBeNull();
        const decodedModel = Buffer.from(match![1], 'base64').toString('utf8');
        expect(decodedModel).toBe(lfCto);
        expect(decodedModel).not.toContain('\r\n');
    });

    it('does not inject hash columns into unrelated @resource declarations', async () => {
        const customCto = [
            'namespace org.example.custom@1.0.0',
            '@resource',
            'concept CustomItem identified by uri {',
            '    o String uri',
            '    o String label',
            '}',
        ].join('\n');

        const generated = await generateDrizzleSchema(customCto, {
            updateExternalModels: false,
        });

        expect(generated).toContain('export const CustomItem = pgTable("CustomItem", {');
        expect(generated).toContain('   id: serial().primaryKey(),\n');
        expect(generated).toContain('   uri: text().unique().notNull(),\n');
        expect(generated).toContain('   label: text().notNull(),\n');
        expect(generated).not.toContain('hash:');
        expect(generated).not.toContain('templateHash:');
    });

    it('generates PostgreSQL double precision columns for Concerto Double fields', async () => {
        const generated = await generateDrizzleSchema([
            'namespace org.example.measurement@1.0.0',
            '@resource',
            'concept Measurement identified by uri {',
            '    o String uri',
            '    o Double value optional',
            '    o Double[] readings',
            '}',
        ].join('\n'), { updateExternalModels: false });

        expect(generated).toContain('    doublePrecision,\n');
        expect(generated).toContain('   value: doublePrecision(),\n');
        expect(generated).toContain('   readings: doublePrecision().array().notNull(),\n');
    });

    it('imports bigint and generates bigint({ mode: "number" }) for Concerto Long fields', async () => {
        const generated = await generateDrizzleSchema([
            'namespace org.example.counter@1.0.0',
            '@resource',
            'concept Counter identified by uri {',
            '    o String uri',
            '    o Long total',
            '    o Long[] checkpoints optional',
            '}',
        ].join('\n'), { updateExternalModels: false });

        expect(generated).toContain('    bigint,\n');
        expect(generated).toContain("   total: bigint({ mode: 'number' }).notNull(),\n");
        expect(generated).toContain("   checkpoints: bigint({ mode: 'number' }).array(),\n");
    });

    it('maps custom Concerto scalars to their underlying primitive types while keeping JSON and DateTime scalars as json()', async () => {
        const generated = await generateDrizzleSchema([
            'namespace org.example.scalars@1.0.0',
            'scalar Email extends String',
            'scalar Quantity extends Long',
            'scalar Rate extends Double',
            'scalar Moment extends DateTime',
            'scalar JSON extends String',
            '@resource',
            'concept Order identified by uri {',
            '    o String uri',
            '    o Email customerEmail',
            '    o Quantity units',
            '    o Rate discount optional',
            '    o Moment recordedAt optional',
            '    o JSON payload',
            '}',
        ].join('\n'), { updateExternalModels: false });

        expect(generated).toContain('   customerEmail: text().notNull(),\n');
        expect(generated).toContain("   units: bigint({ mode: 'number' }).notNull(),\n");
        expect(generated).toContain('   discount: doublePrecision(),\n');
        expect(generated).toContain('   recordedAt: json(),\n');
        expect(generated).toContain('   payload: json().notNull(),\n');
    });

    it('matches committed server/db/schema.ts byte-for-byte (drift guard)', async () => {
        const updateExternalSpy = jest
            .spyOn(ModelManager.prototype, 'updateExternalModels')
            .mockRejectedValue(new Error('Unexpected network call in offline unit test'));

        const generated = await generateDrizzleSchema(protocolCto, {
            updateExternalModels: false,
        });
        const expected = committedSchema.replace(/\r\n/g, '\n');

        expect(updateExternalSpy).not.toHaveBeenCalled();
        expect(generated).toBe(expected);
    });
});
