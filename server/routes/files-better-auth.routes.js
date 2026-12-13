import express from 'express';
import { getDb } from '../config/services.config.js';
import { query, withTransaction } from '../db/index.js';
import {
  getStorage,
  InvalidStorageKeyError,
  StorageNotFoundError,
  sendStorageUnavailable,
} from '../storage/index.js';
import { SUPPORTED_TYPES, getSupportedFormatsMessage } from '../utils/supportedTypes.js';
import { ALLOWED_UPLOAD_MIMES, createDynamicSingleUpload, getFileSizeLimit } from '../middleware/dynamicUpload.js';
import { validateUpload, rateLimitUploads } from '../middleware/secureUpload.middleware.js';
import { getTotalFileCount, getSubscriptionLimits, checkSubscriptionLimit } from '../middleware/subscriptionLimits.middleware.js';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const fileProcessor = require('../services/fileProcessor.cjs');

const FILE_COLUMNS = 'id, name, size, type, path, uploaded_at, folder_id, processing_status, processing_error';

const FILE_NOT_STORED_MESSAGE =
  'The original of this file is no longer stored, so it cannot be downloaded. ' +
  'Text that was extracted from it is still available to quizzes, flashcards and chat. ' +
  'Upload the file again to keep a downloadable copy.';

// PostgreSQL's "invalid input syntax" for an id that is not a valid id: there is no such row.
const INVALID_ID = '22P02';

// How long a repeated upload waits for the first one to finish before it is told to come back.
const IDEMPOTENCY_WAIT_MS = 60_000;
const IDEMPOTENCY_POLL_MS = 250;
// A claim this old belongs to a request that died without answering; a repeat may take it over.
const IDEMPOTENCY_STALE = "interval '15 minutes'";
const IDEMPOTENCY_RETENTION = "interval '24 hours'";
const IDEMPOTENCY_PURGE_EVERY_MS = 10 * 60 * 1000;

function isUnavailable(error) {
  return Boolean(error) && (error.status === 503 || error.code === 'SERVICE_UNAVAILABLE');
}

function sendNotFound(res) {
  return res.status(404).json({ error: { message: 'File not found', code: 'FILE_NOT_FOUND' } });
}

/** Answer an unexpected failure: an outage is a retryable 503, a malformed id is a 404, the rest is a 500. */
function sendFailure(res, error, message) {
  if (res.headersSent) return undefined;
  if (isUnavailable(error)) return sendStorageUnavailable(res);
  if (error && error.code === INVALID_ID) return sendNotFound(res);
  console.error(`[Files] ${message}:`, error);
  return res.status(500).json({ error: { message } });
}

function toFileItem(row) {
  const status = row.processing_status || 'completed';
  return {
    id: row.id,
    name: row.name,
    size: Number(row.size) || 0,
    type: row.type,
    uploadedAt: row.uploaded_at,
    folder_id: row.folder_id || null,
    processingStatus: status,
    processingError: status === 'failed'
      ? (row.processing_error || fileProcessor.noTextMessage(row.type))
      : null,
  };
}

async function findOwnedFile(fileId, userId) {
  const { rows } = await query(
    `SELECT ${FILE_COLUMNS} FROM files WHERE id = $1 AND user_id = $2`,
    [fileId, userId],
  );
  return rows[0] || null;
}

async function ownsFolder(folderId, userId) {
  try {
    const { rows } = await query('SELECT 1 FROM folders WHERE id = $1 AND user_id = $2', [folderId, userId]);
    return rows.length > 0;
  } catch (error) {
    if (error.code === INVALID_ID) return false;
    throw error;
  }
}

async function loadChunks(fileId) {
  const { rows } = await query(
    'SELECT id, chunk_index, content, metadata FROM file_chunks WHERE file_id = $1 ORDER BY chunk_index ASC',
    [fileId],
  );
  // Rows written by older versions may still hold notices that were never file content.
  return rows.filter((chunk) => !(chunk.metadata && chunk.metadata.type === 'error')
    && !fileProcessor.isPlaceholderText(chunk.content));
}

/**
 * Record the outcome of text extraction: the file's chunks are replaced by the
 * extracted ones and its status set, in one transaction.
 */
async function saveExtraction(fileId, outcome) {
  const chunks = outcome.chunks || [];
  await withTransaction(async (client) => {
    // Two requests extracting the same file must not interleave their chunk rows.
    await client.query('SELECT id FROM files WHERE id = $1 FOR UPDATE', [fileId]);
    await client.query('DELETE FROM file_chunks WHERE file_id = $1', [fileId]);
    if (chunks.length > 0) {
      await client.query(
        `INSERT INTO file_chunks (file_id, chunk_index, content, metadata)
         SELECT $1, t.chunk_index, t.content, t.metadata::jsonb
         FROM unnest($2::int[], $3::text[], $4::text[]) AS t(chunk_index, content, metadata)`,
        [
          fileId,
          chunks.map((_, index) => index),
          chunks.map((chunk) => chunk.content),
          // jsonb rejects the \u0000 escape just as text rejects the character.
          chunks.map((chunk) => JSON.stringify(chunk.metadata || {}).replace(/\\u0000/g, '')),
        ],
      );
    }
    await client.query(
      'UPDATE files SET processing_status = $2, processing_error = $3 WHERE id = $1',
      [fileId, outcome.ok ? 'completed' : 'failed', outcome.ok ? null : outcome.error],
    );
  });
}

/**
 * Extract a file's text again from its stored original.
 * @returns {Promise<{ ok: boolean, error?: string, notStored?: boolean }>}
 */
async function reprocessFromOriginal(file) {
  let buffer = null;
  if (file.path) {
    try {
      buffer = await getStorage().get(file.path);
    } catch (error) {
      if (!(error instanceof StorageNotFoundError) && !(error instanceof InvalidStorageKeyError)) throw error;
    }
  }

  if (!buffer) {
    // Uploaded before originals were kept: whatever was extracted then is all
    // there is, and it is left exactly as it is.
    return { ok: false, error: fileProcessor.noTextMessage(file.type), notStored: true };
  }

  const outcome = await fileProcessor.extractForStorage(buffer, file.type, file.name, 'upload');
  await saveExtraction(file.id, outcome);
  return outcome;
}

// A storage key segment made from an uploaded file name: ASCII letters, digits,
// dots, dashes and underscores only, short enough for any file system.
function storageNameFor(originalName) {
  let name = String(originalName || '')
    .replace(/[^a-zA-Z0-9.-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .replace(/\.+$/, '');
  if (name.length > 120) {
    const extension = (name.match(/\.[a-zA-Z0-9]{1,10}$/) || [''])[0];
    name = name.slice(0, 120 - extension.length).replace(/\.+$/, '') + extension;
  }
  return name || 'file';
}

let lastKeyTimestamp = 0;

function storageKeyFor(userId, originalName) {
  // Strictly increasing within this process, so two same-named files uploaded
  // in the same millisecond still get different keys.
  lastKeyTimestamp = Math.max(Date.now(), lastKeyTimestamp + 1);
  return `${userId}/${lastKeyTimestamp}-${storageNameFor(originalName)}`;
}

function contentDisposition(name) {
  // eslint-disable-next-line no-control-regex
  const clean = String(name || 'file').replace(/[\u0000-\u001f\u007f]/g, '').replace(/[/\\]/g, '_').trim() || 'file';
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_').replace(/["\\%]/g, '_');
  const encoded = encodeURIComponent(clean).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/* ------------------------------------------------------------ idempotency */

let lastIdempotencyPurge = 0;

function purgeOldIdempotencyKeys() {
  const now = Date.now();
  if (now - lastIdempotencyPurge < IDEMPOTENCY_PURGE_EVERY_MS) return;
  lastIdempotencyPurge = now;
  query(`DELETE FROM upload_idempotency_keys WHERE created_at < now() - ${IDEMPOTENCY_RETENTION}`)
    .catch((error) => console.warn('[Files/Upload] Could not purge old idempotency keys:', error.message));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Claim (userId, key) for this request, or find out what an earlier request
 * with the same key did.
 * @returns {Promise<{ claimed: true } | { replay: { status: number, body: object } } | { busy: true }>}
 */
async function claimIdempotencyKey(userId, key, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const inserted = await query(
      `INSERT INTO upload_idempotency_keys (user_id, idempotency_key)
       VALUES ($1, $2)
       ON CONFLICT (user_id, idempotency_key) DO NOTHING
       RETURNING 1`,
      [userId, key],
    );
    if (inserted.rowCount > 0) return { claimed: true };

    const { rows } = await query(
      `SELECT status, response_status, response_body
       FROM upload_idempotency_keys
       WHERE user_id = $1 AND idempotency_key = $2`,
      [userId, key],
    );
    const existing = rows[0];
    if (existing && existing.status === 'completed') {
      return { replay: { status: existing.response_status || 200, body: existing.response_body } };
    }
    if (existing) {
      const takenOver = await query(
        `UPDATE upload_idempotency_keys
         SET created_at = now()
         WHERE user_id = $1 AND idempotency_key = $2
           AND status = 'in_progress' AND created_at < now() - ${IDEMPOTENCY_STALE}`,
        [userId, key],
      );
      if (takenOver.rowCount > 0) return { claimed: true };
      if (Date.now() >= deadline) return { busy: true };
      await sleep(IDEMPOTENCY_POLL_MS);
    }
    // No row: the first request failed and released the key. Go round and claim it.
  }
}

/**
 * `Idempotency-Key` on POST /upload. The first request with a key runs
 * normally and its successful response is stored under (user, key); a repeat
 * gets that response back and stores nothing. A repeat that arrives while the
 * first is still running waits for it. A failed attempt releases the key, so
 * retrying after an error really retries.
 */
function createIdempotentUpload({ waitMs = IDEMPOTENCY_WAIT_MS } = {}) {
  return function idempotentUpload(req, res, next) {
    const header = req.get('Idempotency-Key');
    if (header === undefined) return next();

    const key = header.trim();
    if (!key || key.length > 200 || !/^[\x21-\x7e]+$/.test(key)) {
      return res.status(400).json({
        error: {
          message: 'Idempotency-Key must be 1 to 200 printable characters without spaces',
          code: 'INVALID_IDEMPOTENCY_KEY',
        },
      });
    }

    const userId = req.userId;
    purgeOldIdempotencyKeys();

    claimIdempotencyKey(userId, key, waitMs).then((outcome) => {
      if (outcome.replay) {
        res.set('Idempotency-Replayed', 'true');
        return res.status(outcome.replay.status).json(outcome.replay.body);
      }
      if (outcome.busy) {
        // Clients treat 5xx as "try again later", which is exactly what is wanted:
        // by then the first request has answered and its response is replayed.
        res.set('Retry-After', '5');
        return res.status(503).json({
          error: {
            message: 'This upload is still being processed. Please try again in a moment.',
            code: 'UPLOAD_IN_PROGRESS',
            retryable: true,
          },
        });
      }

      // This request owns the key. Settle it when the answer is known, before the
      // answer goes out: a repeat sent the moment the client has its response
      // must already find the stored one.
      const send = res.json.bind(res);
      let settled = false;
      res.json = (body) => {
        if (settled) return send(body);
        settled = true;
        const succeeded = res.statusCode >= 200 && res.statusCode < 300;
        const settle = succeeded
          ? query(
            `UPDATE upload_idempotency_keys
             SET status = 'completed', response_status = $3, response_body = $4::jsonb, completed_at = now()
             WHERE user_id = $1 AND idempotency_key = $2`,
            [userId, key, res.statusCode, JSON.stringify(body)],
          )
          : query(
            `DELETE FROM upload_idempotency_keys
             WHERE user_id = $1 AND idempotency_key = $2 AND status = 'in_progress'`,
            [userId, key],
          );
        settle
          .catch((error) => console.error('[Files/Upload] Could not settle idempotency key:', error.message))
          .finally(() => send(body));
        return res;
      };
      return next();
    }).catch((error) => sendFailure(res, error, 'Failed to start upload'));

    return undefined;
  };
}

/* ------------------------------------------------------------------ router */

// Export a function that takes upload middleware
export default function createFilesRouter(dynamicUpload, options = {}) {
  const router = express.Router();
  const idempotentUpload = createIdempotentUpload({ waitMs: options.idempotencyWaitMs });

  // Building the storage here means a wrong STORAGE_DRIVER / S3_* setting stops
  // the server at start-up, with the variable named, instead of failing the
  // first upload.
  getStorage();

  // Auth middleware is already applied at the server level before this router;
  // every handler below reads and writes only rows of req.userId.

  // Get user files
  router.get('/list', async (req, res) => {
    try {
      const { rows } = await query(
        `SELECT ${FILE_COLUMNS} FROM files WHERE user_id = $1 ORDER BY uploaded_at DESC`,
        [req.userId],
      );
      res.json({ files: rows.map(toFileItem) });
    } catch (error) {
      sendFailure(res, error, 'Failed to list files');
    }
  });

  // The upload size limit that is actually enforced (see middleware/dynamicUpload.js)
  router.get('/size-limit', async (req, res) => {
    const limitBytes = await getFileSizeLimit();
    res.json({
      limitMB: Math.round(limitBytes / (1024 * 1024)),
      limitBytes,
      maxAllowedMB: 50,
      allowedTypes: ALLOWED_UPLOAD_MIMES,
    });
  });

  // Create single file upload middleware for image analysis
  const dynamicSingleImageUpload = createDynamicSingleUpload('image');

  // Upload files - with rate limiting and secure validation
  router.post('/upload', idempotentUpload, rateLimitUploads, checkSubscriptionLimit('file_upload'), dynamicUpload, validateUpload, async (req, res) => {
    // Everything this request has stored so far, so an outage part-way through
    // can be undone and the client can simply send the request again.
    const created = [];
    let storage;

    try {
      const db = getDb();
      storage = getStorage();

      if (!req.files || req.files.length === 0) {
        return res.status(400).json({ error: { message: 'No files uploaded' } });
      }

      const userId = req.userId;
      // Form fields are strings: clients without a folder send nothing, "" or "null".
      const rawFolderId = String(req.body?.folderId ?? '').trim();
      const folderId = rawFolderId && rawFolderId !== 'null' && rawFolderId !== 'undefined' ? rawFolderId : null;

      // Validate file types before processing
      const unsupportedFiles = [];
      for (const file of req.files) {
        const typeInfo = SUPPORTED_TYPES[file.mimetype];
        if (!typeInfo) {
          unsupportedFiles.push({
            name: file.originalname,
            type: file.mimetype,
            message: `File type "${file.mimetype.split('/').pop()}" is not supported. Supported formats: ${getSupportedFormatsMessage()}.`
          });
        } else if (!typeInfo.supported) {
          unsupportedFiles.push({
            name: file.originalname,
            type: file.mimetype,
            message: typeInfo.message || `${typeInfo.name} files are not supported`
          });
        }
      }

      if (unsupportedFiles.length > 0) {
        return res.status(400).json({
          error: {
            message: 'Some files have unsupported formats',
            details: unsupportedFiles
          }
        });
      }

      if (folderId && !(await ownsFolder(folderId, userId))) {
        return res.status(400).json({ error: { message: 'Folder not found', code: 'FOLDER_NOT_FOUND' } });
      }

      // Check file storage limit (total files, not daily)
      const currentFileCount = await getTotalFileCount(userId);
      const allLimits = await getSubscriptionLimits();
      // Get user tier from profile
      const { data: tierData } = await db
        .from('profiles')
        .select('subscription_tier, subscription_end_date')
        .eq('id', userId)
        .single();
      const userTier = (tierData?.subscription_tier &&
        (!tierData.subscription_end_date || new Date(tierData.subscription_end_date) >= new Date()))
        ? tierData.subscription_tier : 'free';
      const tierLimits = allLimits[userTier] || allLimits.free;
      const rawFileStorage = tierLimits.file_storage;
      const fileStorageLimit = (rawFileStorage && typeof rawFileStorage === 'object') ? rawFileStorage.limit : (rawFileStorage ?? 10);

      if (fileStorageLimit !== -1 && currentFileCount + req.files.length > fileStorageLimit) {
        return res.status(429).json({
          error: {
            message: `File storage limit reached. You have ${currentFileCount}/${fileStorageLimit} files. Delete files to upload more, or upgrade your plan.`,
            code: 'FILE_STORAGE_LIMIT_REACHED',
            tier: userTier,
            limit: fileStorageLimit,
            usage: currentFileCount,
            incoming: req.files.length,
          }
        });
      }

      const uploadedFiles = [];
      const failedFiles = [];
      let serverFault = false;

      for (const file of req.files) {
        // Convert HEIC/HEIF to JPEG before processing
        if (file.mimetype === 'image/heic' || file.mimetype === 'image/heif') {
          try {
            const sharp = (await import('sharp')).default;
            file.buffer = await sharp(file.buffer).jpeg({ quality: 85 }).toBuffer();
            file.size = file.buffer.length;
            file.mimetype = 'image/jpeg';
            file.originalname = file.originalname.replace(/\.(heic|heif)$/i, '.jpg');
          } catch (convErr) {
            console.error('[Files/Upload] HEIC conversion failed:', convErr.message);
            failedFiles.push({ name: file.originalname, error: 'Could not convert HEIC image. Please export as JPEG.' });
            continue;
          }
        }

        let entry = null;
        try {
          // The original is stored first and stays stored: downloading the file
          // and extracting its text again both need it.
          const key = storageKeyFor(userId, file.originalname);
          await storage.put(key, file.buffer, { contentType: file.mimetype });
          entry = { key, id: null };
          created.push(entry);

          const { rows } = await query(
            `INSERT INTO files (user_id, name, size, type, path, folder_id, processing_status)
             VALUES ($1, $2, $3, $4, $5, $6, 'processing')
             RETURNING ${FILE_COLUMNS}`,
            [userId, file.originalname, file.size, file.mimetype, key, folderId],
          );
          const fileRecord = rows[0];
          entry.id = fileRecord.id;

          // A file nothing can be read from is still the user's file: it is kept
          // and listed, marked as failed with the reason, and never given
          // stand-in text.
          const outcome = await fileProcessor.extractForStorage(file.buffer, file.mimetype, file.originalname, 'upload');
          try {
            await saveExtraction(fileRecord.id, outcome);
          } catch (saveError) {
            if (isUnavailable(saveError)) throw saveError;
            console.error('[Files/Upload] Could not save extracted text:', saveError);
            outcome.ok = false;
            outcome.error = 'The extracted text could not be saved. Try processing the file again.';
            await query(
              "UPDATE files SET processing_status = 'failed', processing_error = $2 WHERE id = $1",
              [fileRecord.id, outcome.error],
            );
          }

          uploadedFiles.push(toFileItem({
            ...fileRecord,
            processing_status: outcome.ok ? 'completed' : 'failed',
            processing_error: outcome.ok ? null : outcome.error,
          }));
        } catch (error) {
          if (isUnavailable(error)) throw error;
          console.error('[Files/Upload] Error processing individual file:', {
            filename: file.originalname,
            mimetype: file.mimetype,
            size: file.size,
            error: error.message,
          });
          // Drop whatever part of this one file made it into the store.
          if (entry) {
            created.splice(created.indexOf(entry), 1);
            await discardCreated(storage, [entry]);
          }
          serverFault = true;
          failedFiles.push({ name: file.originalname, error: 'The file could not be saved. Please try again.' });
        }
      }

      if (uploadedFiles.length === 0) {
        return res.status(serverFault ? 500 : 422).json({
          error: {
            message: 'Failed to upload any files',
            details: failedFiles
          }
        });
      }

      const response = {
        message: `Successfully uploaded ${uploadedFiles.length} file${uploadedFiles.length > 1 ? 's' : ''}`,
        files: uploadedFiles
      };

      if (failedFiles.length > 0) {
        response.warnings = failedFiles;
        response.message += ` (${failedFiles.length} failed)`;
      }

      // Track file upload activity
      try {
        const statsModule = await import('./stats.routes.js');

        // Track each uploaded file as a separate activity
        for (const file of uploadedFiles) {
          await statsModule.trackUserActivity(db, userId, {
            sessionType: 'file_upload',
            contentId: file.id,
            contentTitle: file.name,
            startTime: new Date().toISOString(),
            endTime: new Date().toISOString(),
            questionsAnswered: 1, // Each file upload counts as 1 activity
            metadata: {
              fileId: file.id,
              fileName: file.name,
              fileSize: file.size,
              fileType: file.type,
              folderId: folderId,
              processingStatus: file.processingStatus
            }
          });
        }
      } catch (trackingError) {
        console.error('[Files/Upload] Error tracking file upload activity:', trackingError.message);
        // Don't fail the request if tracking fails
      }

      res.json(response);
    } catch (error) {
      if (isUnavailable(error) && storage) {
        // Nothing of a request that ends in "try again" may stay behind, or the
        // retry would store everything a second time.
        await discardCreated(storage, created);
      }
      sendFailure(res, error, 'Failed to upload files');
    }
  });

  // Advanced image analysis: reads one image and returns what was recognised. Stores nothing.
  router.post('/analyze-image', rateLimitUploads, dynamicSingleImageUpload, validateUpload, async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: { message: 'No image file provided' } });
      }

      const file = req.file;

      // Validate file type
      if (!file.mimetype.startsWith('image/')) {
        return res.status(400).json({ error: { message: 'File must be an image' } });
      }

      // Use the advanced image processor directly
      const { default: advancedImageProcessor } = await import('../services/advancedImageProcessor.cjs');
      const result = await advancedImageProcessor.processEducationalImage(file.buffer, file.originalname);

      // Also get basic file processing for comparison
      const basicResult = await fileProcessor.processFileIntelligent(file.buffer, file.mimetype, file.originalname, 'upload', false);

      // Return comprehensive analysis
      res.json({
        success: true,
        fileName: file.originalname,
        fileSize: file.size,
        analysis: {
          advanced: result,
          basic: basicResult,
          comparison: {
            contentType: result.contentType.primary,
            confidence: result.metadata.confidence,
            hasStructuredData: !!basicResult.structuredData,
            hasOpenCV: result.metadata.hasOpenCV
          }
        },
        // Format for easy AI consumption
        aiReadyData: basicResult.structuredData || {
          contentType: result.contentType.primary,
          rawText: result.ocrResult.text,
          confidence: result.metadata.confidence
        }
      });
    } catch (error) {
      console.error('Advanced image analysis error:', error);
      res.status(500).json({ error: { message: 'Image analysis failed' } });
    }
  });

  // One file's details
  router.get('/:fileId', async (req, res) => {
    try {
      const file = await findOwnedFile(req.params.fileId, req.userId);
      if (!file) return sendNotFound(res);
      res.json({ file: toFileItem(file) });
    } catch (error) {
      sendFailure(res, error, 'Failed to load file');
    }
  });

  // The file's extracted text, as chunks
  router.get('/:fileId/process', async (req, res) => {
    try {
      const file = await findOwnedFile(req.params.fileId, req.userId);
      if (!file) return sendNotFound(res);

      let chunks = await loadChunks(file.id);
      let failure = file.processing_status === 'failed' ? file.processing_error : null;

      // No text yet and not known to be unreadable (an upload that was cut
      // short, a row from an older version): extract from the stored original now.
      if (fileProcessor.usableTextLength(chunks) === 0 && file.processing_status !== 'failed') {
        const outcome = await reprocessFromOriginal(file);
        if (outcome.ok) {
          chunks = await loadChunks(file.id);
        } else {
          failure = outcome.error;
          if (outcome.notStored) {
            // No text and no original to read it from: that is final.
            await query(
              "UPDATE files SET processing_status = 'failed', processing_error = $2 WHERE id = $1",
              [file.id, failure],
            );
          }
        }
      }

      if (fileProcessor.usableTextLength(chunks) === 0) {
        return res.status(422).json({
          error: {
            code: 'FILE_TEXT_UNAVAILABLE',
            message: failure || fileProcessor.noTextMessage(file.type),
            fileId: file.id,
            fileName: file.name,
          }
        });
      }

      res.json({
        fileId: file.id,
        fileName: file.name,
        chunks: chunks.map((chunk) => ({
          id: chunk.id,
          content: chunk.content,
          metadata: chunk.metadata
        })),
        totalChunks: chunks.length,
        totalCharacters: chunks.reduce((total, chunk) => total + chunk.content.length, 0),
        status: 'processed'
      });
    } catch (error) {
      sendFailure(res, error, 'Failed to process file');
    }
  });

  // Extract the file's text again from the stored original
  router.post('/:fileId/reprocess', rateLimitUploads, async (req, res) => {
    try {
      const file = await findOwnedFile(req.params.fileId, req.userId);
      if (!file) return sendNotFound(res);

      const outcome = await reprocessFromOriginal(file);
      if (outcome.notStored) {
        return res.status(404).json({ error: { code: 'FILE_NOT_STORED', message: FILE_NOT_STORED_MESSAGE } });
      }

      const updated = await findOwnedFile(file.id, req.userId);
      if (!updated) return sendNotFound(res);
      res.json({ file: toFileItem(updated) });
    } catch (error) {
      sendFailure(res, error, 'Failed to process file');
    }
  });

  // Download the original
  router.get('/:fileId/download', async (req, res) => {
    try {
      const file = await findOwnedFile(req.params.fileId, req.userId);
      if (!file) return sendNotFound(res);

      let buffer = null;
      if (file.path) {
        try {
          buffer = await getStorage().get(file.path);
        } catch (error) {
          if (!(error instanceof StorageNotFoundError) && !(error instanceof InvalidStorageKeyError)) throw error;
        }
      }
      if (!buffer) {
        return res.status(404).json({ error: { code: 'FILE_NOT_STORED', message: FILE_NOT_STORED_MESSAGE } });
      }

      // The bytes are whatever the user uploaded. Always a download, never
      // rendered in the API's origin, and only ever labelled as a type uploads accept.
      res.set({
        'Content-Type': ALLOWED_UPLOAD_MIMES.includes(file.type) ? file.type : 'application/octet-stream',
        'Content-Length': String(buffer.length),
        'Content-Disposition': contentDisposition(file.name),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      });
      res.end(buffer);
    } catch (error) {
      sendFailure(res, error, 'Failed to download file');
    }
  });

  // Rename file
  router.patch('/:fileId/rename', async (req, res) => {
    try {
      const { name } = req.body || {};

      // Validate name
      if (typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ error: { message: 'File name is required' } });
      }

      const newName = name.trim();

      // Validate name length
      if (newName.length > 255) {
        return res.status(400).json({ error: { message: 'File name too long (max 255 characters)' } });
      }

      const { rows } = await query(
        `UPDATE files SET name = $3 WHERE id = $1 AND user_id = $2 RETURNING ${FILE_COLUMNS}`,
        [req.params.fileId, req.userId, newName],
      );
      if (rows.length === 0) return sendNotFound(res);

      res.json({ file: toFileItem(rows[0]), message: 'File renamed successfully' });
    } catch (error) {
      sendFailure(res, error, 'Failed to rename file');
    }
  });

  // Update file (move to a folder, or out of one with folder_id: null)
  router.patch('/:fileId', async (req, res) => {
    try {
      const folderId = (req.body || {}).folder_id ?? null;

      if (folderId !== null && !(await ownsFolder(folderId, req.userId))) {
        return res.status(400).json({ error: { message: 'Folder not found', code: 'FOLDER_NOT_FOUND' } });
      }

      const { rows } = await query(
        `UPDATE files SET folder_id = $3 WHERE id = $1 AND user_id = $2 RETURNING ${FILE_COLUMNS}`,
        [req.params.fileId, req.userId, folderId],
      );
      if (rows.length === 0) return sendNotFound(res);

      res.json({
        file: { ...toFileItem(rows[0]), uploaded_at: rows[0].uploaded_at },
        message: 'File updated successfully'
      });
    } catch (error) {
      sendFailure(res, error, 'Failed to update file');
    }
  });

  // Delete file
  router.delete('/:fileId', async (req, res) => {
    try {
      const file = await findOwnedFile(req.params.fileId, req.userId);
      if (!file) return sendNotFound(res);

      // Object first, then the row: if the store cannot be reached the row
      // stays, so the delete can be repeated and nothing is orphaned. A key
      // with no object behind it (older uploads) is simply nothing to remove.
      if (file.path) {
        await getStorage().delete([file.path]);
      }

      const deletedChunks = await deleteFileRows(file.id, req.userId);

      res.json({
        message: 'File deleted successfully',
        deletedChunks
      });
    } catch (error) {
      sendFailure(res, error, 'Failed to delete file');
    }
  });

  return router;
}

async function deleteFileRows(fileId, userId) {
  return withTransaction(async (client) => {
    const chunks = await client.query('DELETE FROM file_chunks WHERE file_id = $1', [fileId]);
    await client.query('DELETE FROM files WHERE id = $1 AND user_id = $2', [fileId, userId]);
    return chunks.rowCount || 0;
  });
}

// Best-effort removal of files a request stored before it had to give up.
async function discardCreated(storage, created) {
  for (const entry of created) {
    if (entry.id) {
      try {
        await withTransaction(async (client) => {
          await client.query('DELETE FROM file_chunks WHERE file_id = $1', [entry.id]);
          await client.query('DELETE FROM files WHERE id = $1', [entry.id]);
        });
      } catch (error) {
        console.error(`[Files/Upload] Could not remove file row ${entry.id} after a failed upload:`, error.message);
        continue; // keep the object while its row exists
      }
    }
    try {
      await storage.delete([entry.key]);
    } catch (error) {
      console.error(`[Files/Upload] Could not remove stored object ${entry.key} after a failed upload:`, error.message);
    }
  }
}
