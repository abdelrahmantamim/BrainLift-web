import type React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { FileUploadModal } from './FileUploadModal';
import { sync, useOnline } from '@/sync';
import { checkAndGate } from '@/utils/limits';
import toast from 'react-hot-toast';

// Mock dependencies
vi.mock('@/sync', () => ({
  sync: { uploads: { enqueue: vi.fn() } },
  useOnline: vi.fn(() => true),
}));
vi.mock('@/utils/limits', () => ({
  checkAndGate: vi.fn(async () => true),
}));
vi.mock('react-hot-toast', () => ({
  default: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

const enqueue = vi.mocked(sync.uploads.enqueue);

function renderModal(props: React.ComponentProps<typeof FileUploadModal>) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <FileUploadModal {...props} />
    </QueryClientProvider>
  );
}

describe('FileUploadModal', () => {
  const mockOnClose = vi.fn();
  const mockOnUploadComplete = vi.fn();
  const defaultProps = {
    isOpen: true,
    onClose: mockOnClose,
    onUploadComplete: mockOnUploadComplete,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useOnline).mockReturnValue(true);
    vi.mocked(checkAndGate).mockResolvedValue(true);
    enqueue.mockResolvedValue([]);
  });

  it('renders nothing when isOpen is false', () => {
    renderModal({ ...defaultProps, isOpen: false });
    expect(screen.queryByText('Upload Files')).not.toBeInTheDocument();
  });

  it('renders modal when isOpen is true', () => {
    renderModal({ ...defaultProps });
    
    expect(screen.getByText('Upload Files')).toBeInTheDocument();
    expect(screen.getByText('Drop files here or click to browse')).toBeInTheDocument();
    expect(screen.getByText('Supported: PDF, Word, PowerPoint, Text, Images (Max 50MB)')).toBeInTheDocument();
  });

  it('closes modal when close button is clicked', async () => {
    const user = userEvent.setup();
    renderModal({ ...defaultProps });
    
    const closeButton = screen.getByRole('button', { name: '' });
    await user.click(closeButton);
    
    expect(mockOnClose).toHaveBeenCalled();
  });

  it('handles file selection via file input', async () => {
    const user = userEvent.setup();
    renderModal({ ...defaultProps });
    
    const file = new File(['test content'], 'test.pdf', { type: 'application/pdf' });
    const fileInput = document.getElementById('file-input') as HTMLInputElement;
    
    await user.upload(fileInput, file);
    
    expect(screen.getByText('test.pdf')).toBeInTheDocument();
    expect(screen.getByText('Selected Files (1)')).toBeInTheDocument();
  });

  it('validates file size and shows error for oversized files', async () => {
    const user = userEvent.setup();
    renderModal({ ...defaultProps });
    
    // Validation reads size metadata; avoid allocating a 51MB jsdom File.
    const largeFile = new File(['test'], 'large.pdf', { type: 'application/pdf' });
    Object.defineProperty(largeFile, 'size', { value: 51 * 1024 * 1024 });
    const fileInput = document.getElementById('file-input') as HTMLInputElement;
    
    await user.upload(fileInput, largeFile);
    
    expect(toast.error).toHaveBeenCalledWith('File "large.pdf" exceeds 50MB limit');
    expect(screen.queryByText('large.pdf')).not.toBeInTheDocument();
  });

  it('validates file type and shows error for unsupported types', async () => {
    // The picker's own filter (`accept`) would never hand over this file; a
    // drop or a renamed file can, and that is what the component must refuse.
    const user = userEvent.setup({ applyAccept: false });
    renderModal({ ...defaultProps });
    
    const unsupportedFile = new File(['test'], 'test.exe', { type: 'application/x-msdownload' });
    const fileInput = document.getElementById('file-input') as HTMLInputElement;
    
    await user.upload(fileInput, unsupportedFile);
    
    // Wait for validation to happen
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('File type not supported: test.exe');
    });
    
    expect(screen.queryByText('test.exe')).not.toBeInTheDocument();
  });

  it('handles drag and drop', async () => {
    renderModal({ ...defaultProps });
    
    const dropZone = screen.getByText('Drop files here or click to browse').parentElement!;
    const file = new File(['test content'], 'test.pdf', { type: 'application/pdf' });
    
    // Simulate drag over
    fireEvent.dragOver(dropZone, {
      dataTransfer: { files: [] },
    });
    
    // The drop zone should have the dragging styles
    expect(dropZone).toHaveClass('border-purple-500');
    
    // Simulate drop
    fireEvent.drop(dropZone, {
      dataTransfer: { files: [file] },
    });
    
    await waitFor(() => {
      expect(screen.getByText('test.pdf')).toBeInTheDocument();
    });
  });

  it('handles multiple file selection', async () => {
    const user = userEvent.setup();
    renderModal({ ...defaultProps });
    
    const files = [
      new File(['content1'], 'test1.pdf', { type: 'application/pdf' }),
      new File(['content2'], 'test2.txt', { type: 'text/plain' }),
    ];
    
    const fileInput = document.getElementById('file-input') as HTMLInputElement;
    await user.upload(fileInput, files);
    
    expect(screen.getByText('Selected Files (2)')).toBeInTheDocument();
    expect(screen.getByText('test1.pdf')).toBeInTheDocument();
    expect(screen.getByText('test2.txt')).toBeInTheDocument();
  });

  it('removes file from list when remove button is clicked', async () => {
    const user = userEvent.setup();
    renderModal({ ...defaultProps });
    
    const file = new File(['test content'], 'test.pdf', { type: 'application/pdf' });
    const fileInput = document.getElementById('file-input') as HTMLInputElement;
    
    await user.upload(fileInput, file);
    expect(screen.getByText('test.pdf')).toBeInTheDocument();
    
    // Find and click the remove button (X)
    const removeButtons = screen.getAllByRole('button').filter(btn => btn.querySelector('.lucide-x'));
    await user.click(removeButtons[removeButtons.length - 1]);
    
    expect(screen.queryByText('test.pdf')).not.toBeInTheDocument();
  });

  it('hands the chosen files to the upload queue and closes', async () => {
    const user = userEvent.setup();
    renderModal({ ...defaultProps });

    const file = new File(['test content'], 'test.pdf', { type: 'application/pdf' });
    await user.upload(screen.getByTestId('file-upload-input'), file);
    await user.click(screen.getByText('Upload 1 File'));

    await waitFor(() => {
      expect(enqueue).toHaveBeenCalledWith([file], { folderId: null });
      expect(toast.success).toHaveBeenCalledWith('1 file added — uploading now');
      expect(mockOnUploadComplete).toHaveBeenCalled();
      expect(mockOnClose).toHaveBeenCalled();
    });
    expect(checkAndGate).toHaveBeenCalledWith('file_upload', 'file_upload');
  });

  it('offline: choosing files still works, and says where they are until the connection returns', async () => {
    const user = userEvent.setup();
    vi.mocked(useOnline).mockReturnValue(false);
    renderModal({ ...defaultProps });

    expect(screen.getByTestId('file-upload-offline-note')).toHaveTextContent(
      "You're offline. Files you choose are saved on this device and upload when you're back online.",
    );
    const files = [
      new File(['one'], 'one.pdf', { type: 'application/pdf' }),
      new File(['two'], 'two.txt', { type: 'text/plain' }),
    ];
    await user.upload(screen.getByTestId('file-upload-input'), files);
    await user.click(screen.getByText('Upload 2 Files'));

    await waitFor(() => {
      expect(enqueue).toHaveBeenCalledWith(files, { folderId: null });
      expect(toast.success).toHaveBeenCalledWith("2 files saved on this device — they will upload when you're back online");
      expect(mockOnClose).toHaveBeenCalled();
    });
    // The plan allowance cannot be checked without a connection; the server decides when the file is sent.
    expect(checkAndGate).not.toHaveBeenCalled();
  });

  it('shows no offline note while online', () => {
    renderModal({ ...defaultProps });
    expect(screen.queryByTestId('file-upload-offline-note')).not.toBeInTheDocument();
  });

  it('says why when the files cannot be stored on the device, and keeps the selection', async () => {
    const user = userEvent.setup();
    enqueue.mockRejectedValue(new Error("Couldn't save — storage is full"));
    renderModal({ ...defaultProps });

    await user.upload(screen.getByTestId('file-upload-input'), new File(['test content'], 'test.pdf', { type: 'application/pdf' }));
    await user.click(screen.getByText('Upload 1 File'));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("Couldn't save — storage is full");
    });
    expect(mockOnUploadComplete).not.toHaveBeenCalled();
    expect(mockOnClose).not.toHaveBeenCalled();
    expect(screen.getByText('test.pdf')).toBeInTheDocument();
    expect(screen.getByText('Upload 1 File')).toBeEnabled();
  });

  it('queues nothing when the plan allowance is used up', async () => {
    const user = userEvent.setup();
    vi.mocked(checkAndGate).mockResolvedValue(false);
    renderModal({ ...defaultProps });

    await user.upload(screen.getByTestId('file-upload-input'), new File(['x'], 'test.pdf', { type: 'application/pdf' }));
    await user.click(screen.getByText('Upload 1 File'));

    await waitFor(() => expect(checkAndGate).toHaveBeenCalled());
    expect(enqueue).not.toHaveBeenCalled();
    expect(mockOnClose).not.toHaveBeenCalled();
  });

  it('disables buttons while the files are being stored', async () => {
    const user = userEvent.setup();
    enqueue.mockImplementation(() => new Promise(() => {})); // Never resolves
    renderModal({ ...defaultProps });

    await user.upload(screen.getByTestId('file-upload-input'), new File(['test content'], 'test.pdf', { type: 'application/pdf' }));
    await user.click(screen.getByText('Upload 1 File'));

    await waitFor(() => {
      expect(screen.getByText('Adding...')).toBeInTheDocument();
      expect(screen.getByText('Cancel')).toBeDisabled();
      expect(screen.getByRole('button', { name: '' })).toBeDisabled(); // Close button
      expect(screen.getByTestId('file-upload-submit')).toBeDisabled();
    });
  });

  it('passes folderId to the upload queue when provided', async () => {
    const user = userEvent.setup();
    const folderId = 'folder123';
    renderModal({ ...defaultProps, folderId });

    const file = new File(['test content'], 'test.pdf', { type: 'application/pdf' });
    await user.upload(screen.getByTestId('file-upload-input'), file);
    await user.click(screen.getByText('Upload 1 File'));

    await waitFor(() => {
      expect(enqueue).toHaveBeenCalledWith([file], { folderId });
    });
  });
});
