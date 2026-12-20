import { ModelManager } from '@accordproject/concerto-core';
import { HTTPFileLoader } from '@accordproject/concerto-util';
import { getDefaultModelManager } from './concertovalidation';

describe('shared default Concerto model manager', () => {
    afterEach(() => jest.restoreAllMocks());

    it('installs the HTTPFileLoader SSRF guard when concertovalidation is imported standalone', () => {
        expect((HTTPFileLoader.prototype as any).__apap_allowlist_patched).toBe(true);
    });

    it('coalesces concurrent initialization into a single load', async () => {
        let finish: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { finish = resolve; });
        const updateExternalModels = jest.spyOn(ModelManager.prototype, 'updateExternalModels')
            .mockImplementationOnce(() => gate.then(() => undefined as any));

        const first = getDefaultModelManager();
        const second = getDefaultModelManager();

        expect(second).toBe(first);
        expect(updateExternalModels).toHaveBeenCalledTimes(1);

        finish();
        const [a, b] = await Promise.all([first, second]);
        expect(a).toBe(b);
        expect(a).toBeInstanceOf(ModelManager);
    });
});
