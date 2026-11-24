import { z } from 'zod';
import { getTemplateById, getTemplateByUri, listTemplatesWithHasMore } from './templateService';
import { createAgreement, getAgreementById, getAgreementByUri, listAgreementsWithHasMore, triggerAgreement } from './agreementService';
import { InvalidPayloadError } from './errors';
import { authorize, type PolicyAction, type PolicyContext, type PolicyResource } from './policy';
import { agreementToConcerto, templateToConcerto } from '../handlers/concertoSerialization';

export const A2A_SKILLS = [
    {
        id: 'list-templates',
        name: 'List templates',
        action: 'templates:list',
        description: 'List APAP templates with bounded pagination.',
        scope: 'apap:templates:read',
        tags: ['apap', 'templates'],
        example: { skillId: 'list-templates', input: { limit: 20, offset: 0 } },
    },
    {
        id: 'get-template',
        name: 'Get template',
        action: 'templates:read',
        description: 'Get one APAP template by numeric ID or URI.',
        scope: 'apap:templates:read',
        tags: ['apap', 'templates'],
        example: { skillId: 'get-template', input: { id: 1 } },
    },
    {
        id: 'list-agreements',
        name: 'List agreements',
        action: 'agreements:list',
        description: 'List APAP agreements with bounded pagination.',
        scope: 'apap:agreements:read',
        tags: ['apap', 'agreements'],
        example: { skillId: 'list-agreements', input: { limit: 20, offset: 0 } },
    },
    {
        id: 'get-agreement',
        name: 'Get agreement',
        action: 'agreements:read',
        description: 'Get one APAP agreement by numeric ID or URI.',
        scope: 'apap:agreements:read',
        tags: ['apap', 'agreements'],
        example: { skillId: 'get-agreement', input: { id: 1 } },
    },
    {
        id: 'create-agreement',
        name: 'Create agreement',
        action: 'agreements:create',
        description: 'Instantiate a new APAP agreement from a template and deal terms.',
        scope: 'apap:agreements:write',
        tags: ['apap', 'agreements', 'lifecycle'],
        example: {
            skillId: 'create-agreement',
            input: {
                agreement: {
                    uri: 'apap://agreements/example-1',
                    template: 'https://templates.accordproject.org/archives/latedeliveryandpenalty@0.15.0.cta',
                    data: { $class: 'org.example.AgreementData' },
                },
            },
        },
    },
    {
        id: 'trigger-agreement',
        name: 'Trigger agreement',
        action: 'agreements:trigger',
        description: 'Execute an agreement request and persist its resulting state.',
        scope: 'apap:trigger:invoke',
        tags: ['apap', 'agreements', 'execution'],
        example: {
            skillId: 'trigger-agreement',
            input: { id: 1, request: { $class: 'org.example.Request' } },
        },
    },
] as const;

export type A2ASkillId = typeof A2A_SKILLS[number]['id'];

export interface SkillInvocation {
    skillId: string;
    input?: unknown;
}

interface SkillOutput {
    result: unknown;
    pagination?: { hasMore: boolean; nextOffset?: number };
}

export interface SkillResult extends SkillOutput {
    skillId: A2ASkillId;
}

const PG_INT4_MAX = 2147483647;

// Accept JSON numbers and non-blank numeric strings only. Narrowing the type
// before coercion stops `true`, `[1]`, and `""` becoming numbers.
const integer = () => z.union([
    z.number(),
    z.string().refine((value) => value.trim().length > 0, {
        message: 'Expected a numeric value',
    }),
]).pipe(z.coerce.number<string | number>().int());

const pageSchema = z.object({
    limit: integer().pipe(z.number().min(1).max(100)).optional(),
    offset: integer().pipe(z.number().min(0).max(PG_INT4_MAX)).optional(),
}).strict();

const id = integer().pipe(z.number().positive().max(PG_INT4_MAX));

// A positive integer ID, or an absolute URI as returned by the list skills.
const idOrUriSchema = z.object({
    id: z.union([id, z.string().regex(/^[a-z][a-z0-9+.-]*:/i)]),
}).strict();

const triggerSchema = z.object({
    id,
    request: z.record(z.string(), z.unknown()),
}).strict();

const createAgreementSchema = z.object({
    agreement: z.record(z.string(), z.unknown()),
}).strict();

type Operations = {
    listTemplates: typeof listTemplatesWithHasMore;
    getTemplateById: typeof getTemplateById;
    getTemplateByUri: typeof getTemplateByUri;
    listAgreements: typeof listAgreementsWithHasMore;
    getAgreementById: typeof getAgreementById;
    getAgreementByUri: typeof getAgreementByUri;
    triggerAgreement: typeof triggerAgreement;
    createAgreement: typeof createAgreement;
};

const defaultOperations: Operations = {
    listTemplates: listTemplatesWithHasMore,
    getTemplateById,
    getTemplateByUri,
    listAgreements: listAgreementsWithHasMore,
    getAgreementById,
    getAgreementByUri,
    triggerAgreement,
    createAgreement,
};

function parseInput<T>(schema: z.ZodType<T>, input: unknown, skillId: string): T {
    const parsed = schema.safeParse(input === undefined ? {} : input);
    if (!parsed.success) {
        throw new InvalidPayloadError(`Invalid input for A2A skill ${skillId}.`, {
            issues: parsed.error.issues,
        });
    }
    return parsed.data;
}

export interface PreparedSkill {
    readonly skillId: A2ASkillId;
    readonly action: PolicyAction;
    readonly resource: PolicyResource;
    readonly invoke: (operations: Operations, context: PolicyContext) => Promise<SkillOutput>;
}

/** Parses the skill's input and names the resource its policy decision covers. */
function prepareSkill(skill: typeof A2A_SKILLS[number], rawInput: unknown): PreparedSkill {
    switch (skill.id) {
        case 'list-templates': {
            const input = parseInput(pageSchema, rawInput, skill.id);
            return {
                skillId: skill.id,
                action: skill.action,
                resource: { type: 'template-collection' },
                invoke: async (operations, context) => {
                    const { items, ...pagination } = await operations.listTemplates(context, input);
                    return { result: items.map(templateToConcerto), pagination };
                },
            };
        }
        case 'get-template': {
            const input = parseInput(idOrUriSchema, rawInput, skill.id);
            return {
                skillId: skill.id,
                action: skill.action,
                resource: { type: 'template', id: input.id },
                invoke: async (operations, context) => ({
                    result: templateToConcerto(typeof input.id === 'number'
                        ? await operations.getTemplateById(context, input.id)
                        : await operations.getTemplateByUri(context, input.id)),
                }),
            };
        }
        case 'list-agreements': {
            const input = parseInput(pageSchema, rawInput, skill.id);
            return {
                skillId: skill.id,
                action: skill.action,
                resource: { type: 'agreement-collection' },
                invoke: async (operations, context) => {
                    const { items, ...pagination } = await operations.listAgreements(context, input);
                    return { result: items.map(agreementToConcerto), pagination };
                },
            };
        }
        case 'get-agreement': {
            const input = parseInput(idOrUriSchema, rawInput, skill.id);
            return {
                skillId: skill.id,
                action: skill.action,
                resource: { type: 'agreement', id: input.id },
                invoke: async (operations, context) => ({
                    result: agreementToConcerto(typeof input.id === 'number'
                        ? await operations.getAgreementById(context, input.id)
                        : await operations.getAgreementByUri(context, input.id)),
                }),
            };
        }
        case 'create-agreement': {
            const input = parseInput(createAgreementSchema, rawInput, skill.id);
            return {
                skillId: skill.id,
                action: skill.action,
                resource: { type: 'agreement-collection' },
                invoke: async (operations, context) => {
                    const created = await operations.createAgreement(context, input.agreement);
                    return { result: { id: created.id, agreement: agreementToConcerto(created) } };
                },
            };
        }
        case 'trigger-agreement': {
            const input = parseInput(triggerSchema, rawInput, skill.id);
            return {
                skillId: skill.id,
                action: skill.action,
                resource: { type: 'agreement', id: input.id },
                invoke: async (operations, context) => ({
                    result: await operations.triggerAgreement(context, input.id, input.request),
                }),
            };
        }
    }
}

/**
 * Transport-neutral A2A service facade. The principal is deliberately passed
 * across this boundary so richer org/RLS policies can replace the RI policy
 * without re-plumbing the executor.
 */
export class ApapA2AService {
    private readonly operations: Operations;

    constructor(operations: Partial<Operations> = {}) {
        this.operations = { ...defaultOperations, ...operations };
    }

    /**
     * Validates input and authorizes the skill WITHOUT running it, so the
     * transport can refuse an unknown skill, malformed input, or insufficient
     * scope before it reports the task as working. Shared services authorize
     * again at their own boundary; this preflight never replaces that check.
     */
    public async prepare(context: PolicyContext, invocation: SkillInvocation): Promise<PreparedSkill> {
        const skill = A2A_SKILLS.find((candidate) => candidate.id === invocation.skillId);
        if (!skill) {
            throw new InvalidPayloadError(`Unknown A2A skill: ${invocation.skillId}`, {
                supportedSkills: A2A_SKILLS.map((candidate) => candidate.id),
            });
        }

        const prepared = prepareSkill(skill, invocation.input);
        await authorize(context, prepared.action, prepared.resource);
        return prepared;
    }

    public async run(context: PolicyContext, prepared: PreparedSkill): Promise<SkillResult> {
        return { skillId: prepared.skillId, ...await prepared.invoke(this.operations, context) };
    }

    public async execute(context: PolicyContext, invocation: SkillInvocation): Promise<SkillResult> {
        return this.run(context, await this.prepare(context, invocation));
    }
}
