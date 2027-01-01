import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import { ModelManager } from '@accordproject/concerto-core';
import { Template } from '@accordproject/cicero-core';
import * as templateBuilder from '../handlers/templatebuilder';
import { convertAgreement, triggerAgreement } from './agreementService';
import { createLegacyPolicyContext } from './policy';

// Runs small templates through the real template engine (agreementService.test.ts mocks it).
// Each case failed, or drafted the wrong text, with template-engine 5.0.0.
jest.setTimeout(60000);

const NS = 'org.test@1.0.0';
const MODEL = `namespace ${NS}
import org.accordproject.contract@0.2.0.Clause from https://models.accordproject.org/accordproject/contract@0.2.0.cto
import org.accordproject.runtime@0.2.0.{Request,Response} from https://models.accordproject.org/accordproject/runtime@0.2.0.cto
@template
asset TemplateModel extends Clause { o String name o Integer balance o Double amount }
transaction MyRequest extends Request {}
transaction MyResponse extends Response { o String output }`;

const logicReturning = (output: string) => `
export function greet(name: string): string { return 'Hello ' + name; }
class TestLogic extends TemplateLogic<any> {
    async trigger(): Promise<any> {
        return { result: { $class: '${NS}.MyResponse', $timestamp: new Date().toISOString(), output: ${JSON.stringify(output)} }, events: [] };
    }
}
export default TestLogic;`;

const TEXT_ONLY_MODEL = `namespace ${NS}
@template
concept TemplateModel { o String name }`;

async function buildTemplate(text: string, logic: string | null, options: { model?: string; bundleRuntime?: boolean } = {}): Promise<Template> {
    const { model = MODEL, bundleRuntime = true } = options;
    const modelDir = path.join(__dirname, '../test/archives/latedeliveryandpenalty-typescript/model');
    const archive = new AdmZip();
    archive.addFile('package.json', Buffer.from(JSON.stringify({
        name: 'test-engine', version: '1.0.0', description: 'local test',
        accordproject: { runtime: 'typescript', template: 'clause', cicero: '^2.0.0' },
    })));
    archive.addFile('text/grammar.tem.md', Buffer.from(text));
    archive.addFile('model/model.cto', Buffer.from(model));
    if (bundleRuntime) {
        for (const filename of fs.readdirSync(modelDir).filter((name) => name.startsWith('@models'))) {
            archive.addFile(`model/${filename}`, fs.readFileSync(path.join(modelDir, filename)));
        }
    }
    if (logic !== null) {
        archive.addFile('logic/logic.ts', Buffer.from(logic));
    }
    return Template.fromArchive(archive.toBuffer(), { offline: true });
}

/** A database that holds one agreement, and one template row that `template` is built from. */
function contextFor(template: Template) {
    const agreement = {
        id: 1,
        template: 'local://test',
        data: { $class: `${NS}.TemplateModel`, clauseId: 'c1', name: 'Ada', balance: -123, amount: -123456.5 },
        state: null as unknown,
    };
    const db: any = {
        limit: jest.fn<Promise<unknown[]>, []>().mockResolvedValueOnce([agreement]).mockResolvedValueOnce([{}]).mockResolvedValueOnce([agreement]),
    };
    for (const method of ['select', 'from', 'where', 'for', 'update', 'set']) db[method] = jest.fn().mockReturnThis();
    db.transaction = jest.fn((callback: any) => callback(db));
    jest.spyOn(templateBuilder, 'templateFromDatabase').mockResolvedValue(template);
    return createLegacyPolicyContext(db);
}

describe('agreementService with the real template engine', () => {
    beforeAll(() => {
        // The template archive bundles its models, so nothing needs to be downloaded.
        jest.spyOn(ModelManager.prototype, 'updateExternalModels').mockResolvedValue(undefined as any);
    });
    afterAll(() => { jest.restoreAllMocks(); });

    it.each(['markdown', 'html'])('converts a formula that calls a function from the template logic to %s', async (format) => {
        const template = await buildTemplate('{{% return greet(name) %}}.', logicReturning('ok'));
        await expect(convertAgreement(contextFor(template), 1, format)).resolves.toContain('Hello Ada.');
    });

    it('keeps the group separator off the minus sign of a negative number', async () => {
        const template = await buildTemplate('Balance {{balance as "0,0"}}, amount {{amount as "0,0.00"}}.', logicReturning('ok'));
        await expect(convertAgreement(contextFor(template), 1, 'markdown')).resolves.toContain('Balance -123, amount -123,456.50.');
    });

    it('triggers logic that contains characters outside Latin-1', async () => {
        const output = 'Olá ✓ 你好';
        const template = await buildTemplate('Hello {{name}}.', logicReturning(output));
        const response = await triggerAgreement(contextFor(template), 1, { $class: `${NS}.MyRequest` });
        expect(response.result).toMatchObject({ output });
    });

    it('rejects triggering a text-only template that does not import the runtime model', async () => {
        const template = await buildTemplate('Hello {{name}}.', null, {
            model: TEXT_ONLY_MODEL,
            bundleRuntime: false,
        });
        const ctx = contextFor(template);

        await expect(
            triggerAgreement(ctx, 1, { $class: `${NS}.MyRequest` }),
        ).rejects.toMatchObject({
            code: 'TEMPLATE_NOT_TRIGGERABLE',
            statusCode: 422,
            details: { agreementId: 1, reason: 'template has no executable logic' },
        });
        expect((ctx.db as any).transaction).not.toHaveBeenCalled();
    });

    it('rejects triggering a template that imports the runtime model but has no logic scripts', async () => {
        const template = await buildTemplate('Hello {{name}}.', null);
        const ctx = contextFor(template);

        await expect(
            triggerAgreement(ctx, 1, { $class: `${NS}.MyRequest` }),
        ).rejects.toMatchObject({
            code: 'TEMPLATE_NOT_TRIGGERABLE',
            statusCode: 422,
            details: { agreementId: 1, reason: 'template has no executable logic' },
        });
        expect((ctx.db as any).transaction).not.toHaveBeenCalled();
    });

    it('rejects triggering a template with logic scripts that omits the runtime model import', async () => {
        const template = await buildTemplate('Hello {{name}}.', logicReturning('ok'), {
            model: TEXT_ONLY_MODEL,
            bundleRuntime: false,
        });
        const ctx = contextFor(template);

        await expect(
            triggerAgreement(ctx, 1, { $class: `${NS}.MyRequest` }),
        ).rejects.toMatchObject({
            code: 'TEMPLATE_NOT_TRIGGERABLE',
            statusCode: 422,
            details: { agreementId: 1, reason: 'template does not import org.accordproject.runtime@0.2.0' },
        });
        expect((ctx.db as any).transaction).not.toHaveBeenCalled();
    });
});
