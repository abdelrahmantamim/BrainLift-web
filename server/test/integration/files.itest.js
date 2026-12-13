/**
 * Files API against a real PostgreSQL database and both storage drivers.
 *
 * The app under test is the real router behind the real `requireAuth`, mounted
 * the way server.js mounts it. Storage is a temporary directory (local driver)
 * or an in-process S3-compatible server (s3 driver); nothing leaves the machine.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  // No document-conversion tools in tests: files are read by the built-in parsers.
  process.env.MARKITDOWN_PATH = 'brainlift-test-no-markitdown';
  process.env.PYTHON_PATH = 'brainlift-test-no-python';
  delete process.env.UNIFIED_PARSER_URL;
});

import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { closePool, configureDatabase } from '../../db/index.js';
import { MIGRATIONS_DIR } from '../../db/migrate.js';
import { createTestDatabase } from '../helpers/pg.js';
import { authHeader, createTestUser } from '../helpers/auth.js';
import { startFakeS3 } from '../helpers/fakeS3.js';
import { requireAuth } from '../../middleware/auth.middleware.js';
import { createDynamicUpload } from '../../middleware/dynamicUpload.js';
import createFilesRouter from '../../routes/files-better-auth.routes.js';
import {
  configureStorage,
  createLocalStorage,
  createS3Storage,
  StorageUnavailableError,
} from '../../storage/index.js';
import unifiedContentExtractor from '../../utils/unifiedContentExtractor.js';

const require = createRequire(import.meta.url);
const smartImageRouter = require('../../services/smartImageRouter.cjs');
const sharedOcrPool = require('../../services/sharedOcrPool.cjs');

// Anything that was ever returned or stored in place of a file's real text.
const PLACEHOLDER = /sample (educational )?content|In production, this would contain|PowerPoint Presentation:|uploaded successfully|text extraction is limited|pending processing|Failed to process image|haven't been fully processed/i;

const NOTES = 'Photosynthesis turns light energy into chemical energy. Chlorophyll absorbs mostly red and blue light. ' +
  'The Calvin cycle fixes carbon dioxide into sugar. Stomata let gases move in and out of the leaf.';
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const textFile = (name = 'notes.txt', body = NOTES) => ({ name, type: 'text/plain', body: Buffer.from(body) });

let db;
let app;
let tmpDir;
let s3;

function buildApp(auth = requireAuth, options = {}) {
  const instance = express();
  instance.use(express.json());
  instance.use('/api/files', auth, createFilesRouter(createDynamicUpload(), options));
  instance.use((req, res) => res.status(404).json({ error: { message: 'Route not found' } }));
  return instance;
}

function upload(user, files, { idempotencyKey, folderId } = {}) {
  let call = request(app).post('/api/files/upload').set(authHeader(user.token));
  if (idempotencyKey) call = call.set('Idempotency-Key', idempotencyKey);
  if (folderId) call = call.field('folderId', folderId);
  for (const file of files) {
    call = call.attach('files', file.body, { filename: file.name, contentType: file.type });
  }
  return call;
}

const api = (user) => ({
  get: (url) => request(app).get(`/api/files${url}`).set(authHeader(user.token)),
  post: (url) => request(app).post(`/api/files${url}`).set(authHeader(user.token)),
  patch: (url) => request(app).patch(`/api/files${url}`).set(authHeader(user.token)),
  delete: (url) => request(app).delete(`/api/files${url}`).set(authHeader(user.token)),
});

const download = (user, fileId) => api(user).get(`/${fileId}/download`).buffer(true).parse((res, done) => {
  const parts = [];
  res.on('data', (part) => parts.push(part));
  res.on('end', () => done(null, Buffer.concat(parts)));
});

async function fileRows(userId) {
  const { rows } = await db.pool.query('SELECT * FROM files WHERE user_id = $1 ORDER BY uploaded_at, name', [userId]);
  return rows;
}

async function chunkRows(fileId) {
  const { rows } = await db.pool.query('SELECT * FROM file_chunks WHERE file_id = $1 ORDER BY chunk_index', [fileId]);
  return rows;
}

async function insertLegacyFile(user, { name, type = 'application/pdf', path: key, chunks = [], status = 'completed', error = null }) {
  const { rows } = await db.pool.query(
    `INSERT INTO files (user_id, name, size, type, path, processing_status, processing_error)
     VALUES ($1, $2, 1234, $3, $4, $5, $6) RETURNING id`,
    [user.id, name, type, key, status, error],
  );
  for (const [index, chunk] of chunks.entries()) {
    await db.pool.query(
      'INSERT INTO file_chunks (file_id, chunk_index, content, metadata) VALUES ($1, $2, $3, $4::jsonb)',
      [rows[0].id, index, chunk.content, JSON.stringify(chunk.metadata || {})],
    );
  }
  return rows[0].id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  await configureDatabase({ connectionString: db.url });
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'brainlift-files-it-'));
  s3 = await startFakeS3();
  configureStorage(createLocalStorage({ dir: path.join(tmpDir, 'default') }));
  app = buildApp();
});

afterAll(async () => {
  configureStorage(null);
  await closePool();
  await s3?.stop();
  await db?.drop();
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

/* ---------------------------------------------------------------- drivers */

const drivers = [
  {
    name: 'local',
    create: () => createLocalStorage({ dir: path.join(tmpDir, `local-${crypto.randomUUID()}`) }),
    async storedKeys(storage) {
      const keys = [];
      const walk = async (dir, prefix) => {
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch (error) {
          if (error.code === 'ENOENT') return;
          throw error;
        }
        for (const entry of entries) {
          if (entry.name === '.tmp' && !prefix) continue;
          if (entry.isDirectory()) await walk(path.join(dir, entry.name), `${prefix}${entry.name}/`);
          else keys.push(`${prefix}${entry.name}`);
        }
      };
      await walk(storage.root, '');
      return keys.sort();
    },
  },
  {
    name: 's3',
    create: () => {
      s3.reset();
      return createS3Storage({
        bucket: s3.bucket,
        endpoint: s3.endpoint,
        accessKeyId: s3.accessKeyId,
        secretAccessKey: s3.secretAccessKey,
        forcePathStyle: true,
      });
    },
    async storedKeys() {
      return [...s3.objects.keys()].sort();
    },
  },
];

describe.each(drivers)('files on the $name driver', (driver) => {
  let storage;
  let user;

  beforeAll(async () => {
    storage = driver.create();
    configureStorage(storage);
    user = await createTestUser(db.pool);
  });

  it('upload → list → process → download → delete', async () => {
    const body = Buffer.from(NOTES);

    // upload
    const uploaded = await upload(user, [{ name: 'Biology notes.txt', type: 'text/plain', body }]);
    expect(uploaded.status).toBe(200);
    expect(uploaded.body.files).toHaveLength(1);
    const item = uploaded.body.files[0];
    expect(item).toMatchObject({
      name: 'Biology notes.txt',
      size: body.length,
      type: 'text/plain',
      folder_id: null,
      processingStatus: 'completed',
      processingError: null,
    });
    expect(item.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Number.isNaN(Date.parse(item.uploadedAt))).toBe(false);

    // the original is in the store, under the key recorded in files.path, and stays there
    const [row] = await fileRows(user.id);
    expect(row.path).toMatch(new RegExp(`^${user.id}/\\d{13}-Biology_notes\\.txt$`));
    expect(row.processing_status).toBe('completed');
    expect(await driver.storedKeys(storage)).toEqual([row.path]);
    expect(Buffer.compare(await storage.get(row.path), body)).toBe(0);

    // list
    const listed = await api(user).get('/list');
    expect(listed.status).toBe(200);
    expect(listed.body.files).toEqual([item]);

    const single = await api(user).get(`/${item.id}`);
    expect(single.status).toBe(200);
    expect(single.body.file).toEqual(item);

    // process: the real text, and only that
    const processed = await api(user).get(`/${item.id}/process`);
    expect(processed.status).toBe(200);
    expect(processed.body).toMatchObject({ fileId: item.id, fileName: 'Biology notes.txt', status: 'processed' });
    expect(processed.body.totalChunks).toBe(processed.body.chunks.length);
    const text = processed.body.chunks.map((chunk) => chunk.content).join(' ');
    expect(text).toContain('Photosynthesis turns light energy into chemical energy.');
    expect(text).toContain('Stomata let gases move in and out of the leaf.');
    expect(text).not.toMatch(PLACEHOLDER);

    // download
    const downloaded = await download(user, item.id);
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers['content-type']).toMatch(/^text\/plain/);
    expect(downloaded.headers['content-disposition']).toBe(
      'attachment; filename="Biology notes.txt"; filename*=UTF-8\'\'Biology%20notes.txt',
    );
    expect(downloaded.headers['x-content-type-options']).toBe('nosniff');
    expect(downloaded.headers['content-length']).toBe(String(body.length));
    expect(Buffer.compare(downloaded.body, body)).toBe(0);

    // rename keeps everything else
    const renamed = await api(user).patch(`/${item.id}/rename`).send({ name: '  Plants.txt ' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.file).toEqual({ ...item, name: 'Plants.txt' });

    // delete: object, chunks and row all go
    const deleted = await api(user).delete(`/${item.id}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body.deletedChunks).toBeGreaterThan(0);
    expect(await fileRows(user.id)).toEqual([]);
    expect(await chunkRows(item.id)).toEqual([]);
    expect(await driver.storedKeys(storage)).toEqual([]);

    expect((await api(user).get(`/${item.id}/download`)).status).toBe(404);
    expect((await api(user).get(`/${item.id}/process`)).status).toBe(404);
    expect((await api(user).delete(`/${item.id}`)).status).toBe(404);
    expect((await api(user).get('/list')).body.files).toEqual([]);
  });

  it('keeps a non-ASCII file name and offers it safely on download', async () => {
    const uploadedName = 'ملخص الأحياء résumé.txt';
    const uploaded = await upload(user, [textFile(uploadedName)]);
    expect(uploaded.status).toBe(200);
    const item = uploaded.body.files[0];
    expect(item.name).toBe(uploadedName);

    // A name can also be set by renaming, where anything goes.
    const name = 'ملخص "الأحياء"; résumé\\ 100%.txt';
    expect((await api(user).patch(`/${item.id}/rename`).send({ name })).body.file.name).toBe(name);

    const [row] = await fileRows(user.id);
    // The key is plain ASCII whatever the name was.
    expect(row.path).toMatch(new RegExp(`^${user.id}/\\d{13}-[A-Za-z0-9._-]+$`));

    const downloaded = await download(user, item.id);
    expect(downloaded.status).toBe(200);
    const disposition = downloaded.headers['content-disposition'];
    expect(disposition).toMatch(/^attachment; filename="[\x20-\x7e]*"; filename\*=UTF-8''[A-Za-z0-9%._~!$&+^`|-]+$/);
    expect(disposition.match(/"/g)).toHaveLength(2); // the quotes in the name did not break out of the parameter
    // The offered name is the stored one, minus anything that could be read as a path.
    expect(decodeURIComponent(disposition.split("filename*=UTF-8''")[1])).toBe('ملخص "الأحياء"; résumé_ 100%.txt');

    expect((await api(user).delete(`/${item.id}`)).status).toBe(200);
    expect(await driver.storedKeys(storage)).toEqual([]);
  });

  it('stores several files from one request under different keys', async () => {
    const uploaded = await upload(user, [textFile('same.txt', `${NOTES} One.`), textFile('same.txt', `${NOTES} Two.`)]);
    expect(uploaded.status).toBe(200);
    expect(uploaded.body.files).toHaveLength(2);

    const rows = await fileRows(user.id);
    expect(new Set(rows.map((row) => row.path)).size).toBe(2);
    expect(await driver.storedKeys(storage)).toEqual(rows.map((row) => row.path).sort());

    for (const item of uploaded.body.files) {
      expect((await api(user).delete(`/${item.id}`)).status).toBe(200);
    }
    expect(await driver.storedKeys(storage)).toEqual([]);
  });

  it('extracts the text again from the kept original', async () => {
    // Nothing readable at first: the file is stored and marked failed.
    const uploaded = await upload(user, [textFile('blank.txt', ' \n\t \n ')]);
    expect(uploaded.status).toBe(200);
    const item = uploaded.body.files[0];
    expect(item.processingStatus).toBe('failed');

    // The stored original is what re-processing reads.
    const [row] = await fileRows(user.id);
    await storage.put(row.path, Buffer.from(NOTES), { contentType: 'text/plain' });

    const reprocessed = await api(user).post(`/${item.id}/reprocess`);
    expect(reprocessed.status).toBe(200);
    expect(reprocessed.body.file).toMatchObject({ id: item.id, processingStatus: 'completed', processingError: null });

    const processed = await api(user).get(`/${item.id}/process`);
    expect(processed.status).toBe(200);
    expect(processed.body.chunks.map((chunk) => chunk.content).join(' ')).toContain('Calvin cycle');

    // An upload that was cut short before its text was saved heals itself on first use.
    await db.pool.query('DELETE FROM file_chunks WHERE file_id = $1', [item.id]);
    await db.pool.query("UPDATE files SET processing_status = 'processing' WHERE id = $1", [item.id]);
    const healed = await api(user).get(`/${item.id}/process`);
    expect(healed.status).toBe(200);
    expect(healed.body.chunks.length).toBeGreaterThan(0);
    expect((await fileRows(user.id))[0].processing_status).toBe('completed');

    expect((await api(user).delete(`/${item.id}`)).status).toBe(200);
  });
});

/* ------------------------------------------------------ extraction failure */

describe('files whose text cannot be extracted', () => {
  let storage;
  let user;

  beforeAll(async () => {
    storage = createLocalStorage({ dir: path.join(tmpDir, 'failures') });
    configureStorage(storage);
    user = await createTestUser(db.pool);
  });

  it('are uploaded, listed as failed with a reason, and refuse to produce text', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const brokenPdf = { name: 'scan.pdf', type: 'application/pdf', body: Buffer.from('%PDF-1.4\nthis is not really a pdf document') };
    const blank = textFile('blank.txt', '   \n\n \t ');

    const uploaded = await upload(user, [brokenPdf, blank]);
    expect(uploaded.status).toBe(200);
    expect(uploaded.body.files).toHaveLength(2);
    const [pdf, txt] = uploaded.body.files;

    expect(pdf).toMatchObject({ name: 'scan.pdf', processingStatus: 'failed' });
    expect(pdf.processingError).toBe('This PDF could not be read. It may be damaged or password-protected.');
    expect(txt).toMatchObject({ name: 'blank.txt', processingStatus: 'failed' });
    expect(txt.processingError).toBe('No text could be extracted from this file.');

    // persisted, and returned by the list
    const rows = await fileRows(user.id);
    expect(rows.map((row) => row.processing_status)).toEqual(['failed', 'failed']);
    expect(rows.every((row) => typeof row.processing_error === 'string' && row.processing_error.length > 0)).toBe(true);
    const listed = await api(user).get('/list');
    expect(listed.body.files).toHaveLength(2);
    expect(listed.body.files).toEqual(expect.arrayContaining([pdf, txt]));

    // the originals are still stored and downloadable
    const downloaded = await download(user, pdf.id);
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers['content-type']).toMatch(/^application\/pdf/);
    expect(Buffer.compare(downloaded.body, brokenPdf.body)).toBe(0);

    for (const item of [pdf, txt]) {
      // process: an explicit error, never stand-in content
      const processed = await api(user).get(`/${item.id}/process`);
      expect(processed.status).toBe(422);
      expect(processed.body).toEqual({
        error: { code: 'FILE_TEXT_UNAVAILABLE', message: item.processingError, fileId: item.id, fileName: item.name },
      });
      expect(JSON.stringify(processed.body)).not.toMatch(PLACEHOLDER);

      // the extractor used by quiz, flashcard and chat generation throws a typed error
      const error = await unifiedContentExtractor.extractFileContent(item.id, user.id, { purpose: 'quiz' }).catch((e) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ code: 'FILE_TEXT_UNAVAILABLE', status: 422, fileName: item.name, fileNames: [item.name], fileIds: [item.id] });
      expect(error.message).toContain(item.name);

      // nothing was stored as this file's text
      expect(await chunkRows(item.id)).toEqual([]);
    }
  });

  it('names every unreadable file when several are requested together', async () => {
    const good = (await upload(user, [textFile('good.txt')])).body.files[0];
    const [pdf, txt] = (await api(user).get('/list')).body.files.filter((file) => file.processingStatus === 'failed')
      .sort((a, b) => (a.name < b.name ? 1 : -1));

    const error = await unifiedContentExtractor.extractFilesContent([good.id, pdf.id, txt.id], user.id).catch((e) => e);
    expect(error).toMatchObject({ code: 'FILE_TEXT_UNAVAILABLE', status: 422 });
    expect(error.fileNames.sort()).toEqual(['blank.txt', 'scan.pdf']);
    expect(error.message).toContain('"scan.pdf"');
    expect(error.message).toContain('"blank.txt"');
    expect(error.message).not.toContain('good.txt');

    const results = await unifiedContentExtractor.extractFilesContent([good.id], user.id);
    expect(results).toHaveLength(1);
    expect(results[0].extractedData.text).toContain('Photosynthesis');
    expect(results[0].fileName).toBe('good.txt');
  });

  it('an image keeps working when OCR finds text, and fails cleanly when it does not', async () => {
    const ocrText = 'Mitochondria are the powerhouse of the cell. ATP is produced by oxidative phosphorylation.';
    const imageChunk = (fileName, text) => ({
      id: `${fileName}_image`,
      content: JSON.stringify({ type: 'image', fileName, ocrData: { text, confidence: 0.9, language: 'en' }, base64: PNG_1X1.toString('base64'), mimeType: 'image/png' }),
      metadata: { type: 'image', has_image: true, image_id: fileName },
    });
    const processImage = vi.spyOn(smartImageRouter, 'processImage');

    // 1. OCR reads text
    processImage.mockImplementationOnce(async (_buffer, fileName) => ({
      type: 'fast',
      confidence: 0.9,
      result: {
        type: 'image',
        chunks: [
          { id: `${fileName}_text`, content: ocrText, metadata: { type: 'text', source: 'fast_ocr' } },
          imageChunk(fileName, ocrText),
        ],
      },
    }));
    const withText = (await upload(user, [{ name: 'slide.png', type: 'image/png', body: PNG_1X1 }])).body.files[0];
    expect(withText).toMatchObject({ processingStatus: 'completed', processingError: null });
    const extracted = await unifiedContentExtractor.extractFileContent(withText.id, user.id, { includeImages: false });
    expect(extracted.extractedData.text).toContain('Mitochondria are the powerhouse of the cell.');
    expect(extracted.extractedData.text).not.toContain('base64');
    expect((await api(user).get(`/${withText.id}/process`)).status).toBe(200);

    // 2. OCR reads nothing: the picture is kept (chat can look at it) but it has no text
    processImage.mockImplementationOnce(async (_buffer, fileName) => ({
      type: 'fast',
      confidence: 0,
      result: { type: 'image', chunks: [imageChunk(fileName, '')] },
    }));
    const noText = (await upload(user, [{ name: 'photo.png', type: 'image/png', body: PNG_1X1 }])).body.files[0];
    expect(noText).toMatchObject({ processingStatus: 'failed', processingError: 'No readable text was found in this image.' });
    const kept = await chunkRows(noText.id);
    expect(kept).toHaveLength(1);
    expect(kept[0].metadata.type).toBe('image');
    const processed = await api(user).get(`/${noText.id}/process`);
    expect(processed.status).toBe(422);
    expect(processed.body.error.code).toBe('FILE_TEXT_UNAVAILABLE');
    // The serialized picture is never handed out as if it were the file's text.
    const error = await unifiedContentExtractor.extractFileContent(noText.id, user.id).catch((e) => e);
    expect(error).toMatchObject({ code: 'FILE_TEXT_UNAVAILABLE', status: 422, fileNames: ['photo.png'] });

    // 3. image processing breaks: its error message is not stored as content
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(sharedOcrPool, 'extractText').mockRejectedValue(new Error('ocr is down'));
    processImage.mockImplementationOnce(async (_buffer, fileName) => ({
      type: 'fallback',
      error: 'vision model exploded',
      result: {
        type: 'image',
        chunks: [{ id: `${fileName}_fallback`, content: 'Failed to process image: vision model exploded', metadata: { type: 'error' } }],
      },
    }));
    const broken = (await upload(user, [{ name: 'broken.png', type: 'image/png', body: PNG_1X1 }])).body.files[0];
    expect(broken.processingStatus).toBe('failed');
    expect(broken.processingError).not.toMatch(/exploded|Failed to process/);
    for (const chunk of await chunkRows(broken.id)) {
      expect(chunk.metadata.type).toBe('image');
      expect(chunk.content).not.toMatch(/Failed to process image/);
    }
    expect((await api(user).get(`/${broken.id}/process`)).status).toBe(422);
  });

  it('no chunk row anywhere holds placeholder text', async () => {
    const { rows } = await db.pool.query(
      `SELECT c.content, c.metadata FROM file_chunks c JOIN files f ON f.id = c.file_id WHERE f.user_id = $1`,
      [user.id],
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.metadata?.type).not.toBe('error');
      if (row.metadata?.type !== 'image') expect(row.content).not.toMatch(PLACEHOLDER);
    }
    // and every file that is marked completed really has text
    const completed = (await fileRows(user.id)).filter((row) => row.processing_status === 'completed');
    expect(completed.length).toBeGreaterThan(0);
    for (const row of completed) {
      const extracted = await unifiedContentExtractor.extractFileContent(row.id, user.id);
      expect(extracted.extractedData.text.trim().length).toBeGreaterThan(0);
    }
  });
});

/* --------------------------------------------------------- legacy uploads */

describe('files uploaded under the old system (original no longer stored)', () => {
  let storage;
  let user;

  beforeAll(async () => {
    storage = createLocalStorage({ dir: path.join(tmpDir, 'legacy') });
    configureStorage(storage);
    user = await createTestUser(db.pool);
  });

  it('still list, generate from their saved chunks, and delete cleanly; download says why it cannot', async () => {
    const chunks = [
      { content: 'The French Revolution began in 1789.', metadata: { fileName: 'history.pdf', chunkIndex: 0 } },
      { content: 'The Bastille was stormed on 14 July.', metadata: { fileName: 'history.pdf', chunkIndex: 1 } },
    ];
    const ids = {
      gone: await insertLegacyFile(user, { name: 'history.pdf', path: `${user.id}/1700000000000-history.pdf`, chunks }),
      noPath: await insertLegacyFile(user, { name: 'no-path.pdf', path: null, chunks }),
      oddPath: await insertLegacyFile(user, { name: 'odd-path.pdf', path: '../../somewhere/else.pdf', chunks }),
    };

    const listed = await api(user).get('/list');
    expect(listed.status).toBe(200);
    expect(listed.body.files.map((file) => file.name).sort()).toEqual(['history.pdf', 'no-path.pdf', 'odd-path.pdf']);
    expect(listed.body.files.every((file) => file.processingStatus === 'completed' && file.processingError === null)).toBe(true);

    for (const fileId of Object.values(ids)) {
      const processed = await api(user).get(`/${fileId}/process`);
      expect(processed.status).toBe(200);
      expect(processed.body.chunks.map((chunk) => chunk.content)).toEqual(chunks.map((chunk) => chunk.content));

      const extracted = await unifiedContentExtractor.extractFileContent(fileId, user.id, { purpose: 'flashcards' });
      expect(extracted.extractedData.text).toContain('The French Revolution began in 1789.');
      expect(extracted.extractedData.text).toContain('The Bastille was stormed on 14 July.');

      const downloaded = await api(user).get(`/${fileId}/download`);
      expect(downloaded.status).toBe(404);
      expect(downloaded.body.error.code).toBe('FILE_NOT_STORED');
      expect(downloaded.body.error.message).toMatch(/no longer stored/);

      const reprocess = await api(user).post(`/${fileId}/reprocess`);
      expect(reprocess.status).toBe(404);
      expect(reprocess.body.error.code).toBe('FILE_NOT_STORED');
    }

    // Asking to download or re-process must not have thrown the saved text away.
    expect((await chunkRows(ids.gone)).length).toBe(2);
    expect((await fileRows(user.id)).map((row) => row.processing_status)).toEqual(['completed', 'completed', 'completed']);

    for (const fileId of Object.values(ids)) {
      const deleted = await api(user).delete(`/${fileId}`);
      expect(deleted.status).toBe(200);
      expect(deleted.body.deletedChunks).toBe(2);
    }
    expect(await fileRows(user.id)).toEqual([]);
    expect((await api(user).get('/list')).body.files).toEqual([]);
  });

  it('a legacy file without chunks is reported as unreadable, not invented', async () => {
    const fileId = await insertLegacyFile(user, {
      name: 'never-processed.pdf', path: `${user.id}/1700000000001-never.pdf`, status: 'failed', error: 'No text could be extracted from this file.',
    });
    const processed = await api(user).get(`/${fileId}/process`);
    expect(processed.status).toBe(422);
    expect(processed.body.error).toMatchObject({ code: 'FILE_TEXT_UNAVAILABLE', message: 'No text could be extracted from this file.' });
    await expect(unifiedContentExtractor.extractFileContent(fileId, user.id)).rejects.toMatchObject({ code: 'FILE_TEXT_UNAVAILABLE' });
    expect((await api(user).delete(`/${fileId}`)).status).toBe(200);
  });

  it('migration 0006 gives old rows a status and removes placeholder chunks, and can run again', async () => {
    const sql = await fs.readFile(path.join(MIGRATIONS_DIR, '0006_files_storage.sql'), 'utf8');
    const client = await db.pool.connect();
    try {
      // Put the table back the way an old database has it, with old data in it.
      await client.query('ALTER TABLE files ALTER COLUMN processing_status DROP NOT NULL');
      await client.query('ALTER TABLE files ALTER COLUMN processing_status DROP DEFAULT');
      const insert = async (name, chunks) => {
        const { rows } = await client.query(
          `INSERT INTO files (user_id, name, size, type, path, processing_status) VALUES ($1, $2, 1, 'application/pdf', $3, NULL) RETURNING id`,
          [user.id, name, `${user.id}/1600000000000-${name}`],
        );
        for (const [index, chunk] of chunks.entries()) {
          await client.query(
            'INSERT INTO file_chunks (file_id, chunk_index, content, metadata) VALUES ($1, $2, $3, $4::jsonb)',
            [rows[0].id, index, chunk.content, JSON.stringify(chunk.metadata || {})],
          );
        }
        return rows[0].id;
      };
      const withText = await insert('real.pdf', [{ content: 'Real extracted text.' }]);
      const withoutChunks = await insert('empty.pdf', []);
      const pptxPlaceholder = await insert('deck.pptx', [{
        content: '[PowerPoint Presentation: deck.pptx]\n\nPowerPoint file processing service is temporarily unavailable. The file has been uploaded successfully but text extraction is limited.',
        metadata: { fileName: 'deck.pptx', chunkIndex: 0 },
      }]);
      const pptxError = await insert('deck2.pptx', [{
        content: "[PowerPoint Presentation: deck2.pptx]\n\nPowerPoint file processing encountered an error: Cannot find module './pptxExtractionService.cjs'. The file has been uploaded successfully but text extraction is limited.",
      }]);
      const imageError = await insert('photo.jpg', [{ content: 'Failed to process image: boom', metadata: { type: 'error', source: 'fallback' } }]);

      for (let run = 0; run < 2; run += 1) {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('COMMIT');
      }

      const { rows } = await client.query(
        'SELECT id, processing_status, processing_error FROM files WHERE id = ANY($1::uuid[])',
        [[withText, withoutChunks, pptxPlaceholder, pptxError, imageError]],
      );
      const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
      expect(byId[withText]).toMatchObject({ processing_status: 'completed', processing_error: null });
      for (const id of [withoutChunks, pptxPlaceholder, pptxError, imageError]) {
        expect(byId[id].processing_status).toBe('failed');
        expect(byId[id].processing_error).toBe('No text could be extracted from this file.');
      }
      const remaining = await client.query(
        'SELECT file_id, content FROM file_chunks WHERE file_id = ANY($1::uuid[])',
        [[withText, withoutChunks, pptxPlaceholder, pptxError, imageError]],
      );
      expect(remaining.rows).toEqual([{ file_id: withText, content: 'Real extracted text.' }]);

      // New rows default to "processing" and nothing else is accepted.
      const fresh = await client.query(
        `INSERT INTO files (user_id, name) VALUES ($1, 'fresh.txt') RETURNING id, processing_status`, [user.id],
      );
      expect(fresh.rows[0].processing_status).toBe('processing');
      await expect(client.query("UPDATE files SET processing_status = 'sort of' WHERE id = $1", [fresh.rows[0].id]))
        .rejects.toMatchObject({ code: '23514' });
      await client.query('DELETE FROM files WHERE user_id = $1', [user.id]);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  });
});

/* ------------------------------------------------------------- cross-user */

describe("another user's files", () => {
  let storage;
  let owner;
  let intruder;
  let file;
  let folderId;

  beforeAll(async () => {
    storage = createLocalStorage({ dir: path.join(tmpDir, 'cross-user') });
    configureStorage(storage);
    owner = await createTestUser(db.pool);
    intruder = await createTestUser(db.pool);
    file = (await upload(owner, [textFile('private.txt')])).body.files[0];
    const folder = await db.pool.query(
      `INSERT INTO folders (user_id, name) VALUES ($1, 'Owner folder') RETURNING id`, [owner.id],
    );
    folderId = folder.rows[0].id;
  });

  it('cannot be listed, read, processed, downloaded, renamed, moved, re-processed or deleted', async () => {
    const as = api(intruder);

    expect((await as.get('/list')).body.files).toEqual([]);

    const attempts = [
      await as.get(`/${file.id}`),
      await as.get(`/${file.id}/process`),
      await as.get(`/${file.id}/download`),
      await as.post(`/${file.id}/reprocess`),
      await as.patch(`/${file.id}/rename`).send({ name: 'mine-now.txt' }),
      await as.patch(`/${file.id}`).send({ folder_id: null }),
      await as.delete(`/${file.id}`),
    ];
    for (const response of attempts) {
      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: { message: 'File not found', code: 'FILE_NOT_FOUND' } });
      expect(JSON.stringify(response.body)).not.toContain('Photosynthesis');
    }

    await expect(unifiedContentExtractor.extractFileContent(file.id, intruder.id))
      .rejects.toMatchObject({ code: 'FILE_NOT_FOUND', status: 404 });

    // The owner's file is exactly as it was.
    const [row] = await fileRows(owner.id);
    expect(row).toMatchObject({ id: file.id, name: 'private.txt', folder_id: null, processing_status: 'completed' });
    expect(await storage.exists(row.path)).toBe(true);
    expect((await chunkRows(file.id)).length).toBeGreaterThan(0);
    const downloaded = await download(owner, file.id);
    expect(downloaded.status).toBe(200);
    expect(downloaded.body.toString()).toBe(NOTES);
  });

  it("cannot put files into someone else's folder", async () => {
    const uploaded = await upload(intruder, [textFile('planted.txt')], { folderId });
    expect(uploaded.status).toBe(400);
    expect(uploaded.body.error.code).toBe('FOLDER_NOT_FOUND');
    expect(await fileRows(intruder.id)).toEqual([]);

    const own = (await upload(intruder, [textFile('own.txt')])).body.files[0];
    const moved = await api(intruder).patch(`/${own.id}`).send({ folder_id: folderId });
    expect(moved.status).toBe(400);
    expect((await fileRows(intruder.id))[0].folder_id).toBeNull();

    // The owner can use the folder.
    const ownerMove = await api(owner).patch(`/${file.id}`).send({ folder_id: folderId });
    expect(ownerMove.status).toBe(200);
    expect(ownerMove.body.file).toMatchObject({ id: file.id, folder_id: folderId });
    const intoFolder = await upload(owner, [textFile('in-folder.txt')], { folderId });
    expect(intoFolder.status).toBe(200);
    expect(intoFolder.body.files[0].folder_id).toBe(folderId);
  });

  it('requires a signed-in user', async () => {
    for (const call of [
      request(app).get('/api/files/list'),
      request(app).get(`/api/files/${file.id}/download`),
      request(app).get(`/api/files/${file.id}/process`),
      request(app).delete(`/api/files/${file.id}`),
      request(app).post('/api/files/upload').attach('files', Buffer.from(NOTES), { filename: 'a.txt', contentType: 'text/plain' }),
    ]) {
      expect((await call).status).toBe(401);
    }
    expect((await request(app).get('/api/files/list').set(authHeader('not-a-real-token'))).status).toBe(401);
  });

  it('the debug routes are gone and ids that are not ids are simply not found', async () => {
    for (const user of [owner, intruder]) {
      const debug = await api(user).get(`/${file.id}/debug-chunks`);
      expect(debug.status).toBe(404);
      expect(JSON.stringify(debug.body)).not.toContain('Photosynthesis');
      expect(JSON.stringify(debug.body)).not.toContain(owner.id);

      const test = await api(user).get('/test');
      expect(test.status).toBe(404);
      expect(JSON.stringify(test.body)).not.toContain(user.id);

      // The old mock list with invented files.
      const legacy = await api(user).get('/');
      expect(legacy.status).toBe(404);
      expect(JSON.stringify(legacy.body)).not.toMatch(/Mathematics Notes|Physics Chapter/);
    }
    expect((await api(owner).get('/not-a-uuid/process')).status).toBe(404);
    expect((await api(owner).get('/not-a-uuid/download')).status).toBe(404);
    expect((await api(owner).delete('/not-a-uuid')).status).toBe(404);
    expect((await api(owner).get(`/${crypto.randomUUID()}/download`)).status).toBe(404);
  });

  it('reports the enforced size limit from a single route', async () => {
    const response = await api(owner).get('/size-limit');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ limitMB: 10, limitBytes: 10 * 1024 * 1024 });
    expect(response.body.allowedTypes).toContain('application/pdf');
  });
});

/* ------------------------------------------------------------ idempotency */

describe('Idempotency-Key on upload', () => {
  let storage;

  const storedCount = async () => {
    let total = 0;
    for (const entry of await fs.readdir(storage.root, { withFileTypes: true }).catch(() => [])) {
      if (entry.name === '.tmp') continue;
      total += (await fs.readdir(path.join(storage.root, entry.name))).length;
    }
    return total;
  };

  beforeAll(() => {
    storage = createLocalStorage({ dir: path.join(tmpDir, 'idempotency') });
    configureStorage(storage);
  });

  it('a sequential repeat returns the first response and stores nothing new', async () => {
    const user = await createTestUser(db.pool);
    const key = `upload-${crypto.randomUUID()}`;

    const first = await upload(user, [textFile('once.txt')], { idempotencyKey: key });
    expect(first.status).toBe(200);
    expect(first.headers['idempotency-replayed']).toBeUndefined();
    const before = await storedCount();

    const second = await upload(user, [textFile('once.txt')], { idempotencyKey: key });
    expect(second.status).toBe(200);
    expect(second.headers['idempotency-replayed']).toBe('true');
    expect(second.body).toEqual(first.body);

    // Even a different payload under the same key is the same request as far as the server is concerned.
    const third = await upload(user, [textFile('other.txt', `${NOTES} Different.`)], { idempotencyKey: key });
    expect(third.body).toEqual(first.body);

    expect(await fileRows(user.id)).toHaveLength(1);
    expect(await storedCount()).toBe(before);
    expect((await api(user).get('/list')).body.files).toHaveLength(1);

    // A new key is a new upload.
    const other = await upload(user, [textFile('once.txt')], { idempotencyKey: `upload-${crypto.randomUUID()}` });
    expect(other.status).toBe(200);
    expect(other.body.files[0].id).not.toBe(first.body.files[0].id);
    expect(await fileRows(user.id)).toHaveLength(2);
  });

  it('two parallel requests with one key create one file and get the same answer', async () => {
    const user = await createTestUser(db.pool);
    const key = `upload-${crypto.randomUUID()}`;
    const before = await storedCount();

    const responses = await Promise.all([
      upload(user, [textFile('parallel.txt')], { idempotencyKey: key }),
      upload(user, [textFile('parallel.txt')], { idempotencyKey: key }),
      upload(user, [textFile('parallel.txt')], { idempotencyKey: key }),
    ]);

    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.body).toEqual(responses[0].body);
    }
    expect(responses.filter((response) => response.headers['idempotency-replayed'] === 'true')).toHaveLength(2);

    const rows = await fileRows(user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(responses[0].body.files[0].id);
    expect(await storedCount()).toBe(before + 1);
    expect((await chunkRows(rows[0].id)).length).toBeGreaterThan(0);
  });

  it('keys belong to one user', async () => {
    const first = await createTestUser(db.pool);
    const second = await createTestUser(db.pool);
    const key = 'shared-key-value';

    const a = await upload(first, [textFile('a.txt')], { idempotencyKey: key });
    const b = await upload(second, [textFile('b.txt')], { idempotencyKey: key });

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(b.headers['idempotency-replayed']).toBeUndefined();
    expect(b.body.files[0].name).toBe('b.txt');
    expect(b.body.files[0].id).not.toBe(a.body.files[0].id);
    expect(await fileRows(first.id)).toHaveLength(1);
    expect(await fileRows(second.id)).toHaveLength(1);
  });

  it('a request that failed does not use the key up', async () => {
    const user = await createTestUser(db.pool);
    const key = `upload-${crypto.randomUUID()}`;

    const rejected = await upload(user, [textFile('a.txt')], { idempotencyKey: key, folderId: crypto.randomUUID() });
    expect(rejected.status).toBe(400);
    expect(await fileRows(user.id)).toEqual([]);

    const retried = await upload(user, [textFile('a.txt')], { idempotencyKey: key });
    expect(retried.status).toBe(200);
    expect(retried.headers['idempotency-replayed']).toBeUndefined();
    expect(await fileRows(user.id)).toHaveLength(1);

    const { rows } = await db.pool.query(
      'SELECT status, response_status FROM upload_idempotency_keys WHERE user_id = $1', [user.id],
    );
    expect(rows).toEqual([{ status: 'completed', response_status: 200 }]);
  });

  it('a repeat is told to retry while the first request is still running, and takes over a dead one', async () => {
    const user = await createTestUser(db.pool);
    const impatient = buildApp(requireAuth, { idempotencyWaitMs: 400 });
    const send = (key) => request(impatient).post('/api/files/upload').set(authHeader(user.token))
      .set('Idempotency-Key', key)
      .attach('files', Buffer.from(NOTES), { filename: 'slow.txt', contentType: 'text/plain' });

    // Another request holds the key and has not answered yet.
    await db.pool.query(
      `INSERT INTO upload_idempotency_keys (user_id, idempotency_key) VALUES ($1, 'still-running')`, [user.id],
    );
    const startedAt = Date.now();
    const busy = await send('still-running');
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(350); // it waited for the other request first
    expect(busy.status).toBe(503);
    expect(busy.headers['retry-after']).toBe('5');
    expect(busy.body.error).toMatchObject({ code: 'UPLOAD_IN_PROGRESS', retryable: true });
    expect(await fileRows(user.id)).toEqual([]);

    // The other request finishes while a repeat is waiting: the repeat gets its answer.
    const answer = { message: 'Successfully uploaded 1 file', files: [{ id: crypto.randomUUID(), name: 'slow.txt' }] };
    const waiting = send('still-running');
    const finish = new Promise((resolve) => setTimeout(resolve, 150)).then(() => db.pool.query(
      `UPDATE upload_idempotency_keys
       SET status = 'completed', response_status = 200, response_body = $2::jsonb, completed_at = now()
       WHERE user_id = $1 AND idempotency_key = 'still-running'`,
      [user.id, JSON.stringify(answer)],
    ));
    const [replayed] = await Promise.all([waiting, finish]);
    expect(replayed.status).toBe(200);
    expect(replayed.headers['idempotency-replayed']).toBe('true');
    expect(replayed.body).toEqual(answer);
    expect(await fileRows(user.id)).toEqual([]);

    // A claim whose request died long ago does not block the key for ever.
    await db.pool.query(
      `INSERT INTO upload_idempotency_keys (user_id, idempotency_key, created_at)
       VALUES ($1, 'abandoned', now() - interval '16 minutes')`,
      [user.id],
    );
    const takenOver = await send('abandoned');
    expect(takenOver.status).toBe(200);
    expect(takenOver.headers['idempotency-replayed']).toBeUndefined();
    expect(await fileRows(user.id)).toHaveLength(1);
    const { rows } = await db.pool.query(
      `SELECT status FROM upload_idempotency_keys WHERE user_id = $1 AND idempotency_key = 'abandoned'`, [user.id],
    );
    expect(rows).toEqual([{ status: 'completed' }]);
  });

  it('refuses a malformed key and works without one', async () => {
    const user = await createTestUser(db.pool);

    const bad = await upload(user, [textFile('a.txt')], { idempotencyKey: 'has spaces in it' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_IDEMPOTENCY_KEY');
    const tooLong = await upload(user, [textFile('a.txt')], { idempotencyKey: 'k'.repeat(201) });
    expect(tooLong.status).toBe(400);
    expect(await fileRows(user.id)).toEqual([]);

    // Without the header every request is its own upload.
    expect((await upload(user, [textFile('a.txt')])).status).toBe(200);
    expect((await upload(user, [textFile('a.txt')])).status).toBe(200);
    expect(await fileRows(user.id)).toHaveLength(2);
  });
});

/* ---------------------------------------------------------- storage outage */

describe('when the file store cannot be reached', () => {
  const unavailableBody = {
    error: { message: 'The service is temporarily unavailable. Please try again.', code: 'SERVICE_UNAVAILABLE', retryable: true },
  };

  function expectRetryable503(response) {
    expect(response.status).toBe(503);
    expect(response.body).toEqual(unavailableBody);
    expect(response.headers['retry-after']).toBe('5');
  }

  it('upload answers a retryable 503, keeps nothing, and the retry with the same key succeeds once', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = await createTestUser(db.pool);
    const key = `upload-${crypto.randomUUID()}`;

    // The store is a real S3 endpoint that answers 503 to everything for now.
    s3.reset();
    const storage = createS3Storage({
      bucket: s3.bucket,
      endpoint: s3.endpoint,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
      forcePathStyle: true,
      clientOptions: { maxAttempts: 1 },
    });
    configureStorage(storage);

    s3.failNext(1);
    const failed = await upload(user, [textFile('retry-me.txt')], { idempotencyKey: key });
    expectRetryable503(failed);
    expect(await fileRows(user.id)).toEqual([]);
    expect(s3.objects.size).toBe(0);
    expect((await api(user).get('/list')).body.files).toEqual([]);

    // The store is back: the same request, same key, now goes through.
    const retried = await upload(user, [textFile('retry-me.txt')], { idempotencyKey: key });
    expect(retried.status).toBe(200);
    expect(retried.body.files).toHaveLength(1);
    const again = await upload(user, [textFile('retry-me.txt')], { idempotencyKey: key });
    expect(again.body).toEqual(retried.body);
    expect(await fileRows(user.id)).toHaveLength(1);
    expect(s3.objects.size).toBe(1);
  });

  it('an outage part-way through a multi-file upload undoes the files already stored', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = await createTestUser(db.pool);
    const real = createLocalStorage({ dir: path.join(tmpDir, 'partial-outage') });
    let puts = 0;
    configureStorage({
      ...real,
      put: async (...args) => {
        puts += 1;
        if (puts === 2) throw new StorageUnavailableError();
        return real.put(...args);
      },
    });

    const response = await upload(user, [textFile('first.txt'), textFile('second.txt'), textFile('third.txt')]);
    expectRetryable503(response);
    expect(puts).toBe(2);
    expect(await fileRows(user.id)).toEqual([]);
    const { rows } = await db.pool.query('SELECT count(*)::int AS n FROM file_chunks c JOIN files f ON f.id = c.file_id WHERE f.user_id = $1', [user.id]);
    expect(rows[0].n).toBe(0);
    await expect(fs.readdir(path.join(real.root, user.id))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('download, re-process and delete answer 503 and leave the file in place', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = await createTestUser(db.pool);
    const real = createLocalStorage({ dir: path.join(tmpDir, 'read-outage') });
    configureStorage(real);
    const file = (await upload(user, [textFile('kept.txt')])).body.files[0];

    const down = () => { throw new StorageUnavailableError(); };
    configureStorage({ ...real, get: async () => down(), delete: async () => down(), exists: async () => down() });

    expectRetryable503(await api(user).get(`/${file.id}/download`));
    expectRetryable503(await api(user).post(`/${file.id}/reprocess`));
    expectRetryable503(await api(user).delete(`/${file.id}`));

    // Listing and reading the extracted text do not need the store.
    expect((await api(user).get('/list')).body.files).toHaveLength(1);
    expect((await api(user).get(`/${file.id}/process`)).status).toBe(200);

    // Nothing was lost; once the store is back everything works.
    configureStorage(real);
    const [row] = await fileRows(user.id);
    expect(row.processing_status).toBe('completed');
    expect((await download(user, file.id)).body.toString()).toBe(NOTES);
    expect((await api(user).delete(`/${file.id}`)).status).toBe(200);
    expect(await real.exists(row.path)).toBe(false);
  });

  it('a database outage is a retryable 503 as well, not an empty list or a 404', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = await createTestUser(db.pool);
    const storage = createLocalStorage({ dir: path.join(tmpDir, 'db-outage') });
    configureStorage(storage);
    const file = (await upload(user, [textFile('kept.txt')])).body.files[0];
    const [row] = await fileRows(user.id);

    // Sign-in is checked against the database too and has its own 503; here the
    // user is taken as signed in so the requests reach the files routes.
    const signedIn = buildApp((req, _res, next) => {
      req.userId = user.id;
      req.user = { id: user.id };
      next();
    });
    const call = (method, url) => request(signedIn)[method](`/api/files${url}`);

    // Point the server at a port nothing listens on, then back.
    const dead = await startFakeS3();
    const deadPort = dead.port;
    await dead.stop();
    await configureDatabase({ connectionString: `postgresql://postgres:postgres@127.0.0.1:${deadPort}/postgres` });
    try {
      for (const response of [
        await call('get', '/list'),
        await call('get', `/${file.id}`),
        await call('get', `/${file.id}/download`),
        await call('get', `/${file.id}/process`),
        await call('post', `/${file.id}/reprocess`),
        await call('patch', `/${file.id}/rename`).send({ name: 'x.txt' }),
        await call('delete', `/${file.id}`),
        await call('post', '/upload').set('Idempotency-Key', 'during-db-outage')
          .attach('files', Buffer.from(NOTES), { filename: 'with-key.txt', contentType: 'text/plain' }),
        await call('post', '/upload')
          .attach('files', Buffer.from(NOTES), { filename: 'without-key.txt', contentType: 'text/plain' }),
      ]) {
        expectRetryable503(response);
      }
      await expect(unifiedContentExtractor.extractFileContent(file.id, user.id))
        .rejects.toMatchObject({ status: 503, code: 'SERVICE_UNAVAILABLE' });
    } finally {
      await configureDatabase({ connectionString: db.url });
    }

    // Nothing was lost and nothing half-uploaded was left in the store.
    expect((await api(user).get('/list')).body.files.map((item) => item.id)).toEqual([file.id]);
    expect(await fs.readdir(path.join(storage.root, user.id))).toEqual([row.path.split('/')[1]]);
  });
});
