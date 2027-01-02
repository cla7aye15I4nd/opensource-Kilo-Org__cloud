import { describe, expect, it } from 'vitest';

import {
  RESPONSE_INTERCEPT_STATE_KEY,
  createStorageSessionResponseInterceptPersistence,
} from './browser-download-intercept-state';

describe('storage session response intercept persistence', () => {
  it('propagates a session storage write failure', async () => {
    const persistence = createStorageSessionResponseInterceptPersistence({
      getItem: () => null,
      setItem: () => Promise.reject(new Error('storage write failed')),
    });

    await expect(
      persistence.write({
        armed: [{ tabId: 1 }],
        late: { session: [{ filename: 'a.txt', url: 'https://example.com' }] },
      })
    ).rejects.toThrow('storage write failed');
  });

  it('writes the record under the response intercept state key and reads it back', async () => {
    const store = new Map<typeof RESPONSE_INTERCEPT_STATE_KEY, unknown>();
    const persistence = createStorageSessionResponseInterceptPersistence({
      getItem: key => store.get(key),
      setItem: (key, value) => {
        store.set(key, value);
      },
    });

    const state = {
      armed: [{ ownerSession: 'session-1', tabId: 1 }],
      late: { session: [{ filename: 'a.txt', url: 'https://example.com' }] },
    };

    await persistence.write(state);

    expect(store.get(RESPONSE_INTERCEPT_STATE_KEY)).toStrictEqual(state);
    await expect(persistence.read()).resolves.toStrictEqual(state);
  });
});
