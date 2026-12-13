import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Modal } from './Modal';

function Harness({ onClose = () => {}, nested = false }: { onClose?: () => void; nested?: boolean }) {
  const [open, setOpen] = useState(false);
  const [innerOpen, setInnerOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Open</button>
      <Modal
        isOpen={open}
        onClose={() => {
          onClose();
          setOpen(false);
        }}
        title="Outer"
        description="About this dialog"
        testId="outer"
      >
        <button>First</button>
        <button>Second</button>
        {nested && <button onClick={() => setInnerOpen(true)}>Open inner</button>}
      </Modal>
      {nested && (
        <Modal isOpen={innerOpen} onClose={() => setInnerOpen(false)} title="Inner" testId="inner">
          <button>Inner action</button>
        </Modal>
      )}
    </>
  );
}

describe('Modal', () => {
  it('renders nothing while closed', () => {
    render(<Harness />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is a labelled, described modal dialog', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByText('Open'));
    const dialog = screen.getByRole('dialog', { name: 'Outer' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleDescription('About this dialog');
    expect(dialog).toHaveAttribute('data-testid', 'outer');
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('moves focus in, keeps Tab inside, and gives focus back on close', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const opener = screen.getByText('Open');
    await user.click(opener);

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveFocus();

    await user.tab();
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    await user.tab();
    expect(screen.getByText('First')).toHaveFocus();
    await user.tab();
    expect(screen.getByText('Second')).toHaveFocus();
    // Wraps instead of escaping to the page behind.
    await user.tab();
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByText('Second')).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });

  it('closes on Escape and from the close button', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);

    await user.click(screen.getByText('Open'));
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.click(screen.getByText('Open'));
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('Escape closes only the dialog on top', async () => {
    const user = userEvent.setup();
    render(<Harness nested />);
    await user.click(screen.getByText('Open'));
    await user.click(screen.getByText('Open inner'));
    expect(screen.getAllByRole('dialog')).toHaveLength(2);

    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('inner')).toBeNull();
    expect(screen.getByTestId('outer')).toBeInTheDocument();
    // Focus returns to what opened the inner dialog, still inside the outer one.
    expect(screen.getByText('Open inner')).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('locks page scrolling while open and restores it afterwards', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    document.body.style.overflow = 'auto';
    await user.click(screen.getByText('Open'));
    expect(document.body.style.overflow).toBe('hidden');
    await user.keyboard('{Escape}');
    expect(document.body.style.overflow).toBe('auto');
    document.body.style.overflow = '';
  });

  it('can hide the close button', () => {
    render(
      <Modal isOpen onClose={() => {}} title="No close" showCloseButton={false}>
        <p>Body</p>
      </Modal>,
    );
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
  });
});
