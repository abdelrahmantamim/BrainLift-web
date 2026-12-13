import { beforeEach, describe, expect, it } from 'vitest';
import { DRAFT_DEBOUNCE_MS } from '../drafts';
import type { DraftRecord, EntityRecord, OutboxEntry, UploadRecord } from '../types';
import {
  FakeBrowser,
  Link,
  USER_A,
  USER_B,
  createMemorySyncServer,
  failingStorage,
  openDevice,
  quotaExceeded,
  resetUploads,
  settle,
  type Device,
} from './harness';

const storedDrafts = (device: Device) => device.storage.read(['drafts'], (tx) => tx.getAll<DraftRecord>('drafts'));
const storedUploads = (device: Device) => device.storage.read(['uploads'], (tx) => tx.getAll<UploadRecord>('uploads'));
const pdf = (name: string, text = 'file body') => new File([text], name, { type: 'application/pdf' });

describe('drafts (spec §7)', () => {
  it('is readable the moment it is set and on disk within 150 ms', async () => {
    const device = await openDevice({ server: createMemorySyncServer() });
    expect(DRAFT_DEBOUNCE_MS).toBeLessThanOrEqual(150);

    let durable = false;
    void device.engine.drafts.set('quiz:1', { answers: [2, null] }).then(() => {
      durable = true;
    });
    expect(device.engine.drafts.get('quiz:1')).toEqual({ answers: [2, null] });
    await settle();
    expect(await storedDrafts(device)).toEqual([]);
    expect(durable).toBe(false);

    device.browser.clock.advance(150);
    await settle();
    expect(durable).toBe(true);
    expect(await storedDrafts(device)).toMatchObject([{ key: 'quiz:1', value: { answers: [2, null] } }]);
  });

  it('writes a burst of changes once, with the last value', async () => {
    const device = await openDevice({ server: createMemorySyncServer() });
    let writes = 0;
    const write = device.storage.write.bind(device.storage);
    device.storage.write = (names, fn) => {
      if (names.includes('drafts')) writes += 1;
      return write(names, fn);
    };
    for (const text of ['h', 'he', 'hel', 'hell', 'hello']) void device.engine.drafts.set('chat:new', text);
    device.browser.clock.advance(150);
    await settle();
    expect(writes).toBe(1);
    expect(await storedDrafts(device)).toMatchObject([{ key: 'chat:new', value: 'hello' }]);
  });

  it('is flushed at once when the tab is hidden or unloaded', async () => {
    const device = await openDevice({ server: createMemorySyncServer() });
    void device.engine.drafts.set('chat:new', 'half a sentence');
    device.tab.fire('hidden'); // visibilitychange → hidden, or pagehide
    await settle();
    expect(await storedDrafts(device)).toMatchObject([{ key: 'chat:new', value: 'half a sentence' }]);

    // The tab is then killed; a new one finds the text without any network.
    device.browser.crashTab(device.tab);
    const reopened = await openDevice({ server: createMemorySyncServer(), browser: device.browser });
    expect(reopened.engine.drafts.get('chat:new')).toBe('half a sentence');
  });

  it('remove deletes it from memory and from disk', async () => {
    const device = await openDevice({ server: createMemorySyncServer() });
    await Promise.all([device.engine.drafts.set('a', 1), device.engine.drafts.set('b', 2), device.engine.drafts.flush()]);
    await Promise.all([device.engine.drafts.remove('a'), device.engine.drafts.flush()]);
    expect(device.engine.drafts.get('a')).toBeUndefined();
    expect((await storedDrafts(device)).map((draft) => draft.key)).toEqual(['b']);
    await device.engine.drafts.remove('never-set'); // resolves, writes nothing
  });

  it('another tab sees the value after it is written', async () => {
    const browser = new FakeBrowser();
    const server = createMemorySyncServer();
    const first = await openDevice({ server, browser });
    const second = await openDevice({ server, browser });
    let notified = 0;
    second.engine.subscribe('drafts', () => {
      notified += 1;
    });

    await Promise.all([first.engine.drafts.set('quiz:9', { index: 3 }), first.engine.drafts.flush()]);
    await settle();
    expect(second.engine.drafts.get('quiz:9')).toEqual({ index: 3 });
    expect(notified).toBeGreaterThan(0);

    await Promise.all([first.engine.drafts.remove('quiz:9'), first.engine.drafts.flush()]);
    await settle();
    expect(second.engine.drafts.get('quiz:9')).toBeUndefined();
  });

  it('a full disk rejects the write but keeps the value on screen, and a later write saves it', async () => {
    const quota = failingStorage(quotaExceeded, ['drafts']);
    const device = await openDevice({ server: createMemorySyncServer(), wrapStorage: quota.wrap });
    quota.arm();
    const saved = device.engine.drafts.set('chat:new', 'typed text');
    const outcome = expect(saved).rejects.toMatchObject({ code: 'storage_full', message: "Couldn't save — storage is full" });
    device.browser.clock.advance(150);
    await outcome;
    expect(device.engine.drafts.get('chat:new')).toBe('typed text');

    quota.arm(false);
    await device.engine.drafts.flush();
    expect(await storedDrafts(device)).toMatchObject([{ key: 'chat:new', value: 'typed text' }]);
  });
});

describe('offline uploads (spec §8)', () => {
  beforeEach(() => resetUploads());

  it('online: the file goes through the queue and leaves it once the server has it', async () => {
    let completed = 0;
    const device = await openDevice({ server: createMemorySyncServer(), onUploaded: () => (completed += 1) });
    const seen: string[][] = [];
    device.engine.subscribe('uploads', () => seen.push(device.engine.uploadList().map((upload) => upload.status)));

    const [queued] = await device.engine.uploadQueue.enqueue([pdf('notes.pdf', 'twelve bytes')], { folderId: 'folder-1' });
    expect(queued).toMatchObject({ name: 'notes.pdf', size: 12, type: 'application/pdf', folderId: 'folder-1', status: 'waiting' });
    await device.engine.uploadQueue.idle();

    expect(device.link.uploaded).toEqual([{ user: USER_A, key: queued.id, name: 'notes.pdf', type: 'application/pdf', folderId: 'folder-1', size: 12 }]);
    expect(device.engine.uploadList()).toEqual([]);
    expect(await storedUploads(device)).toEqual([]);
    expect(await device.storage.read(['uploadData'], (tx) => tx.getAll('uploadData'))).toEqual([]);
    expect(completed).toBe(1);
    expect(seen).toContainEqual(['waiting']);
    expect(seen).toContainEqual(['uploading']);
    expect(device.engine.status()).toMatchObject({ state: 'saved', pendingUploads: 0 });
  });

  it('offline: choosing a file works, the bytes are on the device, and it is sent when the connection returns — even after a restart', async () => {
    const browser = new FakeBrowser();
    browser.online = false;
    const server = createMemorySyncServer();
    const device = await openDevice({ server, browser });

    const [queued] = await device.engine.uploadQueue.enqueue([pdf('offline.pdf', 'kept on the device')]);
    await device.engine.uploadQueue.idle();
    expect(device.engine.uploadList()).toMatchObject([{ id: queued.id, status: 'waiting', folderId: null }]);
    expect(device.engine.status()).toMatchObject({ state: 'offline', pendingUploads: 1 });
    expect(device.link.uploadAttempts).toEqual([]);
    const bytes = await device.storage.read(['uploadData'], (tx) => tx.get<ArrayBuffer>('uploadData', queued.id));
    expect(new TextDecoder().decode(new Uint8Array(bytes!))).toBe('kept on the device');

    browser.crashTab(device.tab);
    const reopened = await openDevice({ server, browser });
    expect(reopened.engine.uploadList()).toMatchObject([{ id: queued.id, name: 'offline.pdf', status: 'waiting' }]);

    browser.online = true;
    expect(await reopened.engine.syncNow()).toBe('ok');
    await reopened.engine.uploadQueue.idle();
    expect(reopened.link.uploaded).toMatchObject([{ key: queued.id, name: 'offline.pdf', size: 18 }]);
    expect(reopened.engine.uploadList()).toEqual([]);
  });

  it('a network failure leaves it waiting and marks the device offline; the retry reuses the same key', async () => {
    const device = await openDevice({ server: createMemorySyncServer() });
    device.link.uploadMode = 'down';
    const [queued] = await device.engine.uploadQueue.enqueue([pdf('a.pdf')]);
    await device.engine.uploadQueue.idle();
    expect(device.engine.uploadList()).toMatchObject([{ id: queued.id, status: 'waiting' }]);
    expect(device.engine.uploadList()[0].error).toBeUndefined();
    expect(device.engine.status()).toMatchObject({ state: 'offline', online: false, pendingUploads: 1 });

    device.link.uploadMode = 'up';
    await device.engine.syncNow();
    await device.engine.uploadQueue.idle();
    expect(device.link.uploaded.map((upload) => upload.key)).toEqual([queued.id]);
    expect(device.engine.status()).toMatchObject({ state: 'saved', pendingUploads: 0 });
  });

  it('a response lost after the server stored the file does not create a second file', async () => {
    const device = await openDevice({ server: createMemorySyncServer() });
    device.link.dropNextUploadResponse = true;
    const [queued] = await device.engine.uploadQueue.enqueue([pdf('once.pdf')]);
    await device.engine.uploadQueue.idle();
    expect(device.engine.uploadList()).toMatchObject([{ status: 'waiting' }]);

    await device.engine.syncNow();
    await device.engine.uploadQueue.idle();
    expect(device.link.uploadAttempts).toEqual([queued.id, queued.id]);
    expect(device.link.uploaded).toHaveLength(1);
    expect(device.engine.uploadList()).toEqual([]);
  });

  it('a refusal marks it failed with the reason; retry and remove are up to the student', async () => {
    const device = await openDevice({ server: createMemorySyncServer() });
    device.link.uploadMode = 'refused';
    device.link.uploadRefusal = 'This file is larger than 10 MB';
    const [big, other] = await device.engine.uploadQueue.enqueue([pdf('big.pdf'), pdf('other.pdf')]);
    await device.engine.uploadQueue.idle();

    expect(device.engine.uploadList()).toMatchObject([
      { id: big.id, status: 'failed', error: 'This file is larger than 10 MB' },
      { id: other.id, status: 'failed', error: 'This file is larger than 10 MB' },
    ]);
    // A failed file is not "still saving", and the device is not offline because of it.
    expect(device.engine.status()).toMatchObject({ state: 'saved', online: true, pendingUploads: 0 });

    device.link.uploadMode = 'up';
    await device.engine.uploadQueue.retry(big.id);
    await device.engine.uploadQueue.idle();
    expect(device.link.uploaded.map((upload) => upload.name)).toEqual(['big.pdf']);

    await device.engine.uploadQueue.remove(other.id);
    expect(device.engine.uploadList()).toEqual([]);
    expect(await storedUploads(device)).toEqual([]);
    expect(await device.storage.read(['uploadData'], (tx) => tx.getAll('uploadData'))).toEqual([]);
  });

  it('sends oldest first, one at a time', async () => {
    const device = await openDevice({ server: createMemorySyncServer() });
    device.browser.online = false;
    await device.engine.syncNow();
    await device.engine.uploadQueue.enqueue([pdf('1.pdf'), pdf('2.pdf')]);
    device.browser.clock.advance(5);
    await device.engine.uploadQueue.enqueue([pdf('3.pdf')]);

    let mostAtOnce = 0;
    device.engine.subscribe('uploads', () => {
      mostAtOnce = Math.max(mostAtOnce, device.engine.uploadList().filter((upload) => upload.status === 'uploading').length);
    });
    device.browser.online = true;
    await device.engine.syncNow();
    await device.engine.uploadQueue.idle();
    expect(device.link.uploaded.map((upload) => upload.name)).toEqual(['1.pdf', '2.pdf', '3.pdf']);
    expect(mostAtOnce).toBe(1);
  });

  it('a full disk rejects the upload with a clear message and queues nothing', async () => {
    const quota = failingStorage(quotaExceeded, ['uploads']);
    const device = await openDevice({ server: createMemorySyncServer(), wrapStorage: quota.wrap });
    quota.arm();
    await expect(device.engine.uploadQueue.enqueue([pdf('huge.pdf')])).rejects.toMatchObject({ code: 'storage_full', message: "Couldn't save — storage is full" });
    expect(device.engine.uploadList()).toEqual([]);
    expect(await storedUploads(device)).toEqual([]);
    expect(device.link.uploadAttempts).toEqual([]);
  });

  it('401 pauses; a rate limit waits and tries again by itself', async () => {
    const device = await openDevice({ server: createMemorySyncServer() });
    device.link.uploadMode = 'unauthorized';
    await device.engine.uploadQueue.enqueue([pdf('a.pdf')]);
    await device.engine.uploadQueue.idle();
    expect(device.engine.status()).toMatchObject({ state: 'paused', pendingUploads: 1 });
    expect(device.engine.uploadList()).toMatchObject([{ status: 'waiting' }]);

    device.link.uploadMode = 'busy';
    await device.engine.syncNow();
    await device.engine.uploadQueue.idle();
    expect(device.engine.status()).toMatchObject({ state: 'saving', online: true, pendingUploads: 1 });

    device.link.uploadMode = 'up';
    device.browser.clock.advance(2_000);
    await settle();
    await device.engine.uploadQueue.idle();
    expect(device.link.uploaded).toHaveLength(1);
    expect(device.engine.uploadList()).toEqual([]);
  });

  it('removing a file while it is being sent does not mark the device offline', async () => {
    const device = await openDevice({ server: createMemorySyncServer() });
    let release: (error: Error) => void = () => {};
    device.link.uploadFile = (_owner, _upload, signal) =>
      new Promise<void>((_resolve, reject) => {
        release = reject;
        signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const [queued] = await device.engine.uploadQueue.enqueue([pdf('changed-my-mind.pdf')]);
    await settle();
    expect(device.engine.uploadList()).toMatchObject([{ status: 'uploading' }]);

    await device.engine.uploadQueue.remove(queued.id);
    release(new Error('aborted'));
    await device.engine.uploadQueue.idle();
    expect(device.engine.uploadList()).toEqual([]);
    expect(device.engine.status()).toMatchObject({ state: 'saved', online: true });
  });

  it('the queue is shared by every tab of the browser', async () => {
    const browser = new FakeBrowser();
    browser.online = false;
    const server = createMemorySyncServer();
    const first = await openDevice({ server, browser });
    const second = await openDevice({ server, browser });
    const [queued] = await first.engine.uploadQueue.enqueue([pdf('shared.pdf')]);
    await settle();
    expect(second.engine.uploadList()).toMatchObject([{ id: queued.id, status: 'waiting' }]);

    await second.engine.uploadQueue.remove(queued.id);
    await settle();
    expect(first.engine.uploadList()).toEqual([]);
  });
});

describe('sign-out (spec §9)', () => {
  it('delivers what it can, then removes every cached copy that has nothing unsent', async () => {
    const server = createMemorySyncServer();
    const device = await openDevice({ server });
    await device.engine.decks.create({ name: 'Synced', cards: [{ question: 'q', answer: 'a' }] });
    await device.engine.syncNow();
    await device.engine.decks.create({ name: 'Made just before signing out' });

    await device.engine.stop();
    expect(server._state.users.get(USER_A)!.entities.deck.size).toBe(2);

    const reopened = await openDevice({ server, browser: device.browser });
    expect(await reopened.storage.read(['entities'], (tx) => tx.getAll('entities'))).toEqual([]);
    expect(await reopened.storage.read(['outbox'], (tx) => tx.getAll('outbox'))).toEqual([]);
    expect(await reopened.storage.read(['conflicts'], (tx) => tx.getAll('conflicts'))).toEqual([]);
    expect(reopened.engine.status().lastSyncedAt).toBeNull();

    // Signing in again fetches everything from the start.
    await reopened.engine.syncNow();
    expect(reopened.link.pulls[0]).toBe(0);
    expect(reopened.engine.liveDecks().data.map((deck) => deck.name).sort()).toEqual(['Made just before signing out', 'Synced']);
  });

  it('gives up after the flush timeout and keeps the unsent work for next time', async () => {
    const server = createMemorySyncServer();
    const device = await openDevice({ server });
    const synced = await device.engine.decks.create({ name: 'Synced' });
    await device.engine.syncNow();
    const unsent = await device.engine.decks.create({ name: 'Unsent', cards: [{ question: 'q', answer: 'a' }] });
    await device.engine.decks.update(synced.id, { name: 'Renamed, unsent' });

    device.link.hangNextPush = 'request';
    let stopped = false;
    const stopping = device.engine.stop({ flushTimeoutMs: 3_000 }).then(() => {
      stopped = true;
    });
    await settle();
    device.browser.clock.advance(2_900);
    await settle();
    expect(stopped).toBe(false);
    device.browser.clock.advance(100);
    await stopping;

    expect(device.engine.liveDecks().data).toEqual([]);
    await expect(device.engine.decks.create({ name: 'After sign-out' })).rejects.toMatchObject({ code: 'not_started' });
    expect(await device.engine.syncNow()).toBe('stopped');
    // The abandoned request eventually times out; whatever it would have brought back is ignored.
    device.link.timeOutHung();
    await settle();
    expect(device.engine.liveDecks().data).toEqual([]);

    const reopened = await openDevice({ server, browser: device.browser });
    const outbox = await reopened.storage.read(['outbox'], (tx) => tx.getAll<OutboxEntry>('outbox'));
    expect(outbox).toHaveLength(3);
    // Only the copies those operations need are still on the device.
    const kept = await reopened.storage.read(['entities'], (tx) => tx.getAll<EntityRecord>('entities'));
    expect(kept.map((record) => record.entity).sort()).toEqual(['card', 'deck', 'deck']);
    expect(reopened.engine.liveDecks().data.map((deck) => deck.name).sort()).toEqual(['Renamed, unsent', 'Unsent']);

    await reopened.engine.syncNow();
    const decks = [...server._state.users.get(USER_A)!.entities.deck.values()].map((deck) => deck.data.name).sort();
    expect(decks).toEqual(['Renamed, unsent', 'Unsent']);
    expect((await reopened.engine.decks.get(unsent.id))!.cardCount).toBe(1);
  });

  it('flushTimeoutMs: 0 sends nothing and still keeps everything unsent', async () => {
    const server = createMemorySyncServer();
    const device = await openDevice({ server });
    await device.engine.decks.create({ name: 'Unsent' });
    void device.engine.drafts.set('chat:new', 'not yet written');
    await device.engine.stop({ flushTimeoutMs: 0 });
    expect(device.link.pushes).toEqual([]);

    const reopened = await openDevice({ server, browser: device.browser });
    expect(reopened.engine.status().pendingChanges).toBe(1);
    expect(reopened.engine.drafts.get('chat:new')).toBe('not yet written');
  });
});

describe('two students on one browser (spec §9)', () => {
  beforeEach(() => resetUploads());

  it("A's unsent work survives sign-out and a full session of B, is invisible to B, is never sent as B, and is delivered when A returns", async () => {
    const server = createMemorySyncServer();
    const browser = new FakeBrowser();
    let signedIn: string | null = USER_A;
    const identity = () => signedIn;

    // ── A works with no connection, then signs out.
    const a = await openDevice({ server, browser, userId: USER_A, signedIn: identity });
    a.link.mode = 'down';
    a.link.uploadMode = 'down';
    const deckA = await a.engine.decks.create({ name: "A's deck", cards: [{ question: "A's question", answer: "A's answer" }] });
    const quizA = await a.engine.quizzes.create({ title: "A's quiz", questions: [{ question: 'q', options: ['x', 'y'], correctAnswer: 0 }] });
    const [cardA] = await a.engine.cards.list(deckA.id);
    await a.engine.cards.review(cardA.id, 4);
    await a.engine.quizzes.recordAttempt({ quizId: quizA.id, score: 100, totalQuestions: 1, answers: [], timeSpent: 5, startTime: '2026-01-05T09:00:00.000Z', endTime: '2026-01-05T09:00:05.000Z' });
    const [uploadA] = await a.engine.uploadQueue.enqueue([pdf('a-notes.pdf')]);
    await a.engine.uploadQueue.idle();
    void a.engine.drafts.set('chat:new', "A's half-typed message");
    const unsentOpIds = (await a.storage.read(['outbox'], (tx) => tx.getAll<OutboxEntry>('outbox'))).map((entry) => entry.op.opId);
    expect(unsentOpIds).toHaveLength(5);

    // A second tab of A's that is never closed properly.
    const zombie = await openDevice({ server, browser, userId: USER_A, signedIn: identity });

    await a.engine.stop({ flushTimeoutMs: 50 });
    signedIn = null;
    expect(a.engine.liveDecks().data).toEqual([]);

    // ── B signs in on the same browser and has a whole session.
    signedIn = USER_B;
    const b = await openDevice({ server, browser, userId: USER_B, signedIn: identity });
    expect(b.engine.liveDecks().data).toEqual([]);
    expect(b.engine.liveQuizzes().data).toEqual([]);
    expect(b.engine.uploadList()).toEqual([]);
    expect(b.engine.drafts.get('chat:new')).toBeUndefined();
    expect(b.engine.status()).toMatchObject({ pendingChanges: 0, pendingUploads: 0, needsAttention: 0 });
    expect(await b.engine.decks.get(deckA.id)).toBeNull();

    await b.engine.decks.create({ name: "B's deck" });
    await b.engine.uploadQueue.enqueue([pdf('b-notes.pdf')]);
    void b.engine.drafts.set('chat:new', "B's message");
    expect(await b.engine.syncNow()).toBe('ok');
    await b.engine.uploadQueue.idle();

    // A's forgotten tab wakes up while B is signed in: it may not send a thing.
    zombie.link.mode = 'up';
    zombie.link.uploadMode = 'up';
    expect(await zombie.engine.syncNow()).toBe('paused');
    zombie.engine.uploadQueue.kick();
    await zombie.engine.uploadQueue.idle();
    expect(zombie.link.sentAs).toEqual([]);
    expect(zombie.link.uploadAttempts).toEqual([]);
    expect(zombie.engine.status().state).toBe('paused');

    expect(await b.engine.syncNow()).toBe('ok');
    await b.engine.stop();
    signedIn = null;

    // Everything that left the browser during B's session was B's own.
    expect(new Set(b.link.sentAs)).toEqual(new Set([USER_B]));
    const sentByB = b.link.pushes.flatMap((push) => push.ops.map((op) => op.opId));
    expect(sentByB.filter((opId) => unsentOpIds.includes(opId))).toEqual([]);
    expect(b.link.uploaded.map((upload) => [upload.user, upload.name])).toEqual([[USER_B, 'b-notes.pdf']]);
    expect(server._state.users.get(USER_A)).toBeUndefined();
    const serverB = server._state.users.get(USER_B)!;
    expect([...serverB.entities.deck.values()].map((deck) => deck.data.name)).toEqual(["B's deck"]);
    expect(serverB.entities.quiz.size).toBe(0);

    // Each student has their own database.
    const databases = (await browser.idb.databases()).map((database) => database.name).sort();
    expect(databases).toEqual([`brainlift-u-${USER_A}`, `brainlift-u-${USER_B}`]);

    // ── A signs in again: everything is still there and goes out as A.
    signedIn = USER_A;
    const back = await openDevice({ server, browser, userId: USER_A, signedIn: identity });
    expect(back.engine.liveDecks().data).toMatchObject([{ id: deckA.id, name: "A's deck", cardCount: 1, pending: true }]);
    expect(back.engine.liveQuizzes().data).toMatchObject([{ id: quizA.id, title: "A's quiz", stats: { attempts: 1, bestScore: 100 }, pending: true }]);
    expect(back.engine.uploadList()).toMatchObject([{ id: uploadA.id, name: 'a-notes.pdf', status: 'waiting' }]);
    expect(back.engine.drafts.get('chat:new')).toBe("A's half-typed message");
    expect(back.engine.status().pendingChanges).toBe(5);

    expect(await back.engine.syncNow()).toBe('ok');
    await back.engine.uploadQueue.idle();
    expect(new Set(back.link.sentAs)).toEqual(new Set([USER_A]));
    expect(back.link.pushes.flatMap((push) => push.ops.map((op) => op.opId))).toEqual(unsentOpIds);
    expect(back.link.uploaded.map((upload) => [upload.user, upload.key])).toEqual([[USER_A, uploadA.id]]);

    const serverA = server._state.users.get(USER_A)!;
    expect([...serverA.entities.deck.values()].map((deck) => deck.data.name)).toEqual(["A's deck"]);
    expect(serverA.entities.card.size).toBe(1);
    expect(serverA.entities.quiz.size).toBe(1);
    expect(serverA.reviewLog).toHaveLength(1);
    expect(server._state.effects.attempts).toHaveLength(1);
    expect(back.engine.status()).toMatchObject({ state: 'saved', pendingChanges: 0, pendingUploads: 0 });
    // And B's things never reached A.
    expect(serverB.entities.deck.size).toBe(1);
    expect(back.engine.liveDecks().data.map((deck) => deck.name)).toEqual(["A's deck"]);
    expect(Link.storedUploads.size).toBe(2);
  });
});
