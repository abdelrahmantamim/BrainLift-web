/**
 * Test doubles for the engine's three seams: a fake browser (its own
 * IndexedDB, clock, locks, BroadcastChannel and events, shared by its tabs)
 * and a network link to the server's real in-memory sync server that can be
 * cut, made to lose requests or responses, or frozen mid-flight.
 */
import { IDBFactory } from 'fake-indexeddb';
import { createMemorySyncServer, type MemorySyncServer } from '../../../../server/sync/memoryServer.js';
import { Engine, type EngineOptions } from '../engine';
import { openIdbStorage, userDatabaseName } from '../storage';
import {
  TransportError,
  type Change,
  type HistoryQuery,
  type PullResponse,
  type PushRequest,
  type PushResponse,
  type StoreName,
  type SyncChannel,
  type SyncPlatform,
  type SyncStorage,
  type SyncTransport,
  type UploadPayload,
  type WireHistoryEntry,
} from '../types';

export { createMemorySyncServer };
export type { MemorySyncServer };

export const USER_A = '11111111-1111-4111-8111-111111111111';
export const USER_B = '22222222-2222-4222-8222-222222222222';

type BrowserEvent = 'online' | 'offline' | 'visible' | 'hidden';

interface Timer {
  id: number;
  at: number;
  fn: () => void;
}

/** A clock that only moves when the test says so. */
export class FakeClock {
  now = Date.UTC(2026, 0, 5, 9, 0, 0);
  private timers: Timer[] = [];
  private nextId = 1;

  setTimeout(fn: () => void, ms: number): number {
    const id = this.nextId++;
    this.timers.push({ id, at: this.now + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(id: unknown): void {
    this.timers = this.timers.filter((timer) => timer.id !== id);
  }

  /** Delays of the timers waiting to fire, soonest first. */
  pending(): number[] {
    return this.timers.map((timer) => timer.at - this.now).sort((a, b) => a - b);
  }

  /** Moves time forward, firing every timer that comes due (in order). */
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.now = Math.max(this.now, due.at);
      due.fn();
    }
    this.now = target;
  }
}

let browserCount = 0;

/** One browser profile: every tab opened from it shares storage, locks and channels. */
export class FakeBrowser {
  readonly idb = new IDBFactory();
  readonly clock = new FakeClock();
  readonly index = ++browserCount;
  online = true;
  /** False simulates a browser without Web Locks (the engine falls back to a lease). */
  webLocks = true;
  randomValue = 0.5;
  private readonly lockTails = new Map<string, Promise<unknown>>();
  private readonly channels = new Map<string, Set<{ tab: FakeTab; listener: (message: unknown) => void }>>();
  private readonly tabs = new Set<FakeTab>();
  private uuidCount = 0;

  tab(): FakeTab {
    const tab = new FakeTab(this);
    this.tabs.add(tab);
    return tab;
  }

  uuid(): string {
    this.uuidCount += 1;
    return `${this.index.toString(16).padStart(8, '0')}-0000-4000-8000-${this.uuidCount.toString(16).padStart(12, '0')}`;
  }

  setOnline(online: boolean): void {
    this.online = online;
    for (const tab of this.tabs) tab.fire(online ? 'online' : 'offline');
  }

  lock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const tail = this.lockTails.get(name) ?? Promise.resolve();
    const run = tail.then(fn, fn);
    this.lockTails.set(
      name,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  /**
   * The tab is gone without any goodbye (crash, kill): the browser releases
   * its locks and nothing reaches it any more. Whatever it had in flight
   * never completes.
   */
  crashTab(tab: FakeTab): void {
    this.tabs.delete(tab);
    this.lockTails.clear();
    for (const members of this.channels.values()) {
      for (const member of members) if (member.tab === tab) members.delete(member);
    }
  }

  openChannel(tab: FakeTab, name: string): SyncChannel {
    const members = this.channels.get(name) ?? new Set();
    this.channels.set(name, members);
    const member = { tab, listener: (() => {}) as (message: unknown) => void };
    members.add(member);
    return {
      post: (message) => {
        const copy = JSON.parse(JSON.stringify(message));
        for (const other of members) {
          if (other !== member) void Promise.resolve().then(() => other.listener(copy));
        }
      },
      onMessage: (listener) => {
        member.listener = listener;
      },
      close: () => {
        members.delete(member);
      },
    };
  }
}

export class FakeTab implements SyncPlatform {
  private readonly handlers: Record<BrowserEvent, Set<() => void>> = { online: new Set(), offline: new Set(), visible: new Set(), hidden: new Set() };
  lock?: <T>(name: string, fn: () => Promise<T>) => Promise<T>;

  constructor(readonly browser: FakeBrowser) {
    if (browser.webLocks) this.lock = (name, fn) => browser.lock(name, fn);
  }

  /** Stops every event from reaching this tab's listeners. */
  detachAll(): void {
    for (const handlers of Object.values(this.handlers)) handlers.clear();
  }

  now = (): number => this.browser.clock.now;
  uuid = (): string => this.browser.uuid();
  random = (): number => this.browser.randomValue;
  setTimeout = (fn: () => void, ms: number): unknown => this.browser.clock.setTimeout(fn, ms);
  clearTimeout = (handle: unknown): void => this.browser.clock.clearTimeout(handle);
  isOnline = (): boolean => this.browser.online;
  onOnline = (listener: () => void) => this.on('online', listener);
  onOffline = (listener: () => void) => this.on('offline', listener);
  onVisible = (listener: () => void) => this.on('visible', listener);
  onHidden = (listener: () => void) => this.on('hidden', listener);
  openChannel = (name: string): SyncChannel => this.browser.openChannel(this, name);

  fire(event: BrowserEvent): void {
    for (const handler of [...this.handlers[event]]) handler();
  }

  private on(event: BrowserEvent, listener: () => void): () => void {
    this.handlers[event].add(listener);
    return () => this.handlers[event].delete(listener);
  }
}

const wire = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

export type LinkMode = 'up' | 'down' | 'unauthorized' | 'busy' | 'refused' | 'server-error';
export type Fault = 'request' | 'response';

/** The network between one tab and the server. */
export class Link implements SyncTransport {
  mode: LinkMode = 'up';
  /** Lose the next push before (`request`) or after (`response`) the server handled it. One shot. */
  dropNextPush: Fault | null = null;
  dropNextPull = false;
  /** Freeze the next push forever, before or after the server handled it — what a tab crash looks like. */
  hangNextPush: Fault | null = null;
  uploadMode: LinkMode = 'up';
  uploadRefusal = 'This file type is not supported';
  /** Lose the next upload after the server stored the file. One shot. */
  dropNextUploadResponse = false;
  /** Every upload request that reached the server, by idempotency key. */
  readonly uploadAttempts: string[] = [];
  /** Every push or pull the engine tried, whether or not it got through. */
  attempts = 0;
  /** Every status the server answered for each op, including answers that were then lost on the way back. */
  readonly answered = new Map<string, string[]>();
  readonly pushes: PushRequest[] = [];
  readonly pulls: number[] = [];
  /** Every user id a request was actually made as. */
  readonly sentAs: string[] = [];
  readonly uploaded: Array<{ user: string; key: string; name: string; type: string; folderId: string | null; size: number }> = [];
  /** Server-side idempotency: upload keys already stored. */
  static readonly storedUploads = new Set<string>();

  constructor(
    private readonly server: MemorySyncServer,
    /** Who is signed in on the browser right now. */
    private readonly signedIn: () => string | null,
  ) {}

  private identify(owner: string): string {
    const user = this.signedIn();
    // The same refusal the HTTP transport makes.
    if (!user || user !== owner) throw new TransportError('auth', 'Not signed in as the owner of this data');
    return user;
  }

  private gate(mode: LinkMode): void {
    if (mode === 'down') throw new TransportError('network', 'Network error');
    if (mode === 'server-error') throw new TransportError('network', 'Service unavailable', 503);
    if (mode === 'unauthorized') throw new TransportError('auth', 'Unauthorized', 401);
    if (mode === 'busy') throw new TransportError('busy', 'Too many requests', 429);
    if (mode === 'refused') throw new TransportError('refused', 'Bad request', 400);
  }

  private hung: Array<(error: Error) => void> = [];

  private hang(): Promise<PushResponse> {
    return new Promise<PushResponse>((_resolve, reject) => this.hung.push(reject));
  }

  /** The request timeout finally fires for every frozen push. */
  timeOutHung(): void {
    const waiting = this.hung;
    this.hung = [];
    waiting.forEach((reject) => reject(new TransportError('network', 'Request timed out')));
  }

  async push(owner: string, request: PushRequest): Promise<PushResponse> {
    this.attempts += 1;
    const user = this.identify(owner);
    this.gate(this.mode);
    const fault = this.dropNextPush;
    const hang = this.hangNextPush;
    this.dropNextPush = null;
    this.hangNextPush = null;
    if (hang === 'request') return this.hang();
    if (fault === 'request') throw new TransportError('network', 'Request lost');
    this.pushes.push(wire(request));
    this.sentAs.push(user);
    const response = wire(await this.server.push(user, wire(request)));
    for (const result of response.results) {
      const statuses = this.answered.get(result.opId) ?? [];
      statuses.push(result.status);
      this.answered.set(result.opId, statuses);
    }
    if (hang === 'response') return this.hang();
    if (fault === 'response') throw new TransportError('network', 'Response lost');
    return response;
  }

  async pull(owner: string, cursor: number, limit: number): Promise<PullResponse> {
    this.attempts += 1;
    const user = this.identify(owner);
    this.gate(this.mode);
    if (this.dropNextPull) {
      this.dropNextPull = false;
      throw new TransportError('network', 'Request lost');
    }
    this.pulls.push(cursor);
    this.sentAs.push(user);
    return wire(await this.server.pull(user, { cursor, limit }));
  }

  async history(owner: string, query: HistoryQuery): Promise<{ entries: WireHistoryEntry[] }> {
    const user = this.identify(owner);
    this.gate(this.mode);
    return wire(await this.server.history(user, query));
  }

  async restore(owner: string, historyId: string): Promise<{ records: Change[] }> {
    const user = this.identify(owner);
    this.gate(this.mode);
    return wire(await this.server.restore(user, historyId));
  }

  uploadFile = async (owner: string, upload: UploadPayload, _signal?: AbortSignal): Promise<void> => {
    const user = this.identify(owner);
    if (this.uploadMode === 'refused') throw new TransportError('refused', this.uploadRefusal, 413);
    this.gate(this.uploadMode);
    this.sentAs.push(user);
    this.uploadAttempts.push(upload.id);
    // An idempotent server: a repeated key stores nothing new.
    if (!Link.storedUploads.has(upload.id)) {
      Link.storedUploads.add(upload.id);
      this.uploaded.push({ user, key: upload.id, name: upload.name, type: upload.type, folderId: upload.folderId, size: upload.blob.size });
    }
    if (this.dropNextUploadResponse) {
      this.dropNextUploadResponse = false;
      throw new TransportError('network', 'Response lost');
    }
  };
}

export interface Device {
  engine: Engine;
  link: Link;
  tab: FakeTab;
  browser: FakeBrowser;
  storage: SyncStorage;
}

export interface DeviceOptions {
  browser?: FakeBrowser;
  userId?: string;
  server: MemorySyncServer;
  signedIn?: () => string | null;
  autoSync?: boolean;
  label?: string;
  wrapStorage?: (storage: SyncStorage) => SyncStorage;
  onUploaded?: () => void;
  link?: Link;
}

/** Opens an engine the way a tab would: same browser → same database, locks and channel. */
export async function openDevice(options: DeviceOptions): Promise<Device> {
  const browser = options.browser ?? new FakeBrowser();
  const userId = options.userId ?? USER_A;
  const tab = browser.tab();
  const link = options.link ?? new Link(options.server, options.signedIn ?? (() => userId));
  const opened = await openIdbStorage(userDatabaseName(userId), browser.idb);
  const storage = options.wrapStorage ? options.wrapStorage(opened) : opened;
  const engineOptions: EngineOptions = {
    userId,
    storage,
    transport: link,
    platform: tab,
    deviceId: `device-${browser.index}`,
    deviceLabel: options.label ?? `Browser ${browser.index}`,
    autoSync: options.autoSync ?? false,
    onUploaded: options.onUploaded,
  };
  const engine = await Engine.open(engineOptions);
  return { engine, link, tab, browser, storage };
}

/** Lets IndexedDB transactions, channel messages and promise chains run to completion. */
export async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

/** Push + pull on each device until none has anything left to send. */
export async function syncAll(devices: Device[], rounds = 6): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    for (const device of devices) await device.engine.syncNow();
  }
}

export function resetUploads(): void {
  Link.storedUploads.clear();
}

/**
 * Storage whose writes to the given stores fail once armed — the way
 * IndexedDB fails when the disk is full: the transaction aborts and nothing
 * in it is kept.
 */
export function failingStorage(error: () => unknown, stores: StoreName[]) {
  let armed = false;
  return {
    arm: (on = true) => {
      armed = on;
    },
    wrap: (inner: SyncStorage): SyncStorage => ({
      read: (names, fn) => inner.read(names, fn),
      write: (names, fn) => {
        if (!armed || !names.some((name) => stores.includes(name))) return inner.write(names, fn);
        return inner.write(names, async (tx) => {
          await fn(tx);
          throw error();
        });
      },
      close: () => inner.close(),
    }),
  };
}

export const quotaExceeded = (): Error => Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' });
