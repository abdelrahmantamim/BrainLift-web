import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertValidKey,
  checkStorage,
  configureStorage,
  createLocalStorage,
  createStorage,
  getStorage,
  InvalidStorageKeyError,
  StorageConfigError,
  StorageNotFoundError,
  StorageUnavailableError,
} from '../storage/index.js';

const USER = '0b8f6c1e-4a57-4f0e-9d53-7f2c1f1f6a01';

let sandbox; // a directory that holds the storage root and a sibling "outside" area
let root;
let storage;

async function listAll(dir) {
  const found = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await listAll(full)));
    else found.push(path.relative(sandbox, full).split(path.sep).join('/'));
  }
  return found.sort();
}

beforeEach(async () => {
  sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'brainlift-storage-'));
  root = path.join(sandbox, 'store');
  storage = createLocalStorage({ dir: root });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  configureStorage(null);
  await fs.rm(sandbox, { recursive: true, force: true });
});

describe('local storage driver', () => {
  it('creates its directory on demand and round-trips bytes exactly', async () => {
    await expect(fs.stat(root)).rejects.toMatchObject({ code: 'ENOENT' });

    const key = `${USER}/1700000000000-notes.pdf`;
    const body = Buffer.from([0, 1, 2, 255, 254, 10, 13, 0]);
    expect(await storage.exists(key)).toBe(false);

    await storage.put(key, body, { contentType: 'application/pdf' });

    expect(await storage.exists(key)).toBe(true);
    expect(Buffer.compare(await storage.get(key), body)).toBe(0);
    // The key is the relative path, so a directory can be synced to a bucket and back.
    expect(Buffer.compare(await fs.readFile(path.join(root, USER, '1700000000000-notes.pdf')), body)).toBe(0);
    expect(storage.driver).toBe('local');
  });

  it('replaces an existing object', async () => {
    const key = `${USER}/1-a.txt`;
    await storage.put(key, Buffer.from('first'));
    await storage.put(key, Buffer.from('second, and longer'));
    expect((await storage.get(key)).toString()).toBe('second, and longer');
  });

  it('throws StorageNotFoundError for a key with no object', async () => {
    await expect(storage.get(`${USER}/missing.txt`)).rejects.toBeInstanceOf(StorageNotFoundError);
    await expect(storage.get(`${USER}/missing.txt`)).rejects.toMatchObject({ code: 'STORAGE_OBJECT_NOT_FOUND', status: 404 });
    // A key that names a directory is not an object either.
    await storage.put(`${USER}/1-a.txt`, Buffer.from('x'));
    await expect(storage.get(USER)).rejects.toBeInstanceOf(StorageNotFoundError);
    expect(await storage.exists(USER)).toBe(false);
  });

  it('deletes objects, ignores keys that are not there, and tidies empty user directories', async () => {
    const kept = `${USER}/1-keep.txt`;
    const gone = `${USER}/2-gone.txt`;
    const other = 'another-user/3-only.txt';
    await storage.put(kept, Buffer.from('keep'));
    await storage.put(gone, Buffer.from('gone'));
    await storage.put(other, Buffer.from('only'));

    expect(await storage.delete([gone, `${USER}/never-existed.txt`, 'nobody/nothing.txt', other])).toEqual({ skipped: [] });

    expect(await storage.exists(gone)).toBe(false);
    expect(await storage.exists(other)).toBe(false);
    expect(await storage.exists(kept)).toBe(true);
    await expect(fs.stat(path.join(root, 'another-user'))).rejects.toMatchObject({ code: 'ENOENT' });

    // Deleting again, and deleting nothing, are both fine.
    await storage.delete([gone]);
    await storage.delete([]);
  });

  it('deleting from a store that was never written to does nothing', async () => {
    await storage.delete([`${USER}/1-a.txt`]);
    await expect(fs.stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  describe('keys that try to leave the storage directory', () => {
    // Unsafe on every system.
    const hostile = [
      '../outside.txt',
      '../../outside.txt',
      `${USER}/../../outside.txt`,
      `${USER}/../outside.txt`,
      `${USER}/./a.txt`,
      './a.txt',
      '..',
      '.',
      '/etc/passwd',
      '/outside.txt',
      '//server/share/a.txt',
      'c:\\outside.txt',
      '..\\outside.txt',
      `${USER}\\..\\..\\outside.txt`,
      `${USER}/a\\b.txt`,
      `${USER}/a\u0000.txt`,
      `${USER}/\u0000`,
      'a\nb.txt',
      `${USER}//a.txt`,
      `${USER}/`,
      '',
      '.tmp/sneaky.part',
      `${USER}/${'x'.repeat(1100)}`,
    ];

    // Fine as an object name, but not a file name that survives every system
    // (drive letters, alternate data streams, device names, names Windows trims).
    const notPortable = [
      'C:/Windows/outside.txt',
      'C:outside.txt',
      `${USER}/a.txt:stream`,
      `${USER}/nul`,
      `${USER}/CON.txt`,
      `${USER}/trailing.`,
      `${USER}/trailing `,
      `${USER}./a.txt`,
      `${USER}/what?.txt`,
    ];

    const prepare = async () => {
      await fs.mkdir(root, { recursive: true });
      await fs.writeFile(path.join(sandbox, 'outside.txt'), 'untouched');
    };
    const expectUntouched = async () => {
      // Nothing was written anywhere, and the file next to the root is intact.
      expect(await listAll(sandbox)).toEqual(['outside.txt']);
      expect(await fs.readFile(path.join(sandbox, 'outside.txt'), 'utf8')).toBe('untouched');
    };

    it.each(hostile.map((key) => [JSON.stringify(key), key]))('refuses %s', async (_label, key) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await prepare();

      await expect(storage.put(key, Buffer.from('attack'))).rejects.toBeInstanceOf(InvalidStorageKeyError);
      await expect(storage.get(key)).rejects.toBeInstanceOf(InvalidStorageKeyError);
      await expect(storage.exists(key)).rejects.toBeInstanceOf(InvalidStorageKeyError);
      // Deleting it deletes nothing: no object can exist under such a key.
      expect(await storage.delete([key])).toEqual({ skipped: [key] });

      await expectUntouched();
    });

    it.each(notPortable.map((key) => [JSON.stringify(key), key]))('never stores under %s', async (_label, key) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await prepare();

      await expect(storage.put(key, Buffer.from('attack'))).rejects.toBeInstanceOf(InvalidStorageKeyError);
      expect(() => assertValidKey(key)).toThrow(InvalidStorageKeyError);

      if (process.platform === 'win32') {
        // Here such a name could alias another file or a device: not even read.
        await expect(storage.get(key)).rejects.toBeInstanceOf(InvalidStorageKeyError);
        await expect(storage.exists(key)).rejects.toBeInstanceOf(InvalidStorageKeyError);
        expect(await storage.delete([key])).toEqual({ skipped: [key] });
      } else {
        await expect(storage.get(key)).rejects.toBeInstanceOf(StorageNotFoundError);
        expect(await storage.exists(key)).toBe(false);
        expect(await storage.delete([key])).toEqual({ skipped: [] });
      }

      await expectUntouched();
    });

    it('refuses non-string keys', () => {
      for (const key of [null, undefined, 42, {}, ['a'], Buffer.from('a')]) {
        expect(() => assertValidKey(key)).toThrow(InvalidStorageKeyError);
      }
    });

    it('a delete batch with unusable keys still deletes the rest and touches nothing else', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await fs.mkdir(root, { recursive: true });
      await fs.writeFile(path.join(sandbox, 'outside.txt'), 'untouched');
      const key = `${USER}/1-a.txt`;
      const kept = `${USER}/2-kept.txt`;
      await storage.put(key, Buffer.from('to delete'));
      await storage.put(kept, Buffer.from('kept'));

      const result = await storage.delete(['../outside.txt', key, '/etc/passwd', `${USER}/../../outside.txt`]);

      expect(result.skipped).toEqual(['../outside.txt', '/etc/passwd', `${USER}/../../outside.txt`]);
      expect(await storage.exists(key)).toBe(false);
      expect(await storage.exists(kept)).toBe(true);
      expect(await fs.readFile(path.join(sandbox, 'outside.txt'), 'utf8')).toBe('untouched');
    });

    it('accepts the keys the upload route produces', () => {
      for (const key of [
        `${USER}/1700000000000-notes.pdf`,
        `${USER}/1700000000000-.pdf`,
        `${USER}/1700000000000-My_Notes-v2.final.docx`,
        `${USER}/1700000000000-file`,
        'legacy-user-id/1700000000000-photo_1752444914_image.jpg',
      ]) {
        expect(assertValidKey(key)).toBe(key);
      }
    });
  });

  describe('atomic writes', () => {
    it('leaves no temporary files behind', async () => {
      for (let i = 0; i < 5; i += 1) {
        await storage.put(`${USER}/${i}-a.txt`, Buffer.from(`content ${i}`));
      }
      const files = await listAll(root);
      expect(files).toHaveLength(5);
      expect(files.every((name) => /\/\d-a\.txt$/.test(name))).toBe(true);
      expect(await fs.readdir(path.join(root, '.tmp'))).toEqual([]);
    });

    it('a reader sees the old object or the new one, never a mixture', async () => {
      const key = `${USER}/1-big.bin`;
      const size = 1024 * 1024;
      const versions = [Buffer.alloc(size, 0x61), Buffer.alloc(size, 0x62), Buffer.alloc(size, 0x63)];
      await storage.put(key, versions[0]);

      let writing = true;
      const observed = [];
      const reader = (async () => {
        while (writing) {
          const seen = await storage.get(key);
          observed.push(seen);
          // A short pause between reads: Windows cannot replace a file at the
          // instant another handle has it open, and a reader that never lets go
          // would starve the writer rather than test it.
          await new Promise((resolve) => setTimeout(resolve, 4));
        }
      })();

      try {
        for (let round = 0; round < 6; round += 1) {
          await storage.put(key, versions[(round + 1) % versions.length]);
        }
      } finally {
        writing = false;
        await reader;
      }

      expect(observed.length).toBeGreaterThan(0);
      for (const seen of observed) {
        expect(seen.length).toBe(size);
        const first = seen[0];
        expect([0x61, 0x62, 0x63]).toContain(first);
        // Every byte equals the first: the read is of one whole version.
        expect(seen.equals(Buffer.alloc(size, first))).toBe(true);
      }
    });

    it('a write that fails leaves the previous object untouched and cleans up', async () => {
      const key = `${USER}/1-a.txt`;
      await storage.put(key, Buffer.from('original'));

      // The move into place is the last step; make exactly that step fail.
      const rename = vi.spyOn(fs, 'rename').mockRejectedValue(Object.assign(new Error('disk says no'), { code: 'EIO' }));
      await expect(storage.put(key, Buffer.from('replacement'))).rejects.toBeInstanceOf(StorageUnavailableError);
      rename.mockRestore();

      expect((await storage.get(key)).toString()).toBe('original');
      expect(await fs.readdir(path.join(root, '.tmp'))).toEqual([]);
      expect(await listAll(root)).toEqual([`store/${key}`]);
    });

    it('a write that fails for a new key leaves nothing under that key', async () => {
      const key = `${USER}/1-new.txt`;
      const rename = vi.spyOn(fs, 'rename').mockRejectedValue(Object.assign(new Error('disk says no'), { code: 'EIO' }));
      await expect(storage.put(key, Buffer.from('never lands'))).rejects.toBeInstanceOf(StorageUnavailableError);
      rename.mockRestore();

      expect(await storage.exists(key)).toBe(false);
      await expect(storage.get(key)).rejects.toBeInstanceOf(StorageNotFoundError);
    });

    it('concurrent writes of different keys do not interfere', async () => {
      const keys = Array.from({ length: 25 }, (_, i) => `${USER}/${i}-parallel.txt`);
      await Promise.all(keys.map((key, i) => storage.put(key, Buffer.from(`body ${i}`))));
      const bodies = await Promise.all(keys.map((key) => storage.get(key)));
      bodies.forEach((body, i) => expect(body.toString()).toBe(`body ${i}`));
    });
  });

  describe('a storage directory that cannot be used', () => {
    it('reports a retryable outage, not a crash or a missing file', async () => {
      // The configured directory is actually a file: nothing can be stored in it.
      const blocked = path.join(sandbox, 'not-a-directory');
      await fs.writeFile(blocked, 'x');
      const broken = createLocalStorage({ dir: blocked });
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const error = await broken.put(`${USER}/1-a.txt`, Buffer.from('x')).catch((e) => e);
      expect(error).toBeInstanceOf(StorageUnavailableError);
      expect(error).toMatchObject({ status: 503, code: 'SERVICE_UNAVAILABLE', retryable: true });
      await expect(broken.check()).rejects.toBeInstanceOf(StorageUnavailableError);
    });
  });
});

describe('storage configuration', () => {
  it('defaults to the local driver in ./uploads-data', () => {
    const created = createStorage({});
    expect(created.driver).toBe('local');
    expect(created.root).toBe(path.resolve('./uploads-data'));
  });

  it('uses STORAGE_LOCAL_DIR', () => {
    const created = createStorage({ STORAGE_DRIVER: 'local', STORAGE_LOCAL_DIR: root });
    expect(created.root).toBe(root);
  });

  it.each([
    [{}, ['S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']],
    [{ S3_BUCKET: 'b' }, ['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']],
    [{ S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'k' }, ['S3_SECRET_ACCESS_KEY']],
    [{ S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's' }, ['S3_BUCKET']],
    [{ S3_BUCKET: '  ', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's' }, ['S3_BUCKET']],
  ])('refuses STORAGE_DRIVER=s3 with %o and names what is missing', (extra, missing) => {
    let error;
    try {
      createStorage({ STORAGE_DRIVER: 's3', ...extra });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(StorageConfigError);
    for (const name of missing) expect(error.message).toContain(name);
    for (const name of ['S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'].filter((n) => !missing.includes(n))) {
      expect(error.message).not.toContain(name);
    }
  });

  it('refuses an unknown driver and an endpoint that is not a URL', () => {
    expect(() => createStorage({ STORAGE_DRIVER: 'ftp' })).toThrow(/STORAGE_DRIVER must be "local" or "s3"/);
    expect(() => createStorage({
      STORAGE_DRIVER: 's3', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's', S3_ENDPOINT: 'minio:9000',
    })).toThrow(/S3_ENDPOINT must be a full URL/);
  });

  it('builds the s3 driver when everything is set', () => {
    const created = createStorage({
      STORAGE_DRIVER: 'S3', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's',
    });
    expect(created.driver).toBe('s3');
    expect(created.bucket).toBe('b');
  });

  it('getStorage() fails loudly on a misconfigured s3 driver', () => {
    vi.stubEnv('STORAGE_DRIVER', 's3');
    vi.stubEnv('S3_BUCKET', '');
    vi.stubEnv('S3_ACCESS_KEY_ID', 'k');
    vi.stubEnv('S3_SECRET_ACCESS_KEY', 's');
    configureStorage(null);
    expect(() => getStorage()).toThrow(/S3_BUCKET/);
  });

  it('warns once when production runs on local disk', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('STORAGE_DRIVER', 'local');
    vi.stubEnv('STORAGE_LOCAL_DIR', root);

    configureStorage(null);
    getStorage();
    getStorage();
    configureStorage(null);
    getStorage();

    const warnings = warn.mock.calls.filter(([message]) => String(message).includes('STORAGE_DRIVER=local in production'));
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0][0])).toMatch(/lost on every redeploy/);
  });

  it('does not warn about local disk outside production', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('STORAGE_DRIVER', 'local');
    vi.stubEnv('STORAGE_LOCAL_DIR', root);
    configureStorage(null);
    getStorage();
    expect(warn.mock.calls.filter(([message]) => String(message).includes('STORAGE_DRIVER=local'))).toHaveLength(0);
  });

  it('checkStorage() reports a usable local directory, a broken one, and a bad configuration without throwing', async () => {
    configureStorage(createLocalStorage({ dir: root }));
    expect(await checkStorage()).toEqual({ ok: true, driver: 'local' });

    const blocked = path.join(sandbox, 'a-file');
    await fs.writeFile(blocked, 'x');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    configureStorage(createLocalStorage({ dir: path.join(blocked, 'under-a-file') }));
    const broken = await checkStorage();
    expect(broken.ok).toBe(false);
    expect(broken.driver).toBe('local');
    expect(typeof broken.error).toBe('string');

    vi.stubEnv('STORAGE_DRIVER', 's3');
    vi.stubEnv('S3_BUCKET', '');
    vi.stubEnv('S3_ACCESS_KEY_ID', '');
    vi.stubEnv('S3_SECRET_ACCESS_KEY', '');
    configureStorage(null);
    const misconfigured = await checkStorage();
    expect(misconfigured.ok).toBe(false);
    expect(misconfigured.error).toMatch(/S3_BUCKET/);
  });
});
