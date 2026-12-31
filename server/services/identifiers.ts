/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/** Largest value of a Postgres `integer` (`serial`) column. */
export const MAX_INTEGER_ID = 2147483647;

/**
 * Parses a path identifier for an integer-keyed table: a decimal integer from 1 to
 * MAX_INTEGER_ID, or `undefined` for anything else. `parseInt` would read `1abc` as 1,
 * and a larger value reaches Postgres, which rejects it as out of range.
 */
export function parseIntegerId(raw: string): number | undefined {
    if (!/^\d+$/.test(raw)) {
        return undefined;
    }
    const id = Number(raw);
    return id >= 1 && id <= MAX_INTEGER_ID ? id : undefined;
}

/**
 * Returns true if `raw` looks like an absolute URI (`scheme:...`).
 * A URI with NUL (U+0000) cannot match a row (Postgres text cannot hold it)
 * and would fail the lookup with a 500, so it is not a usable identifier.
 */
export function isUriIdentifier(raw: string): boolean {
    return /^[a-z][a-z0-9+.-]*:/i.test(raw) && !raw.includes('\u0000');
}
