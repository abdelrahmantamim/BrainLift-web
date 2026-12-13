import multer from 'multer';
import { getDb } from '../config/services.config.js';

const DEFAULT_FILE_SIZE = 10 * 1024 * 1024; // 10MB

// Types the upload endpoints accept. Text extraction support is narrower
// (see utils/supportedTypes.js); this is only the gate on what may be sent.
export const ALLOWED_UPLOAD_MIMES = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
  'text/markdown',
  'text/csv',
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/heic',
  'image/heif'
];

// Cache for file size limit with TTL
let fileSizeCache = {
  limit: null,
  lastFetched: null,
  ttl: 60000 // 1 minute cache
};

// Function to invalidate cache
export function invalidateFileSizeCache() {
  fileSizeCache.limit = null;
  fileSizeCache.lastFetched = null;
  console.log('[DynamicUpload] File size cache invalidated');
}

// Get file size limit from database with caching
async function getFileSizeLimit() {
  try {
    // Check cache first
    const now = Date.now();
    if (fileSizeCache.limit !== null &&
        fileSizeCache.lastFetched &&
        (now - fileSizeCache.lastFetched) < fileSizeCache.ttl) {
      return fileSizeCache.limit;
    }

    // Fetch from database
    const db = getDb();
    const { data, error } = await db
      .from('app_settings')
      .select('value')
      .eq('key', 'file_size_limits')
      .single();

    let maxSizeBytes = DEFAULT_FILE_SIZE;
    if (!error && data && data.value) {
      // The value is stored as a JSON object with maxFileSize property in bytes
      const config = data.value;
      if (config.maxFileSize && typeof config.maxFileSize === 'number' && config.maxFileSize > 0) {
        maxSizeBytes = config.maxFileSize;
      }
    }

    // A failed lookup is not cached: the configured limit applies again as
    // soon as the database answers.
    if (!error || error.code === 'PGRST116') {
      fileSizeCache.limit = maxSizeBytes;
      fileSizeCache.lastFetched = now;
    }

    return maxSizeBytes;
  } catch (error) {
    console.error('[DynamicUpload] Error fetching file size limit:', error);
    // Return default on error
    return DEFAULT_FILE_SIZE;
  }
}

// Clear cache when settings are updated
function clearFileSizeCache() {
  fileSizeCache.limit = null;
  fileSizeCache.lastFetched = null;
  console.log('[DynamicUpload] File size cache cleared');
}

function fileFilter(req, file, cb) {
  if (ALLOWED_UPLOAD_MIMES.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error(`File type ${file.mimetype} is not supported`), false);
  }
}

// The multipart parser reads file names as Latin-1, but browsers and the mobile
// app send them as UTF-8, so "ملف.pdf" or "résumé.pdf" would arrive as
// mojibake. Re-read the bytes as UTF-8 when they are valid UTF-8; a name that
// really was Latin-1 is not, and is left alone.
function decodeFileName(name) {
  if (typeof name !== 'string') return name;
  let hasHighByte = false;
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code > 0xff) return name; // already decoded text, not bytes
    if (code >= 0x80) hasHighByte = true;
  }
  if (!hasHighByte) return name;
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  return decoded.includes('�') ? name : decoded;
}

function sendUploadError(res, err, fileSize) {
  if (err.code === 'LIMIT_FILE_SIZE') {
    const limitMB = Math.round(fileSize / (1024 * 1024));
    return res.status(413).json({
      error: {
        message: `File size exceeds the maximum limit of ${limitMB}MB`,
        code: 'FILE_TOO_LARGE',
        maxSize: fileSize
      }
    });
  }
  if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
    return res.status(400).json({
      error: { message: 'Too many files uploaded', code: 'TOO_MANY_FILES' }
    });
  }
  if (err.message && err.message.includes('not supported')) {
    return res.status(400).json({
      error: { message: err.message, code: 'UNSUPPORTED_FILE_TYPE' }
    });
  }
  // The connection dropped or the body was cut short: the client's upload, not the server, failed.
  if (err.code === 'ECONNRESET' || /aborted|Unexpected end of form|Malformed part header|Multipart: Boundary not found/i.test(err.message || '')) {
    return res.status(400).json({
      error: { message: 'The upload was interrupted before it finished. Please try again.', code: 'UPLOAD_INCOMPLETE' }
    });
  }
  console.error('[DynamicUpload] Upload error:', err);
  return res.status(500).json({
    error: { message: 'File upload failed', code: 'UPLOAD_ERROR' }
  });
}

// Build a middleware that reads the current size limit, then lets multer parse
// the request into memory. `pick` chooses single-file or multi-file handling.
function createUploadMiddleware(pick) {
  const storage = multer.memoryStorage();

  return async (req, res, next) => {
    let fileSize;
    try {
      fileSize = await getFileSizeLimit();
    } catch (error) {
      console.error('[DynamicUpload] Middleware error:', error);
      return res.status(500).json({
        error: { message: 'Upload configuration error', code: 'CONFIG_ERROR' }
      });
    }

    const upload = multer({ storage, limits: { fileSize }, fileFilter });
    pick(upload)(req, res, (err) => {
      if (err) return sendUploadError(res, err, fileSize);
      for (const file of req.files || (req.file ? [req.file] : [])) {
        file.originalname = decodeFileName(file.originalname);
      }
      next();
    });
  };
}

// Create dynamic multer middleware for multiple files (field "files", at most 10)
function createDynamicUpload() {
  return createUploadMiddleware((upload) => upload.array('files', 10));
}

// Create dynamic multer middleware for single file
function createDynamicSingleUpload(fieldName = 'file') {
  return createUploadMiddleware((upload) => upload.single(fieldName));
}

export {
  createDynamicUpload,
  createDynamicSingleUpload,
  clearFileSizeCache,
  getFileSizeLimit
};
