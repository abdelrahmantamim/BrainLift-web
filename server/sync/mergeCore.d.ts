/** Types for the parts of `mergeCore.js` that code outside the server may use. */

export type SyncEntity = 'deck' | 'card' | 'quiz';
export type FieldClass = 'content' | 'set' | 'list' | 'order' | 'schedule' | 'fixed';

export const ENTITIES: SyncEntity[];
export const OP_KINDS: string[];
export const EVENT_KINDS: string[];
export const FIELD_CLASSES: Record<SyncEntity, Record<string, FieldClass>>;
/** The content and list fields of each entity: what "a copy" means when copies are compared. */
export const COPY_FIELDS: Record<SyncEntity, string[]>;

export function isUuid(value: unknown): value is string;
export function sectionOf(entity: SyncEntity): 'flashcards' | 'quizzes';
export function clone<T>(value: T): T;
/** `null`, `undefined` and a missing key are equal; key order is irrelevant; array order and strings are exact. */
export function deepEqual(a: unknown, b: unknown): boolean;
/** A UUID-shaped id that is a pure function of its arguments. */
export function deriveId(...parts: string[]): string;
export function normalizeTags(tags: unknown): string[];
export function normalizeQuestions(list: unknown): Array<Record<string, unknown> & { id: string }>;
export function normalizeData(entity: SyncEntity, raw: unknown): Record<string, unknown>;
export function contentOf(entity: SyncEntity, data: unknown): Record<string, unknown>;
export function mergeTags(current: unknown, incoming: unknown, base: unknown): string[];
export function mergeQuestions(
  current: unknown,
  incoming: unknown,
  base: unknown,
): { conflict: boolean; value: Array<Record<string, unknown> & { id: string }> };
/** `null` when the operation is well-formed, otherwise `{ code: 'VALIDATION', message }`. */
export function validateOp(op: unknown): { code: string; message: string } | null;
