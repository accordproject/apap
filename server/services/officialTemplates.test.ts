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

import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import { ModelManager } from '@accordproject/concerto-core';
import { Agreement, Template } from '../db/schema';
import { extractTemplateForDatabase } from '../handlers/templatebuilder';
import { convertAgreement, triggerAgreement } from './agreementService';
import { createLegacyPolicyContext } from './policy';
import { loadValidatedTemplateArchive } from './templateService';

// Unmodified archives from https://templates.accordproject.org/archives/. Each one is
// stored as a template row, rebuilt from it, and run through the real template engine
// with the sample data and request it ships with.
jest.setTimeout(60000);

const ARCHIVES = path.join(__dirname, '../test/archives/official');

/** A database that holds one template and one agreement, and saves the agreement's state. */
async function setUp(name: string) {
    const archive = fs.readFileSync(path.join(ARCHIVES, `${name}.cta`));
    const zip = new AdmZip(archive);
    const readJson = (entry: string) => JSON.parse(zip.readAsText(entry));

    const apTemplate = await loadValidatedTemplateArchive(archive);
    const template = extractTemplateForDatabase(apTemplate as any, `https://templates.accordproject.org/archives/${name}.cta`, apTemplate.getHash());
    const agreement = { id: 1, template: template.uri, templateHash: template.hash, data: readJson('sample.json'), state: null as any };

    const db: any = {
        select: () => ({
            from: (table: unknown) => {
                const row = table === Agreement ? agreement : table === Template ? template : undefined;
                const query: any = {
                    where: () => query,
                    for: () => query,
                    // Copied through JSON, as the json columns would.
                    limit: async () => (row ? [JSON.parse(JSON.stringify(row))] : []),
                };
                return query;
            },
        }),
        update: () => ({ set: (changes: any) => ({ where: async () => { Object.assign(agreement, changes); } }) }),
        transaction: (callback: any) => callback(db),
    };
    const context = createLegacyPolicyContext(db);

    return {
        agreement,
        convert: (format: string) => convertAgreement(context, 1, format),
        trigger: () => triggerAgreement(context, 1, readJson('request.json')),
    };
}

describe('official templates', () => {
    beforeAll(() => {
        // The archives bundle their models, so nothing needs to be downloaded.
        jest.spyOn(ModelManager.prototype, 'updateExternalModels').mockResolvedValue(undefined as any);
    });
    afterAll(() => { jest.restoreAllMocks(); });

    it('payment-upon-delivery: drafts the text and returns the amount to pay', async () => {
        const { agreement, convert, trigger } = await setUp('payment-upon-delivery@1.0.1');
        const text = 'Upon delivery and acceptance, Michael shall pay to Diana the cost of goods (9.99 USD) and the delivery fee (1.99 USD).';

        expect((await convert('markdown')).trim()).toBe(text);
        expect(await convert('html')).toContain(text);

        const { result, events } = await trigger();
        expect(result.totalAmount).toMatchObject({ doubleValue: 11.98, currencyCode: 'USD' });
        expect(events).toEqual([expect.objectContaining({
            $class: 'org.accordproject.paymentupondelivery@0.2.0.PaymentObligationEvent',
            amount: expect.objectContaining({ doubleValue: 11.98, currencyCode: 'USD' }),
        })]);
        expect(agreement.state).toBeNull();
    });

    it('docusign-connect: carries the saved state from one trigger to the next', async () => {
        const { agreement, convert, trigger } = await setUp('docusign-connect@1.0.1');

        expect((await convert('markdown')).trim())
            .toBe('Count DocuSign connect events with the status: Completed.');

        expect((await trigger()).result.counter).toBe(1);
        expect(agreement.state).toMatchObject({ counter: 1 });
        expect((await trigger()).result.counter).toBe(2);
        expect(agreement.state).toMatchObject({ counter: 2 });
    });

    it('rental-deposit-with: drafts nested blocks and deducts the penalties', async () => {
        const { convert, trigger } = await setUp('rental-deposit-with@1.0.1');

        const markdown = await convert('markdown');
        expect(markdown).toContain('the sum of 3000.0 USD');
        expect(markdown).toContain('Michael, domiciled at 111, main street');
        expect(markdown).toContain('Parsa, domiciled at 222, chestnut road');

        const { result, events } = await trigger();
        expect(result.balance).toMatchObject({ doubleValue: 1550, currencyCode: 'USD' });
        expect(events).toEqual([expect.objectContaining({
            $class: 'org.accordproject.rentaldepositwith@0.2.0.RentalDepositPaymentEvent',
            amount: expect.objectContaining({ doubleValue: 1550, currencyCode: 'USD' }),
        })]);
    });
});
