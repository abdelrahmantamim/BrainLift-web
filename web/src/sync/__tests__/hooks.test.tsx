import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { syncClient } from '../client';
import {
  clearResumeItem,
  dismissAttentionItem,
  onUploadComplete,
  setResumeItem,
  sync,
  useAttentionItems,
  useConflicts,
  useDeck,
  useDeckCards,
  useDecks,
  useDraft,
  useOnline,
  useQuiz,
  useQuizzes,
  useResumeItems,
  useSyncStatus,
  useUploadQueue,
} from '../index';
import { FakeBrowser, FakeTab, Link, USER_A, USER_B, createMemorySyncServer, resetUploads, settle, type MemorySyncServer } from './harness';

let browser: FakeBrowser;
let tab: FakeTab;
let link: Link;
let server: MemorySyncServer;
let signedIn: string | null;

/** Runs the engine's timers (they are on the fake clock) and lets the result reach React. */
async function tick(ms = 0): Promise<void> {
  await act(async () => {
    browser.clock.advance(ms);
    await settle();
  });
}

function configure(options: { autoSync?: boolean } = {}): void {
  tab = browser.tab();
  link = new Link(server, () => signedIn);
  syncClient.configure({ transport: link, platform: tab, idbFactory: browser.idb, deviceId: 'device-hooks', deviceLabel: 'Chrome on Windows', autoSync: options.autoSync ?? true });
}

beforeEach(() => {
  resetUploads();
  browser = new FakeBrowser();
  server = createMemorySyncServer();
  signedIn = USER_A;
  configure();
});

afterEach(async () => {
  // Unmount first: nothing should be listening when the engine shuts down.
  cleanup();
  await sync.stop({ flushTimeoutMs: 0 });
  syncClient.configure({});
});

describe('before sign-in and after sign-out', () => {
  it('hooks report loading and empty lists, and writes are refused', async () => {
    const { result } = renderHook(() => ({
      decks: useDecks(),
      deck: useDeck('x'),
      cards: useDeckCards('x'),
      quizzes: useQuizzes(),
      quiz: useQuiz('x'),
      conflicts: useConflicts('flashcards'),
      status: useSyncStatus(),
      uploads: useUploadQueue(),
      resume: useResumeItems(),
      attention: useAttentionItems(),
      draft: useDraft('k', 'initial'),
    }));
    expect(result.current.decks).toEqual({ data: [], loading: true });
    expect(result.current.deck).toEqual({ data: null, loading: true });
    expect(result.current.cards).toEqual({ data: [], loading: true });
    expect(result.current.quizzes).toEqual({ data: [], loading: true });
    expect(result.current.quiz).toEqual({ data: null, loading: true });
    expect(result.current.conflicts).toEqual([]);
    expect(result.current.uploads).toEqual([]);
    expect(result.current.resume).toEqual([]);
    expect(result.current.attention).toEqual([]);
    expect(result.current.status).toMatchObject({ state: 'saved', pendingChanges: 0, pendingUploads: 0 });
    expect(result.current.draft).toMatchObject({ value: 'initial', ready: false });

    await expect(sync.decks.create({ name: 'x' })).rejects.toMatchObject({ code: 'not_started' });
    await expect(sync.drafts.set('k', 1)).rejects.toMatchObject({ code: 'not_started' });
    await expect(sync.start('')).rejects.toMatchObject({ code: 'invalid' });
    expect(() => sync.requestSync()).not.toThrow();
  });

  it('a mutation made while the database is still opening waits for it', async () => {
    const starting = sync.start(USER_A);
    const deck = await sync.decks.create({ name: 'Early' });
    await starting;
    expect((await sync.decks.get(deck.id))!.name).toBe('Early');
  });
});

describe('live data', () => {
  it('stays "loading" on a device that holds nothing until the first sync attempt, then lists what the server has', async () => {
    const other = new Link(server, () => USER_A);
    await other.push(USER_A, {
      deviceId: 'device-other',
      deviceLabel: 'Safari on iPhone',
      ops: [{ opId: '99999999-0000-4000-8000-000000000001', kind: 'put', entity: 'deck', id: '99999999-0000-4000-8000-000000000002', patch: { name: 'From my phone' }, at: '2026-01-05T08:00:00.000Z' }],
    });

    const { result } = renderHook(() => useDecks());
    await act(() => sync.start(USER_A));
    expect(result.current).toEqual({ data: [], loading: true });

    await tick();
    expect(result.current.loading).toBe(false);
    expect(result.current.data).toMatchObject([{ name: 'From my phone', pending: false }]);
  });

  it('with no connection the first attempt ends at once: empty, not loading', async () => {
    browser.online = false;
    const { result } = renderHook(() => ({ decks: useDecks(), online: useOnline(), status: useSyncStatus() }));
    await act(() => sync.start(USER_A));
    await tick();
    expect(result.current.decks).toEqual({ data: [], loading: false });
    expect(result.current.online).toBe(false);
    expect(result.current.status.state).toBe('offline');

    await act(async () => {
      browser.setOnline(true);
    });
    await tick();
    expect(result.current.online).toBe(true);
    expect(result.current.status.state).toBe('saved');
  });

  it('re-renders for local changes and for background sync, and only then', async () => {
    await sync.start(USER_A);
    await tick();
    let renders = 0;
    const data = renderHook(() => {
      renders += 1;
      return { decks: useDecks(), quizzes: useQuizzes() };
    });
    const status = renderHook(() => useSyncStatus());
    const result = { get current() { return { ...data.result.current, status: status.result.current }; } };
    const before = renders;

    let deckId = '';
    await act(async () => {
      deckId = (await sync.decks.create({ name: 'Biology', cards: [{ question: 'Q1', answer: 'A1' }, { question: 'Q2', answer: 'A2' }] })).id;
    });
    expect(result.current.decks.data).toMatchObject([{ id: deckId, name: 'Biology', cardCount: 2, pending: true }]);
    expect(result.current.status).toMatchObject({ state: 'saving', pendingChanges: 3 });
    expect(renders).toBeGreaterThan(before);

    // The debounced sync runs by itself.
    await tick(300);
    expect(result.current.status).toMatchObject({ state: 'saved', pendingChanges: 0 });
    expect(result.current.decks.data).toMatchObject([{ id: deckId, pending: false }]);
    expect(server._state.users.get(USER_A)!.entities.card.size).toBe(2);

    // A periodic sync that brings nothing new → the same objects, no re-render of the lists.
    const settled = renders;
    const snapshot = result.current;
    const pulls = link.pulls.length;
    await tick(31_000);
    expect(link.pulls.length).toBeGreaterThan(pulls);
    expect(renders).toBe(settled);
    expect(result.current.decks).toBe(snapshot.decks);
    expect(result.current.quizzes).toBe(snapshot.quizzes);
    expect(result.current.status.lastSyncedAt).toBeGreaterThan(snapshot.status.lastSyncedAt!);
  });

  it('useDeck, useDeckCards, useQuiz and useConflicts follow one item', async () => {
    await sync.start(USER_A);
    await tick();
    const deck = await sync.decks.create({ name: 'Deck', cards: [{ question: 'Q1', answer: 'A1' }] });
    const quiz = await sync.quizzes.create({ title: 'Quiz', questions: [{ question: 'q', options: ['a', 'b'], correctAnswer: 1 }] });
    const { result, rerender } = renderHook(({ deckId, quizId }: { deckId: string | undefined; quizId: string | undefined }) => ({ deck: useDeck(deckId), cards: useDeckCards(deckId), quiz: useQuiz(quizId), conflicts: useConflicts({ deckId: deckId ?? '' }) }), {
      initialProps: { deckId: deck.id as string | undefined, quizId: quiz.id as string | undefined },
    });
    expect(result.current.deck).toMatchObject({ loading: false, data: { name: 'Deck', cardCount: 1 } });
    expect(result.current.cards.data.map((card) => card.question)).toEqual(['Q1']);
    expect(result.current.quiz.data).toMatchObject({ title: 'Quiz', questions: [{ correctAnswer: 1 }] });
    expect(result.current.conflicts).toEqual([]);

    const [card] = result.current.cards.data;
    await act(async () => {
      await sync.cards.create(deck.id, { question: 'Q0', answer: 'A0' }, { afterCardId: null });
      await sync.cards.review(card.id, 5);
      await sync.quizzes.recordAttempt({ quizId: quiz.id, score: 50, totalQuestions: 1, answers: [], timeSpent: 3, startTime: '2026-01-05T09:00:00.000Z', endTime: '2026-01-05T09:00:03.000Z' });
    });
    expect(result.current.cards.data.map((item) => item.question)).toEqual(['Q0', 'Q1']);
    expect(result.current.cards.data[1].repetitions).toBe(1);
    expect(result.current.deck.data).toMatchObject({ cardCount: 2, dueCount: 1 });
    expect(result.current.quiz.data!.stats).toMatchObject({ attempts: 1, bestScore: 50 });

    await act(async () => {
      await sync.decks.remove(deck.id);
    });
    expect(result.current.deck).toEqual({ data: null, loading: false });
    expect(result.current.cards.data).toEqual([]);

    rerender({ deckId: undefined, quizId: undefined });
    expect(result.current.deck.data).toBeNull();
    expect(result.current.quiz.data).toBeNull();
  });

  it('shows refused changes until they are dismissed', async () => {
    await sync.start(USER_A);
    await tick();
    const { result } = renderHook(() => ({ attention: useAttentionItems(), status: useSyncStatus(), decks: useDecks() }));
    let deckId = '';
    await act(async () => {
      deckId = (await sync.decks.create({ name: 'Gone' })).id;
    });
    await tick(300);

    // Another device deletes the deck and the trash is emptied, so the server no longer knows it at all.
    await new Link(server, () => USER_A).push(USER_A, {
      deviceId: 'device-other',
      deviceLabel: 'Other',
      ops: [{ opId: '99999999-0000-4000-8000-0000000000aa', kind: 'delete', entity: 'deck', id: deckId, base: { name: 'Gone', category: null, cards: [] }, at: '2026-01-05T10:00:00.000Z' }],
    });
    server._state.users.get(USER_A)!.trash.clear();

    await act(async () => {
      await sync.decks.update(deckId, { name: 'Renamed too late' });
    });
    await tick(300);
    expect(result.current.status).toMatchObject({ needsAttention: 1, pendingChanges: 0 });
    expect(result.current.attention).toMatchObject([{ kind: 'patch', entity: 'deck', entityId: deckId }]);
    expect(result.current.attention[0].message).toMatch(/does not exist/);
    // The refused rename is not shown as if it had been saved.
    expect(result.current.decks.data.map((deck) => deck.name)).not.toContain('Renamed too late');

    await act(() => dismissAttentionItem(result.current.attention[0].id));
    expect(result.current.attention).toEqual([]);
    expect(result.current.status.needsAttention).toBe(0);
  });
});

describe('useDraft', () => {
  it('is not ready until the stored value has been read, and a write before that is dropped', async () => {
    // A previous visit left a draft behind.
    await sync.start(USER_A);
    await sync.drafts.set('chat:new', 'restored text');
    await sync.stop({ flushTimeoutMs: 0 });
    configure();

    const { result } = renderHook(() => useDraft('chat:new', ''));
    expect(result.current).toMatchObject({ value: '', ready: false });
    act(() => result.current.setValue('typed too early'));
    expect(result.current.value).toBe('');

    await act(() => sync.start(USER_A));
    expect(result.current).toMatchObject({ value: 'restored text', ready: true });
  });

  it('behaves like useState, survives unmount, and is on disk within 150 ms', async () => {
    await sync.start(USER_A);
    const first = renderHook(() => useDraft<{ answers: number[] }>('quiz:42', { answers: [] }));
    expect(first.result.current).toMatchObject({ value: { answers: [] }, ready: true });
    const { setValue } = first.result.current;

    act(() => first.result.current.setValue({ answers: [1] }));
    expect(first.result.current.value).toEqual({ answers: [1] });
    act(() => first.result.current.setValue((previous) => ({ answers: [...previous.answers, 3] })));
    expect(first.result.current.value).toEqual({ answers: [1, 3] });
    // Stable callbacks: safe in effect dependency lists.
    expect(first.result.current.setValue).toBe(setValue);
    first.unmount();

    const second = renderHook(() => useDraft<{ answers: number[] }>('quiz:42', { answers: [] }));
    expect(second.result.current.value).toEqual({ answers: [1, 3] });

    await tick(150);
    expect(await sync.drafts.get('quiz:42')).toEqual({ answers: [1, 3] });

    // The imperative API is durable as soon as its promise settles — no timer involved.
    await act(async () => {
      await sync.drafts.set('other', 'value');
      await sync.drafts.remove('other');
    });

    // The tab dies; a fresh page restores it from disk.
    second.unmount();
    browser.crashTab(tab);
    await sync.stop({ flushTimeoutMs: 0 });
    configure();
    await act(() => sync.start(USER_A));
    const third = renderHook(() => useDraft<{ answers: number[] }>('quiz:42', { answers: [] }));
    expect(third.result.current).toMatchObject({ value: { answers: [1, 3] }, ready: true });

    act(() => third.result.current.clear());
    expect(third.result.current.value).toEqual({ answers: [] });
    await tick(150);
    expect(await sync.drafts.get('quiz:42')).toBeUndefined();
  });

  it('belongs to one student: the next one on this browser starts from the initial value', async () => {
    await sync.start(USER_A);
    const { result } = renderHook(() => useDraft('chat:new', ''));
    act(() => result.current.setValue("A's message"));
    await act(() => sync.stop());
    expect(result.current).toMatchObject({ value: '', ready: false });

    signedIn = USER_B;
    configure();
    await act(() => sync.start(USER_B));
    expect(result.current).toMatchObject({ value: '', ready: true });
    act(() => result.current.setValue("B's message"));

    // Switching back without an explicit stop() still closes B first.
    signedIn = USER_A;
    await act(() => sync.start(USER_A));
    expect(result.current.value).toBe("A's message");
  });
});

describe('resume items and uploads', () => {
  it('lists what is in progress, newest first, until it is cleared', async () => {
    await sync.start(USER_A);
    const { result } = renderHook(() => useResumeItems());
    expect(result.current).toEqual([]);

    await act(async () => {
      setResumeItem({ kind: 'quiz', id: 'q1', title: 'Cell biology', detail: 'Question 3 of 10', href: '/quizzes/q1/take', updatedAt: 1_000 });
      setResumeItem({ kind: 'flashcards', id: 'd1', title: 'Verbs', detail: 'Card 5 of 20', href: '/flashcards/d1/study', updatedAt: 2_000 });
      await settle();
    });
    expect(result.current.map((item) => item.title)).toEqual(['Verbs', 'Cell biology']);
    const list = result.current;

    await act(async () => {
      setResumeItem({ kind: 'quiz', id: 'q1', title: 'Cell biology', detail: 'Question 4 of 10', href: '/quizzes/q1/take', updatedAt: 3_000 });
      await settle();
    });
    expect(result.current.map((item) => item.detail)).toEqual(['Question 4 of 10', 'Card 5 of 20']);
    expect(result.current).not.toBe(list);

    await act(async () => {
      clearResumeItem('quiz', 'q1');
      await settle();
    });
    expect(result.current.map((item) => item.id)).toEqual(['d1']);
  });

  it('useUploadQueue shows a file from "waiting" until the server has it, then tells the files list to refresh', async () => {
    browser.online = false;
    await sync.start(USER_A);
    await tick();
    let completed = 0;
    const off = onUploadComplete(() => {
      completed += 1;
    });
    const { result } = renderHook(() => ({ uploads: useUploadQueue(), status: useSyncStatus() }));

    await act(async () => {
      await sync.uploads.enqueue([new File(['abc'], 'notes.pdf', { type: 'application/pdf' })], { folderId: null });
    });
    expect(result.current.uploads).toMatchObject([{ name: 'notes.pdf', size: 3, status: 'waiting' }]);
    expect(result.current.status).toMatchObject({ state: 'offline', pendingUploads: 1 });

    await act(async () => {
      browser.setOnline(true);
    });
    await tick();
    await waitFor(() => expect(result.current.uploads).toEqual([]));
    expect(link.uploaded).toMatchObject([{ user: USER_A, name: 'notes.pdf' }]);
    expect(completed).toBe(1);
    expect(result.current.status).toMatchObject({ state: 'saved', pendingUploads: 0 });
    off();
  });
});
