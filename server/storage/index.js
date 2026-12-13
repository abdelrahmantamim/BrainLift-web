/**
 * Where uploaded files are kept.
 *
 * One small interface with two drivers, chosen with STORAGE_DRIVER:
 *
 *   local  files on this machine's disk under STORAGE_LOCAL_DIR (default)
 *   s3     any S3-compatible object store (AWS S3, Cloudflare R2, MinIO,
 *          Backblaze B2, Railway buckets, …)
 *
 *   const storage = getStorage();
 *   await storage.put(key, buffer, { contentType });
 *   const buffer = await storage.get(key);      // throws StorageNotFoundError
 *   const present = await storage.exists(key);
 *   await storage.delete([key, …]);              // missing (and unusable) keys are not an error
 *
 * Keys look like `${userId}/${timestamp}-${name}` and are the same in both
 * drivers: the local driver stores a key at exactly that relative path, so a
 * directory and a bucket can be copied into each other with any sync tool.
 *
 * A store that cannot be reached throws StorageUnavailableError, which routes
 * answer as a retryable 503 (see sendStorageUnavailable) rather than a 500.
 */
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const UNAVAILABLE_MESSAGE = 'The service is temporarily unavailable. Please try again.';
const MAX_KEY_BYTES = 1024; // S3's limit; applied to both drivers so keys stay portable
const S3_DELETE_BATCH = 1000; // most keys a single multi-object delete may carry
const TMP_DIR = '.tmp';

/** The store could not be reached or refused the operation. Retryable; maps to HTTP 503. */
export class StorageUnavailableError extends Error {
  constructor(message = UNAVAILABLE_MESSAGE, options) {
    super(message, options);
    this.name = 'StorageUnavailableError';
    this.code = 'SERVICE_UNAVAILABLE';
    this.status = 503;
    this.retryable = true;
  }
}

/** There is no object under this key. */
export class StorageNotFoundError extends Error {
  constructor(key, options) {
    super(`No stored object for key "${key}"`, options);
    this.name = 'StorageNotFoundError';
    this.code = 'STORAGE_OBJECT_NOT_FOUND';
    this.status = 404;
    this.key = key;
  }
}

/** The key is not one this module will store (path traversal, absolute path, control characters, …). */
export class InvalidStorageKeyError extends Error {
  constructor(reason) {
    super(`Invalid storage key: ${reason}`);
    this.name = 'InvalidStorageKeyError';
    this.code = 'INVALID_STORAGE_KEY';
    this.status = 400;
  }
}

/** STORAGE_DRIVER or one of its variables is wrong. Thrown when the storage is first created (server start). */
export class StorageConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StorageConfigError';
    this.code = 'STORAGE_MISCONFIGURED';
  }
}

export function isStorageUnavailable(error) {
  return error instanceof StorageUnavailableError;
}

/**
 * Answer a request that failed because the store is unreachable: 503 with the
 * same body the API uses when the database is unreachable, so clients retry.
 */
export function sendStorageUnavailable(res) {
  res.set('Retry-After', '5');
  return res.status(503).json({
    error: { message: UNAVAILABLE_MESSAGE, code: 'SERVICE_UNAVAILABLE', retryable: true },
  });
}

// Names Windows resolves to devices whatever the extension ("nul.txt" is still NUL).
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Check a key and return it unchanged.
 *
 * Every key must be a plain relative path: no traversal, no absolute paths, no
 * backslashes, no control characters. With `portable` (always the case when
 * storing) it must also be a name that means the same thing on Linux, macOS,
 * Windows and in a bucket, so anything this module writes can be copied
 * between a directory and a bucket on any system.
 */
export function assertValidKey(key, { portable = true } = {}) {
  if (typeof key !== 'string') throw new InvalidStorageKeyError('must be a string');
  if (key.length === 0) throw new InvalidStorageKeyError('must not be empty');
  if (Buffer.byteLength(key, 'utf8') > MAX_KEY_BYTES) throw new InvalidStorageKeyError('too long');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(key)) throw new InvalidStorageKeyError('contains a control character');
  if (key.includes('\\')) throw new InvalidStorageKeyError('contains a backslash');
  if (key.startsWith('/')) throw new InvalidStorageKeyError('must be relative');
  if (portable && /[<>:"|?*]/.test(key)) {
    throw new InvalidStorageKeyError('contains a character that is not allowed in file names');
  }

  const segments = key.split('/');
  for (const segment of segments) {
    if (segment === '') throw new InvalidStorageKeyError('contains an empty path segment');
    if (segment === '.' || segment === '..') throw new InvalidStorageKeyError('contains a relative path segment');
    if (!portable) continue;
    // Windows silently drops trailing dots and spaces, which would make two keys name one file.
    if (/[. ]$/.test(segment)) throw new InvalidStorageKeyError('a path segment ends with a dot or a space');
    if (WINDOWS_RESERVED.test(segment)) throw new InvalidStorageKeyError('contains a reserved device name');
  }
  if (segments[0] === TMP_DIR) throw new InvalidStorageKeyError(`"${TMP_DIR}" is reserved`);
  return key;
}

/**
 * The keys of a delete request that can name a stored object. A key that fails
 * validation cannot (nothing is ever stored under one), so there is nothing to
 * delete for it: it is left out rather than failing the whole batch, which
 * matters when clearing out rows written by older versions.
 */
function deletableKeys(keys, options) {
  const valid = [];
  const skipped = [];
  for (const key of Array.isArray(keys) ? keys : [keys]) {
    try {
      valid.push(assertValidKey(key, options));
    } catch (error) {
      if (!(error instanceof InvalidStorageKeyError)) throw error;
      skipped.push(key);
    }
  }
  if (skipped.length > 0) {
    console.warn(`[storage] delete: ignored ${skipped.length} key(s) that cannot name a stored object`);
  }
  return { valid, skipped };
}

function isTruthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? '').trim());
}

/* ------------------------------------------------------------------ local */

// Windows refuses to replace or remove a file another handle has open (a
// concurrent reader, antivirus, a search indexer); the condition clears in milliseconds.
const BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

async function retryWhileBusy(operation) {
  const attempts = process.platform === 'win32' ? 12 : 1;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= attempts || !BUSY_CODES.has(error.code)) throw error;
      // Jittered so a writer does not fall into step with a reader that polls.
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, 10 * attempt) * (0.5 + Math.random())));
    }
  }
}

export function createLocalStorage({ dir } = {}) {
  const root = path.resolve(dir || './uploads-data');
  // Reading or deleting an existing file by a non-portable name is harmless
  // except on Windows, where such names alias other files or devices.
  const existing = { portable: process.platform === 'win32' };

  function pathFor(key, options) {
    assertValidKey(key, options);
    const target = path.resolve(root, ...key.split('/'));
    // Belt and braces: assertValidKey already refuses every way out of the root.
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new InvalidStorageKeyError('resolves outside the storage directory');
    }
    if (target === root) throw new InvalidStorageKeyError('must name a file');
    return target;
  }

  function unavailable(action, error) {
    console.error(`[storage:local] ${action} failed:`, error.code || '', error.message);
    return new StorageUnavailableError(undefined, { cause: error });
  }

  return {
    driver: 'local',
    root,

    async put(key, body) {
      const target = pathFor(key);
      const data = Buffer.isBuffer(body) ? body : Buffer.from(body);
      const tmpDir = path.join(root, TMP_DIR);
      const tmpFile = path.join(tmpDir, `${crypto.randomUUID()}.part`);
      try {
        await fs.mkdir(tmpDir, { recursive: true });
        await fs.mkdir(path.dirname(target), { recursive: true });
        // Write the whole object somewhere else first and move it into place:
        // a reader sees the old file or the new one, never part of one, and a
        // crash mid-write leaves nothing under the key.
        const handle = await fs.open(tmpFile, 'wx');
        try {
          await handle.writeFile(data);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await retryWhileBusy(() => fs.rename(tmpFile, target));
      } catch (error) {
        await fs.rm(tmpFile, { force: true }).catch(() => {});
        throw unavailable(`put ${key}`, error);
      }
      return { key, size: data.length };
    },

    async get(key) {
      const target = pathFor(key, existing);
      try {
        return await fs.readFile(target);
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EISDIR') {
          throw new StorageNotFoundError(key, { cause: error });
        }
        throw unavailable(`get ${key}`, error);
      }
    },

    async exists(key) {
      const target = pathFor(key, existing);
      try {
        const stats = await fs.stat(target);
        return stats.isFile();
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
        throw unavailable(`exists ${key}`, error);
      }
    },

    async delete(keys) {
      const { valid, skipped } = deletableKeys(keys, existing);
      for (const key of valid) {
        const target = pathFor(key, existing);
        try {
          await retryWhileBusy(() => fs.rm(target, { force: true }));
        } catch (error) {
          // A key that names a directory has no object behind it: nothing to delete.
          if (error.code === 'ERR_FS_EISDIR' || error.code === 'EISDIR') continue;
          throw unavailable(`delete ${key}`, error);
        }
        // Tidy the per-user directory when its last file goes; it not being empty is the normal case.
        const parent = path.dirname(target);
        if (parent !== root) await fs.rmdir(parent).catch(() => {});
      }
      return { skipped };
    },

    async check() {
      try {
        await fs.mkdir(root, { recursive: true });
        await fs.access(root, fs.constants.R_OK | fs.constants.W_OK);
      } catch (error) {
        throw unavailable('check', error);
      }
    },
  };
}

/* --------------------------------------------------------------------- s3 */

function s3Status(error) {
  return error?.$metadata?.httpStatusCode;
}

function isS3NotFound(error) {
  return (
    s3Status(error) === 404 ||
    error?.name === 'NoSuchKey' ||
    error?.name === 'NotFound' ||
    error?.Code === 'NoSuchKey'
  );
}

export function createS3Storage({
  bucket,
  region = 'auto',
  endpoint,
  accessKeyId,
  secretAccessKey,
  forcePathStyle,
  clientOptions = {},
} = {}) {
  let clientPromise = null;
  // An object that is already in the bucket may be read or deleted under any
  // safe key, portable or not (a bucket filled by an older version).
  const existing = { portable: false };

  // The SDK is only loaded when this driver is used, so a local-disk install never pays for it.
  async function sdk() {
    if (!clientPromise) {
      clientPromise = import('@aws-sdk/client-s3').then((module) => {
        const client = new module.S3Client({
          region,
          endpoint: endpoint || undefined,
          forcePathStyle: Boolean(forcePathStyle),
          credentials: { accessKeyId, secretAccessKey },
          // Newer SDKs add CRC checksums to every request by default, which several
          // S3-compatible stores reject. Send them only where the API requires one.
          requestChecksumCalculation: 'WHEN_REQUIRED',
          responseChecksumValidation: 'WHEN_REQUIRED',
          maxAttempts: 3,
          ...clientOptions,
        });
        return { client, module };
      });
      clientPromise.catch(() => { clientPromise = null; });
    }
    return clientPromise;
  }

  function unavailable(action, error) {
    console.error(
      `[storage:s3] ${action} failed:`,
      error?.name || '',
      s3Status(error) || error?.code || '',
      error?.message,
    );
    return new StorageUnavailableError(undefined, { cause: error });
  }

  async function deleteOneByOne(keys) {
    const { client, module } = await sdk();
    for (const key of keys) {
      try {
        await client.send(new module.DeleteObjectCommand({ Bucket: bucket, Key: key }));
      } catch (error) {
        if (!isS3NotFound(error)) throw unavailable(`delete ${key}`, error);
      }
    }
  }

  return {
    driver: 's3',
    bucket,

    async put(key, body, { contentType } = {}) {
      assertValidKey(key);
      const data = Buffer.isBuffer(body) ? body : Buffer.from(body);
      const { client, module } = await sdk();
      try {
        await client.send(new module.PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: data,
          ContentLength: data.length,
          ContentType: contentType || 'application/octet-stream',
        }));
      } catch (error) {
        throw unavailable(`put ${key}`, error);
      }
      return { key, size: data.length };
    },

    async get(key) {
      assertValidKey(key, existing);
      const { client, module } = await sdk();
      try {
        const response = await client.send(new module.GetObjectCommand({ Bucket: bucket, Key: key }));
        return Buffer.from(await response.Body.transformToByteArray());
      } catch (error) {
        if (isS3NotFound(error)) throw new StorageNotFoundError(key, { cause: error });
        throw unavailable(`get ${key}`, error);
      }
    },

    async exists(key) {
      assertValidKey(key, existing);
      const { client, module } = await sdk();
      try {
        await client.send(new module.HeadObjectCommand({ Bucket: bucket, Key: key }));
        return true;
      } catch (error) {
        if (isS3NotFound(error)) return false;
        throw unavailable(`exists ${key}`, error);
      }
    },

    async delete(keys) {
      const { valid: list, skipped } = deletableKeys(keys, existing);
      if (list.length === 0) return { skipped };
      if (list.length === 1) {
        await deleteOneByOne(list);
        return { skipped };
      }

      const { client, module } = await sdk();
      for (let start = 0; start < list.length; start += S3_DELETE_BATCH) {
        const batch = list.slice(start, start + S3_DELETE_BATCH);
        let response;
        try {
          response = await client.send(new module.DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
          }));
        } catch (error) {
          const status = s3Status(error);
          // A store that does not implement multi-object delete (or rejects how
          // the SDK signs it) answers 4xx/501; single deletes still work there.
          if (status && status !== 429 && (status < 500 || status === 501)) {
            await deleteOneByOne(batch);
            continue;
          }
          throw unavailable(`delete ${batch.length} objects`, error);
        }
        const failed = (response.Errors || []).filter((entry) => entry.Code !== 'NoSuchKey');
        if (failed.length > 0) {
          throw unavailable(
            `delete ${batch.length} objects`,
            new Error(`${failed.length} not deleted, first: ${failed[0].Key} (${failed[0].Code}: ${failed[0].Message})`),
          );
        }
      }
      return { skipped };
    },

    async check() {
      const { client, module } = await sdk();
      try {
        await client.send(new module.HeadBucketCommand({ Bucket: bucket }));
      } catch (error) {
        throw unavailable('check', error);
      }
    },
  };
}

/* ----------------------------------------------------------- configuration */

/**
 * Build the storage the environment describes. Throws StorageConfigError,
 * naming the variable, when the configuration cannot work.
 */
export function createStorage(env = process.env) {
  const driver = String(env.STORAGE_DRIVER || 'local').trim().toLowerCase();

  if (driver === 'local') {
    return createLocalStorage({ dir: env.STORAGE_LOCAL_DIR || './uploads-data' });
  }

  if (driver === 's3') {
    const missing = ['S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'].filter((name) => !String(env[name] || '').trim());
    if (missing.length > 0) {
      throw new StorageConfigError(
        `STORAGE_DRIVER=s3 needs ${missing.join(', ')} to be set. ` +
          'Set the missing variable(s), or use STORAGE_DRIVER=local to keep files on disk.',
      );
    }
    const endpoint = String(env.S3_ENDPOINT || '').trim();
    if (endpoint && !/^https?:\/\//i.test(endpoint)) {
      throw new StorageConfigError(`S3_ENDPOINT must be a full URL starting with http:// or https:// (got "${endpoint}")`);
    }
    // Self-hosted and third-party stores are addressed as endpoint/bucket/key unless told
    // otherwise; AWS itself (no endpoint) wants the bucket in the host name.
    const explicit = String(env.S3_FORCE_PATH_STYLE ?? '').trim();
    const forcePathStyle = explicit ? isTruthy(explicit) : Boolean(endpoint);
    return createS3Storage({
      bucket: env.S3_BUCKET.trim(),
      region: String(env.S3_REGION || '').trim() || 'auto',
      endpoint: endpoint || undefined,
      accessKeyId: env.S3_ACCESS_KEY_ID.trim(),
      secretAccessKey: env.S3_SECRET_ACCESS_KEY.trim(),
      forcePathStyle,
    });
  }

  throw new StorageConfigError(`STORAGE_DRIVER must be "local" or "s3" (got "${env.STORAGE_DRIVER}")`);
}

let current = null;
let warnedEphemeral = false;

/** The process-wide storage, created from the environment on first use. */
export function getStorage() {
  if (!current) {
    current = createStorage(process.env);
    if (current.driver === 'local' && process.env.NODE_ENV === 'production' && !warnedEphemeral) {
      warnedEphemeral = true;
      console.warn(
        `[storage] STORAGE_DRIVER=local in production: uploaded files are kept on this machine's disk (${current.root}). ` +
          'On hosts with ephemeral disks (containers without a mounted volume) they are lost on every redeploy. ' +
          'Mount a persistent volume at STORAGE_LOCAL_DIR or set STORAGE_DRIVER=s3.',
      );
    }
  }
  return current;
}

/** Replace the process-wide storage (tests, scripts). Pass nothing to go back to the environment. */
export function configureStorage(storage = null) {
  current = storage;
  return current;
}

/** Liveness probe for health endpoints. Never throws. */
export async function checkStorage() {
  let storage;
  try {
    storage = getStorage();
  } catch (error) {
    return { ok: false, driver: String(process.env.STORAGE_DRIVER || 'local'), error: error.message };
  }
  try {
    await storage.check();
    return { ok: true, driver: storage.driver };
  } catch (error) {
    return { ok: false, driver: storage.driver, error: error.cause?.message || error.message };
  }
}
