/**
 * Continuously persisted UI state (spec §7). Reads are synchronous from an
 * in-memory copy that is loaded once when the user's database opens, so a
 * value that was just set is never stale; writes are batched for at most
 * `DRAFT_DEBOUNCE_MS` and flushed immediately when the tab is hidden or
 * unloaded.
 */
import { toStorageError } from './storage';
import type { DraftRecord, SyncPlatform, SyncStorage } from './types';

export const DRAFT_DEBOUNCE_MS = 120;

interface Waiter {
  resolve: () => void;
  reject: (error: unknown) => void;
}

export class DraftStore {
  private readonly cache = new Map<string, DraftRecord>();
  /** Keys changed in memory and not yet written. */
  private readonly dirty = new Set<string>();
  private waiters: Waiter[] = [];
  private timer: unknown = null;
  private writing: Promise<void> = Promise.resolve();
  private closed = false;
  private generation = 0;

  constructor(
    private readonly storage: SyncStorage,
    private readonly platform: SyncPlatform,
    private readonly onChange: () => void,
    private readonly announce: (keys: string[]) => void,
  ) {}

  /** Bumped on every change; lets callers memoize derived lists. */
  get version(): number {
    return this.generation;
  }

  async load(): Promise<void> {
    const records = await this.storage.read(['drafts'], (tx) => tx.getAll<DraftRecord>('drafts'));
    for (const record of records) {
      // Something set while loading is newer than what was stored.
      if (!this.dirty.has(record.key)) this.cache.set(record.key, record);
    }
    this.changed();
  }

  peek(key: string): DraftRecord | undefined {
    return this.cache.get(key);
  }

  get<T>(key: string): T | undefined {
    return this.cache.get(key)?.value as T | undefined;
  }

  entries(prefix: string): DraftRecord[] {
    const found: DraftRecord[] = [];
    for (const record of this.cache.values()) if (record.key.startsWith(prefix)) found.push(record);
    return found;
  }

  /** Visible to readers immediately; the promise settles when the value is durable. */
  set(key: string, value: unknown): Promise<void> {
    this.cache.set(key, { key, value, updatedAt: this.platform.now() });
    return this.touch(key);
  }

  remove(key: string): Promise<void> {
    if (!this.cache.has(key) && !this.dirty.has(key)) return Promise.resolve();
    this.cache.delete(key);
    return this.touch(key);
  }

  /** Writes everything that is waiting, now. */
  flush(): Promise<void> {
    if (this.timer !== null) {
      this.platform.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.dirty.size === 0) return this.writing;
    const keys = [...this.dirty];
    const waiters = this.waiters;
    this.dirty.clear();
    this.waiters = [];
    // Snapshot now: a later change to the same key belongs to the next write.
    const snapshot = keys.map((key) => [key, this.cache.get(key)] as const);
    const write = this.writing.then(async () => {
      try {
        await this.storage.write(['drafts'], async (tx) => {
          for (const [key, record] of snapshot) {
            if (record) tx.put('drafts', record);
            else tx.delete('drafts', key);
          }
        });
      } catch (error) {
        // Still wanted on disk: the next change or flush tries again.
        if (!this.closed) for (const key of keys) this.dirty.add(key);
        const failure = toStorageError(error);
        waiters.forEach((waiter) => waiter.reject(failure));
        return;
      }
      waiters.forEach((waiter) => waiter.resolve());
      this.announce(keys);
    });
    this.writing = write;
    return write;
  }

  /** Another tab wrote these keys. */
  async reload(keys: string[]): Promise<void> {
    const wanted = keys.filter((key) => !this.dirty.has(key));
    if (wanted.length === 0 || this.closed) return;
    const records = await this.storage.read(['drafts'], (tx) => Promise.all(wanted.map((key) => tx.get<DraftRecord>('drafts', key))));
    wanted.forEach((key, index) => {
      if (this.dirty.has(key)) return;
      const record = records[index];
      if (record) this.cache.set(key, record);
      else this.cache.delete(key);
    });
    this.changed();
  }

  async close(): Promise<void> {
    try {
      await this.flush();
    } finally {
      this.closed = true;
      this.cache.clear();
      this.dirty.clear();
    }
  }

  private touch(key: string): Promise<void> {
    this.dirty.add(key);
    const durable = new Promise<void>((resolve, reject) => this.waiters.push({ resolve, reject }));
    if (this.timer === null) {
      this.timer = this.platform.setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, DRAFT_DEBOUNCE_MS);
    }
    this.changed();
    return durable;
  }

  private changed(): void {
    this.generation += 1;
    this.onChange();
  }
}
