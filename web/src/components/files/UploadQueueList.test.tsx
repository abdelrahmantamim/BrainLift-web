import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import toast from 'react-hot-toast';
import { UploadQueueList } from './UploadQueueList';
import { sync, useUploadQueue, type QueuedUpload } from '@/sync';

vi.mock('@/sync', () => ({
  sync: { uploads: { retry: vi.fn(), remove: vi.fn() } },
  useUploadQueue: vi.fn(() => []),
}));
vi.mock('react-hot-toast', () => ({
  default: { success: vi.fn(), error: vi.fn() },
}));

const upload = (overrides: Partial<QueuedUpload>): QueuedUpload => ({
  id: 'u1',
  name: 'notes.pdf',
  size: 2048,
  type: 'application/pdf',
  folderId: null,
  status: 'waiting',
  queuedAt: 1,
  ...overrides,
});

describe('UploadQueueList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(sync.uploads.retry).mockResolvedValue(undefined);
    vi.mocked(sync.uploads.remove).mockResolvedValue(undefined);
  });

  it('renders nothing when no file is waiting', () => {
    vi.mocked(useUploadQueue).mockReturnValue([]);
    const { container } = render(<UploadQueueList />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows each queued file with its state in words', () => {
    vi.mocked(useUploadQueue).mockReturnValue([
      upload({ id: 'a', name: 'waiting.pdf', status: 'waiting' }),
      upload({ id: 'b', name: 'sending.pdf', status: 'uploading' }),
      upload({ id: 'c', name: 'big.pdf', status: 'failed', error: 'File size exceeds the maximum limit of 10MB' }),
    ]);
    render(<UploadQueueList />);

    const rows = screen.getAllByTestId('queued-upload');
    expect(rows.map((row) => row.getAttribute('data-status'))).toEqual(['waiting', 'uploading', 'failed']);
    expect(rows.map((row) => row.getAttribute('data-upload-id'))).toEqual(['a', 'b', 'c']);
    expect(within(rows[0]).getByTestId('queued-upload-status')).toHaveTextContent('Waiting to upload');
    expect(within(rows[1]).getByTestId('queued-upload-status')).toHaveTextContent('Uploading…');
    expect(within(rows[2]).getByTestId('queued-upload-status')).toHaveTextContent('Failed: File size exceeds the maximum limit of 10MB');
    expect(within(rows[0]).getByTestId('queued-upload-name')).toHaveTextContent('waiting.pdf');
    expect(within(rows[0]).getByTestId('queued-upload-status')).toHaveTextContent('2.0 KB');
  });

  it('offers retry only for a failed file, and remove for every file', async () => {
    const user = userEvent.setup();
    vi.mocked(useUploadQueue).mockReturnValue([
      upload({ id: 'a', status: 'waiting' }),
      upload({ id: 'c', status: 'failed', error: 'Unsupported file type' }),
    ]);
    render(<UploadQueueList />);
    const [waiting, failed] = screen.getAllByTestId('queued-upload');

    expect(within(waiting).queryByTestId('queued-upload-retry')).not.toBeInTheDocument();
    await user.click(within(failed).getByTestId('queued-upload-retry'));
    expect(sync.uploads.retry).toHaveBeenCalledWith('c');

    await user.click(within(waiting).getByTestId('queued-upload-remove'));
    await user.click(within(failed).getByTestId('queued-upload-remove'));
    expect(vi.mocked(sync.uploads.remove).mock.calls).toEqual([['a'], ['c']]);
  });

  it('shows only the files queued for the open folder', () => {
    vi.mocked(useUploadQueue).mockReturnValue([
      upload({ id: 'a', name: 'root.pdf', folderId: null }),
      upload({ id: 'b', name: 'in-folder.pdf', folderId: 'folder-1' }),
    ]);
    const { rerender } = render(<UploadQueueList folderId="folder-1" />);
    expect(screen.getAllByTestId('queued-upload-name').map((node) => node.textContent)).toEqual(['in-folder.pdf']);

    rerender(<UploadQueueList />);
    expect(screen.getAllByTestId('queued-upload-name').map((node) => node.textContent)).toEqual(['root.pdf', 'in-folder.pdf']);

    rerender(<UploadQueueList folderId="folder-2" />);
    expect(screen.queryByTestId('upload-queue')).not.toBeInTheDocument();
  });

  it('says why when the list on the device cannot be changed', async () => {
    const user = userEvent.setup();
    vi.mocked(useUploadQueue).mockReturnValue([upload({ id: 'a' })]);
    vi.mocked(sync.uploads.remove).mockRejectedValue(new Error("Couldn't save on this device"));
    render(<UploadQueueList />);
    await user.click(screen.getByTestId('queued-upload-remove'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't save on this device"));
  });
});
