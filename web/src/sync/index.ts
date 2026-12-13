/**
 * Offline-first data layer — the only module screens import from.
 * Behaviour: docs/OFFLINE_SYNC.md. API: ./contract.ts.
 */
import { syncClient, type ResumeItem } from './client';
import type { SyncApi } from './contract';

export type * from './contract';
export type { ResumeItem } from './client';
export type { AttentionItem } from './engine';
export { SyncError } from './types';

export const sync: SyncApi = syncClient;

export {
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
} from './hooks';

/** Dashboard "Continue where you left off": set while something is in progress, cleared when it is finished. */
export function setResumeItem(item: ResumeItem): void {
  syncClient.setResumeItem(item);
}

export function clearResumeItem(kind: ResumeItem['kind'], id: string): void {
  syncClient.clearResumeItem(kind, id);
}

/** Removes a change the server refused from the "needs attention" list. */
export function dismissAttentionItem(id: string): Promise<void> {
  return syncClient.dismissAttention(id);
}

/** Runs `listener` (in every tab) each time a queued file upload has reached the server. */
export function onUploadComplete(listener: () => void): () => void {
  return syncClient.onUploadComplete(listener);
}
