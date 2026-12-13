import React, { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, UserX } from 'lucide-react';
import toast from 'react-hot-toast';
import api from '@/services/api';
import { useOnline } from '@/sync';
import { OfflineNotice } from '@/components/sync/OfflineNotice';
import { QUIET, messageOf, statusOf } from './request';
import { parseBlocklist, type BlockedUser } from './blocklist';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function formatDate(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

type LoadState = 'idle' | 'loading' | 'ready' | 'error';

export const BlocklistSection: React.FC = () => {
  const online = useOnline();
  const [users, setUsers] = useState<BlockedUser[]>([]);
  const [loadState, setLoadState] = useState<LoadState>('idle');
  const [loadError, setLoadError] = useState<string | null>(null);

  const [email, setEmail] = useState('');
  const [reason, setReason] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [isAdding, setIsAdding] = useState(false);

  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Only the most recent list request may write the list, so a slow first
  // load cannot overwrite the result of a refresh that followed an action.
  const requestSeq = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** `background` keeps the current rows on screen and reports nothing if it fails. */
  const load = useCallback(async (options?: { background?: boolean }) => {
    const seq = ++requestSeq.current;
    if (!options?.background) {
      setLoadState('loading');
      setLoadError(null);
    }
    try {
      const { data } = await api.get('/user/blocklist', QUIET);
      if (!mounted.current || seq !== requestSeq.current) return;
      setUsers(parseBlocklist(data));
      setLoadState('ready');
      setLoadError(null);
    } catch (error) {
      if (!mounted.current || seq !== requestSeq.current) return;
      if (options?.background) return;
      setLoadError(messageOf(error, 'Your blocked users could not be loaded.'));
      setLoadState('error');
    }
  }, []);

  // Loads on open and again when a connection returns after a load that
  // could not happen. Offline nothing is requested, so nothing can fail.
  useEffect(() => {
    if (!online) return;
    if (loadState === 'idle' || loadState === 'error') void load();
    // loadState is read, not watched: a failed load must not retry itself in a loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online, load]);

  const handleAdd = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!online || isAdding) return;

    const userEmail = email.trim().toLowerCase();
    if (!userEmail) {
      setFormError('Enter the email address of the account to block.');
      return;
    }
    if (!EMAIL_PATTERN.test(userEmail)) {
      setFormError('Enter a valid email address, like name@example.com.');
      return;
    }
    if (users.some((user) => !user.pending && user.email?.toLowerCase() === userEmail)) {
      setFormError('This user is already blocked.');
      return;
    }

    const note = reason.trim();
    const provisional: BlockedUser = {
      id: `pending:${userEmail}`,
      blockedUserId: '',
      email: userEmail,
      name: null,
      avatarUrl: null,
      reason: note || null,
      blockedAt: new Date().toISOString(),
      pending: true,
    };

    setFormError(null);
    setActionError(null);
    setIsAdding(true);
    setUsers((current) => [provisional, ...current]);

    try {
      await api.post('/user/blocklist', note ? { userEmail, reason: note } : { userEmail }, QUIET);
      if (!mounted.current) return;
      setEmail('');
      setReason('');
      toast.success('User blocked');
      // The server's row replaces the provisional one (real ids, name, avatar).
      await load({ background: true });
    } catch (error) {
      if (!mounted.current) return;
      setUsers((current) => current.filter((user) => user.id !== provisional.id));
      setFormError(messageOf(error, 'This user could not be blocked. Please try again.'));
    } finally {
      if (mounted.current) setIsAdding(false);
    }
  };

  const handleRemove = async (user: BlockedUser) => {
    if (!online || removingId) return;
    setConfirmingId(null);
    setActionError(null);
    setRemovingId(user.id);

    const index = users.findIndex((entry) => entry.id === user.id);
    setUsers((current) => current.filter((entry) => entry.id !== user.id));

    try {
      await api.delete(`/user/blocklist/${encodeURIComponent(user.blockedUserId)}`, QUIET);
      if (!mounted.current) return;
      toast.success('User unblocked');
      await load({ background: true });
    } catch (error) {
      if (!mounted.current) return;
      if (statusOf(error) === 404) {
        // Already unblocked somewhere else: the row is rightly gone.
        await load({ background: true });
      } else {
        setUsers((current) => {
          if (current.some((entry) => entry.id === user.id)) return current;
          const restored = [...current];
          restored.splice(Math.min(Math.max(index, 0), restored.length), 0, user);
          return restored;
        });
        setActionError(messageOf(error, 'This user could not be unblocked. Please try again.'));
      }
    } finally {
      if (mounted.current) setRemovingId(null);
    }
  };

  const showList = loadState === 'ready' || users.length > 0;

  return (
    <div data-testid="blocklist-section" className="space-y-4">
      <form onSubmit={handleAdd} noValidate className="space-y-3" aria-label="Block a user">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="min-w-0">
            <label htmlFor="blocklist-email" className="mb-1 block font-heading text-sm font-semibold text-pg-navy">
              Email address
            </label>
            <input
              id="blocklist-email"
              data-testid="blocklist-email-input"
              type="email"
              inputMode="email"
              autoComplete="off"
              value={email}
              onChange={(event) => {
                setEmail(event.target.value);
                if (formError) setFormError(null);
              }}
              disabled={!online || isAdding}
              aria-invalid={formError ? true : undefined}
              aria-describedby={formError ? 'blocklist-form-error' : undefined}
              placeholder="name@example.com"
              className="w-full rounded-xl border-2 border-[color:var(--pg-border)] bg-pg-surface px-3 py-2 font-body text-sm text-pg-text outline-none placeholder:text-pg-text-secondary focus:border-pg-coral disabled:cursor-not-allowed disabled:opacity-60"
            />
          </div>
          <div className="min-w-0">
            <label htmlFor="blocklist-reason" className="mb-1 block font-heading text-sm font-semibold text-pg-navy">
              Reason <span className="font-body font-normal text-pg-text-secondary">(optional)</span>
            </label>
            <input
              id="blocklist-reason"
              data-testid="blocklist-reason-input"
              type="text"
              maxLength={200}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              disabled={!online || isAdding}
              placeholder="Only you can see this"
              className="w-full rounded-xl border-2 border-[color:var(--pg-border)] bg-pg-surface px-3 py-2 font-body text-sm text-pg-text outline-none placeholder:text-pg-text-secondary focus:border-pg-coral disabled:cursor-not-allowed disabled:opacity-60"
            />
          </div>
        </div>

        {formError && (
          <p id="blocklist-form-error" role="alert" data-testid="blocklist-form-error" className="font-body text-sm text-red-600 dark:text-red-400">
            {formError}
          </p>
        )}

        <button
          type="submit"
          data-testid="blocklist-add"
          disabled={!online || isAdding}
          className="rounded-lg border-2 border-pg-navy bg-pg-coral px-4 py-2 font-heading text-sm font-semibold text-white transition-colors hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isAdding ? 'Blocking…' : 'Block'}
        </button>

        {!online && <OfflineNotice feature="Blocking and unblocking users" />}
      </form>

      {actionError && (
        <p role="alert" data-testid="blocklist-action-error" className="font-body text-sm text-red-600 dark:text-red-400">
          {actionError}
        </p>
      )}

      {loadState === 'error' && users.length === 0 ? (
        <div
          role="alert"
          data-testid="blocklist-error"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-dashed border-[color:var(--pg-border)] p-3"
        >
          <p className="min-w-0 font-body text-sm text-pg-text">{loadError}</p>
          <button
            type="button"
            data-testid="blocklist-retry"
            onClick={() => void load()}
            disabled={!online}
            className="inline-flex shrink-0 items-center gap-2 rounded-lg border-2 border-pg-navy px-3 py-1.5 font-heading text-sm font-semibold text-pg-navy transition-colors hover:bg-pg-cream disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw aria-hidden="true" className="h-4 w-4" />
            Try again
          </button>
        </div>
      ) : !showList ? (
        loadState === 'loading' ? (
          <div data-testid="blocklist-loading" role="status" className="flex items-center gap-3 py-2 font-body text-sm text-pg-text-secondary">
            <span aria-hidden="true" className="h-5 w-5 animate-spin rounded-full border-2 border-pg-coral border-t-transparent" />
            Loading blocked users…
          </div>
        ) : (
          <p data-testid="blocklist-unavailable" className="font-body text-sm text-pg-text-secondary">
            Your blocked users will show here when you are back online.
          </p>
        )
      ) : users.length === 0 ? (
        <p data-testid="blocklist-empty" className="font-body text-sm text-pg-text-secondary">
          You haven&rsquo;t blocked anyone.
        </p>
      ) : (
        <ul className="space-y-2" aria-label="Blocked users">
          {users.map((user) => {
            const displayName = user.name || user.email || 'Unknown user';
            const blockedOn = formatDate(user.blockedAt);
            const isConfirming = confirmingId === user.id;
            return (
              <li
                key={user.id}
                data-testid="blocklist-row"
                data-user-id={user.blockedUserId || undefined}
                data-pending={user.pending ? 'true' : undefined}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[color:var(--pg-border)] bg-pg-cream p-3"
              >
                {/* basis-44: on a phone the action wraps under the name instead of squeezing it to a few letters. */}
                <div className="flex min-w-0 grow basis-44 items-center gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full border-2 border-pg-navy bg-pg-cream">
                    {user.avatarUrl ? (
                      <img src={user.avatarUrl} alt="" className="h-full w-full object-cover" />
                    ) : (
                      <UserX aria-hidden="true" className="h-4 w-4 text-pg-navy" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="truncate font-heading font-semibold text-pg-navy">{displayName}</p>
                    {user.name && user.email && (
                      <p className="truncate font-body text-sm text-pg-text-secondary">{user.email}</p>
                    )}
                    {user.reason && (
                      <p className="truncate font-body text-sm text-pg-text-secondary">Reason: {user.reason}</p>
                    )}
                    <p className="font-body text-xs text-pg-text-secondary">
                      {user.pending ? 'Blocking…' : blockedOn ? `Blocked on ${blockedOn}` : 'Blocked'}
                    </p>
                  </div>
                </div>

                {user.pending ? null : isConfirming ? (
                  <div className="flex max-w-full flex-wrap items-center justify-end gap-2" role="group" aria-label={`Unblock ${displayName}?`}>
                    <span className="font-body text-sm text-pg-text">Unblock?</span>
                    <button
                      type="button"
                      autoFocus
                      data-testid="blocklist-remove-confirm"
                      onClick={() => void handleRemove(user)}
                      disabled={!online}
                      className="rounded-lg border-2 border-pg-navy bg-pg-coral px-3 py-1.5 font-heading text-sm font-semibold text-white transition-colors hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Yes, unblock
                    </button>
                    <button
                      type="button"
                      data-testid="blocklist-remove-cancel"
                      onClick={() => setConfirmingId(null)}
                      className="rounded-lg border-2 border-pg-navy px-3 py-1.5 font-heading text-sm font-semibold text-pg-navy transition-colors hover:bg-pg-cream"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    data-testid="blocklist-remove"
                    aria-label={`Unblock ${displayName}`}
                    onClick={() => {
                      setActionError(null);
                      setConfirmingId(user.id);
                    }}
                    disabled={!online || removingId !== null}
                    className="shrink-0 rounded-lg border-2 border-pg-coral bg-pg-surface px-3 py-1.5 font-heading text-sm font-semibold text-pg-coral transition-colors hover:bg-pg-cream disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Unblock
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};
