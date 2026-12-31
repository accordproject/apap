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

/**
 * Hides a `localStorage` global that exists but cannot be used.
 *
 * Node 25 defines `localStorage` by default, but without `--localstorage-file`
 * it has no `getItem`. `@typescript/twoslash` and `@typescript/vfs`, loaded by
 * template-engine, only check that the global exists before calling `getItem`,
 * so the server crashes on startup. A working `localStorage` is left alone.
 */
export function hideUnusableLocalStorage(target: object = globalThis): void {
    if (!('localStorage' in target)) return;
    try {
        if (typeof (target as { localStorage?: Storage }).localStorage?.getItem === 'function') return;
    } catch {
        // A getter that throws is just as unusable.
    }
    Object.defineProperty(target, 'localStorage', {
        value: undefined,
        configurable: true,
        writable: true,
    });
}

// Runs on import, so importing this file before template-engine is enough.
hideUnusableLocalStorage();
