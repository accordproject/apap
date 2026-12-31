import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// The project still pins Node 10 type definitions. The supported Node runtimes
// provide these filesystem methods.
const { rmSync } = require('fs');

describe('export-template CLI metadata', () => {
    it.each([
        ['explicit clause metadata', { runtime: 'es6', template: 'clause', cicero: '^2.0.0' }, 'es6', 'clause'],
        ['default Cicero metadata', { cicero: '^2.0.0' }, 'typescript', 'contract'],
    ])('exports %s', (_label, accordproject, runtime, templateType) => {
        const directory = mkdtempSync(join(tmpdir(), 'apap-export-metadata-'));
        try {
            const template = join(directory, 'template');
            const model = join(template, 'model');
            const templateText = join(template, 'text');
            for (const folder of [template, model, templateText]) {
                mkdirSync(folder);
            }
            writeFileSync(join(template, 'package.json'), JSON.stringify({
                name: 'export-fixture',
                version: '1.0.0',
                accordproject,
            }));
            writeFileSync(join(templateText, 'grammar.tem.md'), 'Welcome, {{name}}.');
            writeFileSync(join(model, 'template.cto'), 'namespace test.export@1.0.0\n@template concept TemplateModel { o String name }');
            const destination = join(directory, 'template.json');

            execFileSync(process.execPath, [join(__dirname, 'export-template.js'), template, destination], {
                timeout: 30_000,
            });

            const { metadata } = JSON.parse(readFileSync(destination, 'utf8'));
            expect(metadata).toEqual({
                $class: 'org.accordproject.protocol@1.0.0.TemplateMetadata',
                runtime,
                template: templateType,
                cicero: '^2.0.0',
            });
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 35_000);
});
