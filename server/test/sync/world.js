/**
 * A tiny world for directed sync tests: one in-memory server, named devices,
 * and helpers that build operations the way a device would.
 */
import { createMemorySyncServer } from '../../sync/memoryServer.js';

export const USER = 'aaaaaaaa-0000-4000-8000-00000000000a';
export const OTHER_USER = 'bbbbbbbb-0000-4000-8000-00000000000b';

let sequence = 0;
/** A fresh UUID-shaped id, unique within the test run. */
export function uid() {
  sequence += 1;
  return `00000000-0000-4000-8000-${sequence.toString(16).padStart(12, '0')}`;
}

export const T = (minutes = 0) => new Date(Date.UTC(2026, 0, 1, 10, 0, 0) + minutes * 60_000).toISOString();

export function makeWorld(options = {}) {
  let tick = 0;
  const server = createMemorySyncServer({
    now: () => new Date(Date.UTC(2026, 5, 1) + (tick += 1) * 1000).toISOString(),
    ...options,
  });

  function device(name, userId = USER) {
    const send = async (ops) => (await server.push(userId, { deviceId: `id-${name}`, deviceLabel: name, ops })).results;
    const one = async (op) => (await send([op]))[0];
    return {
      name,
      send,
      put: (entity, id, patch, extra = {}) => one({ opId: uid(), kind: 'put', entity, id, patch, at: T(), ...extra }),
      patch: (entity, id, patch, base, extra = {}) => one({ opId: uid(), kind: 'patch', entity, id, patch, ...(base === undefined ? {} : { base }), at: T(), ...extra }),
      remove: (entity, id, base, extra = {}) => one({ opId: uid(), kind: 'delete', entity, id, ...(base === undefined ? {} : { base }), at: T(), ...extra }),
      review: (cardId, at, schedule = {}, quality = 4) => one({
        opId: uid(), kind: 'review', id: cardId, quality, at,
        schedule: { easeFactor: 2.6, interval: 3, repetitions: 1, nextDue: T(60 * 24 * 3), ...schedule },
      }),
      resolve: (conflictId, choice) => one({ opId: uid(), kind: 'resolve', conflictId, choice, at: T() }),
    };
  }

  const pull = (userId = USER, query = { cursor: 0 }) => server.pull(userId, query);
  async function live(entity, id, userId = USER) {
    const { changes } = await pull(userId);
    const change = changes.find((item) => item.entity === entity && item.id === id);
    return change && !change.deleted ? change.data : null;
  }
  async function trashed(entity, id, userId = USER) {
    const { changes } = await pull(userId);
    const change = changes.find((item) => item.entity === entity && item.id === id);
    return change && change.deleted ? change.data : null;
  }
  const conflicts = async (userId = USER) => (await pull(userId)).conflicts;
  const history = async (query = { section: 'flashcards' }, userId = USER) => (await server.history(userId, query)).entries;

  /** A deck with cards, created by device `A` and known to everyone. */
  async function seedDeck(cards = [['Q1', 'A1']], deck = {}) {
    const a = device('A');
    const deckId = uid();
    await a.put('deck', deckId, { name: 'Biology', category: 'science', tags: ['exam'], ...deck });
    const cardIds = [];
    for (let i = 0; i < cards.length; i += 1) {
      const cardId = uid();
      cardIds.push(cardId);
      await a.put('card', cardId, { deckId, question: cards[i][0], answer: cards[i][1], position: i + 1 });
    }
    return { deckId, cardIds };
  }

  async function seedQuiz(questions, quiz = {}) {
    const quizId = uid();
    await device('A').put('quiz', quizId, {
      title: 'Cells',
      description: 'Chapter 1',
      questions: questions || [q('q1', 'One?'), q('q2', 'Two?'), q('q3', 'Three?')],
      tags: [],
      difficulty: 'medium',
      ...quiz,
    });
    return quizId;
  }

  return { server, device, pull, live, trashed, conflicts, history, seedDeck, seedQuiz, state: () => server._state.users.get(USER) };
}

export const q = (id, question, extra = {}) => ({ id, question, options: ['yes', 'no'], correctAnswer: 0, explanation: null, ...extra });
