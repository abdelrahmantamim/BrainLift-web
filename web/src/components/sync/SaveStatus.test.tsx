import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { SyncStatus } from '@/sync/contract';
import { SaveStatus } from './SaveStatus';

const mocks = vi.hoisted(() => ({
  status: {
    state: 'saved',
    online: true,
    pendingChanges: 0,
    pendingUploads: 0,
    needsAttention: 0,
    lastSyncedAt: null,
  } as SyncStatus,
}));

vi.mock('@/sync', () => ({
  useSyncStatus: () => mocks.status,
}));

function setState(state: SyncStatus['state'], extra: Partial<SyncStatus> = {}) {
  mocks.status = { ...mocks.status, state, ...extra };
}

describe('SaveStatus', () => {
  beforeEach(() => {
    setState('saved', { needsAttention: 0, pendingChanges: 0 });
  });

  it.each([
    ['saved', 'All changes saved'],
    ['saving', 'Saving…'],
    ['offline', 'Saved on this device'],
    ['paused', 'Sign in to finish saving'],
  ] as const)('%s → "%s"', (state, text) => {
    setState(state);
    render(<SaveStatus />);
    const status = screen.getByTestId('save-status');
    expect(status).toHaveAttribute('data-state', state);
    expect(status).toHaveTextContent(text);
    // Exactly one line of text, nothing else.
    expect(status.textContent).toBe(text);
  });

  it('is a polite live region', () => {
    render(<SaveStatus />);
    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toBe(screen.getByTestId('save-status'));
  });

  it('shows a decorative glyph next to the text, hidden from assistive technology', () => {
    setState('offline');
    render(<SaveStatus />);
    const icons = screen.getByTestId('save-status').querySelectorAll('svg');
    expect(icons).toHaveLength(1);
    expect(icons[0]).toHaveAttribute('aria-hidden', 'true');
  });

  it('follows the status as it changes', () => {
    setState('saving');
    const { rerender } = render(<SaveStatus />);
    expect(screen.getByTestId('save-status')).toHaveTextContent('Saving…');
    setState('saved');
    rerender(<SaveStatus />);
    expect(screen.getByTestId('save-status')).toHaveTextContent('All changes saved');
    expect(screen.getByTestId('save-status')).toHaveAttribute('data-state', 'saved');
  });

  it('never mentions conflicts or refused changes, whatever the counts are', () => {
    setState('saved', { needsAttention: 3, pendingChanges: 7 });
    render(<SaveStatus />);
    const status = screen.getByTestId('save-status');
    expect(status.textContent).toBe('All changes saved');
    expect(status.querySelector('button, a')).toBeNull();
  });
});
