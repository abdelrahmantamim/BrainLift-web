import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QuizCard } from './QuizCard';
import type { Quiz } from '@/types/quiz.types';

vi.mock('date-fns', async (importOriginal) => ({
  ...(await importOriginal<typeof import('date-fns')>()),
  formatDistanceToNow: vi.fn(() => '2 hours ago'),
}));

const question = (id: string) => ({ id, question: `Question ${id}`, options: ['a', 'b', 'c', 'd'], correctAnswer: 0 });

const baseQuiz: Quiz = {
  id: 'quiz-1',
  title: 'JavaScript Fundamentals',
  description: 'Test your knowledge of JavaScript basics',
  questions: Array.from({ length: 10 }, (_, i) => question(`q${i}`)),
  tags: ['programming', 'javascript'],
  category: 'science',
  difficulty: 'medium',
  sourceType: 'manual',
  createdAt: '2026-01-01T00:00:00.000Z',
  stats: { attempts: 3, bestScore: 80, lastAttempt: '2026-01-02T00:00:00.000Z' },
  pending: false,
  conflictId: null,
};

describe('QuizCard', () => {
  const handlers = {
    onStart: vi.fn(),
    onEdit: vi.fn(),
    onDelete: vi.fn(),
    onRename: vi.fn(),
    onUpdateTags: vi.fn(),
  };

  const renderCard = (quiz: Partial<Quiz> = {}, props: Partial<React.ComponentProps<typeof QuizCard>> = {}) =>
    render(<QuizCard quiz={{ ...baseQuiz, ...quiz }} {...handlers} {...props} />);

  beforeEach(() => {
    vi.clearAllMocks();
    // The menu and the share dialog render into #modal-root (see index.html).
    const modalRoot = document.createElement('div');
    modalRoot.id = 'modal-root';
    document.body.appendChild(modalRoot);
  });

  afterEach(() => {
    document.getElementById('modal-root')?.remove();
  });

  it('shows the title, description, question count and last attempt', () => {
    renderCard();
    const card = screen.getByTestId('quiz-card');
    expect(card).toHaveAttribute('data-quiz-id', 'quiz-1');
    expect(screen.getByText('JavaScript Fundamentals')).toBeInTheDocument();
    expect(screen.getByText('Test your knowledge of JavaScript basics')).toBeInTheDocument();
    expect(screen.getByTestId('card-question-count')).toHaveTextContent('10');
    expect(screen.getByText('2 hours ago')).toBeInTheDocument();
    expect(screen.getByText('Medium')).toBeInTheDocument();
  });

  it.each(['grid', 'list'] as const)('shows the best score as a percentage in the %s view', (viewMode) => {
    renderCard({}, { viewMode });
    expect(screen.getByTestId('card-best-score')).toHaveTextContent('80%');
    expect(screen.queryByText(/\d+\/\d+/)).not.toBeInTheDocument();
  });

  it('rounds the best score and hides it when the quiz was never attempted', () => {
    const { unmount } = renderCard({ stats: { attempts: 1, bestScore: 66.666, lastAttempt: null } });
    expect(screen.getByTestId('card-best-score')).toHaveTextContent('67%');
    unmount();
    renderCard({ stats: { attempts: 0, bestScore: null, lastAttempt: null } });
    expect(screen.queryByTestId('card-best-score')).not.toBeInTheDocument();
  });

  it.each(['grid', 'list'] as const)('puts Start and Edit on their own full-width rows in the %s view', (viewMode) => {
    renderCard({}, { viewMode });
    const start = screen.getByTestId('card-start');
    const edit = screen.getByTestId('card-edit');
    // Stacked: same column container, each stretched across it.
    expect(start.parentElement).toBe(edit.parentElement);
    expect(start.parentElement).toHaveClass('flex', 'flex-col');
    expect(start).toHaveClass('w-full');
    expect(edit).toHaveClass('w-full');
    expect(start.compareDocumentPosition(edit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('calls onStart and onEdit', async () => {
    const user = userEvent.setup();
    renderCard();
    await user.click(screen.getByTestId('card-start'));
    expect(handlers.onStart).toHaveBeenCalledWith(expect.objectContaining({ id: 'quiz-1' }));
    await user.click(screen.getByTestId('card-edit'));
    expect(handlers.onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'quiz-1' }));
    expect(handlers.onStart).toHaveBeenCalledTimes(1);
  });

  it('keeps a 120-character title in the DOM with a tooltip and a clamp', () => {
    const title = 'Supercalifragilistic'.repeat(6);
    expect(title).toHaveLength(120);
    renderCard({ title });
    const heading = screen.getByTestId('card-title');
    expect(heading).toHaveTextContent(title);
    expect(heading).toHaveAttribute('title', title);
    expect(heading.className).toMatch(/line-clamp-2/);
    expect(heading.className).toMatch(/overflow-wrap:anywhere/);
  });

  it('wraps tags and collapses the rest into "+N" with the hidden names available', () => {
    const tags = Array.from({ length: 12 }, (_, i) => `tag-${i + 1}`);
    renderCard({ tags });
    const row = screen.getByTestId('card-tags');
    expect(row).toHaveClass('flex-wrap');
    expect(within(row).getByText('tag-1')).toBeInTheDocument();
    expect(within(row).getByText('tag-3')).toBeInTheDocument();
    expect(within(row).queryByText('tag-4')).not.toBeInTheDocument();
    const more = screen.getByTestId('card-tags-more');
    expect(more).toHaveTextContent('+9');
    expect(more).toHaveAttribute('title', tags.slice(3).join(', '));
  });

  it('shows no tag row without tags', () => {
    renderCard({ tags: [] });
    expect(screen.queryByTestId('card-tags')).not.toBeInTheDocument();
  });

  it('shows a known category by name and icon', () => {
    renderCard({ category: 'science' });
    expect(screen.getByTestId('card-category')).toHaveTextContent('Science');
    expect(screen.getByText('🔬')).toBeInTheDocument();
  });

  it('shows an unknown category under its own name, not "General"', () => {
    renderCard({ category: 'astronomy' });
    expect(screen.getByTestId('card-category')).toHaveTextContent('Astronomy');
    expect(screen.queryByText('General')).not.toBeInTheDocument();
  });

  it('shows no category label when there is none', () => {
    renderCard({ category: null });
    expect(screen.queryByTestId('card-category')).not.toBeInTheDocument();
  });

  it('says "Saved on this device" only while changes are pending', () => {
    const { unmount } = renderCard({ pending: true });
    expect(screen.getByTestId('card-pending')).toHaveTextContent('Saved on this device');
    unmount();
    renderCard({ pending: false });
    expect(screen.queryByTestId('card-pending')).not.toBeInTheDocument();
  });

  it('marks a quiz that has a conflict to review', () => {
    const { unmount } = renderCard({ conflictId: 'c1' });
    expect(screen.getByTestId('card-conflict')).toHaveTextContent('To review');
    unmount();
    renderCard();
    expect(screen.queryByTestId('card-conflict')).not.toBeInTheDocument();
  });

  it('has an overflow menu that is visible without hovering', () => {
    renderCard();
    const button = screen.getByTestId('card-menu');
    expect(button).toBeVisible();
    expect(button.className).not.toMatch(/opacity-0|group-hover|hidden/);
    expect(button).toHaveAccessibleName(/more actions/i);
  });

  it('opens the menu and runs each action', async () => {
    const user = userEvent.setup();
    renderCard();
    const menuButton = screen.getByTestId('card-menu');

    await user.click(menuButton);
    await user.click(screen.getByRole('menuitem', { name: 'Rename' }));
    expect(handlers.onRename).toHaveBeenCalledWith(expect.objectContaining({ id: 'quiz-1' }));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    await user.click(menuButton);
    await user.click(screen.getByRole('menuitem', { name: 'Edit Tags' }));
    expect(handlers.onUpdateTags).toHaveBeenCalledWith(expect.objectContaining({ id: 'quiz-1' }));

    await user.click(menuButton);
    await user.click(screen.getByRole('menuitem', { name: 'Share' }));
    expect(screen.getByText('Share JavaScript Fundamentals')).toBeInTheDocument();

    await user.click(menuButton);
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(handlers.onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: 'quiz-1' }));
  });

  it('closes the menu on an outside click and on Escape', async () => {
    const user = userEvent.setup();
    renderCard();
    await user.click(screen.getByTestId('card-menu'));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    await user.click(screen.getByTestId('card-menu-backdrop'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('card-menu'));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('keeps the menu open and next to its button while the page scrolls, and closes it once the button is off the screen', async () => {
    const user = userEvent.setup();
    renderCard();
    const button = screen.getByTestId('card-menu');
    const at = (top: number) => ({ top, left: 300, right: 340, bottom: top + 40, width: 40, height: 40, x: 300, y: top, toJSON: () => ({}) }) as DOMRect;
    const place = vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(at(500));
    await user.click(button);
    expect(screen.getByRole('menu')).toHaveStyle({ top: '544px', left: '140px' });

    // The scroll that brought the button into view is reported after the click: nothing has moved.
    fireEvent.scroll(window);
    fireEvent(window, new Event('resize'));
    expect(screen.getByRole('menu')).toHaveStyle({ top: '544px', left: '140px' });

    // The page scrolls on: the menu goes with its button.
    place.mockReturnValue(at(380));
    fireEvent.scroll(window);
    expect(screen.getByRole('menu')).toHaveStyle({ top: '424px', left: '140px' });

    // Scrolled out of sight: the menu goes away.
    place.mockReturnValue(at(-200));
    fireEvent.scroll(window);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('keeps the menu inside a 320px-wide screen', async () => {
    const user = userEvent.setup();
    const original = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 320 });
    try {
      renderCard();
      await user.click(screen.getByTestId('card-menu'));
      const menu = screen.getByTestId('card-menu-list');
      const left = parseFloat(menu.style.left);
      const width = parseFloat(menu.style.width);
      expect(left).toBeGreaterThanOrEqual(8);
      expect(left + width).toBeLessThanOrEqual(320 - 8);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: original });
    }
  });

  it('turns off sharing and PDF export while offline', async () => {
    const user = userEvent.setup();
    renderCard({}, { online: false });
    await user.click(screen.getByTestId('card-menu'));
    expect(screen.getByRole('menuitem', { name: 'Share' })).toBeDisabled();
    expect(screen.getByRole('menuitem', { name: 'Export PDF' })).toBeDisabled();
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toBeEnabled();
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeEnabled();
  });

  it('cannot share a quiz the server has not received yet', async () => {
    const user = userEvent.setup();
    renderCard({ pending: true });
    await user.click(screen.getByTestId('card-menu'));
    expect(screen.getByRole('menuitem', { name: 'Share' })).toBeDisabled();
  });

  it('falls back to a placeholder for an empty title', () => {
    renderCard({ title: '' });
    expect(screen.getByTestId('card-title')).toHaveTextContent('Untitled quiz');
  });
});
