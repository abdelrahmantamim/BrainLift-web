/**
 * In-memory stand-in for `@/sync`, for unit tests of the flashcard screens:
 *
 *   const fake = vi.hoisted(() => ({ current: null as unknown as FakeSync }));
 *   vi.mock('@/sync', async () => {
 *     const { createFakeSync } = await import('@/components/flashcards/testing/fakeSync');
 *     fake.current = createFakeSync();
 *     return fake.current.module;
 *   });
 *
 * It follows the contract (mutations resolve once "durable", hooks re-render
 * after every change, drafts are read asynchronously and report `ready`) but
 * keeps everything in plain maps. It is not the sync engine and tests nothing
 * about merging; the screens are also run against the real engine elsewhere.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type {
  Card,
  CardPatch,
  ConflictSection,
  Deck,
  DeckPatch,
  FlashcardSessionInput,
  Live,
  NewCardInput,
  NewDeckInput,
  ReviewQuality,
  SyncApi,
  SyncConflict,
  SyncStatus,
} from '@/sync/contract';
import { calculateSpacedRepetition, isDueAt, ratingFromQuality } from '@/utils/spacedRepetition';

export interface FakeResumeItem {
  kind: 'quiz' | 'flashcards';
  id: string;
  title: string;
  detail: string;
  href: string;
  updatedAt: number;
}

type DeckRow = Omit<Deck, 'cardCount' | 'dueCount' | 'conflictCount'>;

export interface FakeCall {
  name: string;
  args: unknown[];
}

export interface SeedCard {
  id?: string;
  question: string;
  answer: string;
  citation?: string | null;
  nextDue?: string | null;
  easeFactor?: number;
  interval?: number;
  repetitions?: number;
  conflictId?: string | null;
}

export interface SeedDeck {
  id?: string;
  name: string;
  category?: string | null;
  tags?: string[];
  pending?: boolean;
  cards?: SeedCard[];
}

let counter = 0;
const nextId = (prefix: string): string => {
  counter += 1;
  return `${prefix}-${counter.toString().padStart(4, '0')}`;
};

const NO_ITEMS: never[] = [];

const clone = <T,>(value: T): T => (value === undefined ? value : (structuredClone(value) as T));

export function createFakeSync() {
  const decks = new Map<string, DeckRow>();
  const cards = new Map<string, Card>();
  const trash = new Map<string, Card>();
  const drafts = new Map<string, unknown>();
  const calls: FakeCall[] = [];
  let conflicts: SyncConflict[] = [];
  let resume: FakeResumeItem[] = [];
  let online = true;
  let now: () => number = () => Date.now();
  let failNext: { name: string; error: Error } | null = null;

  let version = 0;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const bump = () => {
    version += 1;
    for (const listener of [...listeners]) listener();
  };
  const getVersion = () => version;

  const record = (name: string, ...args: unknown[]) => {
    calls.push({ name, args: clone(args) });
    if (failNext && failNext.name === name) {
      const { error } = failNext;
      failNext = null;
      throw error;
    }
  };

  const deckCards = (deckId: string): Card[] =>
    [...cards.values()].filter((card) => card.deckId === deckId).sort((a, b) => a.position - b.position);

  const toDeck = (row: DeckRow): Deck => {
    const own = deckCards(row.id);
    return {
      ...row,
      tags: row.tags.slice(),
      cardCount: own.length,
      dueCount: own.filter((card) => isDueAt(card.nextDue, now())).length,
      conflictCount: conflicts.filter((conflict) => conflict.entityId === row.id || conflict.deckId === row.id).length,
    };
  };

  const makeCard = (deckId: string, input: NewCardInput, id: string, position: number): Card => ({
    id,
    deckId,
    question: input.question,
    answer: input.answer,
    citation: input.citation ?? null,
    position,
    easeFactor: 2.5,
    interval: 0,
    repetitions: 0,
    nextDue: null,
    lastReviewed: null,
    createdAt: new Date(now()).toISOString(),
    pending: false,
    conflictId: null,
  });

  const api: SyncApi = {
    start: async () => {},
    stop: async () => {},
    requestSync: () => {
      record('requestSync');
    },
    decks: {
      create: async (input: NewDeckInput) => {
        record('decks.create', input);
        const id = nextId('deck');
        decks.set(id, {
          id,
          name: input.name,
          category: input.category ?? null,
          tags: (input.tags ?? []).slice(),
          language: null,
          fileId: null,
          fileName: null,
          createdAt: new Date(now()).toISOString(),
          lastReviewed: null,
          pending: false,
        });
        (input.cards ?? []).forEach((card, index) => {
          const cardId = nextId('card');
          cards.set(cardId, makeCard(id, card, cardId, index + 1));
        });
        bump();
        return toDeck(decks.get(id)!);
      },
      update: async (id: string, patch: DeckPatch) => {
        record('decks.update', id, patch);
        const row = decks.get(id);
        if (!row) return;
        decks.set(id, { ...row, ...clone(patch) });
        bump();
      },
      remove: async (id: string) => {
        record('decks.remove', id);
        decks.delete(id);
        for (const card of deckCards(id)) {
          trash.set(card.id, card);
          cards.delete(card.id);
        }
        bump();
      },
      get: async (id: string) => {
        const row = decks.get(id);
        return row ? toDeck(row) : null;
      },
    },
    cards: {
      create: async (deckId: string, input: NewCardInput, options?: { id?: string; afterCardId?: string | null }) => {
        record('cards.create', deckId, input, options);
        const id = options?.id ?? nextId('card');
        const siblings = deckCards(deckId);
        let position: number;
        if (options?.afterCardId === null) {
          position = siblings.length > 0 ? siblings[0].position - 1 : 1;
        } else {
          const at = options?.afterCardId ? siblings.findIndex((card) => card.id === options.afterCardId) : -1;
          if (at === -1) position = siblings.length > 0 ? siblings[siblings.length - 1].position + 1 : 1;
          else if (at === siblings.length - 1) position = siblings[at].position + 1;
          else position = (siblings[at].position + siblings[at + 1].position) / 2;
        }
        const restored = trash.get(id);
        trash.delete(id);
        // Re-creating a deleted card under its old id brings its schedule back (docs §5.2).
        const card: Card = restored
          ? { ...restored, deckId, question: input.question, answer: input.answer, citation: input.citation ?? null, position }
          : makeCard(deckId, input, id, position);
        cards.set(id, card);
        bump();
        return clone(card);
      },
      update: async (id: string, patch: CardPatch) => {
        record('cards.update', id, patch);
        const card = cards.get(id);
        if (!card) return;
        cards.set(id, { ...card, ...clone(patch) });
        bump();
      },
      remove: async (id: string) => {
        record('cards.remove', id);
        const card = cards.get(id);
        if (!card) return;
        trash.set(id, card);
        cards.delete(id);
        bump();
      },
      setOrder: async (deckId: string, orderedCardIds: string[]) => {
        record('cards.setOrder', deckId, orderedCardIds);
        const own = deckCards(deckId);
        const mentioned = orderedCardIds.filter((id) => own.some((card) => card.id === id));
        const rest = own.filter((card) => !mentioned.includes(card.id)).map((card) => card.id);
        [...mentioned, ...rest].forEach((id, index) => {
          cards.set(id, { ...cards.get(id)!, position: index + 1 });
        });
        bump();
      },
      review: async (cardId: string, quality: ReviewQuality) => {
        record('cards.review', cardId, quality);
        const card = cards.get(cardId);
        if (!card) throw new Error('Card not found');
        const next = calculateSpacedRepetition(card.easeFactor, card.interval, card.repetitions, ratingFromQuality(quality));
        const reviewedAt = new Date(now()).toISOString();
        const due = new Date(now());
        due.setDate(due.getDate() + next.interval);
        const updated: Card = {
          ...card,
          easeFactor: next.easeFactor,
          interval: next.interval,
          repetitions: next.repetitions,
          nextDue: due.toISOString(),
          lastReviewed: reviewedAt,
        };
        cards.set(cardId, updated);
        const row = decks.get(card.deckId);
        if (row) decks.set(row.id, { ...row, lastReviewed: reviewedAt });
        bump();
        return clone(updated);
      },
      list: async (deckId: string) => clone(deckCards(deckId)),
    },
    quizzes: {
      create: async () => {
        throw new Error('not implemented in the fake');
      },
      update: async () => {},
      remove: async () => {},
      get: async () => null,
      recordAttempt: async () => {},
    },
    sessions: {
      completeFlashcards: async (input: FlashcardSessionInput) => {
        record('sessions.completeFlashcards', input);
      },
    },
    conflicts: {
      resolve: async (conflictId: string) => {
        conflicts = conflicts.filter((conflict) => conflict.id !== conflictId);
        bump();
      },
      history: async () => [],
      restore: async () => {},
    },
    uploads: {
      enqueue: async () => [],
      retry: async () => {},
      remove: async () => {},
    },
    drafts: {
      get: async <T,>(key: string) => clone(drafts.get(key)) as T | undefined,
      set: async <T,>(key: string, value: T) => {
        // Stored at call time, like the engine's in-memory copy: later calls win.
        drafts.set(key, clone(value));
      },
      remove: async (key: string) => {
        drafts.delete(key);
      },
    },
  };

  // ───────────────────────────── hooks ─────────────────────────────

  function useVersioned<T>(compute: () => T): T {
    const current = useSyncExternalStore(subscribe, getVersion, getVersion);
    const cache = useRef<{ version: number; value: T } | null>(null);
    if (!cache.current || cache.current.version !== current) {
      cache.current = { version: current, value: compute() };
    }
    return cache.current.value;
  }

  const useDecks = (): Live<Deck[]> =>
    useVersioned(() => ({ data: [...decks.values()].map(toDeck), loading: false }));

  const useDeck = (id: string | undefined): Live<Deck | null> => {
    const all = useVersioned(() => new Map([...decks.values()].map((row) => [row.id, toDeck(row)])));
    const cache = useRef<{ source: unknown; id: string | undefined; value: Live<Deck | null> } | null>(null);
    if (!cache.current || cache.current.source !== all || cache.current.id !== id) {
      cache.current = { source: all, id, value: { data: (id && all.get(id)) || null, loading: false } };
    }
    return cache.current.value;
  };

  const useDeckCards = (deckId: string | undefined): Live<Card[]> => {
    const marker = useVersioned(() => ({}));
    const cache = useRef<{ source: unknown; deckId: string | undefined; value: Live<Card[]> } | null>(null);
    if (!cache.current || cache.current.source !== marker || cache.current.deckId !== deckId) {
      cache.current = { source: marker, deckId, value: { data: deckId ? clone(deckCards(deckId)) : [], loading: false } };
    }
    return cache.current.value;
  };

  const useConflicts = (scope: ConflictSection | { deckId: string }): SyncConflict[] => {
    const all = useVersioned(() => conflicts);
    const scopeKey = typeof scope === 'string' ? scope : `deck:${scope.deckId}`;
    const cache = useRef<{ source: unknown; key: string; value: SyncConflict[] } | null>(null);
    if (!cache.current || cache.current.source !== all || cache.current.key !== scopeKey) {
      const value =
        typeof scope === 'string'
          ? all.filter((conflict) => conflict.section === scope)
          : all.filter((conflict) => conflict.entityId === scope.deckId || conflict.deckId === scope.deckId);
      cache.current = { source: all, key: scopeKey, value };
    }
    return cache.current.value;
  };

  const useSyncStatus = (): SyncStatus =>
    useVersioned(() => ({
      state: online ? 'saved' : 'offline',
      online,
      pendingChanges: 0,
      pendingUploads: 0,
      needsAttention: 0,
      lastSyncedAt: null,
    }));

  const useOnline = (): boolean => useVersioned(() => online);

  function useDraft<T>(key: string, initial: T) {
    const initialRef = useRef(initial);
    const [state, setState] = useState<{ key: string; value: T; ready: boolean }>({ key, value: initial, ready: false });

    useEffect(() => {
      let alive = true;
      setState({ key, value: initialRef.current, ready: false });
      void Promise.resolve().then(() => {
        if (!alive) return;
        const stored = drafts.get(key);
        setState({ key, value: stored === undefined ? initialRef.current : (clone(stored) as T), ready: true });
      });
      return () => {
        alive = false;
      };
    }, [key]);

    const setValue = useCallback(
      (next: T | ((previous: T) => T)) => {
        setState((previous) => {
          if (previous.key !== key || !previous.ready) return previous;
          const value = typeof next === 'function' ? (next as (previous: T) => T)(previous.value) : next;
          drafts.set(key, clone(value));
          return { ...previous, value };
        });
      },
      [key],
    );

    const clear = useCallback(() => {
      drafts.delete(key);
      setState((previous) => (previous.key === key ? { ...previous, value: initialRef.current } : previous));
    }, [key]);

    const current = state.key === key ? state : { key, value: initial, ready: false };
    return { value: current.value, setValue, clear, ready: current.ready };
  }

  const useResumeItems = (): FakeResumeItem[] => useVersioned(() => resume);
  const setResumeItem = (item: FakeResumeItem): void => {
    resume = [...resume.filter((entry) => !(entry.kind === item.kind && entry.id === item.id)), item];
    bump();
  };
  const clearResumeItem = (kind: FakeResumeItem['kind'], id: string): void => {
    if (!resume.some((entry) => entry.kind === kind && entry.id === id)) return;
    resume = resume.filter((entry) => !(entry.kind === kind && entry.id === id));
    bump();
  };

  // ───────────────────────────── test controls ─────────────────────────────

  function seedDeck(seed: SeedDeck): string {
    const id = seed.id ?? nextId('deck');
    decks.set(id, {
      id,
      name: seed.name,
      category: seed.category ?? null,
      tags: (seed.tags ?? []).slice(),
      language: null,
      fileId: null,
      fileName: null,
      createdAt: new Date(now()).toISOString(),
      lastReviewed: null,
      pending: seed.pending ?? false,
    });
    (seed.cards ?? []).forEach((card, index) => {
      const cardId = card.id ?? nextId('card');
      cards.set(cardId, {
        ...makeCard(id, card, cardId, index + 1),
        nextDue: card.nextDue ?? null,
        easeFactor: card.easeFactor ?? 2.5,
        interval: card.interval ?? 0,
        repetitions: card.repetitions ?? 0,
        conflictId: card.conflictId ?? null,
      });
    });
    bump();
    return id;
  }

  return {
    module: {
      sync: api,
      useDecks,
      useDeck,
      useDeckCards,
      useQuizzes: () => ({ data: [], loading: false }),
      useQuiz: () => ({ data: null, loading: false }),
      useConflicts,
      useSyncStatus,
      useOnline,
      useUploadQueue: () => [],
      useDraft,
      useResumeItems,
      setResumeItem,
      clearResumeItem,
      useAttentionItems: () => NO_ITEMS,
      dismissAttentionItem: async () => {},
      onUploadComplete: () => () => {},
    },
    api,
    calls,
    callsTo: (name: string): FakeCall[] => calls.filter((call) => call.name === name),
    clearCalls: () => {
      calls.length = 0;
    },
    seedDeck,
    /** The deck's cards in order, straight from the store. */
    cardsOf: (deckId: string): Card[] => clone(deckCards(deckId)),
    deck: (deckId: string): Deck | null => {
      const row = decks.get(deckId);
      return row ? toDeck(row) : null;
    },
    allDecks: (): Deck[] => [...decks.values()].map(toDeck),
    drafts,
    resumeItems: (): FakeResumeItem[] => resume,
    setOnline: (value: boolean) => {
      online = value;
      bump();
    },
    setConflicts: (value: SyncConflict[]) => {
      conflicts = value;
      bump();
    },
    setNow: (clock: () => number) => {
      now = clock;
    },
    /** Makes the next call of `name` (e.g. 'cards.review') reject once. */
    failNextCall: (name: string, error: Error) => {
      failNext = { name, error };
    },
    /** Change a deck or card as another device would: no call is logged. */
    remote: {
      updateDeck: (id: string, patch: DeckPatch) => {
        const row = decks.get(id);
        if (row) decks.set(id, { ...row, ...clone(patch) });
        bump();
      },
      updateCard: (id: string, patch: Partial<Card>) => {
        const card = cards.get(id);
        if (card) cards.set(id, { ...card, ...clone(patch) });
        bump();
      },
      addCard: (deckId: string, seed: SeedCard, position?: number) => {
        const id = seed.id ?? nextId('card');
        const own = deckCards(deckId);
        const at = position ?? (own.length > 0 ? own[own.length - 1].position + 1 : 1);
        cards.set(id, makeCard(deckId, seed, id, at));
        bump();
        return id;
      },
      removeCard: (id: string) => {
        cards.delete(id);
        bump();
      },
      removeDeck: (id: string) => {
        decks.delete(id);
        for (const card of deckCards(id)) cards.delete(card.id);
        bump();
      },
      setOrder: (deckId: string, ids: string[]) => {
        ids.forEach((id, index) => {
          const card = cards.get(id);
          if (card && card.deckId === deckId) cards.set(id, { ...card, position: index + 1 });
        });
        bump();
      },
    },
    reset: () => {
      decks.clear();
      cards.clear();
      trash.clear();
      drafts.clear();
      calls.length = 0;
      conflicts = [];
      resume = [];
      online = true;
      now = () => Date.now();
      failNext = null;
      bump();
    },
  };
}

export type FakeSync = ReturnType<typeof createFakeSync>;
