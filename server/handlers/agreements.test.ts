import request from 'supertest';
import express from 'express';
import OpenAPIBackend from 'openapi-backend';
import { jest } from '@jest/globals';
import { DrizzleQueryError } from 'drizzle-orm';
import agreementsRouter from './agreements';
import { templateUriFromReference, validateAgreementBody } from '../services/agreementService';
import { Agreement, Template, AgreementInsertSchema } from '../db/schema';
import * as templateBuilder from './templatebuilder';
import { TemplateArchiveProcessor } from '@accordproject/template-engine';
import { Template as ApTemplate } from '@accordproject/cicero-core';
import AdmZip from 'adm-zip';
import fs from 'fs';
import path from 'path';
import * as validationModule from './concertovalidation';
import { globalErrorHandler } from '../middleware/errorHandler';
jest.setTimeout(30000);

// Mock dependencies (but not TemplateArchiveProcessor)
jest.mock('../db/schema');
jest.mock('./templatebuilder');
jest.mock('./concertovalidation', () => {
    const actualModule = jest.requireActual('./concertovalidation') as any;
    return {
        __esModule: true,
        ...actualModule,
        concertoValidation: jest.fn().mockImplementation(actualModule.concertoValidation),
        default: jest.fn().mockImplementation(actualModule.default || actualModule.concertoValidation)
    };
});

const mockedTemplateBuilder = templateBuilder as jest.Mocked<typeof templateBuilder>;

// Helper function to create a real template archive from the test template
async function createLateDeliveryTemplate(): Promise<ApTemplate> {
    const templatePath = path.join(__dirname, '../test/archives/latedeliveryandpenalty-typescript');
    
    const zip = new AdmZip();
    
    // Add package.json
    const packageJson = JSON.parse(fs.readFileSync(path.join(templatePath, 'package.json'), 'utf8'));
    zip.addFile('package.json', Buffer.from(JSON.stringify(packageJson), 'utf8'));
    
    // Add text
    const grammarText = fs.readFileSync(path.join(templatePath, 'text/grammar.tem.md'), 'utf8');
    zip.addFile('text/grammar.tem.md', Buffer.from(grammarText, 'utf8'));
    
    // Add model files
    const modelFiles = fs.readdirSync(path.join(templatePath, 'model'));
    modelFiles.forEach(file => {
        const modelContent = fs.readFileSync(path.join(templatePath, 'model', file), 'utf8');
        zip.addFile(`model/${file}`, Buffer.from(modelContent, 'utf8'));
    });
    
    // Add logic
    const logicPath = path.join(templatePath, 'logic');
    if (fs.existsSync(logicPath)) {
        const logicFiles = fs.readdirSync(logicPath).filter(f => f.endsWith('.ts') || f.endsWith('.js'));
        logicFiles.forEach(file => {
            const logicContent = fs.readFileSync(path.join(logicPath, file), 'utf8');
            zip.addFile(`logic/${file}`, Buffer.from(logicContent, 'utf8'));
        });
    }
    
    const buffer = zip.toBuffer();
    const template = await ApTemplate.fromArchive(buffer);
    return template;
}

describe('Agreements Router - GET /:id/convert/:format', () => {
    it.each(['pdf', 'txt'])('rejects %s before resolving an agreement URI', async (format) => {
        const select = jest.fn(() => {
            throw new Error('Unsupported conversion must not query the database');
        });
        const app = express();
        app.use((_req, res, next) => {
            res.locals.db = { select };
            next();
        });
        app.use('/agreements', agreementsRouter);
        app.use(globalErrorHandler);

        const identifier = encodeURIComponent('https://example.com/agreements/example');
        const response = await request(app).get(`/agreements/${identifier}/convert/${format}`);

        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({ error: { code: 'INVALID_PAYLOAD' } });
        expect(select).not.toHaveBeenCalled();
    });
});

describe('Agreements Router - POST /:id/trigger', () => {
    const triggerPath = '/agreements/{agreementId}/trigger';
    const operationId = 'triggerAgreement';
    let triggerContract: OpenAPIBackend;

    beforeAll(async () => {
        const spec = JSON.parse(
            fs.readFileSync(path.resolve(__dirname, '../../openapi.json'), 'utf8'),
            (key, value) => key === '$decorators' ? undefined : value,
        );
        triggerContract = new OpenAPIBackend({
            definition: {
                openapi: spec.openapi,
                info: spec.info,
                paths: { [triggerPath]: spec.paths[triggerPath] },
                components: spec.components,
            },
        });
        await triggerContract.init();
    });
    let app: express.Application;
    let mockDb: any;

    beforeEach(() => {
        // Reset all mocks
        jest.clearAllMocks();

        // Create Express app
        app = express();
        app.use(express.json());

        // Mock database
        mockDb = {
            select: jest.fn().mockReturnThis(),
            update: jest.fn().mockReturnThis(),
            from: jest.fn().mockReturnThis(),
            set: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            for: jest.fn().mockReturnThis(),
            limit: jest.fn().mockReturnThis(),
            insert: jest.fn().mockReturnThis(),
            values: jest.fn().mockReturnThis(),
            onConflictDoNothing: jest.fn().mockReturnThis(),
            returning: jest.fn().mockReturnThis(),
            transaction: jest.fn().mockImplementation(async (callback: any) => callback(mockDb)),
        };

        // Add database to locals middleware
        app.use((req, res, next) => {
            res.locals.db = mockDb;
            next();
        });

        // Add agreements router
        app.use('/agreements', agreementsRouter);
        app.use(globalErrorHandler);
    });

    describe('Success scenarios', () => {
        const mockAgreementData = {
            id: 1,
            uri: 'test://agreement/1',
            data: {
                $class: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel',
                clauseId: 'latedelivery-1',
                forceMajeure: false,
                penaltyDuration: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 9, unit: 'days' },
                penaltyPercentage: 7.0,
                capPercentage: 2.0,
                termination: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 2, unit: 'weeks' },
                fractionalPart: 'days',
                $identifier: "c88e5ed7-c3e0-4249-a99c-ce9278684ac8"
            },
            template: 'test://template/latedelivery',
            state: null as any,
            agreementStatus: 'DRAFT' as const,
            agreementParties: [] as any[],
            signatures: [] as any[],
            historyEntries: [] as any[],
            attachments: [] as any[],
            references: [] as string[],
            metadata: {} as any
        };

        const mockTemplateData = {
            id: 1,
            uri: 'test://template/latedelivery',
            author: 'Accord Project',
            displayName: 'Late Delivery Template',
            version: '1.0.0',
            description: 'A template for late delivery penalties',
            license: 'Apache-2.0',
            keywords: ['penalty', 'delivery'],
            metadata: {
                runtime: 'typescript',
                template: 'clause',
                cicero: '0.25.0'
            },
            logo: null as any,
            templateModel: {
                typeName: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel',
                model: {
                    $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                    ctoFiles: [] as any[]
                }
            },
            text: {
                templateText: 'Late Delivery and Penalty template text'
            },
            logic: {
                codes: [] as any[]
            },
            sampleRequest: null as any
        };

        let realApTemplate: ApTemplate;

        beforeEach(async () => {
            // Create real template
            realApTemplate = await createLateDeliveryTemplate();

            // Mock successful database queries
            mockDb.select.mockReturnValue(mockDb);
            mockDb.from.mockReturnValue(mockDb);
            mockDb.where.mockReturnValue(mockDb);
            mockDb.limit.mockReturnValue(mockDb);

            // Mock agreement query result
            mockDb.limit.mockImplementationOnce(() => Promise.resolve([{ ...mockAgreementData }]));

            // Mock template query result
            mockDb.limit.mockImplementationOnce(() => Promise.resolve([mockTemplateData]));

            // Mock locked agreement re-read inside SELECT FOR UPDATE transaction
            mockDb.limit.mockImplementationOnce(() => Promise.resolve([{ ...mockAgreementData }]));

            // Mock templateFromDatabase to return our real template
            mockedTemplateBuilder.templateFromDatabase.mockResolvedValue(realApTemplate);
        });

        it('should successfully trigger agreement with valid request', async () => {

            mockDb.update.mockReturnValue(mockDb);
            mockDb.set.mockReturnValue(mockDb);

            const triggerRequest = {
                $class: 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest',
                forceMajeure: false,
                agreedDelivery: '2024-01-01T00:00:00Z',
                deliveredAt: '2024-01-15T00:00:00Z', // 14 days late
                goodsValue: 1000.00
            };

            const validation = triggerContract.validateRequest({
                method: 'post',
                path: '/agreements/1/trigger',
                headers: { 'content-type': 'application/json' },
                body: triggerRequest,
            }, operationId);
            expect(validation.errors).toBeNull();
            expect(validation.valid).toBe(true);

            const response = await request(app)
                .post('/agreements/1/trigger')
                .send(triggerRequest)
                .expect(200);

            expect(triggerContract.validateResponse(response.body, operationId, 200)).toMatchObject({
                valid: true,
                errors: null,
            });
            expect(response.body.events).toEqual([expect.objectContaining({ penaltyCalculated: true })]);

            // Verify response structure
            expect(response.body.result).toHaveProperty('$class', 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyResponse');
            expect(response.body.result).toHaveProperty('penalty');
            expect(response.body.result).toHaveProperty('buyerMayTerminate');
            expect(typeof response.body.result.penalty).toBe('number');
            expect(typeof response.body.result.buyerMayTerminate).toBe('boolean');
            expect(response.body.state.count).toBe(1);
        });

        it('should handle trigger with goods delivered on time', async () => {

            mockDb.update.mockReturnValue(mockDb);
            mockDb.set.mockReturnValue(mockDb);

            const triggerRequest = {
                $class: 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest',
                forceMajeure: false,
                agreedDelivery: '2024-01-15T00:00:00Z',
                deliveredAt: '2024-01-10T00:00:00Z', // 5 days early
                goodsValue: 1000.00
            };

            const response = await request(app)
                .post('/agreements/1/trigger')
                .send(triggerRequest)
                .expect(200);

            expect(response.body).toHaveProperty('isError', true);
            expect(response.body).toHaveProperty('errorMessage');
            expect(response.body).toHaveProperty('errorDetails');
            expect(response.body.errorMessage).toBe('Cannot exercise late delivery before delivery date')
        });

        it('should handle trigger with goods not yet delivered', async () => {

            mockDb.update.mockReturnValue(mockDb);
            mockDb.set.mockReturnValue(mockDb);

            const triggerRequest = {
                $class: 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest',
                forceMajeure: false,
                agreedDelivery: '2024-01-01T00:00:00Z',
                deliveredAt: null as any, // Not yet delivered
                goodsValue: 1000.00
            };

            const response = await request(app)
                .post('/agreements/1/trigger')
                .send(triggerRequest)
                .expect(200);

            expect(response.body.result).toHaveProperty('$class', 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyResponse');
            expect(response.body.result).toHaveProperty('penalty');
            expect(response.body.result).toHaveProperty('buyerMayTerminate');
            expect(response.body.state.count).toBe(1); 
        });

        it('should successfully trigger agreement with valid request multiple times remembering state', async () => {
            
            mockDb.update.mockReturnValue(mockDb);
            mockDb.set.mockReturnValue(mockDb);

            const triggerRequest = {
                $class: 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest',
                forceMajeure: false,
                agreedDelivery: '2024-01-01T00:00:00Z',
                deliveredAt: '2024-01-15T00:00:00Z', // 14 days late
                goodsValue: 1000.00
            };

            const response1 = await request(app)
                .post('/agreements/1/trigger')
                .send(triggerRequest)
                .expect(200);

            expect(response1.body.state.count).toBe(1); 


            // Mock successful database queries
            mockDb.select.mockReturnValue(mockDb);
            mockDb.update.mockReturnValue(mockDb);
            mockDb.from.mockReturnValue(mockDb);
            mockDb.set.mockReturnValue(mockDb);
            mockDb.where.mockReturnValue(mockDb);
            mockDb.limit.mockReturnValue(mockDb);
            
            // Mock the state response with the state from the first request
            mockDb.limit.mockImplementationOnce(() => Promise.resolve([{
                ...mockAgreementData, state: response1.body.state
            }]));
            mockDb.limit.mockImplementationOnce(() => Promise.resolve([mockTemplateData]));

            // Mock locked agreement re-read inside SELECT FOR UPDATE transaction
            mockDb.limit.mockImplementationOnce(() => Promise.resolve([{
                ...mockAgreementData, state: response1.body.state
            }]));

            const response2 = await request(app)
                .post('/agreements/1/trigger')
                .send(triggerRequest)
                .expect(200);

            // Verify response structure
            expect(response2.body.result).toHaveProperty('$class', 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyResponse');
            expect(response2.body.result).toHaveProperty('penalty');
            expect(response2.body.result).toHaveProperty('buyerMayTerminate');
            expect(typeof response2.body.result.penalty).toBe('number');
            expect(typeof response2.body.result.buyerMayTerminate).toBe('boolean');

            expect(response2.body.state.count).toBe(2); 

        });
    });

    describe('Error scenarios - Agreement resolution', () => {
        it('should return 404 with AGREEMENT_NOT_FOUND when agreement does not exist', async () => {
            // Mock empty agreement query result
            mockDb.limit.mockResolvedValueOnce([]);

            const response = await request(app)
                .post('/agreements/999/trigger')
                .send({})
                .expect(404);

            expect(response.body).toEqual({
                error: {
                    code: 'AGREEMENT_NOT_FOUND',
                    message: 'Agreement not found: 999',
                    details: { identifier: '999' },
                },
            });
        });

        it('should return 404 when template referenced by agreement does not exist', async () => {
            const mockAgreementData = {
                id: 1,
                template: 'test://template/nonexistent'
            };

            // Mock agreement found but template not found
            mockDb.limit
                .mockResolvedValueOnce([mockAgreementData]) // Agreement found
                .mockResolvedValueOnce([]); // Template not found

            const response = await request(app)
                .post('/agreements/1/trigger')
                .send({})
                .expect(404);

            expect(response.body).toEqual({
                error: {
                    code: 'TEMPLATE_NOT_FOUND',
                    message: 'Template not found: test://template/nonexistent',
                    details: {
                        identifier: 'test://template/nonexistent'
                    }
                }
            });
        });

        it('should return 500 when database query fails', async () => {
            // Mock database error
            mockDb.limit.mockRejectedValue(new Error('Database connection failed'));

            const response = await request(app)
                .post('/agreements/1/trigger')
                .send({})
                .expect(500);

            expect(response.body).toEqual({
                error: 'Database connection failed'
            });
        });

        it('should return 500 when templateFromDatabase fails', async () => {
            const mockAgreementData = { id: 1, template: 'test://template/1' };
            const mockTemplateData = { id: 1, uri: 'test://template/1' };

            mockDb.limit
                .mockResolvedValueOnce([mockAgreementData])
                .mockResolvedValueOnce([mockTemplateData]);

            mockedTemplateBuilder.templateFromDatabase.mockRejectedValue(
                new Error('Failed to build template from database')
            );

            const response = await request(app)
                .post('/agreements/1/trigger')
                .send({})
                .expect(500);

            expect(response.body).toEqual({
                error: 'Failed to build template from database'
            });
        });

        it('should return 409 AGREEMENT_NOT_TRIGGERABLE when the agreement is SUPERSEDED', async () => {
            const mockAgreementData = {
                id: 1,
                template: 'test://template/1',
                agreementStatus: 'SUPERSEDED',
            };
            const mockTemplateData = { id: 1, uri: 'test://template/1' };

            mockDb.limit
                .mockResolvedValueOnce([mockAgreementData])
                .mockResolvedValueOnce([mockTemplateData]);

            mockedTemplateBuilder.templateFromDatabase.mockResolvedValue({
                getRequestTypes: () => ['org.example.Request'],
                getModelManager: () => ({}),
            } as any);

            const response = await request(app)
                .post('/agreements/1/trigger')
                .send({ $class: 'org.example.Request' })
                .expect(409);

            expect(response.body).toEqual({
                error: {
                    code: 'AGREEMENT_NOT_TRIGGERABLE',
                    message: 'Agreement 1 cannot be triggered because its status is SUPERSEDED',
                    details: {
                        agreementId: 1,
                        status: 'SUPERSEDED',
                    },
                },
            });
        });
    });

    describe('Error scenarios - Template trigger execution', () => {
        const mockAgreementData = {
            id: 1,
            data: {
                $class: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel',
                clauseId: 'latedelivery-1',
                forceMajeure: false,
                penaltyDuration: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 9, unit: 'days' },
                penaltyPercentage: 7.0,
                capPercentage: 2.0,
                termination: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 2, unit: 'weeks' },
                fractionalPart: 'days'
            },
            template: 'test://template/1'
        };

        const mockTemplateData = {
            id: 1,
            uri: 'test://template/1',
            author: 'Accord Project',
            displayName: 'Late Delivery Template',
            version: '1.0.0',
            description: 'A template for late delivery penalties',
            license: 'Apache-2.0',
            keywords: ['penalty', 'delivery'],
            metadata: {
                runtime: 'typescript',
                template: 'clause',
                cicero: '0.25.0'
            },
            logo: null as any,
            templateModel: {
                typeName: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel',
                model: {
                    $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                    ctoFiles: [] as any[]
                }
            },
            text: {
                templateText: 'Late Delivery and Penalty template text'
            },
            logic: {
                codes: [] as any[]
            },
            sampleRequest: null as any
        };

        let realApTemplate: ApTemplate;

        beforeEach(async () => {
            realApTemplate = await createLateDeliveryTemplate();

            // Setup successful agreement and template resolution
            mockDb.limit
                .mockResolvedValueOnce([mockAgreementData])
                .mockResolvedValueOnce([mockTemplateData])
                // Locked agreement re-read inside SELECT FOR UPDATE transaction
                .mockResolvedValueOnce([mockAgreementData]);

            mockedTemplateBuilder.templateFromDatabase.mockResolvedValue(realApTemplate);
        });

        it('should return error response when trigger throws validation error', async () => {
            // Send invalid request that doesn't match the expected schema
            const invalidRequest = {
                $class: 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest',
                forceMajeure: 'invalid-boolean', // Should be boolean
                agreedDelivery: 'not-a-date', // Should be DateTime
                goodsValue: 'not-a-number' // Should be number
            };

            const response = await request(app)
                .post('/agreements/1/trigger')
                .send(invalidRequest)
                .expect(200);

            expect(response.body).toHaveProperty('isError', true);
            expect(response.body).toHaveProperty('errorMessage');
            expect(response.body).toHaveProperty('errorDetails');
            expect(response.body.errorDetails).toBe('Expected value at path `$.forceMajeure` to be of type `Boolean`')
            expect(triggerContract.validateResponse(response.body, operationId, 200)).toMatchObject({
                valid: true,
                errors: null,
            });
        });
    });

    describe('Request parsing and validation', () => {
        it('rejects the legacy trigger wrapper in the OpenAPI request schema', () => {
            const validation = triggerContract.validateRequest({
                method: 'post',
                path: '/agreements/1/trigger',
                headers: { 'content-type': 'application/json' },
                body: {
                    $class: 'org.accordproject.protocol@1.0.0.TriggerRequest',
                    payload: JSON.stringify({
                        $class: 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest',
                        forceMajeure: false,
                        agreedDelivery: '2024-01-01T00:00:00Z',
                        goodsValue: 1000,
                    }),
                },
            }, operationId);

            expect(validation.valid).toBe(false);
            expect(validation.errors).toEqual(expect.arrayContaining([
                expect.objectContaining({ instancePath: '/requestBody/$class', keyword: 'pattern' }),
            ]));
        });


        it('should handle malformed JSON gracefully', async () => {
            // Express will handle malformed JSON and return 400 before reaching our handler
            const response = await request(app)
                .post('/agreements/1/trigger')
                .set('Content-Type', 'application/json')
                .send('{ invalid json }')
                .expect(400);

            // globalErrorHandler formats the JSON parsing error
            expect(response.text).toContain('error');
            expect(response.body.error).toBeDefined();
        });
    });

    describe('Integration with database layer', () => {
        it('should use correct SQL queries for agreement lookup', async () => {
            const mockAgreementData = { 
                id: 1, 
                template: 'test://template/1',
                data: {
                    $class: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel',
                    clauseId: 'latedelivery-1',
                    forceMajeure: false,
                    penaltyDuration: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 9, unit: 'days' },
                    penaltyPercentage: 7.0,
                    capPercentage: 2.0,
                    termination: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 2, unit: 'weeks' },
                    fractionalPart: 'days'
                }
            };
            const mockTemplateData = { 
                id: 1, 
                uri: 'test://template/1',
                metadata: {
                    runtime: 'typescript',
                    template: 'clause',
                    cicero: '0.25.0'
                }
            };

            mockDb.limit
                .mockResolvedValueOnce([mockAgreementData])
                .mockResolvedValueOnce([mockTemplateData])
                // Locked agreement re-read inside SELECT FOR UPDATE transaction
                .mockResolvedValueOnce([mockAgreementData]);

            const realApTemplate = await createLateDeliveryTemplate();
            mockedTemplateBuilder.templateFromDatabase.mockResolvedValue(realApTemplate);

            const triggerRequest = {
                $class: 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest',
                forceMajeure: false,
                agreedDelivery: '2024-01-01T00:00:00Z',
                deliveredAt: '2024-01-10T00:00:00Z',
                goodsValue: 1000.00
            };

            await request(app)
                .post('/agreements/1/trigger')
                .send(triggerRequest)
                .expect(200);

            // Verify database calls (agreement + template in resolveAgreementRuntime, then locked re-read in transaction)
            expect(mockDb.select).toHaveBeenCalledTimes(3);
            expect(mockDb.from).toHaveBeenCalledWith(Agreement);
            expect(mockDb.from).toHaveBeenCalledWith(Template);
            expect(mockDb.limit).toHaveBeenCalledWith(1);
        });
    });
describe('POST / - Agreement Creation with External Template', () => {
        let realApTemplate: ApTemplate;
        let templateBuffer: Buffer;
        let originalFetch: any;

        beforeEach(async () => {
            realApTemplate = await createLateDeliveryTemplate();
            // Save the archive targeting the template's own declared runtime (typescript).
            templateBuffer = await realApTemplate.toArchive('typescript');

            // Save a reference to the real Node.js fetch
            originalFetch = (global as any).fetch;

            (global as any).fetch = jest.fn(async (url: any, options: any) => {
                const urlString = url.toString();

                if (urlString.includes('.cta')) {
                    return new Response(templateBuffer, { status: 200 });
                }

                return originalFetch(url, options);
            });
        });

        afterEach(() => {
            (global as any).fetch = originalFetch;
            const valModule = require('./concertovalidation');
            const actualValidation = jest.requireActual('./concertovalidation') as any;
            valModule.concertoValidation.mockReset();
            valModule.concertoValidation.mockImplementation(actualValidation.concertoValidation);
            if (valModule.default?.mockReset) {
                valModule.default.mockReset();
                valModule.default.mockImplementation(actualValidation.default || actualValidation.concertoValidation);
            }
            jest.restoreAllMocks();
        });

        it('should successfully fetch, extract, and store an external http template', async () => {
            // Repair the Zod Schema that was erased by the global jest.mock
            (AgreementInsertSchema.safeParse as any) = jest.fn().mockReturnValue({ success: true });

            // Configure database mock returns for the insertion flow
            mockDb.insert = jest.fn().mockReturnThis();
            mockDb.values = jest.fn().mockReturnThis();
            mockDb.onConflictDoNothing = jest.fn<any>().mockResolvedValue([{ id: 1 }]);
            mockDb.returning = jest.fn<any>().mockResolvedValue([{ id: 1, status: 'DRAFT' }]);

            mockDb.select.mockReturnValue(mockDb);
            mockDb.from.mockReturnValue(mockDb);
            mockDb.where.mockReturnValue(mockDb);
            mockDb.limit.mockResolvedValueOnce([]); 

            // Utilize actual extraction logic to verify data integrity
            const actualTemplateBuilder = jest.requireActual('../handlers/templatebuilder') as any;
            mockedTemplateBuilder.extractTemplateForDatabase.mockImplementation(
                actualTemplateBuilder.extractTemplateForDatabase
            );

            // Intercept validation strictly for this isolated request
            const valModule = require('./concertovalidation');
            
            if (valModule.default && valModule.default.mockResolvedValueOnce) {
                valModule.default.mockResolvedValueOnce({ success: true, error: null });
            }
            if (valModule.concertoValidation && valModule.concertoValidation.mockResolvedValueOnce) {
                valModule.concertoValidation.mockResolvedValueOnce({ success: true, error: null });
            }

            const creationRequest = {
                template: 'https://templates.accordproject.org/latedeliveryandpenalty@0.1.0.cta',
                data: {
                    $class: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel',
                    clauseId: 'latedelivery-1',
                    forceMajeure: false,
                    penaltyDuration: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 9, unit: 'days' },
                    penaltyPercentage: 7.0,
                    capPercentage: 2.0,
                    termination: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 2, unit: 'weeks' },
                    fractionalPart: 'days'
                }
            };

            const response = await request(app)
                .post('/agreements/')
                .send(creationRequest);

            if (response.status !== 200) {
                console.error("\n=== SERVER CRASH LOG ===");
                console.error(response.body);
                console.error("========================\n");
            }

            expect(response.status).toBe(200);

            // Verify network interception and payload extraction properties
            expect((global as any).fetch).toHaveBeenCalledWith(
                'https://templates.accordproject.org/latedeliveryandpenalty@0.1.0.cta',
                expect.any(Object)
            );

            expect(mockDb.insert).toHaveBeenCalledWith(Template);
            
            const templateInsertPayload = mockDb.values.mock.calls[0][0]; 
            
            expect(templateInsertPayload).toHaveProperty('hash');
            expect(templateInsertPayload).toHaveProperty('uri', 'https://templates.accordproject.org/latedeliveryandpenalty@0.1.0.cta');
            expect(templateInsertPayload).toHaveProperty('templateModel');
            expect(templateInsertPayload).toHaveProperty('text');
            expect(templateInsertPayload).toHaveProperty('logic');
            expect(templateInsertPayload).toHaveProperty('metadata');
            expect(templateInsertPayload).toHaveProperty('logo');
        });

        it('rejects an external template whose extracted row is missing required Concerto fields', async () => {
            (AgreementInsertSchema.safeParse as any) = jest.fn().mockReturnValue({ success: true });

            mockDb.insert = jest.fn().mockReturnThis();
            mockDb.values = jest.fn().mockReturnThis();
            mockDb.onConflictDoNothing = jest.fn<any>().mockResolvedValue([{ id: 1 }]);
            mockDb.returning = jest.fn<any>().mockResolvedValue([{ id: 1 }]);
            mockDb.select.mockReturnValue(mockDb);
            mockDb.from.mockReturnValue(mockDb);
            mockDb.where.mockReturnValue(mockDb);
            mockDb.limit.mockResolvedValueOnce([]);

            // Use the real validator; earlier tests in this file queue
            // `mockResolvedValueOnce` values that `clearAllMocks` does not drain.
            const valModule = require('./concertovalidation');
            const actualValidation = jest.requireActual('./concertovalidation') as any;
            valModule.concertoValidation.mockReset();
            valModule.concertoValidation.mockImplementation(actualValidation.concertoValidation);

            // A row that is otherwise complete but lacks the required
            // TemplateModel.typeName, exactly what the external-fetch path used
            // to persist before the Concerto validation guard.
            const actualTemplateBuilder = jest.requireActual('../handlers/templatebuilder') as any;
            const templateUri = 'https://templates.accordproject.org/latedeliveryandpenalty@0.1.0.cta';
            const invalidRow = JSON.parse(JSON.stringify(actualTemplateBuilder.extractTemplateForDatabase(
                await createLateDeliveryTemplate(),
                templateUri,
                'external-template-hash',
            )));
            delete invalidRow.templateModel.typeName;
            mockedTemplateBuilder.extractTemplateForDatabase.mockReturnValueOnce(invalidRow);

            const response = await request(app)
                .post('/agreements/')
                .send({
                    uri: 'apap://agreement-invalid-template',
                    template: templateUri,
                    agreementStatus: 'DRAFT',
                    data: {
                        $class: 'org.example.TemplateModel',
                        price: 1,
                    },
                });

            expect(response.status).toBe(400);
            expect(response.body.error).toMatchObject({
                code: 'INVALID_PAYLOAD',
                message: 'Template content does not satisfy the Template schema',
            });
            expect(mockDb.insert).not.toHaveBeenCalled();
        });

        it('fetches the bare https URL after storing it as a resource relationship', async () => {
            (AgreementInsertSchema.safeParse as any) = jest.fn().mockReturnValue({ success: true });
            mockDb.insert = jest.fn().mockReturnThis();
            mockDb.values = jest.fn().mockReturnThis();
            mockDb.onConflictDoNothing = jest.fn<any>().mockResolvedValue([]);
            mockDb.returning = jest.fn<any>().mockResolvedValue([{ id: 1 }]);
            mockDb.select.mockReturnValue(mockDb);
            mockDb.from.mockReturnValue(mockDb);
            mockDb.where.mockReturnValue(mockDb);
            mockDb.limit.mockResolvedValueOnce([]);

            const valModule = require('./concertovalidation');
            const actual = jest.requireActual('./concertovalidation') as any;
            valModule.concertoValidation.mockReset();
            valModule.concertoValidation.mockImplementation(actual.concertoValidation);

            const template = 'https://templates.accordproject.org/archives/latedeliveryandpenalty@0.1.0.cta';
            const response = await request(app)
                .post('/agreements/')
                .send({
                    uri: 'apap://agreement-ldp',
                    template,
                    agreementStatus: 'DRAFT',
                    data: {
                        $class: 'org.example.TemplateModel',
                        price: 1,
                    },
                });

            expect(response.status).toBe(200);
            expect((global as any).fetch).toHaveBeenCalledWith(template, expect.any(Object));
            const agreementInsert = mockDb.values.mock.calls[1][0];
            expect(agreementInsert.template).toBe(
                'resource:org.accordproject.protocol@1.0.0.Template#' + encodeURIComponent(template),
            );
        });

        it('fetches a bare uppercase HTTPS URL like a lowercase one', async () => {
            (AgreementInsertSchema.safeParse as any) = jest.fn().mockReturnValue({ success: true });
            mockDb.insert = jest.fn().mockReturnThis();
            mockDb.values = jest.fn().mockReturnThis();
            mockDb.onConflictDoNothing = jest.fn<any>().mockResolvedValue([]);
            mockDb.returning = jest.fn<any>().mockResolvedValue([{ id: 1 }]);
            mockDb.select.mockReturnValue(mockDb);
            mockDb.from.mockReturnValue(mockDb);
            mockDb.where.mockReturnValue(mockDb);
            mockDb.limit.mockResolvedValueOnce([]);

            const valModule = require('./concertovalidation');
            const actual = jest.requireActual('./concertovalidation') as any;
            valModule.concertoValidation.mockReset();
            valModule.concertoValidation.mockImplementation(actual.concertoValidation);

            const template = 'HTTPS://templates.accordproject.org/archives/latedeliveryandpenalty@1.0.0.cta';
            const response = await request(app)
                .post('/agreements/')
                .send({
                    uri: 'apap://agreement-ldp-upper',
                    template,
                    agreementStatus: 'DRAFT',
                    data: {
                        $class: 'org.example.TemplateModel',
                        price: 1,
                    },
                });

            expect(response.status).toBe(200);
            // buildValidatedUrl canonicalizes the outbound request to lowercase https.
            expect((global as any).fetch).toHaveBeenCalledWith(
                'https://templates.accordproject.org/archives/latedeliveryandpenalty@1.0.0.cta',
                expect.any(Object)
            );
            const agreementInsert = mockDb.values.mock.calls[1][0];
            expect(agreementInsert.template).toBe(
                'resource:org.accordproject.protocol@1.0.0.Template#' + encodeURIComponent(template),
            );
            expect(agreementInsert.templateHash).toEqual(expect.any(String));
        });

        it('fetches a wrapped uppercase relationship instead of caching nothing', async () => {
            (AgreementInsertSchema.safeParse as any) = jest.fn().mockReturnValue({ success: true });
            mockDb.insert = jest.fn().mockReturnThis();
            mockDb.values = jest.fn().mockReturnThis();
            mockDb.onConflictDoNothing = jest.fn<any>().mockResolvedValue([]);
            mockDb.returning = jest.fn<any>().mockResolvedValue([{ id: 1 }]);
            mockDb.select.mockReturnValue(mockDb);
            mockDb.from.mockReturnValue(mockDb);
            mockDb.where.mockReturnValue(mockDb);
            mockDb.limit.mockResolvedValueOnce([]);

            const valModule = require('./concertovalidation');
            const actual = jest.requireActual('./concertovalidation') as any;
            valModule.concertoValidation.mockReset();
            valModule.concertoValidation.mockImplementation(actual.concertoValidation);

            const template = 'resource:org.accordproject.protocol@1.0.0.Template#' +
                encodeURIComponent('HTTPS://templates.accordproject.org/archives/latedeliveryandpenalty@1.0.0.cta');
            const response = await request(app)
                .post('/agreements/')
                .send({
                    uri: 'apap://agreement-ldp-wrapped',
                    template,
                    agreementStatus: 'DRAFT',
                    data: {
                        $class: 'org.example.TemplateModel',
                        price: 1,
                    },
                });

            expect(response.status).toBe(200);
            expect((global as any).fetch).toHaveBeenCalledWith(
                'https://templates.accordproject.org/archives/latedeliveryandpenalty@1.0.0.cta',
                expect.any(Object)
            );
            const agreementInsert = mockDb.values.mock.calls[1][0];
            expect(agreementInsert.template).toBe(template);
            expect(agreementInsert.templateHash).toEqual(expect.any(String));
        });

        it('should reuse existing template record when template URI already exists in database with a different hash', async () => {
            (AgreementInsertSchema.safeParse as any) = jest.fn().mockReturnValue({ success: true });

            // Configure database mock: existing template row with same URI but different hash
            const existingTemplateRow = {
                id: 10,
                uri: 'https://templates.accordproject.org/latedeliveryandpenalty@0.1.0.cta',
                hash: 'existing-different-hash-123'
            };

            mockDb.insert = jest.fn().mockReturnThis();
            mockDb.values = jest.fn().mockReturnThis();
            mockDb.returning = jest.fn<any>().mockResolvedValue([{ id: 2, status: 'DRAFT' }]);

            mockDb.select.mockReturnValue(mockDb);
            mockDb.from.mockReturnValue(mockDb);
            mockDb.where.mockReturnValue(mockDb);
            mockDb.limit.mockResolvedValueOnce([existingTemplateRow]);

            const valModule = require('./concertovalidation');
            if (valModule.concertoValidation && valModule.concertoValidation.mockResolvedValueOnce) {
                valModule.concertoValidation.mockResolvedValueOnce({ success: true, error: null });
            }

            const creationRequest = {
                template: 'https://templates.accordproject.org/latedeliveryandpenalty@0.1.0.cta',
                data: {
                    $class: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel',
                    clauseId: 'latedelivery-1',
                    forceMajeure: false,
                    penaltyDuration: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 9, unit: 'days' },
                    penaltyPercentage: 7.0,
                    capPercentage: 2.0,
                    termination: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 2, unit: 'weeks' },
                    fractionalPart: 'days'
                }
            };

            const response = await request(app)
                .post('/agreements/')
                .send(creationRequest);

            expect(response.status).toBe(200);

            // Should NOT attempt duplicate insertion into Template table
            expect(mockDb.insert).not.toHaveBeenCalledWith(Template);

            // Agreement MUST be inserted with the existing template record's hash
            expect(mockDb.insert).toHaveBeenCalledWith(Agreement);
            const agreementInsertPayload = mockDb.values.mock.calls[0][0];
            expect(agreementInsertPayload.templateHash).toBe('existing-different-hash-123');
        });

        const pgUnique = Object.assign(new Error('duplicate key value violates unique constraint "Template_uri_unique"'), { code: '23505' });

        it.each([
            ['bare PostgreSQL error', pgUnique],
            ['Drizzle-wrapped PostgreSQL error', new DrizzleQueryError('sql', [], pgUnique)],
        ] as const)('should handle concurrent insert unique constraint race (23505) and resolve to persisted template hash: %s', async (_label, failure) => {
            (AgreementInsertSchema.safeParse as any) = jest.fn().mockReturnValue({ success: true });

            // 1. Initial select finds no template
            // 2. Select in catch block finds the template inserted concurrently
            mockDb.select.mockReturnValue(mockDb);
            mockDb.from.mockReturnValue(mockDb);
            mockDb.where.mockReturnValue(mockDb);
            mockDb.limit
                .mockResolvedValueOnce([])
                .mockResolvedValueOnce([{ id: 15, hash: 'concurrent-hash-456' }]);

            mockDb.insert = jest.fn((table: any) => {
                if (table === Template) {
                    return {
                        values: jest.fn().mockReturnValue({
                            onConflictDoNothing: (jest.fn() as any).mockRejectedValue(failure)
                        })
                    };
                }
                return mockDb;
            });

            mockDb.values = jest.fn().mockReturnThis();
            mockDb.returning = jest.fn<any>().mockResolvedValue([{ id: 3, status: 'DRAFT' }]);

            const valModule = require('./concertovalidation');
            if (valModule.concertoValidation && valModule.concertoValidation.mockResolvedValueOnce) {
                valModule.concertoValidation.mockResolvedValueOnce({ success: true, error: null });
            }

            const creationRequest = {
                template: 'https://templates.accordproject.org/latedeliveryandpenalty@0.1.0.cta',
                data: {
                    $class: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel',
                    clauseId: 'latedelivery-1',
                    forceMajeure: false,
                    penaltyDuration: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 9, unit: 'days' },
                    penaltyPercentage: 7.0,
                    capPercentage: 2.0,
                    termination: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 2, unit: 'weeks' },
                    fractionalPart: 'days'
                }
            };

            const response = await request(app)
                .post('/agreements/')
                .send(creationRequest);

            expect(response.status).toBe(200);

            // Agreement MUST be inserted with the concurrently inserted row's hash
            expect(mockDb.insert).toHaveBeenCalledWith(Agreement);
            const agreementInsertPayload = mockDb.values.mock.calls[0][0];
            expect(agreementInsertPayload.templateHash).toBe('concurrent-hash-456');
        });

        // #360: a template created through POST /templates has no hash. Binding the
        // agreement to the fetched archive's hash would point at bytes that were never
        // stored, so convert/trigger could never resolve the template.
        const hashlessCreationRequest = {
            template: 'https://templates.accordproject.org/latedeliveryandpenalty@0.1.0.cta',
            data: {
                $class: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel',
                clauseId: 'latedelivery-1',
                forceMajeure: false,
                penaltyDuration: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 9, unit: 'days' },
                penaltyPercentage: 7.0,
                capPercentage: 2.0,
                termination: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 2, unit: 'weeks' },
                fractionalPart: 'days'
            }
        };

        it('stores a null templateHash when the template URI already exists without a hash (#360)', async () => {
            (AgreementInsertSchema.safeParse as any) = jest.fn().mockReturnValue({ success: true });

            mockDb.insert = jest.fn().mockReturnThis();
            mockDb.values = jest.fn().mockReturnThis();
            mockDb.returning = jest.fn<any>().mockResolvedValue([{ id: 4, status: 'DRAFT' }]);
            mockDb.select.mockReturnValue(mockDb);
            mockDb.from.mockReturnValue(mockDb);
            mockDb.where.mockReturnValue(mockDb);
            mockDb.limit.mockResolvedValueOnce([{
                id: 11,
                uri: 'https://templates.accordproject.org/latedeliveryandpenalty@0.1.0.cta',
                hash: null,
            }]);

            const valModule = require('./concertovalidation');
            if (valModule.concertoValidation && valModule.concertoValidation.mockResolvedValueOnce) {
                valModule.concertoValidation.mockResolvedValueOnce({ success: true, error: null });
            }

            const response = await request(app)
                .post('/agreements/')
                .send(hashlessCreationRequest);

            expect(response.status).toBe(200);
            // The fetched archive is not stored, so its hash must not be either.
            expect(mockDb.insert).not.toHaveBeenCalledWith(Template);
            expect(mockDb.insert).toHaveBeenCalledWith(Agreement);
            expect(mockDb.values.mock.calls[0][0].templateHash).toBeNull();
        });

        it('stores a null templateHash when the row that wins an insert race has no hash (#360)', async () => {
            (AgreementInsertSchema.safeParse as any) = jest.fn().mockReturnValue({ success: true });

            mockDb.select.mockReturnValue(mockDb);
            mockDb.from.mockReturnValue(mockDb);
            mockDb.where.mockReturnValue(mockDb);
            mockDb.limit
                .mockResolvedValueOnce([])
                .mockResolvedValueOnce([{ id: 16, hash: null }]);

            mockDb.insert = jest.fn((table: any) => {
                if (table === Template) {
                    return {
                        values: jest.fn().mockReturnValue({
                            onConflictDoNothing: (jest.fn() as any).mockRejectedValue(pgUnique)
                        })
                    };
                }
                return mockDb;
            });
            mockDb.values = jest.fn().mockReturnThis();
            mockDb.returning = jest.fn<any>().mockResolvedValue([{ id: 5, status: 'DRAFT' }]);

            const valModule = require('./concertovalidation');
            if (valModule.concertoValidation && valModule.concertoValidation.mockResolvedValueOnce) {
                valModule.concertoValidation.mockResolvedValueOnce({ success: true, error: null });
            }

            const response = await request(app)
                .post('/agreements/')
                .send(hashlessCreationRequest);

            expect(response.status).toBe(200);
            expect(mockDb.insert).toHaveBeenCalledWith(Agreement);
            expect(mockDb.values.mock.calls[0][0].templateHash).toBeNull();
        });

        it('should rethrow non-unique database errors during template insertion', async () => {
            (AgreementInsertSchema.safeParse as any) = jest.fn().mockReturnValue({ success: true });

            mockDb.select.mockReturnValue(mockDb);
            mockDb.from.mockReturnValue(mockDb);
            mockDb.where.mockReturnValue(mockDb);
            mockDb.limit.mockResolvedValueOnce([]);

            const dbConnError: any = new Error('Database connection failed');
            dbConnError.code = 'ECONNREFUSED';

            mockDb.insert = jest.fn((table: any) => {
                if (table === Template) {
                    return {
                        values: jest.fn().mockReturnValue({
                            onConflictDoNothing: (jest.fn() as any).mockRejectedValue(dbConnError)
                        })
                    };
                }
                return mockDb;
            });

            const valModule = require('./concertovalidation');
            if (valModule.concertoValidation && valModule.concertoValidation.mockResolvedValueOnce) {
                valModule.concertoValidation.mockResolvedValueOnce({ success: true, error: null });
            }

            const creationRequest = {
                template: 'https://templates.accordproject.org/latedeliveryandpenalty@0.1.0.cta',
                data: {
                    $class: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel',
                    clauseId: 'latedelivery-1',
                    forceMajeure: false,
                    penaltyDuration: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 9, unit: 'days' },
                    penaltyPercentage: 7.0,
                    capPercentage: 2.0,
                    termination: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 2, unit: 'weeks' },
                    fractionalPart: 'days'
                }
            };

            const response = await request(app)
                .post('/agreements/')
                .send(creationRequest);

            expect(response.status).toBe(500);
        });

        it('returns 400 INVALID_PAYLOAD when the fetched remote archive is invalid', async () => {
            (AgreementInsertSchema.safeParse as any) = jest.fn().mockReturnValue({ success: true });
            const valModule = require('./concertovalidation');
            if (valModule.concertoValidation && valModule.concertoValidation.mockResolvedValueOnce) {
                valModule.concertoValidation.mockResolvedValueOnce({ success: true, error: null });
            }

            const prevFetch = (global as any).fetch;
            (global as any).fetch = jest.fn(async () => new Response(Buffer.from('not a zip'), { status: 200 }));
            try {
                const response = await request(app)
                    .post('/agreements/')
                    .send({
                        template: 'https://templates.accordproject.org/corrupt.cta',
                        data: { $class: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel', clauseId: 'c1' },
                    });

                expect(response.status).toBe(400);
                expect(response.body.error.code).toBe('INVALID_PAYLOAD');
            } finally {
                (global as any).fetch = prevFetch;
            }
        });

        it('returns 422 TEMPLATE_CICERO_VERSION_MISMATCH when the remote archive targets an unsupported cicero version', async () => {
            (AgreementInsertSchema.safeParse as any) = jest.fn().mockReturnValue({ success: true });
            const valModule = require('./concertovalidation');
            if (valModule.concertoValidation && valModule.concertoValidation.mockResolvedValueOnce) {
                valModule.concertoValidation.mockResolvedValueOnce({ success: true, error: null });
            }

            const incompatibleZip = new AdmZip();
            incompatibleZip.addFile(
                'package.json',
                Buffer.from(JSON.stringify({
                    name: 'future-template',
                    version: '1.0.0',
                    accordproject: { template: 'clause', cicero: '^99.0.0' },
                })),
            );
            incompatibleZip.addFile('text/grammar.tem.md', Buffer.from('Hello'));
            const incompatibleBuffer = incompatibleZip.toBuffer();

            const prevFetch = (global as any).fetch;
            (global as any).fetch = jest.fn(async () => new Response(incompatibleBuffer, { status: 200 }));
            try {
                const response = await request(app)
                    .post('/agreements/')
                    .send({
                        template: 'https://templates.accordproject.org/future.cta',
                        data: { $class: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel', clauseId: 'c1' },
                    });

                expect(response.status).toBe(422);
                expect(response.body.error.code).toBe('TEMPLATE_CICERO_VERSION_MISMATCH');
            } finally {
                (global as any).fetch = prevFetch;
            }
        });
    });

    describe('POST / - bare template URIs are stored as Concerto relationships', () => {
        const relationshipPrefix = 'resource:org.accordproject.protocol@1.0.0.Template#';
        const apUri = 'ap://latedeliveryandpenalty@1.0.0#abc123';
        const data = {
            $class: 'org.example.TemplateModel',
            clauseId: 'c1',
            price: 10,
        };

        beforeEach(() => {
            (AgreementInsertSchema.safeParse as any) = jest.fn().mockReturnValue({ success: true });
            mockDb.insert = jest.fn().mockReturnThis();
            mockDb.values = jest.fn().mockReturnThis();
            mockDb.returning = jest.fn<any>().mockResolvedValue([{ id: 1 }]);
            const valModule = require('./concertovalidation');
            const actual = jest.requireActual('./concertovalidation') as any;
            valModule.concertoValidation.mockReset();
            valModule.concertoValidation.mockImplementation(actual.concertoValidation);
        });

        it('stores an ap:// template URI as a percent-encoded resource relationship', async () => {
            const response = await request(app)
                .post('/agreements/')
                .send({
                    uri: 'apap://agreement-1',
                    template: apUri,
                    agreementStatus: 'DRAFT',
                    data,
                    state: { step: 1 },
                });

            expect(response.status).toBe(200);
            expect(mockDb.insert).toHaveBeenCalledWith(Agreement);
            const inserted = mockDb.values.mock.calls[0][0];
            expect(inserted.template).toBe(relationshipPrefix + encodeURIComponent(apUri));
            expect(inserted.data).toBe(JSON.stringify(data));
            expect(inserted.state).toBe(JSON.stringify({ step: 1 }));
        });

        it('stores an https template URL as a resource relationship', async () => {
            const template = 'https://templates.accordproject.org/archives/latedeliveryandpenalty@1.0.0.cta';
            const result = await validateAgreementBody({
                uri: 'apap://agreement-ldp',
                template,
                agreementStatus: 'DRAFT',
                data,
            });

            expect(result.success).toBe(true);
            // Concerto decodes the identifier when it serializes the relationship.
            expect(result.data.template).toBe(relationshipPrefix + template);
            expect(result.data.$class).toBe('org.accordproject.protocol@1.0.0.Agreement');
        });

        it('leaves a resource relationship unchanged', async () => {
            const template = 'resource:org.accordproject.protocol@1.0.0.Template#demo://template/x';
            const result = await validateAgreementBody({
                uri: 'apap://agreement-1',
                template,
                agreementStatus: 'DRAFT',
                data,
            });

            expect(result.success).toBe(true);
            expect(result.data.template).toBe(template);
        });

        it('still rejects an invalid template scheme', async () => {
            const response = await request(app)
                .post('/agreements/')
                .send({
                    uri: 'apap://agreement-1',
                    template: 'ftp://example.com/archive.cta',
                    agreementStatus: 'DRAFT',
                    data,
                });

            expect(response.status).toBe(400);
            expect(response.body.details[0].message).toContain('Invalid URI scheme');
            expect(mockDb.insert).not.toHaveBeenCalled();
        });

        it('still rejects an agreement whose status is not in the model', async () => {
            const response = await request(app)
                .post('/agreements/')
                .send({
                    uri: 'apap://agreement-1',
                    template: apUri,
                    agreementStatus: 'NOT_A_STATUS',
                    data,
                });

            expect(response.status).toBe(400);
            expect(mockDb.insert).not.toHaveBeenCalled();
        });

        it('returns DuplicateResourceError 409 on Postgres 23505 unique violation without leaking SQL/params', async () => {
            const errorLogSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
            try {
                const driverError = Object.assign(new Error('private_constraint'), { code: '23505' });
                for (const failure of [
                    driverError,
                    new DrizzleQueryError('insert private_sql', ['private_param'], driverError),
                ]) {
                    mockDb.returning.mockRejectedValueOnce(failure);

                    const response = await request(app)
                        .post('/agreements/')
                        .send({
                            uri: 'apap://agreement-dup',
                            template: apUri,
                            agreementStatus: 'DRAFT',
                            data,
                        });

                    expect(response.status).toBe(409);
                    expect(response.body).toEqual({
                        error: {
                            code: 'DUPLICATE_RESOURCE',
                            message: 'A resource with this unique identifier already exists for Agreement.',
                            details: { resourceType: 'Agreement' },
                        },
                    });
                    expect(JSON.stringify({ body: response.body, logs: errorLogSpy.mock.calls })).not.toContain('private_');
                }
            } finally {
                errorLogSpy.mockRestore();
            }
        });

        it('forwards non-23505 database errors unchanged as 500', async () => {
            const errorLogSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
            try {
                const fkError = new DrizzleQueryError(
                    'insert into Agreement',
                    [],
                    Object.assign(new Error('foreign key violation'), { code: '23503' }),
                );
                mockDb.returning.mockRejectedValueOnce(fkError);

                const response = await request(app)
                    .post('/agreements/')
                    .send({
                        uri: 'apap://agreement-fk',
                        template: apUri,
                        agreementStatus: 'DRAFT',
                        data,
                    });

                expect(response.status).toBe(500);
            } finally {
                errorLogSpy.mockRestore();
            }
        });
    });

    describe('PUT /:id - agreement record and template immutability', () => {
        let putApp: express.Application;
        let putDb: any;

        beforeEach(() => {
            jest.clearAllMocks();

            putApp = express();
            putApp.use(express.json());
            putDb = {
                select: jest.fn().mockReturnThis(),
                from: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
                for: jest.fn().mockReturnThis(),
                limit: jest.fn(),
                update: jest.fn().mockReturnThis(),
                set: jest.fn().mockReturnThis(),
                returning: jest.fn(),
            };
            // Agreement now wires a guardUpdate hook, so PUT runs inside
            // db.transaction(cb) — hand the callback this same mock.
            putDb.transaction = jest.fn((cb: any) => cb(putDb));
            putApp.use((req, res, next) => {
                res.locals.db = putDb;
                next();
            });
            putApp.use('/agreements', agreementsRouter);
            putApp.use(globalErrorHandler);

            (AgreementInsertSchema.safeParse as any) = jest.fn().mockImplementation((data: any) => ({
                success: true,
                data,
            }));
            const valModule = require('./concertovalidation');
            valModule.concertoValidation.mockReset();
            valModule.concertoValidation.mockImplementation((_type: any, body: any) =>
                Promise.resolve({ success: true, data: body }),
            );
        });

        it('returns a typed conflict before writing a changed cached template reference', async () => {
            const prefix = 'resource:org.accordproject.protocol@1.0.0.Template#';
            putDb.limit.mockResolvedValueOnce([{
                id: 1,
                agreementStatus: 'DRAFT',
                template: `${prefix}test://templates/a`,
                templateHash: 'a'.repeat(64),
            }]);

            const res = await request(putApp).put('/agreements/1').send({ template: `${prefix}test://templates/b` });

            expect(res.status).toBe(409);
            expect(res.body.error).toMatchObject({
                code: 'AGREEMENT_TEMPLATE_BINDING_IMMUTABLE',
                details: { agreementId: 1, field: 'template' },
            });
            expect(putDb.update).not.toHaveBeenCalled();
        });

        it('rejects a data change once the agreement is COMPLETED', async () => {
            const existing = { id: 1, agreementStatus: 'COMPLETED', data: { price: 10 } };
            putDb.limit.mockResolvedValueOnce([existing]);

            const res = await request(putApp)
                .put('/agreements/1')
                .send({ data: { price: 999 } });

            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('AGREEMENT_RECORD_IMMUTABLE');
            expect(putDb.update).not.toHaveBeenCalled();
        });

        it('rejects a data change once the agreement is SUPERSEDED', async () => {
            const existing = { id: 2, agreementStatus: 'SUPERSEDED', data: { price: 10 } };
            putDb.limit.mockResolvedValueOnce([existing]);

            const res = await request(putApp)
                .put('/agreements/2')
                .send({ data: { price: 999 } });

            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('AGREEMENT_RECORD_IMMUTABLE');
        });

        it('rejects a signatures change once the agreement is COMPLETED', async () => {
            const existing = { id: 4, agreementStatus: 'COMPLETED', data: { price: 10 }, signatures: [] as any[] };
            putDb.limit.mockResolvedValueOnce([existing]);

            const res = await request(putApp)
                .put('/agreements/4')
                .send({ signatures: [{ signatory: 'party-1' }] });

            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('AGREEMENT_RECORD_IMMUTABLE');
            expect(putDb.update).not.toHaveBeenCalled();
        });

        it('still allows agreementStatus to move COMPLETED -> SUPERSEDED', async () => {
            const existing = { id: 5, agreementStatus: 'COMPLETED', data: { price: 10 } };
            putDb.limit.mockResolvedValueOnce([existing]);
            putDb.returning.mockResolvedValueOnce([{ ...existing, agreementStatus: 'SUPERSEDED' }]);

            const res = await request(putApp)
                .put('/agreements/5')
                .send({ agreementStatus: 'SUPERSEDED' });

            expect(res.status).toBe(200);
            expect(putDb.update).toHaveBeenCalled();
        });

        it('rejects reverting agreementStatus COMPLETED -> DRAFT (would reopen the freeze)', async () => {
            const existing = { id: 8, agreementStatus: 'COMPLETED', data: { price: 10 } };
            putDb.limit.mockResolvedValueOnce([existing]);

            const res = await request(putApp)
                .put('/agreements/8')
                .send({ agreementStatus: 'DRAFT' });

            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('AGREEMENT_STATUS_TRANSITION_INVALID');
            expect(putDb.update).not.toHaveBeenCalled();
        });

        it('the COMPLETED -> DRAFT -> edit exploit is blocked at the first request', async () => {
            // Confirms the two-request unlock the review flagged is actually
            // closed end to end: even if this PUT had somehow been allowed
            // to revert the status, a follow-up PUT changing `data` on the
            // (no-longer-frozen) row would then succeed. The fix is that the
            // FIRST request -- the revert itself -- never goes through.
            const existing = { id: 9, agreementStatus: 'COMPLETED', data: { price: 10 } };
            putDb.limit.mockResolvedValueOnce([existing]);

            const revertRes = await request(putApp)
                .put('/agreements/9')
                .send({ agreementStatus: 'DRAFT' });

            expect(revertRes.status).toBe(409);
            expect(putDb.update).not.toHaveBeenCalled();
        });

        it('still allows a trigger-driven state update once COMPLETED (no data key sent)', async () => {
            const existing = { id: 1, agreementStatus: 'COMPLETED', data: { price: 10 } };
            putDb.limit.mockResolvedValueOnce([existing]);
            putDb.returning.mockResolvedValueOnce([{ ...existing, state: { step: 2 } }]);

            const res = await request(putApp)
                .put('/agreements/1')
                .send({ state: { step: 2 } });

            expect(res.status).toBe(200);
            expect(putDb.update).toHaveBeenCalled();
        });

        it('allows changing data while the agreement is still DRAFT', async () => {
            const existing = { id: 3, agreementStatus: 'DRAFT', data: { price: 10 } };
            putDb.limit.mockResolvedValueOnce([existing]);
            putDb.returning.mockResolvedValueOnce([{ ...existing, data: { price: 999 } }]);

            const res = await request(putApp)
                .put('/agreements/3')
                .send({ data: { price: 999 } });

            expect(res.status).toBe(200);
            expect(putDb.update).toHaveBeenCalled();
        });

        it('rejects a data change once the agreement is SIGNING', async () => {
            const existing = { id: 6, agreementStatus: 'SIGNING', data: { price: 10 } };
            putDb.limit.mockResolvedValueOnce([existing]);

            const res = await request(putApp)
                .put('/agreements/6')
                .send({ data: { price: 999 } });

            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('AGREEMENT_RECORD_IMMUTABLE');
            expect(putDb.update).not.toHaveBeenCalled();
        });

        function useRealConcertoValidation() {
            const actual = jest.requireActual('./concertovalidation') as any;
            const valModule = require('./concertovalidation');
            valModule.concertoValidation.mockReset();
            valModule.concertoValidation.mockImplementation(actual.concertoValidation);
        }

        it('persists Concerto\'s serialized body for an ap:// template on PUT', async () => {
            useRealConcertoValidation();
            const template = 'ap://latedeliveryandpenalty@1.0.0#abc123';
            const canonicalTemplate = 'resource:org.accordproject.protocol@1.0.0.Template#' + template;
            putDb.limit.mockResolvedValueOnce([{
                id: 3,
                uri: 'apap://agreement-1',
                agreementStatus: 'DRAFT',
                template: 'resource:org.accordproject.protocol@1.0.0.Template#dan2',
                data: { price: 1 },
            }]);
            putDb.returning.mockResolvedValueOnce([{ id: 3 }]);

            const res = await request(putApp)
                .put('/agreements/3')
                .send({
                    uri: 'apap://agreement-1',
                    template,
                    agreementStatus: 'DRAFT',
                    data: { price: 10 },
                });

            expect(res.status).toBe(200);
            const written = putDb.set.mock.calls[0][0];
            expect(written.$class).toBe('org.accordproject.protocol@1.0.0.Agreement');
            expect(written.template).toBe(canonicalTemplate);
            expect(typeof written.data).toBe('string');
            expect(templateUriFromReference(written.template)).toBe(template);
        });

        it('persists Concerto\'s decoded https relationship on PUT', async () => {
            useRealConcertoValidation();
            const template = 'https://templates.accordproject.org/archives/latedeliveryandpenalty@1.0.0.cta';
            putDb.limit.mockResolvedValueOnce([{
                id: 4,
                uri: 'apap://agreement-ldp',
                agreementStatus: 'DRAFT',
                template: 'resource:org.accordproject.protocol@1.0.0.Template#dan2',
                data: { price: 1 },
            }]);
            putDb.returning.mockResolvedValueOnce([{ id: 4 }]);

            const res = await request(putApp)
                .put('/agreements/4')
                .send({
                    uri: 'apap://agreement-ldp',
                    template,
                    agreementStatus: 'DRAFT',
                    data: { price: 10 },
                });

            expect(res.status).toBe(200);
            const written = putDb.set.mock.calls[0][0];
            expect(written.template).toBe(
                'resource:org.accordproject.protocol@1.0.0.Template#' + template,
            );
            expect(templateUriFromReference(written.template)).toBe(template);
        });

        it('preserves a template URI\'s own percent escapes through POST and PUT validation', async () => {
            useRealConcertoValidation();
            const template = 'https://example.org/a%20b.cta?x=a%2Fb';
            const body = {
                uri: 'apap://agreement-escaped',
                template,
                agreementStatus: 'DRAFT',
                data: { price: 10 },
            };
            const result = await validateAgreementBody(body);
            expect(result.success).toBe(true);
            expect(templateUriFromReference(body.template)).toBe(template);
            expect(templateUriFromReference(result.data.template)).toBe(template);
            expect(result.data.template).toBe(
                'resource:org.accordproject.protocol@1.0.0.Template#' + encodeURI(template),
            );
        });

        it.each(['COMPLETED', 'SUPERSEDED'])(
            'accepts a no-op resend of a POST-created agreement once %s',
            async (agreementStatus) => {
                useRealConcertoValidation();
                const sent = {
                    uri: 'apap://agreement-1',
                    template: 'ap://latedeliveryandpenalty@1.0.0#abc123',
                    agreementStatus,
                    data: { price: 10 },
                };
                // Capture what POST actually inserts, without serializer-only $class.
                mockDb.returning.mockResolvedValueOnce([{ id: 5 }]);
                const created = await request(app).post('/agreements/').send(sent);
                expect(created.status).toBe(200);
                expect(created.body.$class).toBe(
                    'org.accordproject.protocol@1.0.0.Agreement',
                );
                expect(created.body).not.toHaveProperty('id');
                const inserted = mockDb.values.mock.calls[0][0];
                expect(inserted.template).toBe(
                    'resource:org.accordproject.protocol@1.0.0.Template#' + encodeURIComponent(sent.template),
                );
                expect(inserted).not.toHaveProperty('$class');
                putDb.limit.mockResolvedValueOnce([{ id: 5, ...inserted }]);
                putDb.returning.mockResolvedValueOnce([{ id: 5, ...inserted }]);

                const res = await request(putApp)
                    .put('/agreements/5')
                    .send(sent);

                expect(res.status).toBe(200);
                expect(putDb.update).toHaveBeenCalled();
                expect(templateUriFromReference(putDb.set.mock.calls[0][0].template)).toBe(sent.template);
            },
        );

        it.each(['DRAFT', 'COMPLETED'])(
            'keeps the $timestamp of each history entry on PUT while %s',
            async (agreementStatus) => {
                useRealConcertoValidation();
                const entry = { agreementStatus: 'DRAFT', data: '{}', metadata: { values: [] as any[] } };
                const sent = {
                    uri: 'apap://agreement-1',
                    template: 'ap://latedeliveryandpenalty@1.0.0#abc123',
                    agreementStatus,
                    data: { price: 10 },
                    historyEntries: [
                        { ...entry, $timestamp: '2023-01-05T10:00:00Z' },
                        { ...entry, $timestamp: '2024-06-01T09:30:00.000+05:30' },
                        entry,
                    ],
                };
                mockDb.returning.mockResolvedValueOnce([{ id: 5 }]);
                await request(app).post('/agreements/').send(sent);
                const inserted = mockDb.values.mock.calls[0][0];
                putDb.limit.mockResolvedValueOnce([{ id: 5, ...inserted }]);
                putDb.returning.mockResolvedValueOnce([{ id: 5, ...inserted }]);

                const res = await request(putApp).put('/agreements/5').send(sent);

                expect(res.status).toBe(200);
                const written = putDb.set.mock.calls[0][0].historyEntries;
                expect(written.map((e: any) => e.$timestamp)).toEqual([
                    '2023-01-05T10:00:00Z',
                    '2024-06-01T09:30:00.000+05:30',
                    undefined,
                ]);
            },
        );

        it.each(['not-a-date', '2024-01-01', '2024-13-45T10:00:00Z', 5])(
            'rejects the invalid history entry $timestamp %p on POST and PUT',
            async ($timestamp) => {
                useRealConcertoValidation();
                const sent = {
                    uri: 'apap://agreement-1',
                    template: 'ap://latedeliveryandpenalty@1.0.0#abc123',
                    agreementStatus: 'DRAFT',
                    data: { price: 10 },
                    historyEntries: [{ agreementStatus: 'DRAFT', data: '{}', metadata: { values: [] as any[] }, $timestamp }],
                };

                const post = await request(app).post('/agreements/').send(sent);
                const put = await request(putApp).put('/agreements/5').send(sent);

                expect([post.status, put.status]).toEqual([400, 400]);
                expect(JSON.stringify(put.body)).toContain('historyEntries[0].$timestamp');
                expect(mockDb.values).not.toHaveBeenCalled();
                expect(putDb.set).not.toHaveBeenCalled();
            },
        );

        it('still allows a signature to be added while SIGNING (only data is frozen)', async () => {
            const existing = { id: 7, agreementStatus: 'SIGNING', data: { price: 10 }, signatures: [] as any[] };
            putDb.limit.mockResolvedValueOnce([existing]);
            putDb.returning.mockResolvedValueOnce([
                { ...existing, signatures: [{ signatory: 'party-1' }] },
            ]);

            const res = await request(putApp)
                .put('/agreements/7')
                .send({ signatures: [{ signatory: 'party-1' }] });

            expect(res.status).toBe(200);
            expect(putDb.update).toHaveBeenCalled();
        });

        function useRealAgreementSchema() {
            const actualSchema = jest.requireActual('../db/schema') as typeof import('../db/schema');
            (AgreementInsertSchema.safeParse as any) = jest.fn((data: any) =>
                (actualSchema.AgreementInsertSchema as any).safeParse(data),
            );
        }

        const populatedMetadata = {
            $class: 'org.accordproject.protocol@1.0.0.Metadata',
            values: [{ $class: 'org.accordproject.protocol@1.0.0.KeyValue', key: 'k', value: 'v' }],
        };

        const baseAgreementPayload = {
            uri: 'apap://agreement-null-test',
            template: 'resource:org.accordproject.protocol@1.0.0.Template#t1',
            agreementStatus: 'DRAFT',
            data: { price: 10 },
        };

        it('preserves explicit null for metadata, references, and state when updating a DRAFT agreement', async () => {
            useRealAgreementSchema();
            useRealConcertoValidation();
            const existing = {
                id: 30,
                ...baseAgreementPayload,
                data: JSON.stringify(baseAgreementPayload.data),
                metadata: populatedMetadata,
                references: ['https://example.org/ref-1'],
                state: JSON.stringify({ step: 1 }),
            };
            putDb.limit.mockResolvedValueOnce([existing]);
            putDb.returning.mockResolvedValueOnce([{
                ...existing,
                metadata: null,
                references: null,
                state: null,
            }]);

            const res = await request(putApp)
                .put('/agreements/30')
                .send({
                    ...baseAgreementPayload,
                    metadata: null,
                    references: null,
                    state: null,
                });

            expect(res.status).toBe(200);
            expect(putDb.update).toHaveBeenCalled();
            expect(putDb.set.mock.calls[0][0]).toMatchObject({
                metadata: null,
                references: null,
                state: null,
            });
        });

        it('leaves omitted optional fields absent on PUT /agreements/:id (never converts to null)', async () => {
            useRealAgreementSchema();
            useRealConcertoValidation();
            const existing = {
                id: 31,
                ...baseAgreementPayload,
                data: JSON.stringify(baseAgreementPayload.data),
                metadata: populatedMetadata,
                references: ['https://example.org/ref-1'],
                state: JSON.stringify({ step: 1 }),
            };
            putDb.limit.mockResolvedValueOnce([existing]);
            putDb.returning.mockResolvedValueOnce([existing]);

            const res = await request(putApp)
                .put('/agreements/31')
                .send(baseAgreementPayload);

            expect(res.status).toBe(200);
            const written = putDb.set.mock.calls[0][0];
            expect(written).not.toHaveProperty('metadata');
            expect(written).not.toHaveProperty('references');
            expect(written).not.toHaveProperty('state');
        });

        // Note: existing.data is stored as JSON.stringify(...) here because
        // real Concerto validation stringifies updates.data and pre-#583
        // assertAgreementRecordMutable compares existing.data directly without
        // parsing JSON strings. Keeping data equal avoids a pre-existing 409
        // on field "data" so these tests prove the 409 is triggered by
        // metadata: null / references: null specifically.
        it.each(['COMPLETED', 'SUPERSEDED'])(
            'rejects explicit null for populated frozen metadata on a %s agreement',
            async (agreementStatus) => {
                useRealAgreementSchema();
                useRealConcertoValidation();
                const existing = {
                    id: 32,
                    ...baseAgreementPayload,
                    agreementStatus,
                    data: JSON.stringify(baseAgreementPayload.data),
                    metadata: populatedMetadata,
                    references: null as string[] | null,
                    state: null as string | null,
                };
                putDb.limit.mockResolvedValueOnce([existing]);

                const res = await request(putApp)
                    .put('/agreements/32')
                    .send({
                        ...baseAgreementPayload,
                        agreementStatus,
                        metadata: null,
                    });

                expect(res.status).toBe(409);
                expect(res.body.error).toMatchObject({
                    code: 'AGREEMENT_RECORD_IMMUTABLE',
                    details: { agreementId: 32, status: agreementStatus, field: 'metadata' },
                });
                expect(putDb.update).not.toHaveBeenCalled();
            },
        );

        it.each(['COMPLETED', 'SUPERSEDED'])(
            'rejects explicit null for populated frozen references on a %s agreement',
            async (agreementStatus) => {
                useRealAgreementSchema();
                useRealConcertoValidation();
                const existing = {
                    id: 33,
                    ...baseAgreementPayload,
                    agreementStatus,
                    data: JSON.stringify(baseAgreementPayload.data),
                    metadata: null as Record<string, unknown> | null,
                    references: ['https://example.org/ref-1'],
                    state: null as string | null,
                };
                putDb.limit.mockResolvedValueOnce([existing]);

                const res = await request(putApp)
                    .put('/agreements/33')
                    .send({
                        ...baseAgreementPayload,
                        agreementStatus,
                        references: null,
                    });

                expect(res.status).toBe(409);
                expect(res.body.error).toMatchObject({
                    code: 'AGREEMENT_RECORD_IMMUTABLE',
                    details: { agreementId: 33, status: agreementStatus, field: 'references' },
                });
                expect(putDb.update).not.toHaveBeenCalled();
            },
        );

        it.each(['COMPLETED', 'SUPERSEDED'])(
            'allows explicit null for already-null columns on a %s agreement',
            async (agreementStatus) => {
                useRealAgreementSchema();
                useRealConcertoValidation();
                const existing = {
                    id: 34,
                    ...baseAgreementPayload,
                    agreementStatus,
                    data: JSON.stringify(baseAgreementPayload.data),
                    metadata: null as Record<string, unknown> | null,
                    references: null as string[] | null,
                    state: null as string | null,
                };
                putDb.limit.mockResolvedValueOnce([existing]);
                putDb.returning.mockResolvedValueOnce([existing]);

                const res = await request(putApp)
                    .put('/agreements/34')
                    .send({
                        ...baseAgreementPayload,
                        agreementStatus,
                        metadata: null,
                        references: null,
                        state: null,
                    });

                expect(res.status).toBe(200);
                expect(putDb.update).toHaveBeenCalled();
                expect(putDb.set.mock.calls[0][0]).toMatchObject({
                    metadata: null,
                    references: null,
                    state: null,
                });
            },
        );

        it('allows explicit state: null on a COMPLETED agreement even when state is populated', async () => {
            useRealAgreementSchema();
            useRealConcertoValidation();
            const existing = {
                id: 35,
                ...baseAgreementPayload,
                agreementStatus: 'COMPLETED',
                data: JSON.stringify(baseAgreementPayload.data),
                metadata: null as Record<string, unknown> | null,
                references: null as string[] | null,
                state: JSON.stringify({ step: 2 }),
            };
            putDb.limit.mockResolvedValueOnce([existing]);
            putDb.returning.mockResolvedValueOnce([{ ...existing, state: null }]);

            const res = await request(putApp)
                .put('/agreements/35')
                .send({
                    ...baseAgreementPayload,
                    agreementStatus: 'COMPLETED',
                    state: null,
                });

            expect(res.status).toBe(200);
            expect(putDb.update).toHaveBeenCalled();
            expect(putDb.set.mock.calls[0][0]).toHaveProperty('state', null);
        });

        it('rejects clearing the server-managed templateHash', async () => {
            useRealAgreementSchema();
            useRealConcertoValidation();
            putDb.limit.mockResolvedValueOnce([{
                id: 36,
                ...baseAgreementPayload,
                data: JSON.stringify(baseAgreementPayload.data),
                templateHash: 'a'.repeat(64),
            }]);
            putDb.returning.mockResolvedValueOnce([{ id: 36, ...baseAgreementPayload }]);

            const res = await request(putApp)
                .put('/agreements/36')
                .send({ ...baseAgreementPayload, templateHash: null });

            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('AGREEMENT_TEMPLATE_BINDING_IMMUTABLE');
            expect(putDb.update).not.toHaveBeenCalled();
        });

        it('rejects clearing the server-managed templateHash while SIGNING', async () => {
            useRealAgreementSchema();
            useRealConcertoValidation();
            putDb.limit.mockResolvedValueOnce([{
                id: 37,
                ...baseAgreementPayload,
                agreementStatus: 'SIGNING',
                data: JSON.stringify(baseAgreementPayload.data),
                templateHash: 'a'.repeat(64),
            }]);
            putDb.returning.mockResolvedValueOnce([{ id: 37, ...baseAgreementPayload, agreementStatus: 'SIGNING' }]);

            const res = await request(putApp)
                .put('/agreements/37')
                .send({ ...baseAgreementPayload, agreementStatus: 'SIGNING', templateHash: null });

            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('AGREEMENT_TEMPLATE_BINDING_IMMUTABLE');
            expect(putDb.update).not.toHaveBeenCalled();
        });

        // Real Concerto rejects non-null templateHash with 400 as a non-protocol field,
        // so these tests use the default passthrough concertoValidation mock to exercise
        // the server-side guard directly.
        it.each(['DRAFT', 'SIGNING'] as const)(
            'rejects setting the server-managed templateHash on an unbound %s agreement',
            async (agreementStatus) => {
                useRealAgreementSchema();
                putDb.limit.mockResolvedValueOnce([{
                    id: 38,
                    ...baseAgreementPayload,
                    agreementStatus,
                    data: baseAgreementPayload.data,
                    templateHash: null as string | null,
                }]);

                const res = await request(putApp)
                    .put('/agreements/38')
                    .send({ ...baseAgreementPayload, agreementStatus, templateHash: 'a'.repeat(64) });

                expect(res.status).toBe(409);
                expect(res.body.error.code).toBe('AGREEMENT_TEMPLATE_BINDING_IMMUTABLE');
                expect(putDb.update).not.toHaveBeenCalled();
            },
        );

        it.each(['DRAFT', 'SIGNING'] as const)(
            'allows echoing templateHash: null when already null on a %s agreement',
            async (agreementStatus) => {
                useRealAgreementSchema();
                useRealConcertoValidation();
                const existing = {
                    id: 39,
                    ...baseAgreementPayload,
                    agreementStatus,
                    data: JSON.stringify(baseAgreementPayload.data),
                    templateHash: null as string | null,
                };
                putDb.limit.mockResolvedValueOnce([existing]);
                putDb.returning.mockResolvedValueOnce([existing]);

                const res = await request(putApp)
                    .put('/agreements/39')
                    .send({ ...baseAgreementPayload, agreementStatus, templateHash: null });

                expect(res.status).toBe(200);
                expect(putDb.update).toHaveBeenCalled();
            },
        );

        it.each(['DRAFT', 'SIGNING'] as const)(
            'allows echoing an unchanged templateHash on a %s agreement',
            async (agreementStatus) => {
                useRealAgreementSchema();
                const hash = 'a'.repeat(64);
                const existing = {
                    id: 40,
                    ...baseAgreementPayload,
                    agreementStatus,
                    data: baseAgreementPayload.data,
                    templateHash: hash,
                };
                putDb.limit.mockResolvedValueOnce([existing]);
                putDb.returning.mockResolvedValueOnce([existing]);

                const res = await request(putApp)
                    .put('/agreements/40')
                    .send({ ...baseAgreementPayload, agreementStatus, templateHash: hash });

                expect(res.status).toBe(200);
                expect(putDb.update).toHaveBeenCalled();
            },
        );
    });

    describe('DELETE /:id - agreement deletion immutability', () => {
        let delApp: express.Application;
        let delDb: any;

        beforeEach(() => {
            jest.clearAllMocks();

            delApp = express();
            delApp.use(express.json());
            delDb = {
                select: jest.fn().mockReturnThis(),
                from: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
                for: jest.fn().mockReturnThis(),
                limit: jest.fn(),
                delete: jest.fn().mockReturnThis(),
                returning: jest.fn(),
            };
            delDb.transaction = jest.fn((cb: any) => cb(delDb));
            delApp.use((req, res, next) => {
                res.locals.db = delDb;
                next();
            });
            delApp.use('/agreements', agreementsRouter);
            delApp.use(globalErrorHandler);
        });

        it('rejects deletion once the agreement is COMPLETED', async () => {
            const existing = { id: 10, agreementStatus: 'COMPLETED' };
            delDb.limit.mockResolvedValueOnce([existing]);

            const res = await request(delApp).delete('/agreements/10');

            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('AGREEMENT_NOT_DELETABLE');
            expect(delDb.delete).not.toHaveBeenCalled();
        });

        it('rejects deletion once the agreement is SUPERSEDED', async () => {
            const existing = { id: 11, agreementStatus: 'SUPERSEDED' };
            delDb.limit.mockResolvedValueOnce([existing]);

            const res = await request(delApp).delete('/agreements/11');

            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('AGREEMENT_NOT_DELETABLE');
            expect(delDb.delete).not.toHaveBeenCalled();
        });

        it('allows deletion while the agreement is DRAFT', async () => {
            const existing = { id: 12, agreementStatus: 'DRAFT' };
            delDb.limit.mockResolvedValueOnce([existing]);
            delDb.returning.mockResolvedValueOnce([existing]);

            const res = await request(delApp).delete('/agreements/12');

            expect(res.status).toBe(200);
            expect(res.body).toEqual({ status: 'deleted' });
            expect(delDb.delete).toHaveBeenCalled();
        });

        it('allows deletion while the agreement is SIGNING with no signatures', async () => {
            const existing = { id: 13, agreementStatus: 'SIGNING', signatures: [] as any[] };
            delDb.limit.mockResolvedValueOnce([existing]);
            delDb.returning.mockResolvedValueOnce([existing]);

            const res = await request(delApp).delete('/agreements/13');

            expect(res.status).toBe(200);
            expect(res.body).toEqual({ status: 'deleted' });
            expect(delDb.delete).toHaveBeenCalled();
        });

        it('rejects deletion while the agreement is SIGNING with at least one signature', async () => {
            const existing = { id: 14, agreementStatus: 'SIGNING', signatures: [{ signatory: 'party-1' }] };
            delDb.limit.mockResolvedValueOnce([existing]);

            const res = await request(delApp).delete('/agreements/14');

            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('AGREEMENT_NOT_DELETABLE');
            expect(delDb.delete).not.toHaveBeenCalled();
        });

        it('rejects deletion while the agreement is DRAFT with at least one signature', async () => {
            const existing = { id: 15, agreementStatus: 'DRAFT', signatures: [{ signatory: 'party-1' }] };
            delDb.limit.mockResolvedValueOnce([existing]);

            const res = await request(delApp).delete('/agreements/15');

            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('AGREEMENT_NOT_DELETABLE');
            expect(delDb.delete).not.toHaveBeenCalled();
        });
    });

    describe('REST runtime with resource-prefixed Template URIs (README / export-template.js)', () => {
        const resourceUri = 'resource:org.accordproject.protocol@1.0.0.Template#latedeliveryandpenalty-typescript';
        const sampleAgreement = {
            id: 20,
            uri: 'apap://agreements/20',
            template: resourceUri,
            templateHash: null as string | null,
            agreementStatus: 'DRAFT',
            state: null as any,
            data: {
                $class: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel',
                clauseId: 'latedelivery-20',
                forceMajeure: false,
                penaltyDuration: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 9, unit: 'days' },
                penaltyPercentage: 7.0,
                capPercentage: 2.0,
                termination: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 2, unit: 'weeks' },
                fractionalPart: 'days',
            },
        };
        const sampleTemplate = {
            id: 9,
            uri: resourceUri,
            hash: null as string | null,
            metadata: { runtime: 'typescript', template: 'clause', cicero: '0.25.0' },
        };

        let rtApp: express.Application;
        let rtDb: any;

        beforeEach(async () => {
            jest.clearAllMocks();
            rtApp = express();
            rtApp.use(express.json());
            rtDb = {
                select: jest.fn().mockReturnThis(),
                from: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
                for: jest.fn().mockReturnThis(),
                limit: jest.fn(),
                update: jest.fn().mockReturnThis(),
                set: jest.fn().mockReturnThis(),
            };
            rtDb.transaction = jest.fn((cb: any) => cb(rtDb));
            rtApp.use((req, res, next) => {
                res.locals.db = rtDb;
                next();
            });
            rtApp.use('/agreements', agreementsRouter);
            rtApp.use(globalErrorHandler);

            const realApTemplate = await createLateDeliveryTemplate();
            mockedTemplateBuilder.templateFromDatabase.mockResolvedValue(realApTemplate);
        });

        it('GET /:id/convert/html resolves a resource-prefixed Template.uri cleanly', async () => {
            rtDb.limit
                .mockResolvedValueOnce([sampleAgreement])
                .mockResolvedValueOnce([sampleTemplate]);

            const res = await request(rtApp).get('/agreements/20/convert/html');

            expect(res.status).toBe(200);
            expect(res.headers['content-type']).toContain('text/html');
            expect(rtDb.from).toHaveBeenCalledWith(Agreement);
            expect(rtDb.from).toHaveBeenCalledWith(Template);
            expect(mockedTemplateBuilder.templateFromDatabase).toHaveBeenCalledWith(sampleTemplate);
            expect(res.text).toContain('Late Delivery and Penalty');
        });

        it('POST /:id/trigger resolves a resource-prefixed Template.uri cleanly', async () => {
            rtDb.limit
                .mockResolvedValueOnce([sampleAgreement])
                .mockResolvedValueOnce([sampleTemplate])
                .mockResolvedValueOnce([sampleAgreement]);

            const res = await request(rtApp)
                .post('/agreements/20/trigger')
                .send({
                    $class: 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest',
                    forceMajeure: false,
                    agreedDelivery: '2024-01-01T00:00:00Z',
                    deliveredAt: '2024-01-15T00:00:00Z',
                    goodsValue: 1000.00,
                });

            expect(res.status).toBe(200);
            expect(res.body.result).toHaveProperty(
                '$class',
                'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyResponse',
            );
            expect(typeof res.body.result.penalty).toBe('number');
        });
    });
});
