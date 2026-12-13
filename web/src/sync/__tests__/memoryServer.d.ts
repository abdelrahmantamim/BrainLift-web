/**
 * Types for the server's in-memory sync server (plain ESM JavaScript), which
 * the engine tests import by relative path so they run against the real merge
 * rules.
 */
declare module '*/server/sync/memoryServer.js' {
  import type { Change, HistoryQuery, PullResponse, PushRequest, PushResponse, WireHistoryEntry } from '@/sync/types';

  export interface MemoryUserState {
    seq: number;
    entities: Record<'deck' | 'card' | 'quiz', Map<string, { data: Record<string, unknown>; version: number }>>;
    trash: Map<string, { entity: string; id: string; data: Record<string, unknown>; version: number }>;
    conflicts: Map<string, { id: string; status: string; entity: string; entityId: string; candidates: Array<{ id: string; deleted: boolean; data: Record<string, unknown> }> }>;
    history: Array<{ id: string; entity: string; entityId: string; reason: string; data: Record<string, unknown> }>;
    ops: Map<string, { status: string }>;
    reviewLog: Array<{ id: string; cardId: string; reviewedAt: string }>;
    attempts: Map<string, { quizId: string; score: number; completedAt: string }>;
  }

  export interface MemorySyncServer {
    push(userId: string, body: PushRequest): Promise<PushResponse>;
    pull(userId: string, query: { cursor?: number; limit?: number }): Promise<PullResponse>;
    history(userId: string, query: HistoryQuery): Promise<{ entries: WireHistoryEntry[] }>;
    restore(userId: string, historyId: string): Promise<{ records: Change[] }>;
    _state: {
      users: Map<string, MemoryUserState>;
      owners: Map<string, string>;
      effects: { sessions: Array<Record<string, unknown>>; attempts: Array<Record<string, unknown>> };
    };
  }

  export function createMemorySyncServer(options?: {
    now?: () => string;
    newId?: () => string;
    fileOwned?: (userId: string, fileId: string) => boolean;
  }): MemorySyncServer;
}
