import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { FilesPage } from '@/pages/FilesPage';
import { fileService } from '@/services/file.service';
import { sync } from '@/sync';
import { syncClient } from '@/sync/client';
import { FakeBrowser, Link, USER_A, createMemorySyncServer, resetUploads, settle } from '@/sync/__tests__/harness';
import type { UploadedFile } from '@/types/file.types';

// The page against the real upload queue (its own fake IndexedDB and network);
// only the file list endpoints are stubbed.
vi.mock('@/services/file.service', () => ({
  fileService: {
    getFiles: vi.fn(),
    getFolders: vi.fn(),
    deleteFile: vi.fn(),
    downloadFile: vi.fn(),
    renameFile: vi.fn(),
    createFolder: vi.fn(),
    deleteFolder: vi.fn(),
  },
}));
vi.mock('@/utils/limits', () => ({
  checkAndGate: vi.fn(async () => true),
  invalidateCache: vi.fn(),
}));
vi.mock('react-hot-toast', () => ({
  default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));
vi.mock('date-fns', async (importOriginal) => ({
  ...(await importOriginal<typeof import('date-fns')>()),
  formatDistanceToNow: vi.fn(() => '2 hours ago'),
}));

const stored = (overrides: Partial<UploadedFile>): UploadedFile => ({
  id: 'f1',
  fileName: 'already-there.pdf',
  fileType: 'application/pdf',
  fileSize: 1024,
  uploadedAt: '2026-01-05T08:00:00.000Z',
  status: 'completed',
  ...overrides,
});

let browser: FakeBrowser;
let link: Link;
let serverFiles: UploadedFile[];

async function tick(ms = 0): Promise<void> {
  await act(async () => {
    browser.clock.advance(ms);
    await settle();
  });
}

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <FilesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function chooseFiles(user: ReturnType<typeof userEvent.setup>, files: File[]) {
  await user.click(screen.getByTestId('files-upload-button'));
  await user.upload(screen.getByTestId('file-upload-input'), files);
  await user.click(screen.getByTestId('file-upload-submit'));
  await waitFor(() => expect(screen.queryByTestId('file-upload-modal')).not.toBeInTheDocument());
}

beforeEach(async () => {
  resetUploads();
  browser = new FakeBrowser();
  link = new Link(createMemorySyncServer(), () => USER_A);
  syncClient.configure({ transport: link, platform: browser.tab(), idbFactory: browser.idb, deviceId: 'device-files', deviceLabel: 'Chrome on Windows' });
  serverFiles = [];
  vi.mocked(fileService.getFiles).mockImplementation(async () => serverFiles);
  vi.mocked(fileService.getFolders).mockResolvedValue([]);
  vi.mocked(fileService.deleteFile).mockResolvedValue(undefined);
  const modalRoot = document.createElement('div');
  modalRoot.id = 'modal-root';
  document.body.appendChild(modalRoot);
});

afterEach(async () => {
  cleanup();
  await sync.stop({ flushTimeoutMs: 0 });
  syncClient.configure({});
  document.getElementById('modal-root')?.remove();
  vi.clearAllMocks();
});

describe('FilesPage with the upload queue', () => {
  it('offline: a chosen file waits in the list, then uploads by itself when the connection returns', async () => {
    const user = userEvent.setup();
    browser.online = false;
    await sync.start(USER_A);
    renderPage();
    await tick();

    expect(screen.getByTestId('files-offline-note')).toHaveTextContent("You're offline.");
    await chooseFiles(user, [new File(['lecture notes'], 'lecture.pdf', { type: 'application/pdf' })]);

    const row = await screen.findByTestId('queued-upload');
    expect(row).toHaveAttribute('data-status', 'waiting');
    expect(within(row).getByTestId('queued-upload-name')).toHaveTextContent('lecture.pdf');
    expect(within(row).getByTestId('queued-upload-status')).toHaveTextContent('Waiting to upload');
    // "No files found" would contradict the file that is waiting right there.
    expect(screen.queryByTestId('files-empty')).not.toBeInTheDocument();
    expect(link.uploadAttempts).toEqual([]);

    // Back online: nothing to click.
    serverFiles = [stored({ id: 'f-new', fileName: 'lecture.pdf' })];
    const listCalls = vi.mocked(fileService.getFiles).mock.calls.length;
    await act(async () => {
      browser.setOnline(true);
    });
    await tick();
    await waitFor(() => expect(screen.queryByTestId('queued-upload')).not.toBeInTheDocument());
    expect(link.uploaded).toMatchObject([{ user: USER_A, name: 'lecture.pdf', folderId: null }]);
    expect(screen.queryByTestId('files-offline-note')).not.toBeInTheDocument();

    // The list is fetched again and shows the file as an ordinary stored file.
    await waitFor(() => expect(vi.mocked(fileService.getFiles).mock.calls.length).toBeGreaterThan(listCalls));
    const item = await screen.findByTestId('file-item');
    expect(item).toHaveAttribute('data-file-id', 'f-new');
  });

  it('a refused file says why and stays until it is retried or removed', async () => {
    const user = userEvent.setup();
    await sync.start(USER_A);
    renderPage();
    await tick();

    link.uploadMode = 'refused';
    link.uploadRefusal = 'File size exceeds the maximum limit of 10MB';
    await chooseFiles(user, [
      new File(['a'], 'too-big.pdf', { type: 'application/pdf' }),
      new File(['b'], 'also-big.pdf', { type: 'application/pdf' }),
    ]);

    await waitFor(() => {
      const statuses = screen.getAllByTestId('queued-upload').map((row) => row.getAttribute('data-status'));
      expect(statuses).toEqual(['failed', 'failed']);
    });
    const [first, second] = screen.getAllByTestId('queued-upload');
    expect(within(first).getByTestId('queued-upload-status')).toHaveTextContent('Failed: File size exceeds the maximum limit of 10MB');

    // Remove one…
    await user.click(within(second).getByTestId('queued-upload-remove'));
    await waitFor(() => expect(screen.getAllByTestId('queued-upload')).toHaveLength(1));

    // …and retry the other once the server would take it.
    link.uploadMode = 'up';
    await user.click(within(first).getByTestId('queued-upload-retry'));
    await waitFor(() => expect(screen.queryByTestId('queued-upload')).not.toBeInTheDocument());
    expect(link.uploaded.map((upload) => upload.name)).toEqual(['too-big.pdf']);
  });

  it('deleting needs a connection: disabled with an explanation offline, working online', async () => {
    const user = userEvent.setup();
    serverFiles = [stored({})];
    browser.online = false;
    await sync.start(USER_A);
    renderPage();
    await tick();

    const item = await screen.findByTestId('file-item');
    await user.click(within(item).getByTestId('file-menu-button'));
    expect(screen.getByTestId('file-delete')).toBeDisabled();
    expect(screen.getByTestId('file-delete-disabled-reason')).toHaveTextContent('Connect to the internet to delete files.');
    await user.click(screen.getByTestId('file-delete'));
    expect(fileService.deleteFile).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');

    // The options sheet (opened by clicking the file) says the same.
    await user.click(document.querySelector('.fixed.inset-0') as HTMLElement); // close the menu
    await user.click(within(item).getByText('already-there.pdf'));
    const option = await screen.findByTestId('file-option-delete');
    expect(option).toBeDisabled();
    expect(option).toHaveTextContent('Connect to the internet to delete files.');
    expect(screen.getByTestId('file-option-rename')).toBeEnabled();
    await user.click(screen.getByTestId('file-option-rename'));
    await user.click(screen.getByText('Cancel'));

    await act(async () => {
      browser.setOnline(true);
    });
    await tick();
    await user.click(within(screen.getByTestId('file-item')).getByTestId('file-menu-button'));
    expect(screen.getByTestId('file-delete')).toBeEnabled();
    expect(screen.queryByTestId('file-delete-disabled-reason')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('file-delete'));
    expect(vi.mocked(fileService.deleteFile).mock.calls[0][0]).toBe('f1');
  });

  it('marks a stored file whose text could not be read', async () => {
    serverFiles = [
      stored({ id: 'ok', fileName: 'fine.pdf' }),
      stored({ id: 'bad', fileName: 'scan.pdf', status: 'failed', error: 'This PDF contains only scanned images' }),
    ];
    await sync.start(USER_A);
    renderPage();
    await tick();

    await waitFor(() => expect(screen.getAllByTestId('file-item')).toHaveLength(2));
    const bad = screen.getAllByTestId('file-item').find((item) => item.getAttribute('data-file-id') === 'bad')!;
    expect(within(bad).getByTestId('file-processing-failed')).toHaveTextContent("Couldn't read text from this file");
    expect(within(bad).getByText('This PDF contains only scanned images')).toBeInTheDocument();
    const ok = screen.getAllByTestId('file-item').find((item) => item.getAttribute('data-file-id') === 'ok')!;
    expect(within(ok).queryByTestId('file-processing-failed')).not.toBeInTheDocument();
  });
});
