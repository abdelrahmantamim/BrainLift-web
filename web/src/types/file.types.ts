export interface UploadedFile {
  id: string;
  fileName: string;
  fileType: string;
  fileSize: number;
  uploadedAt: string;
  processedAt?: string;
  extractedText?: string;
  /** Text extraction on the server (`processingStatus`). `failed`: the file is stored but no text could be read from it. */
  status: 'pending' | 'processing' | 'completed' | 'failed';
  /** Why no text could be read (`processingError`). Only with status `failed`. */
  error?: string;
  folderId?: string;
  thumbnailUrl?: string;
}

export interface FileFolder {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  fileCount: number;
}

export interface FileUploadProgress {
  fileId: string;
  fileName: string;
  progress: number;
  status: 'uploading' | 'processing' | 'completed' | 'failed';
  error?: string;
}