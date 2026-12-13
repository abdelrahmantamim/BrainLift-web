export interface BlockedUser {
  /** Id of the blocklist entry. */
  id: string;
  /** The blocked account; what DELETE /user/blocklist/:blockedUserId takes. */
  blockedUserId: string;
  email: string | null;
  name: string | null;
  avatarUrl: string | null;
  reason: string | null;
  blockedAt: string | null;
  /** Added on this screen and not confirmed by the server yet. */
  pending?: boolean;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

/**
 * Reads one entry of GET /user/blocklist. The flat fields are the contract;
 * the nested `blocked_user` object older servers sent is read as a fallback,
 * and any field may be null (a blocked account can since have been deleted).
 */
export function normalizeBlockedUser(raw: unknown): BlockedUser | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const nestedRaw = row.blocked_user ?? row.blockedUser;
  const nested = nestedRaw && typeof nestedRaw === 'object' ? (nestedRaw as Record<string, unknown>) : {};

  const blockedUserId = text(row.blockedUserId) ?? text(row.blocked_user_id) ?? text(nested.id);
  const id = text(row.id) ?? blockedUserId;
  if (!id || !blockedUserId) return null;

  return {
    id,
    blockedUserId,
    email: text(row.email) ?? text(nested.email),
    name: text(row.name) ?? text(nested.full_name) ?? text(nested.name),
    avatarUrl: text(row.avatarUrl) ?? text(row.avatar_url) ?? text(nested.avatar_url) ?? text(nested.avatarUrl),
    reason: text(row.reason),
    blockedAt: text(row.blockedAt) ?? text(row.blocked_at),
  };
}

export function parseBlocklist(data: unknown): BlockedUser[] {
  const list = (data as { blockedUsers?: unknown } | null)?.blockedUsers;
  if (!Array.isArray(list)) return [];
  return list.map(normalizeBlockedUser).filter((user): user is BlockedUser => user !== null);
}
