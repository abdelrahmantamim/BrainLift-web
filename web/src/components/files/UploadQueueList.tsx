import React from 'react';
import { AlertCircle, Clock, Loader2, RotateCcw, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { sync, useUploadQueue, type QueuedUpload } from '@/sync';
import { cn } from '@/lib/utils';

interface UploadQueueListProps {
  /** Only show files queued for this folder; all queued files when omitted. */
  folderId?: string;
}

const formatSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
};

function uploadStatusText(upload: QueuedUpload): string {
  if (upload.status === 'uploading') return 'Uploading…';
  if (upload.status === 'failed') return `Failed: ${upload.error || 'the server refused this file'}`;
  return 'Waiting to upload';
}

const describeFailure = (error: unknown): string =>
  error instanceof Error && error.message ? error.message : "Couldn't update the upload list on this device";

/**
 * Files that are stored on this device and have not reached the server yet.
 * They upload by themselves; a failed one stays until the student retries or
 * removes it.
 */
export const UploadQueueList: React.FC<UploadQueueListProps> = ({ folderId }) => {
  const queue = useUploadQueue();
  const uploads = folderId ? queue.filter((upload) => upload.folderId === folderId) : queue;
  if (uploads.length === 0) return null;

  const retry = (upload: QueuedUpload) => {
    sync.uploads.retry(upload.id).catch((error) => toast.error(describeFailure(error)));
  };
  const remove = (upload: QueuedUpload) => {
    sync.uploads.remove(upload.id).catch((error) => toast.error(describeFailure(error)));
  };

  return (
    <section className="mb-4" aria-label="Files being uploaded" data-testid="upload-queue">
      <h2 className="font-heading font-bold mb-2 text-sm text-pg-navy uppercase tracking-wider">Uploads</h2>
      <ul className="space-y-2">
        {uploads.map((upload) => (
          <li
            key={upload.id}
            className={cn(
              'flex items-center gap-3 p-3 rounded-xl border-2 bg-pg-surface',
              upload.status === 'failed' ? 'border-pg-coral/60' : 'border-pg-navy/20',
            )}
            data-testid="queued-upload"
            data-upload-id={upload.id}
            data-status={upload.status}
          >
            {upload.status === 'uploading' && <Loader2 className="w-5 h-5 animate-spin text-pg-teal flex-shrink-0" />}
            {upload.status === 'waiting' && <Clock className="w-5 h-5 text-pg-text-secondary flex-shrink-0" />}
            {upload.status === 'failed' && <AlertCircle className="w-5 h-5 text-pg-coral flex-shrink-0" />}
            <div className="flex-1 min-w-0">
              <p className="font-medium truncate text-pg-text font-body" title={upload.name} data-testid="queued-upload-name">
                {upload.name}
              </p>
              <p
                className={cn('text-sm font-body', upload.status === 'failed' ? 'text-pg-coral' : 'text-pg-text-secondary')}
                data-testid="queued-upload-status"
                role={upload.status === 'failed' ? 'alert' : undefined}
              >
                {uploadStatusText(upload)}
                <span className="text-pg-text-secondary"> · {formatSize(upload.size)}</span>
              </p>
            </div>
            {upload.status === 'failed' && (
              <button
                type="button"
                onClick={() => retry(upload)}
                className="px-3 py-1.5 text-sm rounded-lg border-2 border-pg-navy hover:bg-pg-teal/20 transition-all cursor-pointer font-body text-pg-text flex items-center gap-1"
                data-testid="queued-upload-retry"
              >
                <RotateCcw className="w-4 h-4" />
                Retry
              </button>
            )}
            <button
              type="button"
              onClick={() => remove(upload)}
              className="p-1.5 rounded-lg hover:bg-pg-navy/10 transition-colors cursor-pointer"
              aria-label={`Remove ${upload.name} from uploads`}
              title="Remove"
              data-testid="queued-upload-remove"
            >
              <X className="w-4 h-4 text-pg-text" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
};
