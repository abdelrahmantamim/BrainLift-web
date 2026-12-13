import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ChatSession, Message } from '@/types/chat.types';

// Everything the page depends on is replaced, so these tests are about the
// page's own behaviour: which layout it picks for a section width, how the
// history drawer opens and closes, and what happens to the composer.
const env = vi.hoisted(() => ({
  width: 767,
  online: true,
  draftsReady: true,
  drafts: new Map<string, string>(),
  removedDrafts: [] as string[],
  chat: {
    sessions: [] as unknown[],
    messages: [] as unknown[],
    selectedSessionId: null as string | null,
    isSending: false,
    sessionsError: false,
    messagesError: false,
    isLoadingMessages: false,
    sendResult: true,
  },
  selectSession: vi.fn(),
  createSession: vi.fn(),
  sendMessage: vi.fn(),
  deleteSession: vi.fn(),
  refetch: vi.fn(),
}));

vi.mock('@/hooks/useContainerWidth', () => {
  const ref = { current: null };
  return { useContainerWidth: () => [ref, env.width] };
});

vi.mock('@/hooks/useChat', () => ({
  useChat: () => ({
    sessions: env.chat.sessions,
    messages: env.chat.messages,
    selectedSessionId: env.chat.selectedSessionId,
    selectedSession: (env.chat.sessions as ChatSession[]).find((session) => session.id === env.chat.selectedSessionId),
    isSending: env.chat.isSending,
    sessionsError: env.chat.sessionsError,
    messagesError: env.chat.messagesError,
    isLoadingMessages: env.chat.isLoadingMessages,
    refetchSessions: env.refetch,
    refetchMessages: env.refetch,
    selectSession: env.selectSession,
    createSession: env.createSession,
    sendMessage: env.sendMessage,
    deleteSession: env.deleteSession,
  }),
}));

vi.mock('@/sync', async () => {
  const React = await import('react');
  return {
    useOnline: () => env.online,
    useDraft: (key: string, initial: string) => {
      const [value, setLocal] = React.useState(env.drafts.get(key) ?? initial);
      return {
        value,
        ready: env.draftsReady,
        setValue: (next: string) => {
          env.drafts.set(key, next);
          setLocal(next);
        },
        clear: () => {
          env.drafts.delete(key);
          setLocal(initial);
        },
      };
    },
    sync: {
      drafts: {
        get: async (key: string) => env.drafts.get(key),
        set: async (key: string, value: string) => void env.drafts.set(key, value),
        remove: async (key: string) => {
          env.removedDrafts.push(key);
          env.drafts.delete(key);
        },
      },
    },
  };
});

vi.mock('@/store/authStore', () => ({
  useAuthStore: (selector: (state: { user: { id: string; email: string } }) => unknown) =>
    selector({ user: { id: 'user-1', email: 'student@example.com' } }),
}));

vi.mock('@/services/pdf.service', () => ({
  pdfService: { generatePDF: vi.fn(), downloadPDF: vi.fn() },
}));

vi.mock('@/components/chat/MessageItem', () => ({
  MessageItem: ({ message }: { message: Message }) => <div data-testid="message">{message.content}</div>,
}));

vi.mock('react-hot-toast', () => ({
  default: { success: vi.fn(), error: vi.fn() },
}));

import { ChatPage } from './ChatPage';

const now = new Date().toISOString();
const SESSIONS: ChatSession[] = [
  { id: 'conv-1', title: 'Photosynthesis', created_at: now, updatedAt: now, messageCount: 4 },
  { id: 'conv-2', title: 'French verbs', created_at: now, updatedAt: now, messageCount: 2 },
];
const MESSAGES: Message[] = [
  { id: 'm1', role: 'user', content: 'What is a chloroplast?', timestamp: now, sessionId: 'conv-1' },
  { id: 'm2', role: 'assistant', content: 'The part of a plant cell that makes sugar from light.', timestamp: now, sessionId: 'conv-1' },
];

describe('Tutor page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    env.width = 767;
    env.online = true;
    env.draftsReady = true;
    env.drafts.clear();
    env.removedDrafts.length = 0;
    Object.assign(env.chat, {
      sessions: SESSIONS,
      messages: [],
      selectedSessionId: null,
      isSending: false,
      sessionsError: false,
      messagesError: false,
      isLoadingMessages: false,
      sendResult: true,
    });
    env.sendMessage.mockImplementation(async () => env.chat.sendResult);
  });

  it('is called Tutor, not AI Chat', () => {
    render(<ChatPage />);

    expect(screen.getByText('Tutor')).toBeInTheDocument();
    expect(screen.getByTestId('tutor-empty')).toHaveTextContent(/tutor/i);
    expect(document.body.textContent).not.toMatch(/AI Chat/i);
  });

  describe('history layout follows the width of the Tutor section', () => {
    it('hides the history behind a burger button at 767 px', () => {
      env.width = 767;
      render(<ChatPage />);

      expect(screen.getByTestId('tutor-section')).toHaveAttribute('data-layout', 'drawer');
      const toggle = screen.getByTestId('tutor-history-toggle');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(toggle).toHaveAttribute('aria-controls', 'tutor-history');
      expect(screen.queryByTestId('tutor-history-panel')).not.toBeInTheDocument();
      expect(screen.queryByTestId('tutor-history-drawer')).not.toBeInTheDocument();
      expect(screen.queryByText('Photosynthesis')).not.toBeInTheDocument();
    });

    it('shows the history as a side panel at 768 px', () => {
      env.width = 768;
      render(<ChatPage />);

      expect(screen.getByTestId('tutor-section')).toHaveAttribute('data-layout', 'panel');
      const panel = screen.getByTestId('tutor-history-panel');
      expect(within(panel).getByText('Photosynthesis')).toBeInTheDocument();
      expect(screen.queryByTestId('tutor-history-toggle')).not.toBeInTheDocument();
      expect(screen.queryByTestId('tutor-history-drawer')).not.toBeInTheDocument();
    });

    it('switches live in both directions without remounting the conversation or losing the typed text', async () => {
      const user = userEvent.setup();
      env.width = 767;
      const { rerender } = render(<ChatPage />);

      const input = screen.getByTestId('tutor-input');
      const conversation = screen.getByTestId('tutor-conversation');
      await user.type(input, 'why is the sky bl');
      expect(input).toHaveValue('why is the sky bl');

      // The sidebar collapses (or the window grows): the section is now wide enough.
      env.width = 900;
      rerender(<ChatPage />);
      expect(screen.getByTestId('tutor-history-panel')).toBeInTheDocument();
      expect(screen.queryByTestId('tutor-history-toggle')).not.toBeInTheDocument();
      expect(screen.getByTestId('tutor-input')).toBe(input);
      expect(screen.getByTestId('tutor-conversation')).toBe(conversation);
      expect(input).toHaveValue('why is the sky bl');

      // And back: sidebar expanded again.
      env.width = 700;
      rerender(<ChatPage />);
      expect(screen.getByTestId('tutor-history-toggle')).toBeInTheDocument();
      expect(screen.queryByTestId('tutor-history-panel')).not.toBeInTheDocument();
      expect(screen.getByTestId('tutor-input')).toBe(input);
      expect(input).toHaveValue('why is the sky bl');
    });

    it('drops an open drawer when the section becomes wide, and does not reopen it when it narrows again', async () => {
      const user = userEvent.setup();
      env.width = 600;
      const { rerender } = render(<ChatPage />);
      await user.click(screen.getByTestId('tutor-history-toggle'));
      expect(screen.getByTestId('tutor-history-drawer')).toBeInTheDocument();

      env.width = 1000;
      rerender(<ChatPage />);
      expect(screen.queryByTestId('tutor-history-drawer')).not.toBeInTheDocument();
      expect(screen.getByTestId('tutor-history-panel')).toBeInTheDocument();

      env.width = 600;
      rerender(<ChatPage />);
      expect(screen.queryByTestId('tutor-history-drawer')).not.toBeInTheDocument();
      expect(screen.getByTestId('tutor-history-toggle')).toHaveAttribute('aria-expanded', 'false');
    });
  });

  describe('history drawer', () => {
    it('opens over the conversation and takes focus', async () => {
      const user = userEvent.setup();
      render(<ChatPage />);

      await user.click(screen.getByTestId('tutor-history-toggle'));

      const drawer = screen.getByTestId('tutor-history-drawer');
      expect(drawer).toHaveAttribute('role', 'dialog');
      expect(drawer).toHaveAttribute('id', 'tutor-history');
      expect(screen.getByTestId('tutor-history-toggle')).toHaveAttribute('aria-expanded', 'true');
      expect(within(drawer).getByText('Photosynthesis')).toBeInTheDocument();
      expect(drawer.contains(document.activeElement)).toBe(true);
      // The conversation stays mounted underneath.
      expect(screen.getByTestId('tutor-input')).toBeInTheDocument();
    });

    it('closes on Escape and returns focus to the burger button', async () => {
      const user = userEvent.setup();
      render(<ChatPage />);
      const toggle = screen.getByTestId('tutor-history-toggle');
      await user.click(toggle);

      await user.keyboard('{Escape}');

      expect(screen.queryByTestId('tutor-history-drawer')).not.toBeInTheDocument();
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(document.activeElement).toBe(toggle);
    });

    it('closes on a click outside it', async () => {
      const user = userEvent.setup();
      render(<ChatPage />);
      await user.click(screen.getByTestId('tutor-history-toggle'));

      fireEvent.mouseDown(screen.getByTestId('tutor-messages'));

      expect(screen.queryByTestId('tutor-history-drawer')).not.toBeInTheDocument();
    });

    it('closes on a press on its backdrop and keeps the browser from dropping focus on the page body', async () => {
      const user = userEvent.setup();
      render(<ChatPage />);
      const toggle = screen.getByTestId('tutor-history-toggle');
      await user.click(toggle);

      // Not cancelled, the press would blur whatever has focus: the backdrop is not focusable.
      const notCancelled = fireEvent.mouseDown(screen.getByTestId('tutor-history-backdrop'));

      expect(notCancelled).toBe(false);
      expect(screen.queryByTestId('tutor-history-drawer')).not.toBeInTheDocument();
      expect(document.activeElement).toBe(toggle);
    });

    it('leaves a press on something else outside it alone, so focus goes where the student clicked', async () => {
      const user = userEvent.setup();
      render(<ChatPage />);
      await user.click(screen.getByTestId('tutor-history-toggle'));

      const notCancelled = fireEvent.mouseDown(screen.getByTestId('tutor-input'));

      expect(notCancelled).toBe(true);
      expect(screen.queryByTestId('tutor-history-drawer')).not.toBeInTheDocument();
    });

    it('stays open for clicks inside it and closes with its own close button', async () => {
      const user = userEvent.setup();
      render(<ChatPage />);
      await user.click(screen.getByTestId('tutor-history-toggle'));

      fireEvent.mouseDown(screen.getByText('Conversations'));
      expect(screen.getByTestId('tutor-history-drawer')).toBeInTheDocument();

      await user.click(screen.getByTestId('tutor-history-close'));
      expect(screen.queryByTestId('tutor-history-drawer')).not.toBeInTheDocument();
    });

    it('closes when a conversation is selected', async () => {
      const user = userEvent.setup();
      render(<ChatPage />);
      await user.click(screen.getByTestId('tutor-history-toggle'));

      await user.click(screen.getByText('French verbs'));

      expect(env.selectSession).toHaveBeenCalledWith(SESSIONS[1]);
      expect(screen.queryByTestId('tutor-history-drawer')).not.toBeInTheDocument();
    });

    it('closes when a new conversation is started', async () => {
      const user = userEvent.setup();
      render(<ChatPage />);
      await user.click(screen.getByTestId('tutor-history-toggle'));

      await user.click(screen.getByTestId('tutor-new-conversation'));

      expect(env.createSession).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('tutor-history-drawer')).not.toBeInTheDocument();
    });

    it('keeps Tab inside the drawer', async () => {
      const user = userEvent.setup();
      render(<ChatPage />);
      await user.click(screen.getByTestId('tutor-history-toggle'));
      const drawer = screen.getByTestId('tutor-history-drawer');

      for (let presses = 0; presses < 12; presses += 1) {
        await user.tab();
        expect(drawer.contains(document.activeElement)).toBe(true);
      }
    });

    it('does not close while the delete confirmation it opened is being used', async () => {
      const user = userEvent.setup();
      render(<ChatPage />);
      await user.click(screen.getByTestId('tutor-history-toggle'));
      await user.click(screen.getAllByTestId('tutor-history-delete')[0]);

      // The confirmation is rendered outside the drawer; a click in it is not an "outside click".
      fireEvent.mouseDown(screen.getByText('Delete conversation?'));
      expect(screen.getByTestId('tutor-history-drawer')).toBeInTheDocument();

      // Escape closes the confirmation first, not the drawer.
      await user.keyboard('{Escape}');
      expect(screen.queryByText('Delete conversation?')).not.toBeInTheDocument();
      expect(screen.getByTestId('tutor-history-drawer')).toBeInTheDocument();
      expect(env.deleteSession).not.toHaveBeenCalled();
    });
  });

  describe('composer', () => {
    it('sends the message and clears the box', async () => {
      const user = userEvent.setup();
      render(<ChatPage />);

      await user.type(screen.getByTestId('tutor-input'), 'Explain osmosis');
      await user.click(screen.getByTestId('tutor-send'));

      expect(env.sendMessage).toHaveBeenCalledWith('Explain osmosis', undefined);
      await waitFor(() => expect(screen.getByTestId('tutor-input')).toHaveValue(''));
    });

    it('hands the text back when the message could not be sent', async () => {
      const user = userEvent.setup();
      env.chat.sendResult = false;
      render(<ChatPage />);

      await user.type(screen.getByTestId('tutor-input'), 'Explain osmosis');
      await user.click(screen.getByTestId('tutor-send'));

      await waitFor(() => expect(screen.getByTestId('tutor-input')).toHaveValue('Explain osmosis'));
    });

    it('is disabled offline with an explanation, while loaded messages stay readable', () => {
      env.online = false;
      env.width = 900;
      env.chat.selectedSessionId = 'conv-1';
      env.chat.messages = MESSAGES;
      render(<ChatPage />);

      expect(screen.getByTestId('tutor-input')).toBeDisabled();
      expect(screen.getByTestId('tutor-send')).toBeDisabled();
      const notice = within(screen.getByTestId('tutor-composer')).getByTestId('offline-notice');
      expect(notice).toHaveTextContent(/needs a connection/i);
      expect(screen.getAllByTestId('message')).toHaveLength(2);
      expect(screen.getByText('What is a chloroplast?')).toBeInTheDocument();
      // Deleting is online-only too.
      for (const button of screen.getAllByTestId('tutor-history-delete')) expect(button).toBeDisabled();
    });

    it('is enabled online without any notice', () => {
      render(<ChatPage />);

      expect(screen.getByTestId('tutor-input')).toBeEnabled();
      expect(screen.queryByTestId('offline-notice')).not.toBeInTheDocument();
    });
  });

  describe('draft of the half-typed message', () => {
    it('restores what was typed before, for a new conversation', async () => {
      env.drafts.set('tutor-draft:new', 'half a question about mito');
      render(<ChatPage />);

      await waitFor(() => expect(screen.getByTestId('tutor-input')).toHaveValue('half a question about mito'));
    });

    it('saves every change under the conversation it belongs to', async () => {
      const user = userEvent.setup();
      env.chat.selectedSessionId = 'conv-1';
      env.chat.messages = MESSAGES;
      render(<ChatPage />);

      await user.type(screen.getByTestId('tutor-input'), 'and what about');

      await waitFor(() => expect(env.drafts.get('tutor-draft:conv-1')).toBe('and what about'));
      expect(env.drafts.has('tutor-draft:new')).toBe(false);
    });

    it('removes the draft once the message has been sent', async () => {
      const user = userEvent.setup();
      render(<ChatPage />);

      await user.type(screen.getByTestId('tutor-input'), 'Explain osmosis');
      await waitFor(() => expect(env.drafts.get('tutor-draft:new')).toBe('Explain osmosis'));
      await user.click(screen.getByTestId('tutor-send'));

      await waitFor(() => expect(env.drafts.has('tutor-draft:new')).toBe(false));
    });

    it('keeps each conversation its own draft when switching', async () => {
      const user = userEvent.setup();
      env.width = 900;
      env.drafts.set('tutor-draft:conv-2', 'je suis, tu es');
      env.chat.selectedSessionId = 'conv-1';
      // Selecting is the hook's job; emulate it changing the selected id.
      env.selectSession.mockImplementation((session: ChatSession) => {
        env.chat.selectedSessionId = session.id;
      });
      const { rerender } = render(<ChatPage />);
      const input = screen.getByTestId('tutor-input');
      await user.type(input, 'light reactions');
      await waitFor(() => expect(env.drafts.get('tutor-draft:conv-1')).toBe('light reactions'));

      await user.click(screen.getByText('French verbs'));
      rerender(<ChatPage />);

      await waitFor(() => expect(screen.getByTestId('tutor-input')).toHaveValue('je suis, tu es'));
      expect(screen.getByTestId('tutor-input')).toBe(input);
      expect(env.drafts.get('tutor-draft:conv-1')).toBe('light reactions');
    });

    it('still lets the student type when the drafts store never becomes ready', async () => {
      const user = userEvent.setup();
      env.draftsReady = false;
      render(<ChatPage />);

      await user.type(screen.getByTestId('tutor-input'), 'typing works anyway');

      expect(screen.getByTestId('tutor-input')).toHaveValue('typing works anyway');
      expect(env.drafts.size).toBe(0);
    });

    it('forgets the draft of a conversation that is deleted', async () => {
      const user = userEvent.setup();
      env.width = 900;
      render(<ChatPage />);

      await user.click(screen.getAllByTestId('tutor-history-delete')[0]);
      await user.click(screen.getByTestId('tutor-history-delete-confirm'));

      expect(env.deleteSession).toHaveBeenCalledWith('conv-1');
      await act(async () => {});
      expect(env.removedDrafts).toContain('tutor-draft:conv-1');
    });
  });

  describe('failures stay inside the page', () => {
    it('offers a retry in the history when it could not be loaded', async () => {
      const user = userEvent.setup();
      env.width = 900;
      env.chat.sessions = [];
      env.chat.sessionsError = true;
      render(<ChatPage />);

      await user.click(within(screen.getByTestId('tutor-history-error')).getByRole('button', { name: /try again/i }));
      expect(env.refetch).toHaveBeenCalled();
    });

    it('offers a retry in the conversation when it could not be loaded', async () => {
      const user = userEvent.setup();
      env.chat.selectedSessionId = 'conv-1';
      env.chat.messagesError = true;
      render(<ChatPage />);

      await user.click(within(screen.getByTestId('tutor-messages-error')).getByRole('button', { name: /try again/i }));
      expect(env.refetch).toHaveBeenCalled();
    });

    it('explains an unloaded conversation while offline instead of showing an empty one', () => {
      env.online = false;
      env.chat.selectedSessionId = 'conv-1';
      env.chat.isLoadingMessages = true;
      render(<ChatPage />);

      expect(screen.queryByTestId('tutor-empty')).not.toBeInTheDocument();
      expect(within(screen.getByTestId('tutor-messages')).getByTestId('offline-notice')).toBeInTheDocument();
    });
  });
});
