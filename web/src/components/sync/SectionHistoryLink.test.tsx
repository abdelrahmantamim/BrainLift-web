import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SectionHistoryLink } from './SectionHistoryLink';

const opened: Array<{ open: boolean; scope: unknown }> = [];

vi.mock('./HistoryDialog', () => ({
  HistoryDialog: (props: { open: boolean; scope: unknown; onClose: () => void }) => {
    opened.push({ open: props.open, scope: props.scope });
    return props.open ? (
      <div data-testid="history-dialog">
        <button type="button" onClick={props.onClose}>
          Close
        </button>
      </div>
    ) : null;
  },
}));

describe('SectionHistoryLink', () => {
  it('opens the history of its own section, at any time, and closes again', async () => {
    const user = userEvent.setup();
    render(<SectionHistoryLink section="quizzes" />);

    expect(screen.queryByTestId('history-dialog')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Earlier copies and deleted items' }));
    expect(screen.getByTestId('history-dialog')).toBeInTheDocument();
    expect(opened.at(-1)).toEqual({ open: true, scope: 'quizzes' });

    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByTestId('history-dialog')).not.toBeInTheDocument();
  });
});
