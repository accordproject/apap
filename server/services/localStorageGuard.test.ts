import { hideUnusableLocalStorage } from './localStorageGuard';

describe('hideUnusableLocalStorage', () => {
    it.each([
        ['has no getItem, as on Node 25', { value: {} }],
        ['has a getItem that is not a function', { value: { getItem: 'nope' } }],
        ['is null', { value: null }],
        ['throws when read', { get: () => { throw new Error('no storage'); } }],
    ])('hides localStorage when it %s', (_name, descriptor: PropertyDescriptor) => {
        const target = Object.defineProperty({}, 'localStorage', { ...descriptor, configurable: true });

        hideUnusableLocalStorage(target);

        expect((target as any).localStorage).toBeUndefined();
    });

    it('keeps a working localStorage', () => {
        const localStorage = { getItem: (): null => null };
        const target = { localStorage };

        hideUnusableLocalStorage(target);

        expect(target.localStorage).toBe(localStorage);
    });

    it('does not add the property where there is no localStorage', () => {
        const target = {};

        hideUnusableLocalStorage(target);

        expect('localStorage' in target).toBe(false);
    });
});

describe('loading the agreement service', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

    afterEach(() => {
        if (original) {
            Object.defineProperty(globalThis, 'localStorage', original);
        } else {
            delete (globalThis as any).localStorage;
        }
    });

    // jest.setup.js installs a working localStorage, which hides the crash from
    // every other suite. Put the Node 25 default back so any Node version sees it.
    it('works with the unusable localStorage that Node 25 defines', () => {
        Object.defineProperty(globalThis, 'localStorage', { value: {}, configurable: true, writable: true });

        jest.isolateModules(() => {
            expect(typeof require('./agreementService').triggerAgreement).toBe('function');
        });
    });
});
