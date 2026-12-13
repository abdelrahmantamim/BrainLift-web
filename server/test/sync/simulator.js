/**
 * Randomized multi-device sync simulator.
 *
 * `runHistory()` replays one generated history — a list of small commands —
 * against a sync server (the in-memory one, or the HTTP routes on PostgreSQL)
 * with two or three reference devices, an unreliable transport and crashes,
 * then lets every device finish syncing and checks the guarantees of
 * docs/OFFLINE_SYNC.md §1:
 *
 *   1. every device and the server hold the same live items and the same open conflicts;
 *   2. no value any device wrote is lost: it is in a live item, an open conflict,
 *      the history or the trash — unless a later operation knowingly replaced it
 *      (its `base` was that very value and the server applied it);
 *   3. every operation took effect exactly once;
 *   4. at most one open conflict per item, one candidate per device;
 *   5. pull versions only go up and a cursor never skips a change;
 *   6. a delete only ever removes what the deleting device had seen.
 *
 * Any violation throws an Error describing it.
 */
import fc from 'fast-check';
import { COPY_FIELDS, clone, contentOf, deepEqual } from '../../sync/mergeCore.js';
import { createDevice } from './referenceClient.js';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const TOKEN_RE = /#\d+#/g;

const weighted = (pairs) => fc.oneof(...pairs.map(([weight, value]) => ({ weight, arbitrary: fc.constant(value) })));

export const commandArb = fc.record({
  type: weighted([
    [5, 'createDeck'], [6, 'editDeck'], [3, 'tagDeck'], [3, 'deleteDeck'],
    [7, 'createCard'], [9, 'editCard'], [4, 'deleteCard'], [3, 'reorder'],
    [4, 'createQuiz'], [5, 'editQuiz'], [6, 'editQuestions'], [2, 'tagQuiz'], [2, 'deleteQuiz'],
    [4, 'review'], [2, 'session'], [2, 'attempt'],
    [6, 'resolve'], [3, 'undo'], [1, 'restoreHistory'],
    [16, 'sync'], [3, 'pull'], [2, 'offline'], [2, 'crash'], [2, 'deliverLate'],
  ]),
  device: fc.nat(2),
  a: fc.nat(40),
  b: fc.nat(40),
  c: fc.nat(40),
  fate: weighted([[10, 'ok'], [2, 'dropRequest'], [2, 'loseResponse'], [2, 'duplicate'], [1, 'crash'], [2, 'parallel']]),
});

export const historyArb = fc.record({
  devices: fc.integer({ min: 2, max: 3 }),
  // Most histories start from a deck and a quiz every device already has, so
  // that edits collide; the rest start from nothing.
  shared: weighted([[5, true], [1, false]]),
  commands: fc.array(commandArb, { minLength: 10, maxLength: 70, size: 'max' }),
});

const tokensIn = (value) => JSON.stringify(value ?? null).match(TOKEN_RE) || [];
const pick = (items, n) => (items.length === 0 ? undefined : items[n % items.length]);
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function fail(message, detail) {
  const error = new Error(`${message}${detail === undefined ? '' : `\n${JSON.stringify(detail, null, 2)}`}`);
  error.name = 'SyncInvariantViolation';
  throw error;
}

/**
 * @param {object} options
 * @param {{ push: Function, pull: Function, history: Function, restore: Function }} options.server
 *        every method takes the user id first, as `createMemorySyncServer()` does
 * @param {string} options.userId
 * @param {string} options.ns        8 hex characters, unique per history, that prefix every id
 * @param {{ devices: number, commands: object[] }} options.history
 * @param {() => Map<string, { version: number, data: object }>} [options.truthNow]
 *        when the server's live state can be read directly: checked after every completed pull
 * @returns {Promise<object>} a report: what was acknowledged, the final server truth, counters
 */
export async function runHistory({ server, userId, ns, history, truthNow }) {
  let counter = 0;
  let step = 0;
  const uuid = () => {
    counter += 1;
    return `${ns}-0000-4000-8000-${counter.toString(16).padStart(12, '0')}`;
  };
  const token = () => {
    counter += 1;
    return `#${counter}#`;
  };

  const devices = [];
  for (let i = 0; i < history.devices; i += 1) {
    devices.push({
      index: i,
      client: createDevice({ deviceId: `dev-${ns}-${i}`, deviceLabel: `Device ${'ABC'[i]}` }),
      offline: false,
      skew: (i - 1) * 90_000, // device clocks disagree by minutes
    });
  }

  const written = new Set(); // every content value any device wrote
  const acked = new Set(); // values knowingly replaced by an applied operation
  const pendingAcks = new Map(); // opId → values that op replaces, if it is applied
  const late = []; // requests that never got through "in time" and may still arrive
  const report = {
    statuses: {},
    opStatus: new Map(), // opId → final status as the device learned it
    reviews: new Set(),
    sessions: new Set(),
    attempts: new Set(),
    rejected: [],
    pulls: 0,
    pushes: 0,
  };

  const at = (device) => new Date(T0 + step * 60_000 + device.skew).toISOString();
  const noteWrite = (value) => {
    for (const t of tokensIn(value)) written.add(t);
  };

  function track(op) {
    if (!op) return null;
    if (op.kind === 'put') noteWrite(op.patch);
    if (op.kind === 'patch') {
      noteWrite(op.patch);
      const kept = new Set(tokensIn(op.patch));
      const replaced = tokensIn(op.base).filter((t) => !kept.has(t));
      if (replaced.length > 0) pendingAcks.set(op.opId, replaced);
    }
    return op;
  }

  // 6. An applied delete answers with the tombstones it made: each must hold
  // exactly the content the device sent as "what I saw".
  function checkDelete(op, result) {
    const changes = [result.record, ...(result.records || [])].filter(Boolean);
    for (const change of changes) {
      if (!change.deleted) fail('an applied delete returned a live item', { op, change });
      if (change.entity === op.entity && change.id === op.id) {
        const seen = contentOf(op.entity, op.base);
        const gone = contentOf(op.entity, change.data);
        if (!COPY_FIELDS[op.entity].every((field) => deepEqual(seen[field], gone[field]))) {
          fail('a delete removed content the device had not seen', { op, change });
        }
      } else if (op.entity === 'deck' && change.entity === 'card') {
        const known = op.base.cards?.[change.id];
        if (!known || known.question !== change.data.question || known.answer !== change.data.answer) {
          fail('a deck delete removed a card the device had not seen', { op, change });
        }
      } else {
        fail('a delete touched an unrelated item', { op, change });
      }
    }
  }

  function settle(settled) {
    for (const { op, status, result } of settled) {
      if (op.kind === 'delete' && result.status === 'applied') checkDelete(op, result);
      report.statuses[status] = (report.statuses[status] || 0) + 1;
      report.opStatus.set(op.opId, status);
      if (status === 'applied' || status === 'merged') {
        for (const t of pendingAcks.get(op.opId) || []) acked.add(t);
      }
      if (status === 'rejected') {
        report.rejected.push(op);
        continue;
      }
      if (op.kind === 'review') report.reviews.add(op.opId);
      if (op.kind === 'flashcard_session') report.sessions.add(op.id);
      if (op.kind === 'quiz_attempt') report.attempts.add(op.id);
    }
  }

  function checkPull(response, cursor) {
    let previous = cursor;
    for (const change of response.changes) {
      if (!(change.version > previous)) fail('pull versions must be strictly increasing and above the cursor', { cursor, change });
      previous = change.version;
    }
    if (response.cursor < previous) fail('pull cursor went behind the last change it returned', { cursor: response.cursor, previous });
    if (response.changes.length === 0 && response.cursor !== cursor) fail('an empty pull moved the cursor', { cursor, got: response.cursor });
    checkConflicts(response.conflicts);
  }

  function checkConflicts(conflicts) {
    const seen = new Set();
    for (const conflict of conflicts) {
      const key = `${conflict.entity}:${conflict.entityId}`;
      if (seen.has(key)) fail('two open conflicts on one item', conflicts);
      seen.add(key);
      if (conflict.candidates.length === 0) fail('an open conflict has no candidates', conflict);
      const owners = conflict.candidates.map((candidate) => String(candidate.deviceId));
      if (new Set(owners).size !== owners.length) fail('two candidates from the same device', conflict);
    }
  }

  async function pullAll(device, limit = 500) {
    let response;
    do {
      const cursor = device.client.durable.cursor;
      response = await server.pull(userId, { cursor, limit });
      report.pulls += 1;
      checkPull(response, cursor);
      device.client.handlePull(response);
    } while (response.hasMore);
    if (truthNow) compareWithTruth(device, truthNow(), 'after a pull');
  }

  function compareWithTruth(device, truth, when) {
    const copies = device.client.serverCopies();
    for (const [key, expected] of truth) {
      const mine = copies.get(key);
      if (!mine) fail(`device ${device.index} is missing ${key} ${when}`, expected);
      if (mine.version !== expected.version || !deepEqual(mine.data, expected.data)) {
        fail(`device ${device.index} disagrees with the server about ${key} ${when}`, { device: mine, server: expected });
      }
    }
    for (const key of copies.keys()) {
      if (!truth.has(key)) fail(`device ${device.index} still has ${key}, which the server deleted, ${when}`);
    }
  }

  async function push(device, body) {
    report.pushes += 1;
    return server.push(userId, body);
  }

  async function sync(device, fate, batchSize) {
    if (device.offline) return;
    const body = device.client.takeBatch(batchSize);
    if (body) {
      if (fate === 'dropRequest') {
        late.push(body); // may still reach the server long after the device gave up
        return;
      }
      if (fate === 'loseResponse') {
        await push(device, body);
        return;
      }
      if (fate === 'crash') {
        await push(device, body);
        device.client.crash();
        return;
      }
      if (fate === 'duplicate') {
        await push(device, body);
        settle(device.client.handlePushResponse(await push(device, body)));
      } else if (fate === 'parallel') {
        // Another device pushes at the very same moment.
        const other = devices[(device.index + 1) % devices.length];
        const otherBody = other.offline ? null : other.client.takeBatch(batchSize);
        const [mine, theirs] = await Promise.all([push(device, body), otherBody ? push(other, otherBody) : null]);
        settle(device.client.handlePushResponse(mine));
        if (theirs) settle(other.client.handlePushResponse(theirs));
      } else {
        settle(device.client.handlePushResponse(await push(device, body)));
      }
    }
    await pullAll(device, 3 + (batchSize % 5));
  }

  // ───── commands ─────

  const newCard = (deckId, position) => ({ deckId, question: `Q ${token()}`, answer: `A ${token()}`, citation: null, position });
  const newQuestion = () => ({ id: `q${token().replace(/#/g, '')}`, question: `Ask ${token()}`, options: [`o ${token()}`, 'other'], correctAnswer: 0, explanation: null });

  async function run(command) {
    step += 1;
    const device = devices[command.device % devices.length];
    const client = device.client;
    const { a, b, c } = command;
    const now = at(device);

    switch (command.type) {
      case 'createDeck': {
        const id = uuid();
        track(client.put(uuid(), 'deck', id, { name: `Deck ${token()}`, category: b % 2 ? `cat ${token()}` : null, tags: b % 3 ? [`t${token()}`] : [] }, now));
        for (let i = 0; i < c % 3; i += 1) track(client.put(uuid(), 'card', uuid(), newCard(id, i + 1), now));
        break;
      }
      case 'editDeck': {
        const deck = pick(client.list('deck'), a);
        if (!deck) break;
        const patch = {};
        if (b % 3 !== 1) patch.name = `Deck ${token()}`;
        if (b % 3 !== 0) patch.category = `cat ${token()}`;
        track(client.patch(uuid(), 'deck', deck.id, patch, now));
        break;
      }
      case 'tagDeck':
      case 'tagQuiz': {
        const entity = command.type === 'tagDeck' ? 'deck' : 'quiz';
        const item = pick(client.list(entity), a);
        if (!item) break;
        const tags = item.data.tags || [];
        const next = b % 3 === 0 && tags.length > 0 ? tags.filter((_, i) => i !== c % tags.length) : [...tags, `t${token()}`];
        track(client.patch(uuid(), entity, item.id, { tags: next }, now));
        break;
      }
      case 'deleteDeck':
      case 'deleteCard':
      case 'deleteQuiz': {
        const entity = command.type.slice(6).toLowerCase();
        const item = pick(client.list(entity), a);
        if (item) track(client.remove(uuid(), entity, item.id, now));
        break;
      }
      case 'createCard': {
        const deck = pick(client.list('deck'), a);
        if (!deck) break;
        const cards = client.cardsOf(deck.id);
        const last = cards.length > 0 ? cards[cards.length - 1].data.position : 0;
        track(client.put(uuid(), 'card', uuid(), newCard(deck.id, last + 1), now));
        break;
      }
      case 'editCard': {
        const card = pick(client.list('card'), a);
        if (!card) break;
        const patch = {};
        if (b % 4 === 0 || b % 4 === 2) patch.question = `Q ${token()}`;
        if (b % 4 === 1 || b % 4 === 2) patch.answer = `A ${token()}`;
        if (b % 4 === 3) patch.citation = `p. ${token()}`;
        track(client.patch(uuid(), 'card', card.id, patch, now));
        break;
      }
      case 'reorder': {
        const deck = pick(client.list('deck'), a);
        if (!deck) break;
        const cards = client.cardsOf(deck.id);
        // A shuffle: rotate by b, then give every card its new index as position.
        const order = cards.map((_, i) => cards[(i + 1 + (b % Math.max(cards.length, 1))) % cards.length]);
        order.forEach((card, index) => {
          if (card.data.position !== index + 1) track(client.patch(uuid(), 'card', card.id, { position: index + 1 }, now));
        });
        break;
      }
      case 'createQuiz': {
        const questions = [];
        for (let i = 0; i <= b % 3; i += 1) questions.push(newQuestion());
        track(client.put(uuid(), 'quiz', uuid(), {
          title: `Quiz ${token()}`,
          description: c % 2 ? `about ${token()}` : null,
          questions,
          tags: c % 3 ? [`t${token()}`] : [],
          category: null,
          difficulty: ['easy', 'medium', 'hard', null][c % 4],
        }, now));
        break;
      }
      case 'editQuiz': {
        const quiz = pick(client.list('quiz'), a);
        if (!quiz) break;
        const patch = {};
        if (b % 3 === 0) patch.title = `Quiz ${token()}`;
        if (b % 3 === 1) patch.description = `about ${token()}`;
        if (b % 3 === 2) patch.difficulty = ['easy', 'medium', 'hard'][c % 3];
        track(client.patch(uuid(), 'quiz', quiz.id, patch, now));
        break;
      }
      case 'editQuestions': {
        const quiz = pick(client.list('quiz'), a);
        if (!quiz) break;
        let questions = clone(quiz.data.questions || []);
        const mode = b % 4;
        if (mode === 0 || questions.length === 0) {
          questions.splice(c % (questions.length + 1), 0, newQuestion());
        } else if (mode === 1) {
          questions.splice(c % questions.length, 1);
        } else if (mode === 2) {
          questions[c % questions.length].question = `Ask ${token()}`;
        } else {
          questions = [...questions.slice(1), questions[0]];
        }
        track(client.patch(uuid(), 'quiz', quiz.id, { questions }, now));
        break;
      }
      case 'review': {
        const card = pick(client.list('card'), a);
        if (!card) break;
        const reviewedAt = new Date(Date.parse(now) + (c - 20) * 30_000).toISOString();
        client.review(uuid(), card.id, b % 6, reviewedAt, {
          easeFactor: 1.3 + (b % 10) / 10,
          interval: 1 + (c % 9),
          repetitions: b % 5,
          nextDue: new Date(Date.parse(reviewedAt) + 86_400_000 * (1 + (c % 9))).toISOString(),
        });
        break;
      }
      case 'session': {
        const deck = pick(client.list('deck'), a);
        const cards = deck ? client.cardsOf(deck.id) : [];
        if (cards.length === 0) break;
        client.event({
          opId: uuid(), kind: 'flashcard_session', id: uuid(), deckId: deck.id,
          cardIds: cards.map((card) => card.id), correctAnswers: b % (cards.length + 1),
          startTime: new Date(Date.parse(now) - 300_000).toISOString(), endTime: now, at: now,
        });
        break;
      }
      case 'attempt': {
        const quiz = pick(client.list('quiz'), a);
        if (!quiz) break;
        client.event({
          opId: uuid(), kind: 'quiz_attempt', id: uuid(), quizId: quiz.id,
          score: (b * 5) % 101, totalQuestions: Math.max(1, (quiz.data.questions || []).length), answers: [],
          timeSpent: 30 + c, startTime: new Date(Date.parse(now) - 60_000).toISOString(), endTime: now, at: now,
        });
        break;
      }
      case 'resolve': {
        const conflict = pick(client.durable.conflicts, a);
        if (!conflict) break;
        const choices = ['current', 'all', ...conflict.candidates.map((candidate) => candidate.id)];
        client.resolve(uuid(), conflict.id, choices[b % choices.length], now);
        break;
      }
      case 'undo': {
        // The editor's undo of a removal: the item is created again under its original id.
        const removed = pick(client.durable.removed, a);
        if (!removed || client.get(removed.entity, removed.id)) break;
        if (removed.entity === 'card' && !client.get('deck', removed.data.deckId)) break;
        track(client.put(uuid(), removed.entity, removed.id, removed.data, now));
        for (const card of removed.cards) {
          if (!client.get('card', card.id)) track(client.put(uuid(), 'card', card.id, card.data, now));
        }
        break;
      }
      case 'restoreHistory': {
        if (device.offline) break;
        const { entries } = await server.history(userId, { section: a % 2 ? 'quizzes' : 'flashcards' });
        const entry = pick(entries, b);
        if (!entry) break;
        try {
          await server.restore(userId, entry.id);
        } catch (error) {
          if (error.status !== 409) throw error; // "restore the deck first" is a legitimate answer
        }
        break;
      }
      case 'sync':
        await sync(device, command.fate, 1 + (a % 7) * (b % 2 ? 1 : 20));
        break;
      case 'pull':
        if (!device.offline) await pullAll(device, 1 + (a % 6));
        break;
      case 'offline':
        device.offline = !device.offline;
        break;
      case 'crash':
        client.crash();
        break;
      case 'deliverLate': {
        const body = late.length > 0 ? late.splice(a % late.length, 1)[0] : null;
        if (body) await server.push(userId, body); // nobody is listening for the answer any more
        break;
      }
      default:
        fail(`unknown command ${command.type}`);
    }
  }

  if (history.shared !== false) {
    await run({ type: 'createDeck', device: 0, a: 0, b: 5, c: 2, fate: 'ok' });
    await run({ type: 'createQuiz', device: 0, a: 0, b: 1, c: 1, fate: 'ok' });
    for (let i = 0; i < devices.length; i += 1) await run({ type: 'sync', device: i, a: 6, b: 0, c: 0, fate: 'ok' });
  }
  for (const command of history.commands) {
    await run(command);
  }

  // ───── let everything settle ─────

  for (const body of late.splice(0)) await server.push(userId, body);
  for (let round = 0; round < 2; round += 1) {
    for (const device of devices) {
      device.offline = false;
      let guard = 0;
      while (device.client.durable.outbox.length > 0) {
        guard += 1;
        if (guard > 1000) fail('a device could not drain its outbox');
        settle(device.client.handlePushResponse(await push(device, device.client.takeBatch(100))));
      }
      await pullAll(device, 7);
    }
  }

  // ───── the guarantees ─────

  // The server's truth, read the way a brand-new device would read it.
  const truth = new Map();
  const tombstones = [];
  let cursor = 0;
  let page;
  do {
    page = await server.pull(userId, { cursor, limit: 5 });
    checkPull(page, cursor);
    for (const change of page.changes) {
      const key = `${change.entity}:${change.id}`;
      if (change.deleted) {
        truth.delete(key);
        tombstones.push(change);
      } else {
        truth.set(key, { version: change.version, data: change.data });
      }
    }
    cursor = page.cursor;
  } while (page.hasMore);
  const conflicts = [...page.conflicts].sort(byId);

  // 1. convergence
  for (const device of devices) {
    compareWithTruth(device, truth, 'after everything settled');
    const mine = [...device.client.durable.conflicts].sort(byId);
    if (!deepEqual(mine, conflicts)) fail(`device ${device.index} has different open conflicts`, { device: mine, server: conflicts });
    if (device.client.durable.outbox.length > 0) fail('outbox not empty after settling');
  }
  if (truthNow) {
    const direct = truthNow();
    if (direct.size !== truth.size) fail('a fresh pull does not reproduce the server state', { pulled: truth.size, actual: direct.size });
    for (const [key, expected] of direct) {
      const pulled = truth.get(key);
      if (!pulled || pulled.version !== expected.version || !deepEqual(pulled.data, expected.data)) {
        fail(`a fresh pull disagrees with the server about ${key}`, { pulled, expected });
      }
    }
  }

  // 2. nothing lost
  const flashcardHistory = (await server.history(userId, { section: 'flashcards' })).entries;
  const quizHistory = (await server.history(userId, { section: 'quizzes' })).entries;
  const everything = JSON.stringify([[...truth.values()], tombstones, conflicts, flashcardHistory, quizHistory]);
  const present = new Set(everything.match(TOKEN_RE) || []);
  const lost = [...written].filter((t) => !present.has(t) && !acked.has(t));
  if (lost.length > 0) {
    fail('values were lost: not live, not in a conflict, not in history, not in the trash, and never knowingly replaced', lost);
  }

  // Content operations are never refused: only an event whose deck or quiz is gone can be.
  for (const op of report.rejected) {
    if (!['flashcard_session', 'quiz_attempt', 'review'].includes(op.kind)) fail('a content operation was rejected', op);
  }

  // 4. conflict shape
  checkConflicts(conflicts);

  return {
    ...report,
    truth,
    tombstones,
    conflicts,
    history: [...flashcardHistory, ...quizHistory],
    written: written.size,
    devices,
  };
}

/** Drop what legitimately differs between two stores (clocks and version numbers) before comparing them. */
export function comparable(value) {
  if (Array.isArray(value)) return value.map(comparable);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (['version', 'at', 'createdAt', 'resolvedAt', 'deletedAt'].includes(key)) continue;
      out[key] = comparable(value[key]);
    }
    return out;
  }
  return value;
}
