import { DrizzleQueryError } from 'drizzle-orm';

/**
 * Recognize PostgreSQL unique violations directly or on an immediate Drizzle cause.
 * Preserved Drizzle error causes can contain raw SQL and bound parameters.
 * Sanitize them before serialization into external monitoring or logging.
 */
export function isUniqueViolation(error: unknown): boolean {
    const driverError = error instanceof DrizzleQueryError ? error.cause : error;
    return typeof driverError === 'object' && driverError !== null
        && 'code' in driverError && driverError.code === '23505';
}

/**
 * Recognize PostgreSQL rejecting a text value with SQLSTATE 22021
 * (`character_not_in_repertoire`), directly or on an immediate Drizzle cause.
 * Postgres `text` cannot store NUL (U+0000), so a bound value containing one fails
 * with `invalid byte sequence for encoding "UTF8": 0x00`. postgres-js sends strings
 * as valid UTF-8, so in this server the code means a NUL reached a text value.
 */
export function isCharacterNotInRepertoire(error: unknown): boolean {
    const driverError = error instanceof DrizzleQueryError ? error.cause : error;
    return typeof driverError === 'object' && driverError !== null
        && 'code' in driverError && driverError.code === '22021';
}
