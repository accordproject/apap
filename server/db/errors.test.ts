import { DrizzleQueryError } from 'drizzle-orm';
import { isCharacterNotInRepertoire, isUniqueViolation } from './errors';

describe('isUniqueViolation', () => {
    it('returns true for a raw PostgreSQL unique violation error object (code 23505)', () => {
        expect(isUniqueViolation({ code: '23505', detail: 'Key (uri)=(test) already exists.' })).toBe(true);
    });

    it('returns true for an Error instance carrying code 23505', () => {
        const driverError = Object.assign(new Error('duplicate key value violates unique constraint'), {
            code: '23505',
        });
        expect(isUniqueViolation(driverError)).toBe(true);
    });

    it('returns true for a DrizzleQueryError wrapping a 23505 cause', () => {
        const cause = Object.assign(new Error('duplicate key'), { code: '23505' });
        const wrapped = new DrizzleQueryError('insert into "Template" ...', [], cause);

        expect(isUniqueViolation(wrapped)).toBe(true);
    });

    it('returns true for a DrizzleQueryError wrapping a plain cause object with code 23505', () => {
        const wrappedPlain = new DrizzleQueryError('insert into "Agreement" ...', [], { code: '23505' } as any);
        expect(isUniqueViolation(wrappedPlain)).toBe(true);
    });

    it.each(['23502', '23503', '23514', '22P02', '42P01'])(
        'returns false for non-unique PostgreSQL SQLSTATE code %s (raw and Drizzle-wrapped)',
        (code) => {
            expect(isUniqueViolation({ code })).toBe(false);
            expect(isUniqueViolation(new DrizzleQueryError('query', [], { code } as any))).toBe(false);
        },
    );

    it('does not traverse past an immediate DrizzleQueryError cause', () => {
        const innerCause = Object.assign(new Error('duplicate'), { code: '23505' });
        const middleError = new DrizzleQueryError('inner', [], innerCause);
        const outerError = new DrizzleQueryError('outer', [], middleError);

        expect(isUniqueViolation(outerError)).toBe(false);
    });

    it('returns false for numeric code 23505 (requires exact SQLSTATE string)', () => {
        expect(isUniqueViolation({ code: 23505 })).toBe(false);
    });

    it('returns false for null, undefined, primitives, arrays, and errors without a code', () => {
        expect(isUniqueViolation(null)).toBe(false);
        expect(isUniqueViolation(undefined)).toBe(false);
        expect(isUniqueViolation('23505')).toBe(false);
        expect(isUniqueViolation(23505)).toBe(false);
        expect(isUniqueViolation(true)).toBe(false);
        expect(isUniqueViolation([])).toBe(false);
        expect(isUniqueViolation({})).toBe(false);
        expect(isUniqueViolation(new Error('connection reset'))).toBe(false);
        expect(isUniqueViolation(new DrizzleQueryError('query', [], new Error('timeout')))).toBe(false);
        expect(isUniqueViolation(new DrizzleQueryError('query', [], undefined as any))).toBe(false);
    });
});

describe('isCharacterNotInRepertoire', () => {
    const nulMessage = 'invalid byte sequence for encoding "UTF8": 0x00';

    it('returns true for a raw PostgreSQL error object with code 22021', () => {
        expect(isCharacterNotInRepertoire({ code: '22021', message: nulMessage })).toBe(true);
    });

    it('returns true for an Error instance carrying code 22021', () => {
        expect(isCharacterNotInRepertoire(Object.assign(new Error(nulMessage), { code: '22021' }))).toBe(true);
    });

    it('returns true for a DrizzleQueryError wrapping a 22021 cause', () => {
        const cause = Object.assign(new Error(nulMessage), { code: '22021' });
        const wrapped = new DrizzleQueryError('select count(*) from "Template" where "author" = $1', ['a\u0000b'], cause);

        expect(isCharacterNotInRepertoire(wrapped)).toBe(true);
    });

    it.each(['23505', '22P02', '22P05', '22001', '22003'])(
        'returns false for PostgreSQL SQLSTATE code %s (raw and Drizzle-wrapped)',
        (code) => {
            expect(isCharacterNotInRepertoire({ code })).toBe(false);
            expect(isCharacterNotInRepertoire(new DrizzleQueryError('query', [], { code } as any))).toBe(false);
        },
    );

    it('does not traverse past an immediate DrizzleQueryError cause', () => {
        const innerCause = Object.assign(new Error(nulMessage), { code: '22021' });
        const outerError = new DrizzleQueryError('outer', [], new DrizzleQueryError('inner', [], innerCause));

        expect(isCharacterNotInRepertoire(outerError)).toBe(false);
    });

    it('returns false for numeric code 22021 (requires exact SQLSTATE string)', () => {
        expect(isCharacterNotInRepertoire({ code: 22021 })).toBe(false);
    });

    it('returns false for null, undefined, primitives, arrays, and errors without a code', () => {
        expect(isCharacterNotInRepertoire(null)).toBe(false);
        expect(isCharacterNotInRepertoire(undefined)).toBe(false);
        expect(isCharacterNotInRepertoire('22021')).toBe(false);
        expect(isCharacterNotInRepertoire([])).toBe(false);
        expect(isCharacterNotInRepertoire({})).toBe(false);
        expect(isCharacterNotInRepertoire(new Error(nulMessage))).toBe(false);
        expect(isCharacterNotInRepertoire(new DrizzleQueryError('query', [], undefined as any))).toBe(false);
    });
});
