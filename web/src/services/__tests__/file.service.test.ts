import { beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../api';
import { fileService } from '../file.service';

vi.mock('../api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

const row = (overrides: Record<string, unknown>) => ({
  id: 'f1',
  name: 'notes.pdf',
  size: 2048,
  type: 'application/pdf',
  uploadedAt: '2026-01-05T08:00:00.000Z',
  folder_id: null,
  ...overrides,
});

describe('fileService', () => {
  beforeEach(() => vi.clearAllMocks());

  it('maps the server’s processingStatus / processingError onto each file', async () => {
    vi.mocked(api.get).mockResolvedValue({
      data: {
        files: [
          row({ id: 'ok', processingStatus: 'completed', processingError: null }),
          row({ id: 'bad', processingStatus: 'failed', processingError: 'This PDF contains only scanned images' }),
          row({ id: 'busy', processingStatus: 'processing', processingError: null }),
          row({ id: 'old' }), // rows from before the column existed
          row({ id: 'odd', processingStatus: 'something-new' }),
        ],
      },
    });

    const files = await fileService.getFiles();
    expect(files.map((file) => [file.id, file.status, file.error])).toEqual([
      ['ok', 'completed', undefined],
      ['bad', 'failed', 'This PDF contains only scanned images'],
      ['busy', 'processing', undefined],
      ['old', 'completed', undefined],
      ['odd', 'completed', undefined],
    ]);
    expect(api.get).toHaveBeenCalledWith('/files/list', { params: {} });
  });

  it('keeps the processing state through a rename', async () => {
    vi.mocked(api.patch).mockResolvedValue({ data: { file: row({ name: 'renamed.pdf', processingStatus: 'failed', processingError: 'No text found' }) } });
    const file = await fileService.renameFile('f1', 'renamed.pdf');
    expect(file).toMatchObject({ fileName: 'renamed.pdf', status: 'failed', error: 'No text found' });
  });

  it('shows no folders when the list cannot be fetched, and logs why', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.get).mockRejectedValue(new Error('Network Error'));
    expect(await fileService.getFolders()).toEqual([]);
    expect(logged).toHaveBeenCalledWith('Error fetching folders:', 'Network Error');
    logged.mockRestore();
  });

  it('has no upload method of its own: uploads go through the device queue', () => {
    expect('uploadFile' in fileService).toBe(false);
    expect('uploadMultipleFiles' in fileService).toBe(false);
  });
});
