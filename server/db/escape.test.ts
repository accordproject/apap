import escapeString from './escape';

describe('escapeString', () => {
    describe('input validation', () => {
        it('throws when passed null or undefined', () => {
            expect(() => escapeString(null as any)).toThrow('Need to pass a valid string');
            expect(() => escapeString(undefined as any)).toThrow('Need to pass a valid string');
        });
    });

    describe('standard SQL mode (backslashSupported = false / default)', () => {
        it('wraps plain strings and empty strings in single quotes', () => {
            expect(escapeString('hello world')).toBe("'hello world'");
            expect(escapeString('')).toBe("''");
            expect(escapeString('hello', { backslashSupported: false })).toBe("'hello'");
        });

        it('doubles single quotes without altering backslashes or double quotes', () => {
            expect(escapeString("O'Reilly's")).toBe("'O''Reilly''s'");
            expect(escapeString("'''")).toBe("''''''''");
            expect(escapeString('C:\\path\\"quoted"')).toBe('\'C:\\path\\"quoted"\'');
            expect(escapeString('line1\nline2\0')).toBe("'line1\nline2\0'");
        });

        it('preserves unicode characters untouched', () => {
            expect(escapeString("café 'naïve' 🚀")).toBe("'café ''naïve'' 🚀'");
        });
    });

    describe('backslashSupported = true mode', () => {
        it('wraps strings with no escapable characters directly (fast path)', () => {
            expect(escapeString('simple text 123', { backslashSupported: true })).toBe("'simple text 123'");
            expect(escapeString('', { backslashSupported: true })).toBe("''");
        });

        it.each([
            ['null byte', '\0', "'\\0'"],
            ['backspace', '\b', "'\\b'"],
            ['tab', '\t', "'\\t'"],
            ['newline', '\n', "'\\n'"],
            ['carriage return', '\r', "'\\r'"],
            ['ctrl-z / SUB', '\x1a', "'\\Z'"],
            ['double quote', '"', "'\\\"'"],
            ['single quote', "'", "'\\''"],
            ['backslash', '\\', "'\\\\'"],
        ])('escapes %s cleanly', (_label, input, expected) => {
            expect(escapeString(input, { backslashSupported: true })).toBe(expected);
        });

        it('handles trailing plain text after matches and matches ending at string boundary', () => {
            expect(escapeString("prefix'suffix", { backslashSupported: true })).toBe("'prefix\\'suffix'");
            expect(escapeString("prefix'", { backslashSupported: true })).toBe("'prefix\\''");
            expect(escapeString("'suffix", { backslashSupported: true })).toBe("'\\'suffix'");
        });

        it('escapes consecutive mixed special characters', () => {
            const raw = "\0\b\t\n\r\x1a\"'\\";
            expect(escapeString(raw, { backslashSupported: true })).toBe("'\\0\\b\\t\\n\\r\\Z\\\"\\'\\\\'");
        });

        it('resets global regex lastIndex across repeated calls', () => {
            expect(escapeString("'first'", { backslashSupported: true })).toBe("'\\'first\\''");
            expect(escapeString("'second", { backslashSupported: true })).toBe("'\\'second'");
            expect(escapeString('clean', { backslashSupported: true })).toBe("'clean'");
        });
    });
});
