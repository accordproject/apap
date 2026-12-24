import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// The project still pins Node 10 type definitions. The supported Node runtimes
// provide these filesystem methods.
const { cpSync, rmSync } = require('fs');

describe('export-template CLI', () => {
    it('keeps source files whose names begin with generated', () => {
        const directory = mkdtempSync(join(tmpdir(), 'apap-export-template-'));
        try {
            const template = join(directory, 'template');
            cpSync(join(__dirname, '../test/archives/latedeliveryandpenalty-typescript'), template, {
                recursive: true,
            });
            const source = 'export const gracePeriod = 3;';
            writeFileSync(join(template, 'logic/generatedRules.ts'), source);
            const destination = join(directory, 'template.json');

            execFileSync(process.execPath, [join(__dirname, 'export-template.js'), template, destination], {
                timeout: 30_000,
            });

            const { logic: { codes } } = JSON.parse(readFileSync(destination, 'utf8'));
            expect(codes).toContainEqual(expect.objectContaining({
                id: 'logic/generatedRules.ts',
                type: 'TYPESCRIPT',
                value: source,
            }));
            expect(codes.some((code: { id: string }) => code.id.startsWith('logic/generated/'))).toBe(false);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 35_000);

    it('writes model file names with forward slashes on every platform', () => {
        const directory = mkdtempSync(join(tmpdir(), 'apap-export-template-'));
        try {
            const destination = join(directory, 'template.json');
            execFileSync(process.execPath, [
                join(__dirname, 'export-template.js'),
                join(__dirname, '../test/archives/latedeliveryandpenalty-typescript'),
                destination,
            ], { timeout: 30_000 });

            const { templateModel } = JSON.parse(readFileSync(destination, 'utf8'));
            const names = templateModel.model.ctoFiles.map((file: { filename: string }) => file.filename);
            expect(names).toContain('model/model.cto');
            expect(names.filter((name: string) => name.includes('\\'))).toEqual([]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 35_000);
});
