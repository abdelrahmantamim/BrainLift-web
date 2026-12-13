import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const api = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  delete: vi.fn(),
}));

vi.mock('../api', () => ({ default: api }));

import { chatService } from '../chat.service';
import { API_BASE_URL, TOKEN_KEY } from '@/config/constants';

/** A fetch Response whose body yields the given SSE text, one chunk per entry. */
function streamOf(chunks: string[], options: { failAfter?: boolean } = {}): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const reader = {
    read: async () => {
      if (index < chunks.length) {
        return { done: false, value: encoder.encode(chunks[index++]) };
      }
      if (options.failAfter) throw new Error('network connection lost');
      return { done: true, value: undefined };
    },
  };
  return { ok: true, status: 200, body: { getReader: () => reader } } as unknown as Response;
}

const event = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;

describe('chatService', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('requests through the shared client', () => {
    it('never raise the global error toast: every call opts out with silent', async () => {
      api.get.mockResolvedValue({ data: { conversations: [], messages: [] } });
      api.post.mockResolvedValue({ data: { message: 'hi', conversationId: 'c1' } });
      api.delete.mockResolvedValue({ data: {} });

      await chatService.getSessions();
      await chatService.getMessages('c1');
      await chatService.sendMessage({ message: 'hello', sessionId: 'c1' });
      await chatService.deleteSession('c1');

      expect(api.get).toHaveBeenCalledWith('/chat/history', expect.objectContaining({ silent: true }));
      expect(api.get).toHaveBeenCalledWith('/chat/conversation/c1', expect.objectContaining({ silent: true }));
      expect(api.post).toHaveBeenCalledWith('/chat/message', expect.any(Object), expect.objectContaining({ silent: true }));
      expect(api.delete).toHaveBeenCalledWith('/chat/conversation/c1', expect.objectContaining({ silent: true }));
    });

    it('rejects when a conversation cannot be fetched, rather than answering with no messages', async () => {
      api.get.mockRejectedValue(new Error('Network Error'));

      await expect(chatService.getMessages('c1')).rejects.toThrow('Network Error');
    });

    it('maps server messages and keeps ids stable between fetches', async () => {
      api.get.mockResolvedValue({
        data: { messages: [{ content: 'a', role: 'user', created_at: '2026-01-01T00:00:00Z' }, { id: 'srv-2', content: 'b', role: 'assistant' }] },
      });

      const first = await chatService.getMessages('c1');
      const second = await chatService.getMessages('c1');

      expect(first.map((message) => message.id)).toEqual(second.map((message) => message.id));
      expect(first[1]).toMatchObject({ id: 'srv-2', content: 'b', role: 'assistant', sessionId: 'c1' });
    });
  });

  describe('streaming', () => {
    it('uses the same base URL, token and cookies as the rest of the app', async () => {
      localStorage.setItem(TOKEN_KEY, 'test-token');
      fetchMock.mockResolvedValue(streamOf([event({ type: 'done', fullContent: 'ok' })]));

      await chatService.sendMessageStream({ message: 'hello', sessionId: 'c1' }, vi.fn(), vi.fn(), vi.fn());

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${API_BASE_URL}/chat/message/stream`);
      expect(init.credentials).toBe('include');
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-token');
      expect(JSON.parse(init.body as string)).toEqual({ message: 'hello', conversationId: 'c1' });
    });

    it('sends no Authorization header when there is no token (cookie session)', async () => {
      fetchMock.mockResolvedValue(streamOf([event({ type: 'done', fullContent: 'ok' })]));

      await chatService.sendMessageStream({ message: 'hello' }, vi.fn(), vi.fn(), vi.fn());

      const init = fetchMock.mock.calls[0][1] as RequestInit;
      expect(init.headers as Record<string, string>).not.toHaveProperty('Authorization');
    });

    it('delivers chunks, then the full reply with the conversation id', async () => {
      const onChunk = vi.fn();
      const onDone = vi.fn();
      const onError = vi.fn();
      fetchMock.mockResolvedValue(
        streamOf([
          event({ type: 'session', conversationId: 'new-1' }),
          // An event split across two network chunks must still be read as one.
          'data: {"type":"chunk","con',
          'tent":"Hel"}\n\n',
          event({ type: 'chunk', content: 'lo' }),
          event({ type: 'done' }),
        ]),
      );

      await chatService.sendMessageStream({ message: 'hi' }, onChunk, onDone, onError);

      expect(onChunk.mock.calls.map((call) => call[0])).toEqual(['Hel', 'lo']);
      expect(onDone).toHaveBeenCalledTimes(1);
      expect(onDone).toHaveBeenCalledWith('Hello', 'new-1');
      expect(onError).not.toHaveBeenCalled();
    });

    it('reports an HTTP failure once', async () => {
      const onError = vi.fn();
      fetchMock.mockResolvedValue({ ok: false, status: 500, body: null } as unknown as Response);

      await chatService.sendMessageStream({ message: 'hi' }, vi.fn(), vi.fn(), onError);

      expect(onError).toHaveBeenCalledTimes(1);
    });

    it('reports a request that never reached the server', async () => {
      const onError = vi.fn();
      fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

      await chatService.sendMessageStream({ message: 'hi' }, vi.fn(), vi.fn(), onError);

      expect(onError).toHaveBeenCalledWith('Failed to fetch');
    });

    it('keeps the part of a reply that arrived when the connection drops mid-stream', async () => {
      const onDone = vi.fn();
      const onError = vi.fn();
      fetchMock.mockResolvedValue(
        streamOf([event({ type: 'session', conversationId: 'c9' }), event({ type: 'chunk', content: 'Half an ans' })], { failAfter: true }),
      );

      await chatService.sendMessageStream({ message: 'hi' }, vi.fn(), onDone, onError);

      expect(onDone).toHaveBeenCalledWith('Half an ans', 'c9');
      expect(onError).not.toHaveBeenCalled();
    });

    it('does not leave the caller waiting when the stream ends without saying how', async () => {
      const onDone = vi.fn();
      const onError = vi.fn();
      fetchMock.mockResolvedValue(streamOf([event({ type: 'session', conversationId: 'c9' })]));

      await chatService.sendMessageStream({ message: 'hi' }, vi.fn(), onDone, onError);

      expect(onDone).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);
    });

    it('waits for the error handler, so a fallback request finishes before the call resolves', async () => {
      const order: string[] = [];
      fetchMock.mockResolvedValue(streamOf([event({ type: 'error', message: 'model unavailable' })]));

      await chatService.sendMessageStream({ message: 'hi' }, vi.fn(), vi.fn(), async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push('fallback finished');
      });
      order.push('stream call resolved');

      expect(order).toEqual(['fallback finished', 'stream call resolved']);
    });
  });
});
