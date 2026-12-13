/**
 * Randomized multi-device simulator for the browser engine.
 *
 * One student, two or three devices (each its own fake IndexedDB), the
 * server's real in-memory sync server in the middle. A generated history
 * interleaves edits of every entity type, reviews, sessions, attempts,
 * conflict resolutions, offline periods, requests lost before and after the
 * server handled them, and tab crashes (the engine is abandoned without
 * `stop()`, possibly in the middle of a push, and a new one is opened on the
 * same database). After the history every device comes back online and
 * drains, and the invariants of docs/OFFLINE_SYNC.md §1 are checked.
 */
import fc from 'fast-check';
import type { Card, Quiz, SyncConflict } from '../contract';
import { SyncError, type AttentionEntry, type EntityRecord, type Op, type OutboxEntry, type WireConflict } from '../types';
import { FakeBrowser, USER_A, createMemorySyncServer, openDevice, settle, type Device, type MemorySyncServer } from './harness';

export type Action =
  | { t: 'deck.create'; d: number; cards: number }
  | { t: 'deck.update'; d: number; pick: number; field: number }
  | { t: 'deck.remove'; d: number; pick: number }
  | { t: 'card.create'; d: number; pick: number; where: number }
  | { t: 'card.update'; d: number; pick: number; field: number }
  | { t: 'card.remove'; d: number; pick: number }
  | { t: 'card.restore'; d: number; pick: number }
  | { t: 'card.order'; d: number; pick: number; seed: number }
  | { t: 'card.review'; d: number; pick: number; quality: number }
  | { t: 'session'; d: number; pick: number }
  | { t: 'quiz.create'; d: number; questions: number }
  | { t: 'quiz.update'; d: number; pick: number; how: number }
  | { t: 'quiz.remove'; d: number; pick: number }
  | { t: 'quiz.attempt'; d: number; pick: number; score: number }
  | { t: 'resolve'; d: number; pick: number; choice: number }
  | { t: 'sync'; d: number }
  | { t: 'offline'; d: number }
  | { t: 'online'; d: number }
  | { t: 'lose'; d: number; fault: number }
  | { t: 'crash'; d: number; when: number }
  | { t: 'clock'; d: number; ms: number };

const d = fc.nat({ max: 5 });
const pick = fc.nat({ max: 40 });

export const actionArbitrary: fc.Arbitrary<Action> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ t: fc.constant('deck.create' as const), d, cards: fc.nat({ max: 3 }) }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('deck.update' as const), d, pick, field: fc.nat({ max: 2 }) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('deck.remove' as const), d, pick }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('card.create' as const), d, pick, where: fc.nat({ max: 2 }) }) },
  { weight: 7, arbitrary: fc.record({ t: fc.constant('card.update' as const), d, pick, field: fc.nat({ max: 2 }) }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('card.remove' as const), d, pick }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('card.restore' as const), d, pick }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('card.order' as const), d, pick, seed: fc.nat({ max: 1000 }) }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('card.review' as const), d, pick, quality: fc.nat({ max: 5 }) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('session' as const), d, pick }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('quiz.create' as const), d, questions: fc.integer({ min: 1, max: 3 }) }) },
  { weight: 6, arbitrary: fc.record({ t: fc.constant('quiz.update' as const), d, pick, how: fc.nat({ max: 7 }) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('quiz.remove' as const), d, pick }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('quiz.attempt' as const), d, pick, score: fc.nat({ max: 100 }) }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('resolve' as const), d, pick, choice: fc.nat({ max: 4 }) }) },
  { weight: 12, arbitrary: fc.record({ t: fc.constant('sync' as const), d }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('offline' as const), d }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('online' as const), d }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('lose' as const), d, fault: fc.nat({ max: 1 }) }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('crash' as const), d, when: fc.nat({ max: 2 }) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('clock' as const), d, ms: fc.integer({ min: 1, max: 86_400_000 }) }) },
);

export const historyArbitrary = fc.record({
  devices: fc.integer({ min: 2, max: 3 }),
  // Most histories start from content every device already has, so that the
  // edits that follow can actually collide.
  shared: fc.record({ decks: fc.integer({ min: 1, max: 2 }), cards: fc.integer({ min: 1, max: 3 }), quizzes: fc.nat({ max: 1 }) }),
  actions: fc.array(actionArbitrary, { minLength: 20, maxLength: 60, size: 'max' }),
});

export interface History {
  devices: number;
  shared?: { decks: number; cards: number; quizzes: number };
  actions: Action[];
}

interface Slot {
  browser: FakeBrowser;
  device: Device;
  /** Cards this device deleted, so it can undo the delete under the same id. */
  removed: Array<{ id: string; deckId: string; question: string; answer: string }>;
}

class Simulation {
  readonly server: MemorySyncServer;
  readonly slots: Slot[] = [];
  /** Every operation any device ever queued, by opId. */
  readonly enqueued = new Map<string, Op>();
  /** Every content value any device ever wrote. */
  readonly written: string[] = [];
  private counter = 0;
  private serverTime = Date.UTC(2026, 0, 5, 12, 0, 0);

  constructor() {
    this.server = createMemorySyncServer({
      now: () => new Date((this.serverTime += 1000)).toISOString(),
      newId: () => `eeeeeeee-0000-4000-8000-${(++this.counter).toString(16).padStart(12, '0')}`,
    });
  }

  async open(count: number): Promise<void> {
    for (let index = 0; index < count; index += 1) {
      const browser = new FakeBrowser();
      // Device clocks disagree, one of them badly.
      browser.clock.now += index === 1 ? 3 * 60_000 : index === 2 ? -2 * 86_400_000 : 0;
      // One device runs in a browser without Web Locks.
      browser.webLocks = index !== 2;
      this.slots.push({ browser, device: await openDevice({ server: this.server, browser, label: `Device ${index + 1}` }), removed: [] });
    }
  }

  value(prefix: string): string {
    // Bracketed so that one value is never a prefix of another ("keep all" appends a device label to names).
    const text = `${prefix}<${++this.counter}>`;
    this.written.push(text);
    return text;
  }

  slot(index: number): Slot {
    return this.slots[index % this.slots.length];
  }

  cardsOn(slot: Slot): Card[] {
    return slot.device.engine.liveDecks().data.flatMap((deck) => slot.device.engine.liveCards(deck.id).data);
  }

  /** Remembers what the device has queued. Reads the store, not the engine, so it sees what is really on disk. */
  async record(slot: Slot): Promise<void> {
    const entries = await slot.device.storage.read(['outbox'], (tx) => tx.getAll<OutboxEntry>('outbox'));
    for (const entry of entries) this.enqueued.set(entry.op.opId, entry.op);
  }

  async crash(slot: Slot, when: number): Promise<void> {
    const { device, browser } = slot;
    if (when > 0) {
      device.link.hangNextPush = when === 1 ? 'request' : 'response';
      void device.engine.syncNow();
      await settle(4);
      // Consumed means the push really was in flight when the tab died.
      if (device.link.hangNextPush === null) coverage.crashesMidPush += 1;
    }
    // No stop(), no flush: the engine object is simply never used again.
    device.tab.detachAll();
    browser.crashTab(device.tab);
    const link = slot.device.link;
    slot.device = await openDevice({ server: this.server, browser, label: device.engine.deviceLabel });
    slot.device.link.mode = link.mode;
    for (const [opId, statuses] of link.answered) slot.device.link.answered.set(opId, statuses);
    for (const push of link.pushes) slot.device.link.pushes.push(push);
  }

  async apply(action: Action): Promise<void> {
    const slot = this.slot(action.d);
    const engine = slot.device.engine;
    const at = <T,>(list: T[], index: number): T | undefined => (list.length === 0 ? undefined : list[index % list.length]);

    switch (action.t) {
      case 'deck.create': {
        const cards = Array.from({ length: action.cards }, () => ({ question: this.value('cq'), answer: this.value('ca') }));
        await engine.decks.create({ name: this.value('dn'), category: this.value('dc'), cards });
        break;
      }
      case 'deck.update': {
        const deck = at(engine.liveDecks().data, action.pick);
        if (!deck) return;
        if (action.field === 0) await engine.decks.update(deck.id, { name: this.value('dn') });
        else if (action.field === 1) await engine.decks.update(deck.id, { category: this.value('dc') });
        else await engine.decks.update(deck.id, { tags: [...deck.tags, `tag${++this.counter}`].slice(-4) });
        break;
      }
      case 'deck.remove': {
        const deck = at(engine.liveDecks().data, action.pick);
        if (deck) await engine.decks.remove(deck.id);
        break;
      }
      case 'card.create': {
        const deck = at(engine.liveDecks().data, action.pick);
        if (!deck) return;
        const siblings = engine.liveCards(deck.id).data;
        const after = action.where === 0 ? undefined : action.where === 1 ? null : at(siblings, action.pick)?.id;
        await engine.cards.create(deck.id, { question: this.value('cq'), answer: this.value('ca') }, after === undefined ? undefined : { afterCardId: after });
        break;
      }
      case 'card.update': {
        const card = at(this.cardsOn(slot), action.pick);
        if (!card) return;
        if (action.field === 0) await engine.cards.update(card.id, { question: this.value('cq') });
        else if (action.field === 1) await engine.cards.update(card.id, { answer: this.value('ca') });
        else await engine.cards.update(card.id, { citation: this.value('cc') });
        break;
      }
      case 'card.remove': {
        const card = at(this.cardsOn(slot), action.pick);
        if (!card) return;
        await engine.cards.remove(card.id);
        slot.removed.push({ id: card.id, deckId: card.deckId, question: card.question, answer: card.answer });
        break;
      }
      case 'card.restore': {
        const gone = at(slot.removed, action.pick);
        if (!gone) return;
        slot.removed = slot.removed.filter((entry) => entry !== gone);
        await engine.cards.create(gone.deckId, { question: gone.question, answer: gone.answer }, { id: gone.id });
        coverage.restoredCards += 1;
        break;
      }
      case 'card.order': {
        const deck = at(engine.liveDecks().data, action.pick);
        if (!deck) return;
        const ids = engine.liveCards(deck.id).data.map((card) => card.id);
        // A cheap deterministic shuffle.
        const order = ids.map((id, index) => ({ id, key: (index * 7919 + action.seed * 104729) % 1009 })).sort((a, b) => a.key - b.key);
        await engine.cards.setOrder(deck.id, order.map((entry) => entry.id));
        break;
      }
      case 'card.review': {
        const card = at(this.cardsOn(slot), action.pick);
        if (card) await engine.cards.review(card.id, action.quality as 0 | 1 | 2 | 3 | 4 | 5);
        break;
      }
      case 'session': {
        const deck = at(engine.liveDecks().data, action.pick);
        if (!deck) return;
        const cardIds = engine.liveCards(deck.id).data.map((card) => card.id);
        const now = slot.browser.clock.now;
        await engine.sessions.completeFlashcards({ deckId: deck.id, cardIds, correctAnswers: Math.floor(cardIds.length / 2), startTime: new Date(now - 60_000).toISOString(), endTime: new Date(now).toISOString() });
        break;
      }
      case 'quiz.create': {
        const questions = Array.from({ length: action.questions }, () => ({ question: this.value('qq'), options: ['a', 'b', 'c'], correctAnswer: 1 }));
        await engine.quizzes.create({ title: this.value('qt'), description: this.value('qd'), questions });
        break;
      }
      case 'quiz.update': {
        const quiz = at(engine.liveQuizzes().data, action.pick);
        if (!quiz) return;
        await engine.quizzes.update(quiz.id, this.quizPatch(quiz, action.how, action.pick));
        break;
      }
      case 'quiz.remove': {
        const quiz = at(engine.liveQuizzes().data, action.pick);
        if (quiz) await engine.quizzes.remove(quiz.id);
        break;
      }
      case 'quiz.attempt': {
        const quiz = at(engine.liveQuizzes().data, action.pick);
        if (!quiz || quiz.questions.length === 0) return;
        const now = slot.browser.clock.now;
        await engine.quizzes.recordAttempt({ quizId: quiz.id, score: action.score, totalQuestions: quiz.questions.length, answers: [], timeSpent: 30, startTime: new Date(now - 30_000).toISOString(), endTime: new Date(now).toISOString() });
        break;
      }
      case 'resolve': {
        const conflict = at([...engine.openConflicts('flashcards'), ...engine.openConflicts('quizzes')], action.pick);
        if (!conflict) return;
        const choices = ['all', ...conflict.copies.map((copy) => copy.id)];
        await engine.conflicts.resolve(conflict.id, { keep: choices[action.choice % choices.length] });
        break;
      }
      case 'sync':
        await engine.syncNow();
        break;
      case 'offline':
        slot.device.link.mode = 'down';
        break;
      case 'online':
        slot.device.link.mode = 'up';
        break;
      case 'lose':
        slot.device.link.dropNextPush = action.fault === 0 ? 'request' : 'response';
        await engine.syncNow();
        slot.device.link.dropNextPush = null;
        break;
      case 'crash':
        await this.crash(slot, action.when);
        break;
      case 'clock':
        slot.browser.clock.advance(action.ms);
        break;
    }
  }

  private quizPatch(quiz: Quiz, how: number, index: number): Parameters<Device['engine']['quizzes']['update']>[1] {
    const questions = quiz.questions;
    switch (how) {
      case 0:
        return { title: this.value('qt') };
      case 1:
        return { description: this.value('qd') };
      case 2:
        return { questions: [...questions, { id: '', question: this.value('qq'), options: ['x', 'y'], correctAnswer: 0 }] };
      case 3:
        if (questions.length === 0) return {};
        return { questions: questions.map((question, at) => (at === index % questions.length ? { ...question, question: this.value('qq') } : question)) };
      case 4:
        return { questions: questions.filter((_, at) => at !== index % Math.max(1, questions.length)) };
      case 5:
        return { questions: [...questions].reverse() };
      case 6:
        return { tags: [...quiz.tags, `tag${++this.counter}`].slice(-4) };
      default:
        return { difficulty: quiz.difficulty === 'easy' ? 'hard' : 'easy' };
    }
  }

  /** Everyone back online, no more faults, sync until nothing moves. */
  async drain(): Promise<void> {
    for (const slot of this.slots) {
      slot.device.link.mode = 'up';
      slot.device.link.dropNextPush = null;
      slot.device.link.hangNextPush = null;
      slot.browser.online = true;
      // Leases held by crashed tabs run out.
      slot.browser.clock.advance(31_000);
    }
    let quietRounds = 0;
    for (let round = 0; round < 12 && quietRounds < 2; round += 1) {
      for (const slot of this.slots) {
        const outcome = await slot.device.engine.syncNow();
        if (outcome !== 'ok') throw new Error(`drain: device sync ended with "${outcome}"`);
      }
      const pending = this.slots.reduce((sum, slot) => sum + slot.device.engine.status().pendingChanges, 0);
      quietRounds = pending === 0 ? quietRounds + 1 : 0;
    }
    if (quietRounds < 2) throw new Error('drain: devices still have unsent changes after 12 rounds');
  }
}

/** What the histories run so far actually exercised; the test asserts these are not zero. */
export const coverage = {
  histories: 0,
  ops: 0,
  duplicates: 0,
  conflicts: 0,
  rejected: 0,
  merged: 0,
  resolved: 0,
  openConflictsAtEnd: 0,
  crashesMidPush: 0,
  restoredCards: 0,
  historyEntries: 0,
};

function fail(message: string, detail?: unknown): never {
  throw new Error(detail === undefined ? message : `${message}\n${JSON.stringify(detail, null, 2)}`);
}

const sorted = <T extends { id: string }>(items: T[]): T[] => [...items].sort((a, b) => a.id.localeCompare(b.id));

/** A conflict as every device must see it: the device-relative "This device" label is left out. */
function comparable(conflict: SyncConflict) {
  return { ...conflict, copies: conflict.copies.map(({ id, at, deleted, data }) => ({ id, at, deleted, data })) };
}

async function check(sim: Simulation): Promise<void> {
  const { server, slots } = sim;
  const state = server._state.users.get(USER_A);

  // The server's complete picture, the way a brand-new device would receive it.
  const truth = new Map<string, { deleted: boolean; data: unknown }>();
  let conflicts: WireConflict[] = [];
  for (let cursor = 0; ; ) {
    const page = await server.pull(USER_A, { cursor, limit: 500 });
    for (const change of page.changes) truth.set(`${change.entity}:${change.id}`, JSON.parse(JSON.stringify({ deleted: change.deleted, data: change.data })));
    conflicts = page.conflicts;
    cursor = page.cursor;
    if (!page.hasMore) break;
  }

  const now = Math.max(...slots.map((slot) => slot.browser.clock.now));
  const views: string[] = [];

  for (const [index, slot] of slots.entries()) {
    const name = `device ${index + 1}`;
    const { engine, storage } = slot.device;

    // 1. Nothing is left to send, and nothing confirmed is still waiting for its pull.
    const outbox = await storage.read(['outbox'], (tx) => tx.getAll<OutboxEntry>('outbox'));
    if (outbox.length > 0) fail(`${name}: outbox is not empty after draining`, outbox);

    // 2. What the device holds is exactly what the server holds.
    const records = await storage.read(['entities'], (tx) => tx.getAll<EntityRecord>('entities'));
    const held = new Map(records.map((record) => [record.key, record]));
    for (const [key, expected] of truth) {
      const record = held.get(key);
      if (!record || !record.server) fail(`${name}: missing ${key}`, expected);
      const serverCopy = { deleted: record.server.deleted, data: record.server.data };
      if (JSON.stringify(record.local) !== JSON.stringify(serverCopy)) fail(`${name}: local view of ${key} differs from its server copy with nothing pending`, { local: record.local, serverCopy });
      if (expected.deleted) {
        // The server may keep adjusting a trashed copy (a reorder or a late
        // review that arrives after the delete) without issuing a new version;
        // what every device must agree on is that the item is deleted.
        if (!serverCopy.deleted) fail(`${name}: ${key} is deleted on the server but not here`, { serverCopy, expected });
        continue;
      }
      if (JSON.stringify(serverCopy) !== JSON.stringify(expected)) fail(`${name}: server copy of ${key} differs from the server`, { serverCopy, expected });
    }
    for (const key of held.keys()) if (!truth.has(key)) fail(`${name}: holds ${key}, which the server does not have`, held.get(key));

    const cached = await storage.read(['conflicts'], (tx) => tx.getAll<WireConflict>('conflicts'));
    if (JSON.stringify(sorted(cached)) !== JSON.stringify(sorted(conflicts))) fail(`${name}: conflict list differs from the server's`, { cached, conflicts });

    // 3. Every op the device ever queued was answered by the server, or is in its attention list.
    const attention = await storage.read(['attention'], (tx) => tx.getAll<AttentionEntry>('attention'));
    for (const entry of attention) {
      const statuses = slot.device.link.answered.get(entry.opId) ?? [];
      if (!statuses.includes('rejected')) fail(`${name}: op in the attention list that the server never rejected`, entry);
    }

    slot.browser.clock.now = now;
    const decks = engine.liveDecks().data;
    views.push(
      JSON.stringify({
        decks,
        cards: decks.map((deck) => engine.liveCards(deck.id).data),
        quizzes: engine.liveQuizzes().data,
        flashcardConflicts: engine.openConflicts('flashcards').map(comparable),
        quizConflicts: engine.openConflicts('quizzes').map(comparable),
      }),
    );
    if (decks.some((deck) => deck.pending) || engine.liveQuizzes().data.some((quiz) => quiz.pending)) fail(`${name}: something is still marked pending`);
    const status = engine.status();
    if (status.state !== 'saved' || status.pendingChanges !== 0) fail(`${name}: status is not "saved"`, status);
  }

  // 4. Every device shows the same decks, cards, quizzes and conflicts.
  for (let index = 1; index < views.length; index += 1) {
    if (views[index] !== views[0]) fail(`device ${index + 1} shows something different from device 1`, { first: JSON.parse(views[0]), other: JSON.parse(views[index]) });
  }

  if (!state) {
    if (sim.enqueued.size > 0) fail('ops were queued but the server has no state for the user');
    return;
  }

  // 5. Exactly once: no op got more than one real answer, however often it was sent.
  const answered = new Map<string, string[]>();
  const attentionIds = new Set<string>();
  for (const slot of slots) {
    for (const [opId, statuses] of slot.device.link.answered) answered.set(opId, [...(answered.get(opId) ?? []), ...statuses]);
    for (const entry of await slot.device.storage.read(['attention'], (tx) => tx.getAll<AttentionEntry>('attention'))) attentionIds.add(entry.opId);
  }
  coverage.histories += 1;
  coverage.ops += sim.enqueued.size;
  coverage.openConflictsAtEnd += conflicts.length;
  coverage.historyEntries += state.history.length;
  for (const statuses of answered.values()) {
    for (const status of statuses) {
      if (status === 'duplicate') coverage.duplicates += 1;
      else if (status === 'conflict') coverage.conflicts += 1;
      else if (status === 'rejected') coverage.rejected += 1;
      else if (status === 'merged') coverage.merged += 1;
    }
  }
  for (const op of sim.enqueued.values()) if (op.kind === 'resolve') coverage.resolved += 1;

  for (const [opId, op] of sim.enqueued) {
    const statuses = answered.get(opId) ?? [];
    if (statuses.length === 0) fail('an op was queued but never reached the server', op);
    const real = statuses.filter((status) => status !== 'duplicate');
    const refused = real.includes('rejected');
    // A refusal changes nothing on the server, so hearing it twice is harmless; anything else must happen once.
    if (refused ? real.some((status) => status !== 'rejected') : real.length !== 1) fail('an op was applied more than once (or never)', { op, statuses });
    if (refused && !attentionIds.has(opId)) fail("a rejected op is in nobody's attention list", op);
    if (!refused && attentionIds.has(opId)) fail('an accepted op is in an attention list', op);
  }
  const accepted = (kind: Op['kind']) => [...sim.enqueued.values()].filter((op) => op.kind === kind && !attentionIds.has(op.opId));
  if (state.reviewLog.length !== accepted('review').length || new Set(state.reviewLog.map((entry) => entry.id)).size !== state.reviewLog.length) {
    fail('reviews recorded on the server do not match the reviews made', { recorded: state.reviewLog.length, made: accepted('review').length });
  }
  const { sessions, attempts } = server._state.effects;
  if (sessions.length !== accepted('flashcard_session').length) fail('study sessions (XP) recorded do not match the sessions completed', { recorded: sessions.length, made: accepted('flashcard_session').length });
  if (attempts.length !== accepted('quiz_attempt').length) fail('quiz attempts (XP) recorded do not match the attempts made', { recorded: attempts.length, made: accepted('quiz_attempt').length });
  if (state.attempts.size !== attempts.length) fail('quiz attempt rows do not match the attempts recorded');

  // 6. Nothing a device wrote is gone: it is live, in the trash, in an open
  //    conflict, in history, in an attention list — or a later change replaced
  //    it knowingly (its `base` names the value it replaced).
  const kept = JSON.stringify({
    live: [...state.entities.deck.values(), ...state.entities.card.values(), ...state.entities.quiz.values()].map((item) => item.data),
    trash: [...state.trash.values()].map((item) => item.data),
    conflicts: [...state.conflicts.values()].filter((row) => row.status === 'open'),
    history: state.history,
  });
  const unsent = JSON.stringify([...sim.enqueued.values()].filter((op) => attentionIds.has(op.opId)));
  const replaced = JSON.stringify([...sim.enqueued.values()].filter((op) => op.kind === 'patch').map((op) => ('base' in op ? op.base : null)));
  for (const value of sim.written) {
    const needle = value;
    if (kept.includes(needle) || unsent.includes(needle) || replaced.includes(needle)) continue;
    const origin = [...sim.enqueued.values()].filter((op) => JSON.stringify(op).includes(needle));
    fail(`the value "${needle}" was written by a device and is nowhere to be found`, { ops: origin.map((op) => ({ op, answers: answered.get(op.opId) })) });
  }
}

/** Runs one generated history from empty devices to the final checks. */
export async function runHistory(history: History): Promise<void> {
  const sim = new Simulation();
  await sim.open(history.devices);
  const shared = history.shared ?? { decks: 0, cards: 0, quizzes: 0 };
  for (let index = 0; index < shared.decks; index += 1) await sim.apply({ t: 'deck.create', d: 0, cards: shared.cards });
  for (let index = 0; index < shared.quizzes; index += 1) await sim.apply({ t: 'quiz.create', d: 0, questions: 2 });
  if (shared.decks + shared.quizzes > 0) {
    await sim.record(sim.slot(0));
    for (let index = 0; index < history.devices; index += 1) await sim.apply({ t: 'sync', d: index });
  }
  for (const action of history.actions) {
    try {
      await sim.apply(action);
    } catch (error) {
      // The device may be looking at something another device has since removed; that is a legitimate refusal.
      if (!(error instanceof SyncError) || (error.code !== 'not_found' && error.code !== 'invalid')) throw error;
    }
    await sim.record(sim.slot(action.d));
  }
  await sim.drain();
  await check(sim);
}

export const DEFAULT_SEED = 20260105;

export function simulationSettings(): { seed: number; runs: number } {
  const env = (typeof process !== 'undefined' ? process.env : {}) as Record<string, string | undefined>;
  const seed = Number(env.SYNC_SIM_SEED ?? DEFAULT_SEED);
  const runs = Number(env.SYNC_SIM_RUNS ?? 1000);
  return { seed: Number.isFinite(seed) ? seed : DEFAULT_SEED, runs: Number.isFinite(runs) && runs > 0 ? runs : 1000 };
}

/**
 * `runs` histories from `seed`; on failure the seed and the shrunk history are
 * in the error, and `reproduce` (how to run exactly this again) is printed.
 */
export async function runSimulation(seed: number, runs: number, reproduce = `SYNC_SIM_SEED=${seed} SYNC_SIM_RUNS=${runs}`): Promise<void> {
  try {
    await fc.assert(
      fc.asyncProperty(historyArbitrary, async (history) => {
        await runHistory(history);
      }),
      { seed, numRuns: runs, endOnFailure: false },
    );
  } catch (error) {
    console.error(`sync simulation failed (seed ${seed}) — reproduce with ${reproduce}`);
    throw error;
  }
}
