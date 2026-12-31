import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import { ModelManager } from '@accordproject/concerto-core';
import { Template } from '@accordproject/cicero-core';
import { concertoValidation } from './concertovalidation';
import * as validation from './concertovalidation';
import express from 'express';
import request from 'supertest';
import { AgreementInsertSchema } from '../db/schema';
import agreementRouter from './agreements';
import { globalErrorHandler } from '../middleware/errorHandler';
import { SignJWT } from 'jose';
import { JwtAdapter } from '../auth/jwtAdapter';
import { createA2AComponents } from './a2a';
import * as templateBuilder from './templatebuilder';
import { triggerAgreement } from '../services/agreementService';
import * as agreementService from '../services/agreementService';
import { createLegacyPolicyContext } from '../services/policy';

jest.setTimeout(60000);

const model = `namespace org.test@1.0.0
import org.accordproject.contract@0.2.0.Clause from https://models.accordproject.org/accordproject/contract@0.2.0.cto
import org.accordproject.runtime@0.2.0.{Request,Response} from https://models.accordproject.org/accordproject/runtime@0.2.0.cto
@template
asset TemplateModel extends Clause { o String name }
concept Rate { o Integer amount default=40 }
transaction MyRequest extends Request {
    o String data
    o String state
    o Integer quantity default=2
    o Boolean billable default=true
    o String note optional
    o DateTime requestedAt optional
    o Rate[] rates optional
}
transaction MyResponse extends Response {
    o String observedData
    o String observedState
    o Integer charge
    o String note optional
    o String requestDate optional
    o String requestTimestamp optional
}`;
const echoLogic = (includeState: boolean) => `
class EchoLogic extends TemplateLogic<any, any> {
    async trigger(data: any, request: any, state: any): Promise<any> {
        const unitPrice = request.rates ? (request.rates[0].amount ?? 0) : 25;
        const result = {
            $class: 'org.test@1.0.0.MyResponse',
            observedData: request.data,
            observedState: request.state,
            charge: request.billable ? unitPrice * request.quantity : 0,
            ...(request.note === undefined ? {} : { note: request.note }),
            ...(request.requestedAt === undefined ? {} : { requestDate: request.requestedAt }),
            ...(request.$timestamp === undefined ? {} : { requestTimestamp: request.$timestamp }),
        };
        return { result, events: []${includeState ? ', state: {}' : ''} };
    }
}
export default EchoLogic;`;

describe('trigger request fields and Agreement JSON normalization', () => {
    let template: Template;
    let templateWithoutState: Template;
    let savedFetch: any;
    beforeAll(async () => {
        savedFetch = (global as any).fetch;
        const modelDir = path.join(__dirname, '../test/archives/latedeliveryandpenalty-typescript/model');
        const models: Record<string, string> = {
            'https://models.accordproject.org/accordproject/contract@0.2.0.cto': '@models.accordproject.org.accordproject.contract@0.2.0.cto',
            'https://models.accordproject.org/accordproject/runtime@0.2.0.cto': '@models.accordproject.org.accordproject.runtime@0.2.0.cto',
        };
        (global as any).fetch = (async (url: any) => {
            const name = models[String(url)];
            if (!name) throw new Error(`Unexpected model URL: ${String(url)}`);
            return new Response(fs.readFileSync(path.join(modelDir, name), 'utf8'), { status: 200 });
        }) as any;
        const archive = new AdmZip();
        archive.addFile('package.json', Buffer.from(JSON.stringify({ name: 'test-echo', version: '1.0.0', description: 'local test', accordproject: { runtime: 'typescript', template: 'clause', cicero: '^2.0.0' } })));
        archive.addFile('text/grammar.tem.md', Buffer.from('Hello {{name}}.'));
        archive.addFile('model/model.cto', Buffer.from(model));
        for (const filename of fs.readdirSync(modelDir).filter((name) => name.startsWith('@models'))) archive.addFile(`model/${filename}`, fs.readFileSync(path.join(modelDir, filename)));
        archive.addFile('logic/logic.ts', Buffer.from(echoLogic(true)));
        template = await Template.fromArchive(archive.toBuffer());
        archive.updateFile('logic/logic.ts', Buffer.from(echoLogic(false)));
        templateWithoutState = await Template.fromArchive(archive.toBuffer());
        // Avoid remote APAP protocol imports: the tests supply their own local model managers.
        jest.spyOn(ModelManager.prototype, 'updateExternalModels').mockResolvedValue(undefined as any);
    });
    afterAll(() => { (global as any).fetch = savedFetch; jest.restoreAllMocks(); });

    it.each([
        ['applies model defaults', {}, { charge: 50 }],
        ['preserves explicit zero', { quantity: 0 }, { charge: 0 }],
        ['preserves false and an empty optional string', { billable: false, note: '' }, { charge: 0, note: '' }],
        ['applies defaults inside an array without reformatting supplied dates', {
            rates: [{ $class: 'org.test@1.0.0.Rate' }],
            requestedAt: '2026-01-01T10:00:00+05:30',
        }, { charge: 80, requestDate: '2026-01-01T10:00:00+05:30' }],
    ])('%s through the real trigger service and processor', async (_description, fields, expected) => {
        const input = { $class: 'org.test@1.0.0.MyRequest', data: 'hello', state: 'ready', ...fields };
        const agreement = { id: 1, template: 'local://test', data: { $class: 'org.test@1.0.0.TemplateModel', clauseId: 'c1', name: 'A' }, state: {} };
        let reads = 0;
        const db: any = { select: jest.fn().mockReturnThis(), from: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), for: jest.fn().mockReturnThis(), limit: jest.fn(async () => reads++ <= 2 ? [agreement] : [{}]), update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis() };
        db.transaction = jest.fn((callback: any) => callback(db));
        const builder = jest.spyOn(templateBuilder, 'templateFromDatabase').mockResolvedValueOnce(template);
        try {
            const result = await triggerAgreement(createLegacyPolicyContext(db), 1, input);
            expect(input).toEqual({ $class: 'org.test@1.0.0.MyRequest', data: 'hello', state: 'ready', ...fields });
            expect(result.result).toEqual({
                $class: 'org.test@1.0.0.MyResponse', observedData: 'hello', observedState: 'ready', ...expected,
            });
            expect(db.set).toHaveBeenCalledWith({ state: result.state });
        } finally { builder.mockRestore(); }
    });

    const priorTemplateState = { $class: 'org.previous@1.0.0.PreviousState', count: 2 };
    it.each([
        ['no persisted state', null],
        ['an empty state', {}],
        ['retained state from another template', priorTemplateState],
        ['serialized retained state from another template', JSON.stringify(priorTemplateState)],
    ])('executes a stateless trigger with %s without writing agreement state', async (_description, state) => {
        const input = { $class: 'org.test@1.0.0.MyRequest', data: 'hello', state: 'ready' };
        const agreement = { id: 1, template: 'local://test', data: { $class: 'org.test@1.0.0.TemplateModel', clauseId: 'c1', name: 'A' }, state };
        const db: any = {
            select: jest.fn().mockReturnThis(),
            from: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            for: jest.fn().mockReturnThis(),
            limit: jest.fn().mockResolvedValueOnce([agreement]).mockResolvedValueOnce([{}]).mockResolvedValueOnce([agreement]),
            update: jest.fn().mockReturnThis(),
            set: jest.fn().mockReturnThis(),
        };
        db.transaction = jest.fn((callback: any) => callback(db));
        const builder = jest.spyOn(templateBuilder, 'templateFromDatabase').mockResolvedValueOnce(templateWithoutState);
        try {
            const response = await triggerAgreement(createLegacyPolicyContext(db), 1, input);
            expect(response.result).toEqual({
                $class: 'org.test@1.0.0.MyResponse',
                observedData: 'hello',
                observedState: 'ready',
                charge: 50,
            });
            expect(response.events).toEqual([]);
            expect(response).not.toHaveProperty('state');
            expect(db.update).not.toHaveBeenCalled();
            expect(db.set).not.toHaveBeenCalled();
        } finally { builder.mockRestore(); }
    });

    it('returns unchanged request Strings through authenticated A2A HTTP', async () => {
        const agreement = { id: 1, template: 'local://test', data: { $class: 'org.test@1.0.0.TemplateModel', clauseId: 'c1', name: 'A' }, state: {} };
        let reads = 0;
        const db: any = { select: jest.fn().mockReturnThis(), from: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), for: jest.fn().mockReturnThis(), limit: jest.fn(async () => reads++ <= 2 ? [agreement] : [{}]), update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis() };
        db.transaction = jest.fn((callback: any) => callback(db));
        const builder = jest.spyOn(templateBuilder, 'templateFromDatabase').mockResolvedValueOnce(template);
        const auth = { secret: 'local-test-secret-at-least-32-characters', issuer: 'https://issuer.example.com', audience: 'apap-test' };
        const config: any = { authAdapter: 'hs256', publicBaseUrl: 'https://example.com', hs256: auth, rateLimit: { windowMs: 60000, max: 100 }, trustProxy: false, isProduction: false };
        const token = await new SignJWT({ scope: 'apap:trigger:invoke' }).setProtectedHeader({ alg: 'HS256' }).setSubject('test-agent').setIssuer(auth.issuer).setAudience(auth.audience).setExpirationTime('5m').sign(new TextEncoder().encode(auth.secret));
        const app = express(); app.use('/a2a', createA2AComponents(db, config, new JwtAdapter(auth)).router);
        try {
            const response = await request(app).post('/a2a').set('Authorization', `Bearer ${token}`).set('A2A-Version', '1.0').send({ jsonrpc: '2.0', id: 'trigger-test', method: 'SendMessage', params: { message: { messageId: 'trigger-test', role: 'ROLE_USER', parts: [{ data: { skillId: 'trigger-agreement', input: { id: 1, request: { $class: 'org.test@1.0.0.MyRequest', data: 'hello', state: 'ready' } } }, mediaType: 'application/json' }] } } });
            expect(response.status).toBe(200);
            expect(response.body.result.task.status.state).toBe('TASK_STATE_COMPLETED');
            expect(response.body.result.task.artifacts[0].parts[0].data.result).toMatchObject({ observedData: 'hello', observedState: 'ready', charge: 50 });
            expect(db.set).toHaveBeenCalled();
        } finally { builder.mockRestore(); }
    });

    it('keeps Agreement JSON data and state normalization', async () => {
        const manager = new ModelManager({ addMetamodel: true });
        manager.addCTOModel('namespace org.accordproject.protocol@1.0.0\nscalar JSON extends String\nconcept Agreement { o JSON data o JSON state optional }', 'agreement.cto');
        const body: any = { data: { x: 1 }, state: { step: 2 } };
        const result = await concertoValidation('Agreement', body, manager);
        expect(result.success).toBe(true);
        expect(body.data).toBe('{"x":1}');
        expect(body.state).toBe('{"step":2}');
        expect(result.data).toMatchObject({ data: '{"x":1}', state: '{"step":2}' });
    });
    it.each(['create', 'update'])('persists normalized Agreement JSON fields on %s', async (operation) => {
        const manager = new ModelManager({ addMetamodel: true });
        manager.addCTOModel('namespace org.accordproject.protocol@1.0.0\nscalar JSON extends String\nconcept Agreement { o JSON data o JSON state optional o String template optional o String uri optional o String organization optional }', 'agreement.cto');
        const originalValidation = validation.concertoValidation;
        const validationSpy = jest.spyOn(validation, 'concertoValidation').mockImplementation((type, body) => originalValidation(type, body, manager));
        const dataValidationSpy = jest
            .spyOn(agreementService, 'validateAgreementDataAgainstTemplate')
            .mockResolvedValue({ success: true } as any);
        const schema = jest.spyOn(AgreementInsertSchema as any, 'safeParse').mockImplementation((body: any) => ({ success: true, data: body }));
        const db: any = { insert: jest.fn().mockReturnThis(), values: jest.fn().mockReturnThis(), returning: jest.fn().mockImplementation(async () => [{ id: 1 }]), select: jest.fn().mockReturnThis(), from: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), for: jest.fn().mockReturnThis(), limit: jest.fn().mockImplementation(async () => [{ id: 1, agreementStatus: 'DRAFT' }]), update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis() };
        db.transaction = jest.fn((callback: any) => callback(db));
        const app = express(); app.use(express.json());
        app.use((_req, res, next) => { res.locals.db = db; next(); });
        app.use('/agreements', agreementRouter); app.use(globalErrorHandler);
        const body = { uri: 'test://agreement', template: 'local://template', data: { x: 1 }, state: { step: 2 } };
        try {
            const response = operation === 'create'
        ? await request(app).post('/agreements').send(body)
        : await request(app).put('/agreements/1').send(body);


    expect(response.status).toBe(200);
    const write = operation === 'create' ? db.values : db.set;
    expect(write).toHaveBeenCalledWith(
        expect.objectContaining({ data: '{"x":1}', state: '{"step":2}' })
    );
        } finally { validationSpy.mockRestore(); schema.mockRestore(); dataValidationSpy.mockRestore();}
    });

    it.each([
        ['create', 'data', [1, 2], 'Agreement.data must be a JSON object'],
        ['create', 'data', '123', 'Agreement.data must deserialize to a JSON object'],
        ['create', 'state', ['pending'], 'Agreement.state must be a JSON object'],
        ['update', 'data', 'null', 'Agreement.data must deserialize to a JSON object'],
        ['update', 'state', '[]', 'Agreement.state must deserialize to a JSON object'],
    ])('rejects non-object JSON %s.%s (%j) with 400 without writing to DB', async (operation, field, value, expectedMessage) => {
        const manager = new ModelManager({ addMetamodel: true });
        manager.addCTOModel('namespace org.accordproject.protocol@1.0.0\nscalar JSON extends String\nconcept Agreement { o JSON data o JSON state optional o String template optional o String uri optional o String organization optional }', 'agreement.cto');
        const originalValidation = validation.concertoValidation;
        const validationSpy = jest.spyOn(validation, 'concertoValidation').mockImplementation((type, body) => originalValidation(type, body, manager));
        const dataValidationSpy = jest
            .spyOn(agreementService, 'validateAgreementDataAgainstTemplate')
            .mockResolvedValue({ success: true } as any);
        const schema = jest.spyOn(AgreementInsertSchema as any, 'safeParse').mockImplementation((body: any) => ({ success: true, data: body }));
        const db: any = { insert: jest.fn().mockReturnThis(), values: jest.fn().mockReturnThis(), returning: jest.fn().mockImplementation(async () => [{ id: 1 }]), select: jest.fn().mockReturnThis(), from: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), for: jest.fn().mockReturnThis(), limit: jest.fn().mockImplementation(async () => [{ id: 1, agreementStatus: 'DRAFT' }]), update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis() };
        db.transaction = jest.fn((callback: any) => callback(db));
        const app = express(); app.use(express.json());
        app.use((_req, res, next) => { res.locals.db = db; next(); });
        app.use('/agreements', agreementRouter); app.use(globalErrorHandler);
        const body = { uri: 'test://agreement', template: 'local://template', data: { x: 1 }, [field]: value };
        try {
            const response = operation === 'create'
                ? await request(app).post('/agreements').send(body)
                : await request(app).put('/agreements/1').send(body);
            expect(response.status).toBe(400);
            expect(response.body.details).toEqual([{ message: expectedMessage }]);
            expect(db.insert).not.toHaveBeenCalled();
            expect(db.update).not.toHaveBeenCalled();
        } finally { validationSpy.mockRestore(); schema.mockRestore(); dataValidationSpy.mockRestore(); }
    });

    it('leaves empty String request fields unchanged', async () => {
        const body = { $class: 'org.test@1.0.0.MyRequest', data: '', state: '' };
        const result = await concertoValidation(body.$class, body, template.getModelManager());
        expect(result.success).toBe(true);
        expect(body).toMatchObject({ data: '', state: '' });
    });

    it.each([undefined, null, '', 0, false])('keeps missing, null and falsy request state %p unchanged', async (value) => {
        const body: any = { $class: 'org.test@1.0.0.MyRequest', data: 'hello' };
        if (value !== undefined) body.state = value;
        const before = { ...body };
        const result = await concertoValidation(body.$class, body, template.getModelManager());
        expect(body).toEqual(before);
        expect(result.success).toBe(value === '');
    });

    it.each([undefined, null, '', 0, false])('preserves existing falsy Agreement normalization behavior for %p', async (value) => {
        const manager = new ModelManager({ addMetamodel: true });
        manager.addCTOModel('namespace org.accordproject.protocol@1.0.0\nscalar JSON extends String\nconcept Agreement { o JSON data optional o JSON state optional }', 'agreement.cto');
        const body: any = value === undefined ? {} : { data: value, state: value };
        const before = { ...body };
        await concertoValidation('Agreement', body, manager);
        expect(body).toEqual(before);
    });

});
