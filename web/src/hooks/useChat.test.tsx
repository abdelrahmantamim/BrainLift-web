import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import toast from 'react-hot-toast';
import type { ChatSession, Message } from '@/types/chat.types';

const env = vi.hoisted(() => ({
  service: {
    getSessions: vi.fn(),
    getMessages: vi.fn(),
    sendMessage: vi.fn(),
    sendMessageStream: vi.fn(),
    deleteSession: vi.fn(),
  },
  checkAndGate: vi.fn(),
  invalidateCache: vi.fn(),
}));

vi.mock('@/services/chat.service', () => ({ chatService: env.service }));
vi.mock('@/utils/limits', () => ({ checkAndGate: env.checkAndGate, invalidateCache: env.invalidateCache }));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import { useChat } from './useChat';

const now = new Date().toISOString();
const SESSIONS: ChatSession[] = [
  { id: 'conv-1', title: 'Photosynthesis', created_at: now, updatedAt: now, messageCount: 2 },
  { id: 'conv-2', title: 'French verbs', created_at: now, updatedAt: now, messageCount: 2 },
];
const HISTORY: Message[] = [
  { id: 'm1', role: 'user', content: 'What is a chloroplast?', timestamp: now, sessionId: 'conv-1' },
  { id: 'm2', role: 'assistant', content: 'Where a plant cell makes sugar.', timestamp: now, sessionId: 'conv-1' },
];

type StreamArgs = [
  request: { message: string; sessionId?: string },
  onChunk: (chunk: string) => void,
  onDone: (full: string, conversationId?: string) => void,
  onError: (error: string) => void | Promise<void>,
  onReset?: () => void,
];

function setup(useStreaming = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, ...renderHook(() => useChat(useStreaming), { wrapper }) };
}

const contents = (messages: Message[]) => messages.map((message) => `${message.role}: ${message.content}`);

describe('useChat', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const method of Object.values(env.service)) method.mockReset();
    env.service.getSessions.mockResolvedValue(SESSIONS);
    env.service.getMessages.mockResolvedValue(HISTORY);
    env.checkAndGate.mockResolvedValue(true);
  });

  it('loads the history and starts on an empty new conversation', async () => {
    const { result } = setup();

    await waitFor(() => expect(result.current.sessions).toEqual(SESSIONS));
    expect(result.current.selectedSessionId).toBeNull();
    expect(result.current.messages).toEqual([]);
    expect(result.current.isLoadingMessages).toBe(false);
    expect(env.service.getMessages).not.toHaveBeenCalled();
  });

  it('loads a conversation when it is selected', async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.sessions).toHaveLength(2));

    act(() => result.current.selectSession(SESSIONS[0]));
    expect(result.current.isLoadingMessages).toBe(true);

    await waitFor(() => expect(result.current.messages).toEqual(HISTORY));
    expect(result.current.selectedSession).toEqual(SESSIONS[0]);
    expect(result.current.isLoadingMessages).toBe(false);
    expect(result.current.messagesError).toBe(false);
  });

  it('reports a history or conversation that could not be fetched, instead of showing it as empty', async () => {
    env.service.getSessions.mockRejectedValue(new Error('Network Error'));
    env.service.getMessages.mockRejectedValue(new Error('Network Error'));
    const { result } = setup();

    await waitFor(() => expect(result.current.sessionsError).toBe(true));

    act(() => result.current.selectSession(SESSIONS[0]));
    await waitFor(() => expect(result.current.messagesError).toBe(true));
    expect(toast.error).not.toHaveBeenCalled();
  });

  describe('sending with streaming', () => {
    it('shows the message at once, fills the reply as it arrives, then moves to the new conversation', async () => {
      let stream!: StreamArgs;
      let finishStream!: () => void;
      env.service.sendMessageStream.mockImplementation((...args: StreamArgs) => {
        stream = args;
        return new Promise<void>((resolve) => {
          finishStream = resolve;
        });
      });
      const { result } = setup();
      await waitFor(() => expect(result.current.sessions).toHaveLength(2));

      let sending!: Promise<boolean>;
      act(() => {
        sending = result.current.sendMessage('Explain osmosis');
      });

      await waitFor(() => expect(contents(result.current.messages)).toEqual(['user: Explain osmosis', 'assistant: ']));
      expect(result.current.isSending).toBe(true);
      expect(stream[0]).toEqual({ message: 'Explain osmosis', sessionId: undefined, fileContext: undefined });

      act(() => stream[1]('Water '));
      act(() => stream[1]('moves.'));
      expect(contents(result.current.messages)).toEqual(['user: Explain osmosis', 'assistant: Water moves.']);

      await act(async () => {
        stream[2]('Water moves across a membrane.', 'conv-new');
        finishStream();
        await sending;
      });

      await expect(sending).resolves.toBe(true);
      expect(result.current.selectedSessionId).toBe('conv-new');
      expect(contents(result.current.messages)).toEqual(['user: Explain osmosis', 'assistant: Water moves across a membrane.']);
      expect(result.current.messages.every((message) => message.sessionId === 'conv-new')).toBe(true);
      expect(result.current.isSending).toBe(false);
      // The finished exchange is in the cache: the conversation is not fetched again and cannot flash empty.
      expect(env.service.getMessages).not.toHaveBeenCalled();
      expect(env.invalidateCache).toHaveBeenCalled();
    });

    it('appends to an existing conversation', async () => {
      env.service.sendMessageStream.mockImplementation(async (...args: StreamArgs) => {
        args[1]('It is ');
        args[2]('It is green.', 'conv-1');
      });
      const { result } = setup();
      act(() => result.current.selectSession(SESSIONS[0]));
      await waitFor(() => expect(result.current.messages).toHaveLength(2));

      let delivered = false;
      await act(async () => {
        delivered = await result.current.sendMessage('What colour is it?');
      });

      expect(delivered).toBe(true);
      expect(env.service.sendMessageStream.mock.calls[0][0]).toMatchObject({ sessionId: 'conv-1' });
      expect(contents(result.current.messages)).toEqual([
        'user: What is a chloroplast?',
        'assistant: Where a plant cell makes sugar.',
        'user: What colour is it?',
        'assistant: It is green.',
      ]);
      expect(result.current.selectedSessionId).toBe('conv-1');
    });

    it('starts the reply over when the server says so', async () => {
      let stream!: StreamArgs;
      env.service.sendMessageStream.mockImplementation((...args: StreamArgs) => {
        stream = args;
        return new Promise<void>(() => undefined);
      });
      const { result } = setup();
      act(() => void result.current.sendMessage('Explain osmosis'));
      await waitFor(() => expect(result.current.messages).toHaveLength(2));

      act(() => stream[1]('A first attem'));
      act(() => stream[4]?.());
      act(() => stream[1]('Second attempt'));

      expect(contents(result.current.messages)).toEqual(['user: Explain osmosis', 'assistant: Second attempt']);
    });

    it('asks again without streaming when the stream fails, and still delivers', async () => {
      env.service.sendMessageStream.mockImplementation(async (...args: StreamArgs) => {
        args[1]('Half a rep');
        await args[3]('stream broke');
      });
      env.service.sendMessage.mockResolvedValue({
        message: { id: 'srv-1', role: 'assistant', content: 'The whole reply.', timestamp: now, sessionId: 'conv-new' },
        conversationId: 'conv-new',
      });
      const { result } = setup();

      let delivered = false;
      await act(async () => {
        delivered = await result.current.sendMessage('Explain osmosis');
      });

      expect(delivered).toBe(true);
      expect(env.service.sendMessage).toHaveBeenCalledWith({ message: 'Explain osmosis', sessionId: undefined, fileContext: undefined });
      expect(contents(result.current.messages)).toEqual(['user: Explain osmosis', 'assistant: The whole reply.']);
      expect(result.current.selectedSessionId).toBe('conv-new');
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('leaves nothing of a failed attempt behind and says so once', async () => {
      env.service.sendMessageStream.mockImplementation(async (...args: StreamArgs) => {
        await args[3]('stream broke');
      });
      env.service.sendMessage.mockRejectedValue(new Error('Network Error'));
      const { result } = setup();

      let delivered = true;
      await act(async () => {
        delivered = await result.current.sendMessage('Explain osmosis');
      });

      expect(delivered).toBe(false);
      expect(result.current.messages).toEqual([]);
      expect(result.current.selectedSessionId).toBeNull();
      expect(result.current.isSending).toBe(false);
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalledWith('Your message could not be sent. Please try again.');
    });

    it('keeps the earlier messages of an existing conversation when a send fails', async () => {
      env.service.sendMessageStream.mockRejectedValue(new Error('boom'));
      const { result } = setup();
      act(() => result.current.selectSession(SESSIONS[0]));
      await waitFor(() => expect(result.current.messages).toHaveLength(2));

      let delivered = true;
      await act(async () => {
        delivered = await result.current.sendMessage('And then?');
      });

      expect(delivered).toBe(false);
      expect(result.current.messages).toEqual(HISTORY);
    });

    it('does not pull the student back to a conversation they left while the reply was on its way', async () => {
      let stream!: StreamArgs;
      let finishStream!: () => void;
      env.service.sendMessageStream.mockImplementation((...args: StreamArgs) => {
        stream = args;
        return new Promise<void>((resolve) => {
          finishStream = resolve;
        });
      });
      const { result, client } = setup();
      await waitFor(() => expect(result.current.sessions).toHaveLength(2));

      let sending!: Promise<boolean>;
      act(() => {
        sending = result.current.sendMessage('Explain osmosis');
      });
      await waitFor(() => expect(result.current.messages).toHaveLength(2));

      act(() => result.current.selectSession(SESSIONS[0]));
      await waitFor(() => expect(result.current.messages).toEqual(HISTORY));

      await act(async () => {
        stream[2]('Water moves across a membrane.', 'conv-new');
        finishStream();
        await sending;
      });

      expect(result.current.selectedSessionId).toBe('conv-1');
      expect(result.current.messages).toEqual(HISTORY);
      // The reply was not lost: it is waiting in the conversation it belongs to.
      expect(contents(client.getQueryData<Message[]>(['chat-messages', 'conv-new']) ?? [])).toEqual([
        'user: Explain osmosis',
        'assistant: Water moves across a membrane.',
      ]);
    });
  });

  it('sends in one piece when streaming is off', async () => {
    env.service.sendMessage.mockResolvedValue({
      message: { id: 'srv-1', role: 'assistant', content: 'The whole reply.', timestamp: now, sessionId: 'conv-new' },
      conversationId: 'conv-new',
    });
    const { result } = setup(false);

    let delivered = false;
    await act(async () => {
      delivered = await result.current.sendMessage('Explain osmosis');
    });

    expect(delivered).toBe(true);
    expect(env.service.sendMessageStream).not.toHaveBeenCalled();
    expect(contents(result.current.messages)).toEqual(['user: Explain osmosis', 'assistant: The whole reply.']);
  });

  it('sends nothing when the plan limit says no', async () => {
    env.checkAndGate.mockResolvedValue(false);
    const { result } = setup();

    let delivered = true;
    await act(async () => {
      delivered = await result.current.sendMessage('Explain osmosis');
    });

    expect(delivered).toBe(false);
    expect(env.checkAndGate).toHaveBeenCalledWith('chat', 'chat_send');
    expect(env.service.sendMessageStream).not.toHaveBeenCalled();
    expect(result.current.messages).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('starts a new conversation without asking the server or announcing it', async () => {
    const { result } = setup();
    act(() => result.current.selectSession(SESSIONS[0]));
    await waitFor(() => expect(result.current.messages).toHaveLength(2));

    act(() => result.current.createSession());

    expect(result.current.selectedSessionId).toBeNull();
    expect(result.current.messages).toEqual([]);
    expect(toast.success).not.toHaveBeenCalled();
    expect(env.service.sendMessage).not.toHaveBeenCalled();
  });

  describe('deleting', () => {
    it('removes the conversation, leaves it if it was open, and refreshes the history', async () => {
      env.service.deleteSession.mockResolvedValue(undefined);
      const { result, client } = setup();
      act(() => result.current.selectSession(SESSIONS[0]));
      await waitFor(() => expect(result.current.messages).toHaveLength(2));
      env.service.getSessions.mockResolvedValue([SESSIONS[1]]);

      act(() => result.current.deleteSession('conv-1'));

      await waitFor(() => expect(result.current.sessions).toEqual([SESSIONS[1]]));
      expect(env.service.deleteSession.mock.calls[0][0]).toBe('conv-1');
      expect(result.current.selectedSessionId).toBeNull();
      expect(client.getQueryData(['chat-messages', 'conv-1'])).toBeUndefined();
      expect(toast.success).toHaveBeenCalledWith('Conversation deleted');
    });

    it('stays on the open conversation when a different one is deleted', async () => {
      env.service.deleteSession.mockResolvedValue(undefined);
      const { result } = setup();
      act(() => result.current.selectSession(SESSIONS[0]));
      await waitFor(() => expect(result.current.messages).toHaveLength(2));

      act(() => result.current.deleteSession('conv-2'));

      await waitFor(() => expect(toast.success).toHaveBeenCalled());
      expect(result.current.selectedSessionId).toBe('conv-1');
      expect(result.current.messages).toEqual(HISTORY);
    });

    it('says so when it could not be deleted, and keeps everything', async () => {
      env.service.deleteSession.mockRejectedValue(new Error('Network Error'));
      const { result } = setup();
      act(() => result.current.selectSession(SESSIONS[0]));
      await waitFor(() => expect(result.current.messages).toHaveLength(2));

      act(() => result.current.deleteSession('conv-1'));

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('The conversation could not be deleted. Please try again.'));
      expect(result.current.selectedSessionId).toBe('conv-1');
      expect(result.current.sessions).toEqual(SESSIONS);
    });
  });
});
