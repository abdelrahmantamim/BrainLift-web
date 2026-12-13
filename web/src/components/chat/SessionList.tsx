import React, { useEffect, useState } from 'react';
import ReactDOM from 'react-dom';
import { MessageSquare, Trash2, Clock, AlertCircle, RefreshCw } from 'lucide-react';
import type { ChatSession } from '@/types/chat.types';
import { cn } from '@/lib/utils';
import { safeFormatDistanceToNow } from '@/utils/dateUtils';

interface SessionListProps {
  sessions: ChatSession[];
  selectedSessionId?: string;
  onSelectSession: (session: ChatSession) => void;
  onDeleteSession: (sessionId: string) => void;
  onCreateSession: () => void;
  /** Deleting needs a connection; `false` disables the delete buttons. */
  canDelete?: boolean;
  /** The history could not be loaded (and there is nothing earlier to show). */
  loadError?: boolean;
  onRetry?: () => void;
  /** Rendered in place of the empty state, e.g. an offline notice. */
  emptyNotice?: React.ReactNode;
}

export const SessionList: React.FC<SessionListProps> = ({
  sessions,
  selectedSessionId,
  onSelectSession,
  onDeleteSession,
  onCreateSession,
  canDelete = true,
  loadError = false,
  onRetry,
  emptyNotice
}) => {
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null);

  const handleDelete = (sessionId: string) => {
    onDeleteSession(sessionId);
    setDeleteConfirm(null);
  };

  // Escape closes the confirmation only. Capturing on the document keeps it
  // from also closing whatever the list sits in (the history drawer).
  useEffect(() => {
    if (!deleteConfirm) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setDeleteConfirm(null);
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [deleteConfirm]);

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="p-3 border-b-3 border-pg-navy bg-pg-cream">
        <button
          type="button"
          onClick={onCreateSession}
          data-testid="tutor-new-conversation"
          className="w-full py-2.5 bg-pg-teal hover:bg-pg-coral text-white font-heading font-bold rounded-xl transition-all duration-200 border-2 border-pg-navy shadow-clay-teal hover:shadow-clay-coral cursor-pointer"
        >
          New conversation
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-2">
        {sessions.length === 0 ? (
          loadError ? (
            <div className="py-6 font-body text-sm text-pg-text" role="alert" data-testid="tutor-history-error">
              <p>Your conversations could not be loaded.</p>
              {onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="mt-3 inline-flex items-center gap-2 rounded-lg border-2 border-pg-navy px-3 py-1.5 font-heading font-semibold text-pg-navy hover:bg-pg-cream transition-colors"
                >
                  <RefreshCw aria-hidden="true" className="w-4 h-4" />
                  Try again
                </button>
              )}
            </div>
          ) : emptyNotice ? (
            <div className="py-4">{emptyNotice}</div>
          ) : (
            <div className="text-center py-8 font-body">
              <MessageSquare className="w-8 h-8 mx-auto text-pg-teal mb-3" />
              <p className="text-pg-text-secondary">No conversations yet</p>
              <p className="text-sm text-pg-text-secondary mt-1">Ask the Tutor a question to begin</p>
            </div>
          )
        ) : (
          sessions.map((session) => {
            const title = session.title || 'Untitled conversation';
            return (
              <div
                key={session.id}
                role="button"
                tabIndex={0}
                aria-current={selectedSessionId === session.id ? 'true' : undefined}
                data-testid="tutor-history-item"
                onClick={() => onSelectSession(session)}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget) return;
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onSelectSession(session);
                  }
                }}
                className={cn(
                  "p-3 rounded-xl cursor-pointer transition-all duration-200 group border-2",
                  "hover:bg-pg-cream hover:border-pg-coral",
                  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pg-coral",
                  selectedSessionId === session.id
                    ? "bg-pg-cream border-pg-teal shadow-clay-teal"
                    : "border-transparent"
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex-1 min-w-0">
                    <h3 className="font-heading font-bold text-pg-navy truncate">
                      {title}
                    </h3>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1 text-xs text-pg-text-secondary font-body">
                      <span className="flex items-center gap-1">
                        <MessageSquare className="w-3 h-3" />
                        {session.messageCount || session.message_count || 0} messages
                      </span>
                      <span className="flex items-center gap-1">
                        <Clock className="w-3 h-3" />
                        {safeFormatDistanceToNow(session.updatedAt || session.updated_at, { addSuffix: true })}
                      </span>
                    </div>
                  </div>

                  {/* Always visible: a control that only appears on hover does not exist on a touch screen. */}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setDeleteConfirm(session.id);
                    }}
                    disabled={!canDelete}
                    className="shrink-0 p-1.5 rounded-lg hover:bg-pg-cream transition-colors border-2 border-transparent hover:border-pg-coral cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    title={canDelete ? 'Delete conversation' : 'Deleting needs a connection'}
                    aria-label={`Delete conversation: ${title}`}
                    data-testid="tutor-history-delete"
                  >
                    <Trash2 className="w-4 h-4 text-pg-coral" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Delete confirmation. In a portal so it is not clipped by, or counted as part of, the history drawer. */}
      {deleteConfirm && ReactDOM.createPortal(
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center z-[9999] p-4"
          data-tutor-keep-open=""
          onClick={() => setDeleteConfirm(null)}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="tutor-delete-title"
            aria-describedby="tutor-delete-description"
            className="bg-pg-surface border-3 border-pg-navy rounded-2xl shadow-clay-coral max-w-sm w-full p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 shrink-0 rounded-xl bg-pg-cream flex items-center justify-center border-2 border-pg-coral">
                <AlertCircle className="w-5 h-5 text-pg-coral" />
              </div>
              <div>
                <h3 id="tutor-delete-title" className="text-lg font-heading font-bold text-pg-navy">Delete conversation?</h3>
                <p id="tutor-delete-description" className="text-sm text-pg-text-secondary font-body">This action cannot be undone.</p>
              </div>
            </div>

            <div className="flex gap-3">
              <button
                type="button"
                autoFocus
                onClick={() => setDeleteConfirm(null)}
                className="flex-1 px-4 py-2 rounded-xl font-body font-semibold text-pg-navy hover:bg-pg-cream transition-colors border-2 border-pg-navy cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => handleDelete(deleteConfirm)}
                data-testid="tutor-history-delete-confirm"
                className="flex-1 px-4 py-2 bg-pg-coral hover:brightness-95 text-white font-body font-semibold rounded-xl transition-all border-2 border-pg-navy shadow-clay-coral cursor-pointer"
              >
                Delete
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
};
