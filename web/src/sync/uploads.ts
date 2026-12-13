/**
 * Offline file uploads (spec §8): the bytes are stored on the device first,
 * then sent oldest first, one at a time, each with its queue id as the
 * idempotency key so a retry after a dropped connection cannot create a
 * second file.
 */
import type { QueuedUpload } from './contract';
import { toStorageError } from './storage';
import { SyncError, TransportError, type SyncPlatform, type SyncStorage, type SyncTransport, type UploadRecord } from './types';

export interface UploadQueueDeps {
  userId: string;
  storage: SyncStorage;
  transport: SyncTransport;
  platform: SyncPlatform;
  /** False while the device is believed offline or sync is paused. */
  canSend(): boolean;
  onChange(): void;
  /** A file reached the server. */
  onUploaded(): void;
  /** `network`: the connection failed. `auth`: the session was refused. `busy`: try again later. */
  onStalled(kind: 'network' | 'auth' | 'busy'): void;
  /** Tell other tabs the queue changed. */
  announce(): void;
}

function readBytes(file: Blob): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') return file.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'));
    reader.readAsArrayBuffer(file);
  });
}

const byAge = (a: UploadRecord, b: UploadRecord): number => a.queuedAt - b.queuedAt || a.id.localeCompare(b.id);

export class UploadQueue {
  private items: UploadRecord[] = [];
  private snapshot: QueuedUpload[] = [];
  private running = false;
  private rerun = false;
  private active: Promise<void> | null = null;
  private stopped = false;
  private current: { id: string; abort: AbortController } | null = null;
  /** Entries the student removed while they were being sent. */
  private readonly cancelled = new Set<string>();
  private lastQueuedAt = 0;
  /** Consecutive "try again later" answers; spaces out the retries. */
  private busyCount = 0;
  private holdUntil = 0;
  private holdTimer: unknown = null;

  constructor(private readonly deps: UploadQueueDeps) {}

  async load(): Promise<void> {
    const records = await this.deps.storage.read(['uploads'], (tx) => tx.getAll<UploadRecord>('uploads'));
    this.adopt(records);
  }

  /** Stable between changes, oldest first. */
  list(): QueuedUpload[] {
    return this.snapshot;
  }

  /** Files that will still be sent (failed ones wait for the student). */
  pendingCount(): number {
    return this.items.reduce((count, item) => (item.status === 'failed' ? count : count + 1), 0);
  }

  async enqueue(files: File[], options?: { folderId?: string | null }): Promise<QueuedUpload[]> {
    if (this.stopped) throw new SyncError('not_started', 'Sign in to upload files');
    const folderId = options?.folderId ?? null;
    let payloads: ArrayBuffer[];
    try {
      payloads = await Promise.all(files.map(readBytes));
    } catch {
      throw new SyncError('invalid', "Couldn't read the selected file");
    }
    const records: UploadRecord[] = files.map((file) => {
      // Strictly increasing so "oldest first" is the order they were chosen in.
      this.lastQueuedAt = Math.max(this.deps.platform.now(), this.lastQueuedAt + 1);
      return {
        id: this.deps.platform.uuid(),
        name: file.name,
        size: file.size,
        type: file.type || 'application/octet-stream',
        folderId,
        status: 'waiting',
        queuedAt: this.lastQueuedAt,
      };
    });
    try {
      await this.deps.storage.write(['uploads', 'uploadData'], async (tx) => {
        records.forEach((record, index) => {
          tx.put('uploads', record);
          tx.put('uploadData', payloads[index], record.id);
        });
      });
    } catch (error) {
      throw toStorageError(error);
    }
    this.adopt([...this.items, ...records]);
    this.deps.announce();
    this.kick();
    return records.map(toQueued);
  }

  async retry(id: string): Promise<void> {
    const changed = await this.update(id, (record) => (record.status === 'failed' ? { ...record, status: 'waiting', error: undefined } : null));
    if (changed) this.kick();
  }

  async remove(id: string): Promise<void> {
    if (this.current?.id === id) {
      this.cancelled.add(id);
      this.current.abort.abort();
    }
    try {
      await this.deps.storage.write(['uploads', 'uploadData'], async (tx) => {
        tx.delete('uploads', id);
        tx.delete('uploadData', id);
      });
    } catch (error) {
      throw toStorageError(error);
    }
    this.adopt(this.items.filter((item) => item.id !== id));
    this.deps.announce();
  }

  /** Another tab changed the queue. */
  async reload(): Promise<void> {
    if (this.stopped) return;
    await this.load();
  }

  /** Starts sending if there is something to send and nothing is being sent. Never throws. */
  kick(): void {
    if (this.stopped) return;
    if (this.running) {
      this.rerun = true;
      return;
    }
    if (!this.deps.canSend() || !this.items.some((item) => item.status !== 'failed')) return;
    if (this.deps.platform.now() < this.holdUntil) return;
    this.running = true;
    this.active = this.run()
      .catch(() => {
        /* a storage failure here leaves the queue as it was; the next kick retries */
      })
      .finally(() => {
        this.running = false;
        this.active = null;
        if (this.rerun) {
          this.rerun = false;
          this.kick();
        }
      });
  }

  /** Resolves when the sender is idle. */
  async idle(): Promise<void> {
    while (this.active) await this.active;
  }

  /** The server asked us to slow down: wait 2 s, 4 s, … up to a minute before the next file. */
  private holdOff(): void {
    this.busyCount += 1;
    const delay = Math.min(60_000, 1_000 * 2 ** this.busyCount);
    this.holdUntil = this.deps.platform.now() + delay;
    if (this.holdTimer !== null) this.deps.platform.clearTimeout(this.holdTimer);
    this.holdTimer = this.deps.platform.setTimeout(() => {
      this.holdTimer = null;
      this.holdUntil = 0;
      this.kick();
    }, delay);
  }

  stop(): void {
    this.stopped = true;
    if (this.holdTimer !== null) this.deps.platform.clearTimeout(this.holdTimer);
    this.holdTimer = null;
    // Left as 'uploading' on disk; the next start sends it again under the same idempotency key.
    this.current?.abort.abort();
    this.items = [];
    this.snapshot = [];
  }

  private async run(): Promise<void> {
    const send = async () => {
      await this.load();
      // Holding the lock means no tab is sending: anything still marked so was interrupted.
      for (const item of this.items) {
        if (item.status === 'uploading') await this.update(item.id, (record) => ({ ...record, status: 'waiting' }));
      }
      for (;;) {
        if (this.stopped || !this.deps.canSend()) return;
        const next = this.items.filter((item) => item.status === 'waiting').sort(byAge)[0];
        if (!next) return;
        if (!(await this.update(next.id, (record) => ({ ...record, status: 'uploading' })))) continue;
        const bytes = await this.deps.storage.read(['uploadData'], (tx) => tx.get<ArrayBuffer>('uploadData', next.id));
        if (!bytes) {
          await this.remove(next.id);
          continue;
        }
        const abort = new AbortController();
        this.current = { id: next.id, abort };
        try {
          await this.deps.transport.uploadFile(
            this.deps.userId,
            { id: next.id, name: next.name, type: next.type, folderId: next.folderId, blob: new Blob([bytes], { type: next.type }) },
            abort.signal,
          );
        } catch (error) {
          this.current = null;
          if (this.stopped) return;
          // Removed by the student mid-send: the failure is the abort, not the connection.
          if (this.cancelled.delete(next.id)) continue;
          if (error instanceof TransportError && error.kind === 'refused') {
            await this.update(next.id, (record) => ({ ...record, status: 'failed', error: error.message || 'The server refused this file' }));
            continue;
          }
          const stillQueued = await this.update(next.id, (record) => ({ ...record, status: 'waiting' }));
          if (!stillQueued) continue;
          const kind = error instanceof TransportError && error.kind !== 'refused' ? error.kind : 'network';
          if (kind === 'busy') this.holdOff();
          this.deps.onStalled(kind);
          return;
        }
        this.current = null;
        if (this.stopped) return;
        this.busyCount = 0;
        await this.remove(next.id);
        this.deps.onUploaded();
      }
    };
    const lock = this.deps.platform.lock;
    // Without Web Locks two tabs could send the same file; the idempotency key makes that harmless.
    if (lock) await lock.call(this.deps.platform, `brainlift-upload-${this.deps.userId}`, send);
    else await send();
  }

  /** Read-modify-write of one queue entry. False when the entry is gone or `change` declined. */
  private async update(id: string, change: (record: UploadRecord) => UploadRecord | null): Promise<boolean> {
    const updated = await this.deps.storage.write(['uploads'], async (tx) => {
      const stored = await tx.get<UploadRecord>('uploads', id);
      if (!stored) return 'gone' as const;
      const next = change(stored);
      if (!next) return null;
      tx.put('uploads', next);
      return next;
    });
    if (updated === 'gone') {
      // Removed in another tab; forget it here too.
      this.adopt(this.items.filter((item) => item.id !== id));
      return false;
    }
    if (!updated) return false;
    if (this.stopped) return true;
    this.adopt(this.items.some((item) => item.id === id) ? this.items.map((item) => (item.id === id ? updated : item)) : [...this.items, updated]);
    this.deps.announce();
    return true;
  }

  private adopt(records: UploadRecord[]): void {
    if (this.stopped) return;
    this.items = [...records].sort(byAge);
    this.snapshot = this.items.map(toQueued);
    this.deps.onChange();
  }
}

function toQueued(record: UploadRecord): QueuedUpload {
  const queued: QueuedUpload = {
    id: record.id,
    name: record.name,
    size: record.size,
    type: record.type,
    folderId: record.folderId,
    status: record.status,
    queuedAt: record.queuedAt,
  };
  if (record.status === 'failed' && record.error) queued.error = record.error;
  return queued;
}
