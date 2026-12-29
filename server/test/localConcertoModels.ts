import { jest } from '@jest/globals';
import fs from 'fs';
import path from 'path';

const modelFixtures = new Map([
    ['https://models.accordproject.org/concerto/metamodel@0.4.0.cto', 'metamodel@0.4.0.cto'],
    ['https://models.accordproject.org/markdown/commonmark@0.5.0.cto', 'commonmark@0.5.0.cto'],
    ['https://models.accordproject.org/accordproject/party@0.2.0.cto', 'party@0.2.0.cto'],
    ['https://models.accordproject.org/accordproject/contract@0.2.0.cto', '../archives/latedeliveryandpenalty-typescript/model/@models.accordproject.org.accordproject.contract@0.2.0.cto'],
    ['https://models.accordproject.org/accordproject/runtime@0.2.0.cto', '../archives/latedeliveryandpenalty-typescript/model/@models.accordproject.org.accordproject.runtime@0.2.0.cto'],
    ['https://models.accordproject.org/time@0.3.0.cto', '../archives/latedeliveryandpenalty-typescript/model/@models.accordproject.org.time@0.3.0.cto'],
]);

export function useLocalConcertoModels(): void {
    const fetchModel = globalThis.fetch;
    beforeAll(() => {
        jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
            const url = input instanceof Request ? input.url : String(input);
            const fixture = modelFixtures.get(url);
            if (!fixture) {
                if (url.startsWith('https://models.accordproject.org/')) {
                    throw new Error(`Missing local Concerto model fixture for ${url}`);
                }
                return fetchModel(input, options);
            }
            const modelPath = path.join(__dirname, 'mcp-models', fixture);
            return new Response(fs.readFileSync(modelPath, 'utf8'));
        });
    });

    afterAll(() => {
        jest.mocked(globalThis.fetch).mockRestore();
    });
}
