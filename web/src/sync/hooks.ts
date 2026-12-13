/**
 * React bindings. Every hook reads a snapshot of the local store through
 * `useSyncExternalStore`, so it re-renders when this tab, another tab or
 * background sync changes what it shows — and only then.
 */
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { Card, ConflictSection, Deck, Live, QueuedUpload, Quiz, SyncConflict, SyncStatus } from './contract';
import { DRAFT_ABSENT, DRAFT_NOT_READY, syncClient, type ResumeItem } from './client';
import type { AttentionItem, Topic } from './engine';

const subscribers: Record<Topic, (listener: () => void) => () => void> = {
  data: (listener) => syncClient.subscribe('data', listener),
  status: (listener) => syncClient.subscribe('status', listener),
  uploads: (listener) => syncClient.subscribe('uploads', listener),
  drafts: (listener) => syncClient.subscribe('drafts', listener),
};

function useSnapshot<T>(topic: Topic, read: () => T): T {
  return useSyncExternalStore(subscribers[topic], read, read);
}

export function useDecks(): Live<Deck[]> {
  return useSnapshot('data', () => syncClient.liveDecks());
}

export function useDeck(id: string | undefined): Live<Deck | null> {
  return useSnapshot('data', () => syncClient.liveDeck(id));
}

export function useDeckCards(deckId: string | undefined): Live<Card[]> {
  return useSnapshot('data', () => syncClient.liveCards(deckId));
}

export function useQuizzes(): Live<Quiz[]> {
  return useSnapshot('data', () => syncClient.liveQuizzes());
}

export function useQuiz(id: string | undefined): Live<Quiz | null> {
  return useSnapshot('data', () => syncClient.liveQuiz(id));
}

export function useConflicts(scope: ConflictSection | { deckId: string }): SyncConflict[] {
  const deckId = typeof scope === 'string' ? undefined : scope.deckId;
  const section = typeof scope === 'string' ? scope : undefined;
  return useSnapshot('data', () => syncClient.openConflicts(section ?? { deckId: deckId as string }));
}

export function useSyncStatus(): SyncStatus {
  return useSnapshot('status', () => syncClient.status());
}

export function useOnline(): boolean {
  return useSnapshot('status', () => syncClient.status().online);
}

export function useUploadQueue(): QueuedUpload[] {
  return useSnapshot('uploads', () => syncClient.uploadList());
}

/** Changes the server permanently refused. They stay on the device until dismissed. */
export function useAttentionItems(): AttentionItem[] {
  return useSnapshot('data', () => syncClient.attentionItems());
}

export function useDraft<T>(
  key: string,
  initial: T,
): { value: T; setValue: (next: T | ((previous: T) => T)) => void; clear: () => void; ready: boolean } {
  const snapshot = useSnapshot('drafts', () => syncClient.draftSnapshot(key));
  const ready = snapshot !== DRAFT_NOT_READY;
  const value = typeof snapshot === 'symbol' ? initial : (snapshot.value as T);

  // `setValue` keeps one identity per key; it reads the newest `initial` only as the fallback for a functional update.
  const initialRef = useRef(initial);
  useEffect(() => {
    initialRef.current = initial;
  });

  const setValue = useCallback(
    (next: T | ((previous: T) => T)) => {
      const stored = syncClient.draftSnapshot(key);
      // Nothing is written before the stored value has been read: writing the
      // initial value first is exactly how a restored draft would get lost.
      if (stored === DRAFT_NOT_READY) return;
      const previous = stored === DRAFT_ABSENT ? initialRef.current : (stored.value as T);
      syncClient.setDraft(key, typeof next === 'function' ? (next as (previous: T) => T)(previous) : next);
    },
    [key],
  );
  const clear = useCallback(() => syncClient.clearDraft(key), [key]);

  return useMemo(() => ({ value, setValue, clear, ready }), [value, setValue, clear, ready]);
}

export function useResumeItems(): ResumeItem[] {
  return useSnapshot('drafts', () => syncClient.resumeItems());
}
