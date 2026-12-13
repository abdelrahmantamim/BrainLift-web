import type { AxiosRequestConfig } from 'axios';
import api from './api';
import { API_BASE_URL, TOKEN_KEY } from '@/config/constants';
import type { Message, ChatSession, SendMessageRequest } from '@/types/chat.types';

// The Tutor reports its own failures next to the conversation (and keeps what
// is already loaded on screen), so its requests opt out of the global error
// toast raised by the response interceptor in api.ts.
const QUIET: AxiosRequestConfig = { silent: true };

class ChatService {
  async getSessions(): Promise<ChatSession[]> {
    const response = await api.get<{ conversations: ChatSession[] }>('/chat/history', QUIET);
    // Map server format to frontend format
    return (response.data.conversations || []).map(session => ({
      ...session,
      createdAt: session.created_at || session.createdAt,
      updatedAt: session.updated_at || session.updatedAt || session.created_at || session.createdAt,
      messageCount: session.message_count ?? session.messageCount ?? 0,
    }));
  }

  async getSession(sessionId: string): Promise<ChatSession> {
    // Since server doesn't have individual session endpoint, fetch from history
    const sessions = await this.getSessions();
    const session = sessions.find(s => s.id === sessionId);
    if (!session) {
      throw new Error('Session not found');
    }
    return session;
  }

  /**
   * Rejects when the conversation cannot be fetched. It must not resolve to
   * an empty list instead: the caller would replace the messages already on
   * screen with nothing the moment the connection drops.
   */
  async getMessages(sessionId: string): Promise<Message[]> {
    const response = await api.get<{
      conversation?: { messages: unknown[] };
      messages?: unknown[];
    }>(`/chat/conversation/${sessionId}`, QUIET);

    // Handle both response formats
    const messages = response.data.messages || response.data.conversation?.messages || [];

    // Map server format to frontend format
    return messages.map((msg: unknown, index: number) => {
      const msgData = msg as { id?: string; message_id?: string; content: string; role: string; created_at?: string; timestamp?: string };
      return {
        id: msgData.id || msgData.message_id || `msg-${sessionId}-${index}`,
        content: msgData.content,
        role: msgData.role as 'user' | 'assistant',
        timestamp: msgData.created_at || msgData.timestamp || new Date().toISOString(),
        sessionId: sessionId,
      };
    });
  }

  async sendMessage(data: SendMessageRequest): Promise<{ message: Message; conversationId: string }> {
    const response = await api.post<{
      message: string;
      conversationId: string;
      formattedMessage?: unknown;
      actions?: unknown[];
    }>('/chat/message', {
      message: data.message,
      conversationId: data.sessionId?.startsWith('temp-') ? undefined : data.sessionId,
      fileContext: data.fileContext,
    }, QUIET);

    // Transform server response to Message type
    const message: Message = {
      id: `msg-${Date.now()}`,
      content: response.data.message,
      role: 'assistant',
      timestamp: new Date().toISOString(),
      sessionId: response.data.conversationId,
    };

    return {
      message,
      conversationId: response.data.conversationId,
    };
  }

  async createSession(title?: string): Promise<ChatSession> {
    // Sessions are created automatically when sending first message
    // Return a temporary session object
    const now = new Date().toISOString();
    return {
      id: `temp-${Date.now()}`,
      title: title || 'New conversation',
      created_at: now,
      createdAt: now,
      updated_at: now,
      updatedAt: now,
      message_count: 0,
      messageCount: 0,
    };
  }

  async deleteSession(sessionId: string): Promise<void> {
    await api.delete(`/chat/conversation/${sessionId}`, QUIET);
  }

  async updateSession(sessionId: string, data: Partial<ChatSession>): Promise<ChatSession> {
    // Server doesn't support updating sessions yet
    const session = await this.getSession(sessionId);
    return { ...session, ...data };
  }

  async sendMessageStream(
    data: SendMessageRequest,
    onChunk: (chunk: string) => void,
    onDone: (fullContent: string, conversationId: string) => void,
    onError: (error: string) => void | Promise<void>,
    onRetry?: (attempt: number) => void
  ): Promise<void> {
    // Same origin, token and cookies as every other request (see api.ts):
    // fetch is only used here because axios cannot read a streamed body.
    const token = localStorage.getItem(TOKEN_KEY);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;

    let conversationId = data.sessionId || '';
    let fullContent = '';
    // Set once the server has said how the reply ended, so a stream that just
    // stops (connection lost mid-reply) is not left waiting forever.
    let settled = false;

    const settleEarlyEnd = async (reason: string) => {
      if (settled) return;
      settled = true;
      // Keep the part of the reply that did arrive rather than asking again
      // (which would send the student's message a second time).
      if (fullContent) onDone(fullContent, conversationId);
      else await onError(reason);
    };

    try {
      const response = await fetch(`${API_BASE_URL}/chat/message/stream`, {
        method: 'POST',
        headers,
        credentials: 'include',
        body: JSON.stringify({
          message: data.message,
          conversationId: data.sessionId?.startsWith('temp-') ? undefined : data.sessionId,
          fileContext: data.fileContext,
        }),
      });

      if (!response.ok) {
        throw new Error(`Streaming request failed: ${response.status}`);
      }

      const reader = response.body?.getReader();
      if (!reader) {
        throw new Error('No response body');
      }

      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        // Process complete SSE events
        const lines = buffer.split('\n');
        buffer = lines.pop() || ''; // Keep incomplete line in buffer

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;

          let eventData: { type?: string; conversationId?: string; content?: string; attempt?: number; fullContent?: string; message?: string };
          try {
            eventData = JSON.parse(line.slice(6));
          } catch {
            continue; // Skip invalid JSON
          }

          if (eventData.type === 'session') {
            conversationId = eventData.conversationId || conversationId;
          } else if (eventData.type === 'chunk') {
            fullContent += eventData.content ?? '';
            onChunk(eventData.content ?? '');
          } else if (eventData.type === 'retry') {
            // Server is retrying due to empty response - clear content and wait
            fullContent = '';
            if (onRetry) onRetry(eventData.attempt ?? 0);
          } else if (eventData.type === 'done') {
            settled = true;
            onDone(eventData.fullContent || fullContent, conversationId);
          } else if (eventData.type === 'error') {
            settled = true;
            await onError(eventData.message || 'Streaming failed');
          }
        }
      }

      await settleEarlyEnd('The reply ended early');
    } catch (error) {
      await settleEarlyEnd(error instanceof Error ? error.message : 'Streaming failed');
    }
  }
}

export const chatService = new ChatService();
