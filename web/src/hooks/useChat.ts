import { useState, useCallback, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { chatService } from '@/services/chat.service';
import type { Message, ChatSession, SendMessageRequest } from '@/types/chat.types';
import toast from 'react-hot-toast';
import { checkAndGate, invalidateCache } from '@/utils/limits';

type FileContext = SendMessageRequest['fileContext'];

/** A conversation the server has not given an id yet. */
const isUnsaved = (sessionId: string | null | undefined): boolean => !sessionId || sessionId.startsWith('temp-');

export const useChat = (useStreaming = true) => {
  const queryClient = useQueryClient();
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [isSending, setIsSending] = useState(false);
  const streamingMessageRef = useRef<string>('');
  // Messages of a conversation that has no id yet (its query is disabled).
  const [pendingMessages, setPendingMessages] = useState<Message[]>([]);
  // Bumped whenever the student picks another conversation, so a reply that
  // finishes afterwards does not pull the view back to the one they left.
  const viewRef = useRef(0);

  // Fetch all sessions
  const sessionsQuery = useQuery({
    queryKey: ['chat-sessions'],
    queryFn: chatService.getSessions,
    retry: 1,
  });
  const sessions = sessionsQuery.data ?? [];

  // Fetch messages for selected session
  const messagesQuery = useQuery({
    queryKey: ['chat-messages', selectedSessionId],
    queryFn: () => (selectedSessionId ? chatService.getMessages(selectedSessionId) : Promise.resolve([])),
    enabled: !isUnsaved(selectedSessionId),
    staleTime: 30000, // Don't refetch for 30s - prevents overwriting optimistic updates
    refetchOnWindowFocus: false,
    retry: 1,
  });
  const fetchedMessages = messagesQuery.data ?? [];

  const messages = isUnsaved(selectedSessionId) ? pendingMessages : fetchedMessages;

  // Delete session
  const deleteSessionMutation = useMutation({
    mutationFn: chatService.deleteSession,
    onSuccess: (_, deletedId) => {
      queryClient.invalidateQueries({ queryKey: ['chat-sessions'] });
      queryClient.removeQueries({ queryKey: ['chat-messages', deletedId] });
      if (selectedSessionId === deletedId) {
        setSelectedSessionId(null);
      }
      toast.success('Conversation deleted');
    },
    onError: () => {
      toast.error('The conversation could not be deleted. Please try again.');
    },
  });

  const selectSession = useCallback((session: ChatSession) => {
    viewRef.current += 1;
    setSelectedSessionId(session.id);
  }, []);

  /** Starts an empty conversation. The server creates it with the first message. */
  const createSession = useCallback(() => {
    viewRef.current += 1;
    setSelectedSessionId(null);
    setPendingMessages([]);
  }, []);

  /**
   * Sends one message and resolves to whether a reply arrived. On `false`
   * nothing of the attempt is left in the conversation, so the caller can
   * hand the text back to the student.
   */
  const deliver = useCallback(async (message: string, fileContext?: FileContext): Promise<boolean> => {
    const currentSessionId = selectedSessionId;
    const isNew = isUnsaved(currentSessionId);
    const view = viewRef.current;
    const stamp = Date.now();
    let delivered = true;

    setIsSending(true);
    streamingMessageRef.current = '';

    const userMessage: Message = {
      id: `temp-user-${stamp}`,
      content: message,
      role: 'user',
      timestamp: new Date().toISOString(),
      sessionId: currentSessionId || '',
    };

    // Placeholder for the reply; shows as "Thinking…" until text arrives.
    const replyPlaceholder: Message = {
      id: `temp-ai-streaming-${stamp}`,
      content: '',
      role: 'assistant',
      timestamp: new Date().toISOString(),
      sessionId: currentSessionId || '',
      metadata: { isStreaming: true },
    };

    // A new conversation lives in local state, an existing one in the query cache.
    const update = (change: (current: Message[]) => Message[]) => {
      if (isNew) {
        setPendingMessages(change);
      } else {
        queryClient.setQueryData<Message[]>(['chat-messages', currentSessionId], (old = []) => change(old));
      }
    };
    const setReplyText = (content: string) =>
      update((current) => current.map((entry) => (entry.id === replyPlaceholder.id ? { ...entry, content } : entry)));

    /** Puts the finished exchange where the conversation now lives. */
    const finish = (reply: Message, conversationId: string | undefined) => {
      const targetSessionId = conversationId || currentSessionId || '';
      const sentMessage: Message = { ...userMessage, sessionId: targetSessionId };
      const finalReply: Message = { ...reply, sessionId: targetSessionId };

      if (isNew) {
        queryClient.setQueryData<Message[]>(['chat-messages', targetSessionId], [sentMessage, finalReply]);
        if (viewRef.current === view) {
          setPendingMessages([]);
          if (targetSessionId) setSelectedSessionId(targetSessionId);
        }
      } else {
        queryClient.setQueryData<Message[]>(['chat-messages', targetSessionId], (old = []) => {
          const kept = old.filter((entry) => entry.id !== replyPlaceholder.id && entry.id !== userMessage.id);
          return [...kept, sentMessage, finalReply];
        });
      }

      // A new conversation gets its title a few seconds after the first reply.
      setTimeout(() => {
        queryClient.invalidateQueries({ queryKey: ['chat-sessions'] });
      }, isNew ? 5000 : 0);
    };

    const sendWithoutStreaming = async () => {
      try {
        const response = await chatService.sendMessage({
          message,
          sessionId: currentSessionId || undefined,
          fileContext,
        });
        finish(response.message, response.conversationId);
      } catch {
        delivered = false;
        update((current) => current.filter((entry) => entry.id !== userMessage.id && entry.id !== replyPlaceholder.id));
        toast.error('Your message could not be sent. Please try again.');
      }
    };

    update((current) => [...current, userMessage, replyPlaceholder]);

    try {
      if (!useStreaming) {
        await sendWithoutStreaming();
      } else {
        await chatService.sendMessageStream(
          {
            message,
            sessionId: currentSessionId || undefined,
            fileContext,
          },
          (chunk) => {
            streamingMessageRef.current += chunk;
            setReplyText(streamingMessageRef.current);
          },
          (fullContent, conversationId) => {
            streamingMessageRef.current = '';
            finish(
              {
                id: `msg-${Date.now()}`,
                content: fullContent,
                role: 'assistant',
                timestamp: new Date().toISOString(),
                sessionId: conversationId || currentSessionId || '',
              },
              conversationId,
            );
          },
          // Streaming did not work: ask again for the whole reply in one piece.
          async () => {
            streamingMessageRef.current = '';
            setReplyText('');
            await sendWithoutStreaming();
          },
          // The server is starting its reply over.
          () => {
            streamingMessageRef.current = '';
            setReplyText('');
          },
        );
      }
    } catch {
      delivered = false;
      update((current) => current.filter((entry) => entry.id !== userMessage.id && entry.id !== replyPlaceholder.id));
      toast.error('Your message could not be sent. Please try again.');
    } finally {
      setIsSending(false);
    }

    return delivered;
  }, [selectedSessionId, queryClient, useStreaming]);

  const sendMessage = useCallback(async (message: string, fileContext?: FileContext): Promise<boolean> => {
    if (!(await checkAndGate('chat', 'chat_send'))) return false;
    const delivered = await deliver(message, fileContext);
    invalidateCache();
    return delivered;
  }, [deliver]);

  return {
    sessions,
    messages,
    selectedSessionId,
    selectedSession: sessions.find(s => s.id === selectedSessionId),
    isLoading: sessionsQuery.isLoading || messagesQuery.isLoading,
    /** The history could not be fetched and there is no earlier copy to show. */
    sessionsError: sessionsQuery.isError && sessions.length === 0,
    /** The open conversation could not be fetched and there is no earlier copy to show. */
    messagesError: !isUnsaved(selectedSessionId) && messagesQuery.isError && fetchedMessages.length === 0,
    /** The open conversation has not been fetched yet (also while offline, when it cannot be). */
    isLoadingMessages: !isUnsaved(selectedSessionId) && messagesQuery.isPending,
    refetchSessions: sessionsQuery.refetch,
    refetchMessages: messagesQuery.refetch,
    isSending,
    isStreaming: isSending,
    selectSession,
    createSession,
    sendMessage,
    deleteSession: deleteSessionMutation.mutate,
  };
};
