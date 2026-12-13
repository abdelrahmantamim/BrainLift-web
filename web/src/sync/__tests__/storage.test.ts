import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBTransaction } from 'fake-indexeddb';
import { openIdbStorage } from '../storage';
import { SyncError } from '../types';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('IndexedDB storage', () => {
  it('commits a write as soon as it is queued, so one started while the page unloads is not dropped', async () => {
    const commit = vi.spyOn(IDBTransaction.prototype, 'commit');
    const storage = await openIdbStorage('commit-test', new IDBFactory());

    await storage.write(['drafts'], async (tx) => {
      tx.put('drafts', { key: 'a', value: 1, updatedAt: 1 });
    });
    expect(commit).toHaveBeenCalledTimes(1);

    // A write that reads first is committed once, after its last change is queued.
    await storage.write(['drafts'], async (tx) => {
      const stored = await tx.get<{ value: number }>('drafts', 'a');
      tx.put('drafts', { key: 'a', value: (stored?.value ?? 0) + 1, updatedAt: 2 });
    });
    expect(commit).toHaveBeenCalledTimes(2);

    expect(await storage.read(['drafts'], (tx) => tx.get('drafts', 'a'))).toEqual({ key: 'a', value: 2, updatedAt: 2 });
    expect(commit).toHaveBeenCalledTimes(2);
    storage.close();
  });

  it('stores nothing of a write whose rule fails', async () => {
    const storage = await openIdbStorage('abort-test', new IDBFactory());
    await expect(
      storage.write(['drafts'], async (tx) => {
        tx.put('drafts', { key: 'a', value: 1, updatedAt: 1 });
        throw new SyncError('not_found', 'gone');
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(await storage.read(['drafts'], (tx) => tx.getAll('drafts'))).toEqual([]);
    storage.close();
  });
});
