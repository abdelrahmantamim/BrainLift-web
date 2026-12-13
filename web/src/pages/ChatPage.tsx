import React, { useCallback, useEffect, useRef, useState } from 'react';
import { MessageSquare, Menu, X, FileText, FileDown, Loader2, RefreshCw } from 'lucide-react';
import { pdfService } from '@/services/pdf.service';
import { SessionList } from '@/components/chat/SessionList';
import { MessageItem } from '@/components/chat/MessageItem';
import { ChatInput } from '@/components/chat/ChatInput';
import { TutorDraftBinding } from '@/components/chat/TutorDraftBinding';
import { TutorHistoryDrawer, TUTOR_HISTORY_ID } from '@/components/chat/TutorHistoryDrawer';
import { tutorDraftKey, tutorLayoutFor } from '@/components/chat/tutorLayout';
import { OfflineNotice } from '@/components/sync/OfflineNotice';
import { useChat } from '@/hooks/useChat';
import { useContainerWidth } from '@/hooks/useContainerWidth';
import { sync, useOnline } from '@/sync';
import { useChatContextStore } from '@/store/chatContextStore';
import { useAuthStore } from '@/store/authStore';
import type { ChatSession } from '@/types/chat.types';
import toast from 'react-hot-toast';

/** The Tutor (route `/chat`). Online-only; what is already loaded stays readable offline. */
export const ChatPage: React.FC = () => {
  const {
    sessions,
    messages,
    selectedSessionId,
    selectedSession,
    isSending,
    sessionsError,
    messagesError,
    isLoadingMessages,
    refetchSessions,
    refetchMessages,
    selectSession,
    createSession,
    sendMessage,
    deleteSession,
  } = useChat();

  const online = useOnline();
  const { contextFiles, removeFile } = useChatContextStore();
  const user = useAuthStore((s) => s.user);
  const userAvatarUrl = user?.avatarUrl || user?.avatar_url;
  const chatBackground = user?.chat_background_url || user?.chat_background;

  // The history is a side panel or a drawer depending on the width this
  // section actually has, which changes with the window AND with the
  // navigation sidebar. Both arrangements share one conversation element, so
  // switching never remounts it (scroll position and typed text stay).
  const [sectionRef, sectionWidth] = useContainerWidth<HTMLDivElement>();
  const layout = tutorLayoutFor(sectionWidth);
  const [historyOpen, setHistoryOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const drawerOpen = layout === 'drawer' && historyOpen;

  useEffect(() => {
    if (layout === 'panel') setHistoryOpen(false);
  }, [layout]);

  const closeHistory = useCallback(() => setHistoryOpen(false), []);

  // ── Composer text and its draft ──────────────────────────────────────────
  const [text, setText] = useState('');
  const draftKey = tutorDraftKey(selectedSessionId);
  const restoreDraft = useCallback((stored: string) => {
    setText((current) => current || stored);
  }, []);

  const handleSelectSession = (session: ChatSession) => {
    // Each conversation has its own draft: leave this one's behind, the binding restores the other's.
    if (session.id !== selectedSessionId) setText('');
    selectSession(session);
    closeHistory();
  };

  const handleNewConversation = () => {
    if (selectedSessionId !== null) setText('');
    createSession();
    closeHistory();
  };

  const handleDeleteSession = (sessionId: string) => {
    deleteSession(sessionId);
    try {
      void sync.drafts.remove(tutorDraftKey(sessionId)).catch(() => undefined);
    } catch {
      /* the draft is only housekeeping */
    }
  };

  // ── Scrolling ────────────────────────────────────────────────────────────
  const messagesRef = useRef<HTMLDivElement>(null);
  const lastMessage = messages[messages.length - 1];
  useEffect(() => {
    const element = messagesRef.current;
    if (!element) return;
    if (typeof element.scrollTo === 'function') element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' });
    else element.scrollTop = element.scrollHeight;
  }, [messages.length, lastMessage?.content, isSending]);

  // Tell the student when files from the Files page have been attached.
  const [prevFileCount, setPrevFileCount] = useState(contextFiles.length);
  useEffect(() => {
    if (contextFiles.length > prevFileCount) {
      const newFiles = contextFiles.length - prevFileCount;
      toast.success(`${newFiles} file${newFiles > 1 ? 's' : ''} added for the Tutor`, { duration: 3000 });
    }
    setPrevFileCount(contextFiles.length);
  }, [contextFiles.length, prevFileCount]);

  const handleSendMessage = async (message: string) => {
    if (!message.trim()) return;

    // Prepare file context in the format expected by backend
    let fileContext = undefined;
    if (contextFiles.length === 1) {
      fileContext = { id: contextFiles[0].id };
    } else if (contextFiles.length > 1) {
      fileContext = {
        type: 'multiple' as const,
        files: contextFiles.map(file => ({ id: file.id, name: file.fileName }))
      };
    }

    setText('');
    let delivered = false;
    try {
      // The conversation is created by the server when there is no id yet.
      delivered = await sendMessage(message, fileContext);
    } catch {
      toast.error('Your message could not be sent. Please try again.');
    }
    // Nothing was sent: hand the words back rather than making the student retype them.
    if (!delivered) setText((current) => current || message);
  };

  const [isExportingPDF, setIsExportingPDF] = useState(false);

  const handleExportChatPDF = async () => {
    if (messages.length === 0) {
      toast.error('No messages to export');
      return;
    }
    setIsExportingPDF(true);
    try {
      const chatTitle = selectedSession?.title || 'Tutor conversation';
      const blob = await pdfService.generatePDF({
        content: JSON.stringify({
          title: chatTitle,
          messages: messages
            .filter(m => !m.metadata?.isThinking)
            .map(m => ({ role: m.role, content: m.content })),
        }),
        type: 'conversation',
        title: chatTitle,
      });
      pdfService.downloadPDF(blob, `${chatTitle.toLowerCase().replace(/\s+/g, '-')}.pdf`);
      toast.success('PDF downloaded');
    } catch {
      toast.error('Failed to export PDF');
    } finally {
      setIsExportingPDF(false);
    }
  };

  const history = (
    <SessionList
      sessions={sessions}
      selectedSessionId={selectedSessionId || undefined}
      onSelectSession={handleSelectSession}
      onDeleteSession={handleDeleteSession}
      onCreateSession={handleNewConversation}
      canDelete={online}
      loadError={sessionsError && online}
      onRetry={() => void refetchSessions()}
      emptyNotice={!online ? <OfflineNotice feature="Conversation history" /> : undefined}
    />
  );

  const hasOpenConversation = selectedSessionId !== null && !selectedSessionId.startsWith('temp-');

  return (
    <div
      ref={sectionRef}
      data-testid="tutor-section"
      data-layout={layout}
      className="relative flex h-[calc(100vh-11rem)] lg:h-[calc(100vh-7rem)] w-full min-w-0 gap-4 overflow-hidden"
    >
      <TutorDraftBinding key={draftKey} draftKey={draftKey} text={text} onRestore={restoreDraft} />

      {layout === 'panel' && (
        <aside
          key="history-panel"
          id={TUTOR_HISTORY_ID}
          aria-label="Conversation history"
          data-testid="tutor-history-panel"
          className="flex h-full w-72 shrink-0 flex-col overflow-hidden rounded-2xl border-3 border-pg-navy bg-pg-surface shadow-clay-teal"
        >
          {history}
        </aside>
      )}

      <section
        key="conversation"
        aria-label="Tutor conversation"
        data-testid="tutor-conversation"
        className="flex h-full min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border-3 border-pg-navy bg-pg-surface shadow-clay-coral"
      >
        <header className="shrink-0 border-b-3 border-pg-navy bg-pg-cream p-3 sm:p-4">
          <div className="flex items-center gap-3">
            {layout === 'drawer' && (
              <button
                ref={toggleRef}
                type="button"
                onClick={() => setHistoryOpen((open) => !open)}
                aria-expanded={drawerOpen}
                aria-controls={TUTOR_HISTORY_ID}
                aria-label="Conversation history"
                data-testid="tutor-history-toggle"
                className="shrink-0 rounded-lg border-2 border-pg-navy p-2 text-pg-navy transition-colors hover:bg-pg-surface"
              >
                <Menu aria-hidden="true" className="h-5 w-5" />
              </button>
            )}
            <div className="min-w-0 flex-1">
              <p className="font-body text-xs font-semibold uppercase tracking-wide text-pg-text-secondary">Tutor</p>
              <h1 className="truncate font-heading text-lg font-bold text-pg-navy sm:text-xl" data-testid="tutor-title">
                {selectedSession?.title || 'New conversation'}
              </h1>
            </div>
            {messages.length > 0 && (
              <>
                <span className="hidden shrink-0 items-center gap-2 font-body text-sm text-pg-text-secondary sm:flex">
                  <MessageSquare aria-hidden="true" className="h-4 w-4" />
                  {messages.length} messages
                </span>
                <button
                  type="button"
                  onClick={handleExportChatPDF}
                  disabled={isExportingPDF || !online}
                  className="shrink-0 rounded-lg border-2 border-pg-navy p-2 text-pg-navy transition-colors hover:bg-pg-surface disabled:cursor-not-allowed disabled:opacity-50"
                  title={online ? 'Export conversation as PDF' : 'Exporting needs a connection'}
                  aria-label="Export conversation as PDF"
                >
                  {isExportingPDF ? <Loader2 className="h-4 w-4 animate-spin text-pg-coral" /> : <FileDown className="h-4 w-4" />}
                </button>
              </>
            )}
          </div>

          {contextFiles.length > 0 && (
            <ul className="mt-3 flex flex-wrap gap-2" aria-label="Files the Tutor can use">
              {contextFiles.map((file) => (
                <li
                  key={file.id}
                  className="flex min-w-0 items-center gap-2 rounded-xl border-2 border-pg-navy bg-pg-surface px-3 py-1.5 font-body text-sm"
                >
                  <FileText aria-hidden="true" className="h-4 w-4 shrink-0 text-pg-navy" />
                  <span className="max-w-[160px] truncate text-pg-text" title={file.fileName}>
                    {file.fileName}
                  </span>
                  <button
                    type="button"
                    onClick={() => removeFile(file.id)}
                    className="shrink-0 rounded-full p-0.5 transition-colors hover:bg-pg-cream"
                    title="Remove file"
                    aria-label={`Remove ${file.fileName}`}
                  >
                    <X aria-hidden="true" className="h-3 w-3 text-pg-navy" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </header>

        <div
          ref={messagesRef}
          data-testid="tutor-messages"
          className="min-h-0 flex-1 overflow-y-auto bg-pg-cream"
          style={chatBackground ? {
            backgroundImage: `linear-gradient(color-mix(in srgb, var(--pg-cream) 90%, transparent), color-mix(in srgb, var(--pg-cream) 90%, transparent)), url(${chatBackground})`,
            backgroundSize: 'cover',
            backgroundPosition: 'center',
          } : undefined}
        >
          {messages.length > 0 ? (
            <div className="py-4">
              {messages.map((message) => (
                <MessageItem key={message.id} message={message} userAvatarUrl={userAvatarUrl} />
              ))}
              <div className="h-4" />
            </div>
          ) : hasOpenConversation && messagesError ? (
            <div className="flex h-full items-center justify-center p-6" data-testid="tutor-messages-error">
              <div className="text-center font-body" role="alert">
                <p className="text-pg-text">This conversation could not be loaded.</p>
                {online && (
                  <button
                    type="button"
                    onClick={() => void refetchMessages()}
                    className="mt-3 inline-flex items-center gap-2 rounded-lg border-2 border-pg-navy px-3 py-1.5 font-heading text-sm font-semibold text-pg-navy transition-colors hover:bg-pg-surface"
                  >
                    <RefreshCw aria-hidden="true" className="h-4 w-4" />
                    Try again
                  </button>
                )}
              </div>
            </div>
          ) : hasOpenConversation && isLoadingMessages ? (
            <div className="flex h-full items-center justify-center p-6">
              {online ? (
                <p role="status" className="flex items-center gap-2 font-body text-sm text-pg-text-secondary">
                  <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
                  Loading conversation…
                </p>
              ) : (
                <OfflineNotice feature="Opening this conversation" className="max-w-md" />
              )}
            </div>
          ) : (
            <div className="flex h-full items-center justify-center p-6" data-testid="tutor-empty">
              <div className="text-center font-body">
                <MessageSquare aria-hidden="true" className="mx-auto mb-3 h-10 w-10 text-pg-teal" />
                <h2 className="mb-1 font-heading text-lg font-bold text-pg-navy">How can the Tutor help today?</h2>
                <p className="text-sm text-pg-text-secondary">Ask about anything you are studying.</p>
              </div>
            </div>
          )}
        </div>

        <ChatInput
          value={text}
          onValueChange={setText}
          onSendMessage={handleSendMessage}
          isLoading={isSending}
          disabled={!online}
          placeholder="Ask the Tutor..."
          notice={!online ? <OfflineNotice feature="The Tutor" /> : undefined}
        />
      </section>

      {drawerOpen && (
        <TutorHistoryDrawer key="history-drawer" onClose={closeHistory} toggleRef={toggleRef}>
          {history}
        </TutorHistoryDrawer>
      )}
    </div>
  );
};
