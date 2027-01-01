import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import { Template } from '@accordproject/cicero-core';
import { extractTemplateForDatabase, templateFromDatabase } from './templatebuilder';

jest.setTimeout(60000);

const ARCHIVE = path.join(__dirname, '../test/archives/latedeliveryandpenalty-typescript');
const NAMESPACE = 'io.clause.latedeliveryandpenalty@0.1.0';
// The models the template imports, by the URL in its import statements.
const IMPORTED_MODELS: Record<string, string> = {
    'https://models.accordproject.org/time@0.3.0.cto': '@models.accordproject.org.time@0.3.0.cto',
    'https://models.accordproject.org/accordproject/contract@0.2.0.cto': '@models.accordproject.org.accordproject.contract@0.2.0.cto',
    'https://models.accordproject.org/accordproject/runtime@0.2.0.cto': '@models.accordproject.org.accordproject.runtime@0.2.0.cto',
};

describe('templateFromDatabase and the models a template imports', () => {
    const savedFetch = (global as any).fetch;
    let fetchMock: jest.Mock;
    let row: ReturnType<typeof extractTemplateForDatabase>;
    /** The stored file of the template's own model, as opposed to those it imports. */
    const ownModel = () => row.templateModel.model.ctoFiles.find((file) => file.contents.includes(`namespace ${NAMESPACE}`))!;

    beforeEach(async () => {
        const template = await Template.fromDirectory(ARCHIVE, { offline: true });
        row = extractTemplateForDatabase(template as any, 'ap://latedeliveryandpenalty@0.1.0#hash', 'hash');
        fetchMock = jest.fn();
        (global as any).fetch = fetchMock;
    });
    afterEach(() => { (global as any).fetch = savedFetch; });

    it('rebuilds a stored template while the model host is unreachable', async () => {
        fetchMock.mockRejectedValue(new TypeError('fetch failed'));

        const template = await templateFromDatabase(row);

        expect(template.getTemplateModel().getFullyQualifiedName()).toBe(`${NAMESPACE}.TemplateModel`);
        expect(template.getRequestTypes()).toContain(`${NAMESPACE}.LateDeliveryAndPenaltyRequest`);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('downloads the imported models when the row does not hold them', async () => {
        fetchMock.mockImplementation(async (url: any) =>
            new Response(fs.readFileSync(path.join(ARCHIVE, 'model', IMPORTED_MODELS[String(url)]), 'utf8')));
        row.templateModel.model.ctoFiles = [ownModel()];

        const template = await templateFromDatabase(row);

        expect(template.getRequestTypes()).toContain(`${NAMESPACE}.LateDeliveryAndPenaltyRequest`);
        expect(fetchMock).toHaveBeenCalled();
    });

    it('still rejects an invalid template', async () => {
        fetchMock.mockRejectedValue(new TypeError('fetch failed'));
        const model = ownModel();
        model.contents = model.contents.replace('@template', '');
        expect(model.contents).not.toContain('@template');

        await expect(templateFromDatabase(row)).rejects.toThrow();
    });

    it('preserves exact .wasm binary bytes through extractTemplateForDatabase and templateFromDatabase', async () => {
        const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff, 0xfe]);
        const zip = new AdmZip();
        zip.addLocalFolder(ARCHIVE);
        zip.addFile('logic/logic.wasm', wasmBytes);
        const archiveBuffer = zip.toBuffer();

        const loaded = await Template.fromArchive(archiveBuffer, { offline: true });
        const extracted = extractTemplateForDatabase(
            loaded as any,
            'ap://latedeliveryandpenalty@0.1.0#wasm',
            'wasm-hash',
            archiveBuffer,
        );

        const wasmEntry = extracted.logic.codes.find((c) => c.id === 'logic/logic.wasm');
        expect(wasmEntry).toEqual({
            id: 'logic/logic.wasm',
            type: 'WASM_BYTES',
            encoding: 'BASE64',
            value: wasmBytes.toString('base64'),
        });
        expect(wasmEntry!.value).not.toContain('\u0000');

        expect(Buffer.from(wasmEntry!.value, 'base64')).toEqual(wasmBytes);

        const fromArchiveSpy = jest.spyOn(Template, 'fromArchive');
        try {
            const rebuilt = await templateFromDatabase(extracted);
            expect(rebuilt.getScriptManager().getScript('logic/logic.wasm')).toBeDefined();

            const rebuiltArchive = fromArchiveSpy.mock.calls[fromArchiveSpy.mock.calls.length - 1]?.[0] as Buffer;
            expect(Buffer.isBuffer(rebuiltArchive)).toBe(true);
            const rebuiltZip = new AdmZip(rebuiltArchive);
            expect(rebuiltZip.getEntry('logic/logic.wasm')?.getData()).toEqual(wasmBytes);
        } finally {
            fromArchiveSpy.mockRestore();
        }
    });
});
