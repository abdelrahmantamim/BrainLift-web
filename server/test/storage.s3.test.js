import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { startFakeS3 } from './helpers/fakeS3.js';
import {
  checkStorage,
  configureStorage,
  createS3Storage,
  createStorage,
  InvalidStorageKeyError,
  StorageNotFoundError,
  StorageUnavailableError,
} from '../storage/index.js';

const USER = '0b8f6c1e-4a57-4f0e-9d53-7f2c1f1f6a01';

let s3;

beforeAll(async () => {
  s3 = await startFakeS3();
});

afterAll(async () => {
  await s3.stop();
});

afterEach(() => {
  s3.reset();
  configureStorage(null);
  vi.restoreAllMocks();
});

function pathStyleStorage(overrides = {}) {
  return createS3Storage({
    bucket: s3.bucket,
    region: 'auto',
    endpoint: s3.endpoint,
    accessKeyId: s3.accessKeyId,
    secretAccessKey: s3.secretAccessKey,
    forcePathStyle: true,
    ...overrides,
  });
}

function virtualHostStorage(overrides = {}) {
  return createS3Storage({
    bucket: s3.bucket,
    region: 'eu-central-1',
    endpoint: s3.virtualHostEndpoint,
    accessKeyId: s3.accessKeyId,
    secretAccessKey: s3.secretAccessKey,
    forcePathStyle: false,
    // No DNS for <bucket>.s3.test: the fake's agent sends every host to its loopback port.
    clientOptions: { requestHandler: { httpAgent: s3.agent } },
    ...overrides,
  });
}

const styles = [
  ['path-style', pathStyleStorage, 'path', () => `127.0.0.1:${s3.port}`],
  ['virtual-host', virtualHostStorage, 'virtual', () => `${s3.bucket}.s3.test:${s3.port}`],
];

describe.each(styles)('s3 storage driver with %s addressing', (_name, makeStorage, style, expectedHost) => {
  it('puts, reads back, checks and deletes an object with correctly signed requests', async () => {
    const storage = makeStorage();
    const key = `${USER}/1700000000000-notes.pdf`;
    const body = Buffer.from([0, 1, 2, 255, 254, 10, 13, 0, 37, 80, 68, 70]);

    expect(storage.driver).toBe('s3');
    expect(await storage.exists(key)).toBe(false);

    await storage.put(key, body, { contentType: 'application/pdf' });
    expect(await storage.exists(key)).toBe(true);
    expect(Buffer.compare(await storage.get(key), body)).toBe(0);

    await storage.delete([key]);
    expect(await storage.exists(key)).toBe(false);
    await expect(storage.get(key)).rejects.toBeInstanceOf(StorageNotFoundError);

    // Every request was accepted (the fake verifies the SigV4 signature) and
    // named the bucket the way this addressing style requires.
    expect(s3.requests.map((r) => r.operation)).toEqual([
      'HeadObject', 'PutObject', 'HeadObject', 'GetObject', 'DeleteObject', 'HeadObject', 'GetObject',
    ]);
    for (const request of s3.requests) {
      expect(request.signatureProblem).toBeUndefined();
      expect(request.style).toBe(style);
      expect(request.host).toBe(expectedHost());
      expect(request.bucket).toBe(s3.bucket);
      expect(request.key).toBe(key);
    }

    const put = s3.requests.find((r) => r.operation === 'PutObject');
    expect(put.method).toBe('PUT');
    expect(put.url.split('?')[0]).toBe(style === 'path' ? `/${s3.bucket}/${key}` : `/${key}`);
    expect(put.headers['content-type']).toBe('application/pdf');
    expect(put.headers['content-length']).toBe(String(body.length));
    expect(Buffer.compare(put.body, body)).toBe(0);
    expect(s3.requests.find((r) => r.operation === 'DeleteObject').status).toBe(204);
  });

  it('stores an empty object and one whose key needs URL encoding', async () => {
    const storage = makeStorage();
    const empty = `${USER}/1-empty.txt`;
    const awkward = `${USER}/2-a b+c&d=e é.txt`;

    await storage.put(empty, Buffer.alloc(0));
    await storage.put(awkward, Buffer.from('awkward'));

    expect((await storage.get(empty)).length).toBe(0);
    expect((await storage.get(awkward)).toString()).toBe('awkward');
    expect([...s3.objects.keys()].sort()).toEqual([empty, awkward].sort());
    expect(s3.objects.get(empty).contentType).toBe('application/octet-stream');
  });

  it('deletes several objects in one multi-delete request and ignores missing keys', async () => {
    const storage = makeStorage();
    const keys = [`${USER}/1-a.txt`, `${USER}/2-b&c.txt`, `${USER}/3-c.txt`];
    for (const key of keys) await storage.put(key, Buffer.from(key));
    await storage.put(`${USER}/4-kept.txt`, Buffer.from('kept'));
    s3.requests.length = 0;

    await storage.delete([...keys, `${USER}/never-existed.txt`]);

    expect([...s3.objects.keys()]).toEqual([`${USER}/4-kept.txt`]);
    expect(s3.requests).toHaveLength(1);
    const [request] = s3.requests;
    expect(request.operation).toBe('DeleteObjects');
    expect(request.method).toBe('POST');
    expect(request.url).toMatch(style === 'path' ? new RegExp(`^/${s3.bucket}/?\\?delete`) : /^\/\?delete/);
    expect(request.style).toBe(style);
    expect(request.keys).toEqual([...keys, `${USER}/never-existed.txt`]);
    expect(request.status).toBe(200);
    // The API requires an integrity header on this call.
    expect(request.headers['content-md5'] || request.headers['x-amz-checksum-crc32']).toBeTruthy();
  });

  it('splits a large delete into batches of at most 1000 keys', async () => {
    const storage = makeStorage();
    const keys = Array.from({ length: 2300 }, (_, i) => `${USER}/${i}-bulk.txt`);
    for (const key of keys.slice(0, 5)) await storage.put(key, Buffer.from('x'));
    s3.requests.length = 0;

    await storage.delete(keys);

    expect(s3.requests.map((r) => r.operation)).toEqual(['DeleteObjects', 'DeleteObjects', 'DeleteObjects']);
    expect(s3.requests.map((r) => r.keys.length)).toEqual([1000, 1000, 300]);
    expect(s3.requests.flatMap((r) => r.keys)).toEqual(keys);
    expect(s3.objects.size).toBe(0);
  });

  it('falls back to single deletes on a store without multi-object delete', async () => {
    const storage = makeStorage();
    const keys = [`${USER}/1-a.txt`, `${USER}/2-b.txt`];
    for (const key of keys) await storage.put(key, Buffer.from('x'));
    s3.disableMultiDelete();
    s3.requests.length = 0;
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await storage.delete(keys);

    expect(s3.objects.size).toBe(0);
    expect(s3.requests.map((r) => r.operation)).toEqual(['DeleteObjects', 'DeleteObject', 'DeleteObject']);
  });

  it('deleting nothing sends nothing', async () => {
    await makeStorage().delete([]);
    expect(s3.requests).toHaveLength(0);
  });

  it('check() asks for the bucket', async () => {
    await makeStorage().check();
    expect(s3.requests.map((r) => r.operation)).toEqual(['HeadBucket']);
    expect(s3.requests[0].style).toBe(style);
  });
});

describe('s3 storage driver failures', () => {
  it('never sends a request for an unsafe key', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const storage = pathStyleStorage();
    for (const key of ['../escape.txt', `${USER}/../../escape.txt`, '/absolute.txt', 'a\\b.txt', 'a\u0000b', '', `${USER}//a.txt`]) {
      await expect(storage.put(key, Buffer.from('x'))).rejects.toBeInstanceOf(InvalidStorageKeyError);
      await expect(storage.get(key)).rejects.toBeInstanceOf(InvalidStorageKeyError);
      await expect(storage.exists(key)).rejects.toBeInstanceOf(InvalidStorageKeyError);
      expect(await storage.delete([key])).toEqual({ skipped: [key] });
    }
    expect(s3.requests).toHaveLength(0);

    // In a batch, the unsafe key is left out and the rest is deleted.
    await storage.put(`${USER}/ok.txt`, Buffer.from('x'));
    s3.requests.length = 0;
    expect(await storage.delete([`${USER}/ok.txt`, '../escape.txt'])).toEqual({ skipped: ['../escape.txt'] });
    expect(s3.requests.map((r) => [r.operation, r.key])).toEqual([['DeleteObject', `${USER}/ok.txt`]]);
    expect(s3.objects.size).toBe(0);
  });

  it('stores only portable names but can read and delete any safe key already in the bucket', async () => {
    const storage = pathStyleStorage();
    // Put there by something else (an older version, a migration from another store).
    const legacy = `${USER}/1600000000000-notes.`;
    s3.objects.set(legacy, { body: Buffer.from('legacy'), contentType: 'text/plain' });

    await expect(storage.put(legacy, Buffer.from('x'))).rejects.toBeInstanceOf(InvalidStorageKeyError);
    expect(await storage.exists(legacy)).toBe(true);
    expect((await storage.get(legacy)).toString()).toBe('legacy');
    expect(await storage.delete([legacy])).toEqual({ skipped: [] });
    expect(s3.objects.size).toBe(0);
  });

  it('reports a store that keeps answering 503 as a retryable outage', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const storage = pathStyleStorage({ clientOptions: { maxAttempts: 2 } });
    const key = `${USER}/1-a.txt`;

    s3.failNext(2);
    const putError = await storage.put(key, Buffer.from('x')).catch((e) => e);
    expect(putError).toBeInstanceOf(StorageUnavailableError);
    expect(putError).toMatchObject({ status: 503, code: 'SERVICE_UNAVAILABLE', retryable: true });
    expect(s3.objects.size).toBe(0);

    s3.failNext(2);
    await expect(storage.get(key)).rejects.toBeInstanceOf(StorageUnavailableError);
    s3.failNext(2);
    await expect(storage.exists(key)).rejects.toBeInstanceOf(StorageUnavailableError);
    s3.failNext(2);
    await expect(storage.delete([key])).rejects.toBeInstanceOf(StorageUnavailableError);
    s3.failNext(2);
    await expect(storage.delete([key, `${USER}/2-b.txt`])).rejects.toBeInstanceOf(StorageUnavailableError);
    s3.failNext(2);
    await expect(storage.check()).rejects.toBeInstanceOf(StorageUnavailableError);
  });

  it('retries a single transient failure without surfacing it', async () => {
    const storage = pathStyleStorage();
    s3.failNext(1);
    await storage.put(`${USER}/1-a.txt`, Buffer.from('made it'));
    expect((await storage.get(`${USER}/1-a.txt`)).toString()).toBe('made it');
  });

  it('reports an unreachable endpoint as an outage', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const dead = await startFakeS3();
    const endpoint = dead.endpoint;
    await dead.stop(); // nothing listens on that port any more

    const storage = pathStyleStorage({ endpoint, clientOptions: { maxAttempts: 1 } });
    await expect(storage.put(`${USER}/1-a.txt`, Buffer.from('x'))).rejects.toBeInstanceOf(StorageUnavailableError);
    await expect(storage.get(`${USER}/1-a.txt`)).rejects.toBeInstanceOf(StorageUnavailableError);
  });

  it('reports wrong credentials and a missing bucket as an outage, not as a missing file', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const wrongSecret = pathStyleStorage({ secretAccessKey: 'not-the-secret' });
    await expect(wrongSecret.put(`${USER}/1-a.txt`, Buffer.from('x'))).rejects.toBeInstanceOf(StorageUnavailableError);
    await expect(wrongSecret.get(`${USER}/1-a.txt`)).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(s3.requests.every((r) => r.operation === 'rejected' && r.status === 403)).toBe(true);
    expect(s3.objects.size).toBe(0);

    const wrongBucket = pathStyleStorage({ bucket: 'some-other-bucket' });
    await expect(wrongBucket.check()).rejects.toBeInstanceOf(StorageUnavailableError);
  });
});

describe('s3 storage from environment variables', () => {
  const base = () => ({
    STORAGE_DRIVER: 's3',
    S3_BUCKET: s3.bucket,
    S3_ACCESS_KEY_ID: s3.accessKeyId,
    S3_SECRET_ACCESS_KEY: s3.secretAccessKey,
  });

  it('uses path-style addressing for a custom endpoint by default', async () => {
    const storage = createStorage({ ...base(), S3_ENDPOINT: s3.endpoint });
    await storage.put(`${USER}/1-a.txt`, Buffer.from('env'));
    expect(s3.requests[0].style).toBe('path');
    expect(s3.requests[0].signatureProblem).toBeUndefined();
    // S3_REGION defaults to "auto", which is what the request is signed for.
    expect(s3.requests[0].headers.authorization).toMatch(/\/auto\/s3\/aws4_request/);
  });

  it('honours S3_REGION and S3_FORCE_PATH_STYLE=true', async () => {
    const storage = createStorage({ ...base(), S3_ENDPOINT: s3.endpoint, S3_REGION: 'us-east-1', S3_FORCE_PATH_STYLE: 'true' });
    await storage.put(`${USER}/1-a.txt`, Buffer.from('env'));
    expect(s3.requests[0].style).toBe('path');
    expect(s3.requests[0].headers.authorization).toMatch(/\/us-east-1\/s3\/aws4_request/);
  });

  it('checkStorage() reports the s3 driver healthy, then unhealthy when the store is down', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    configureStorage(pathStyleStorage({ clientOptions: { maxAttempts: 1 } }));
    expect(await checkStorage()).toEqual({ ok: true, driver: 's3' });

    s3.failNext(1);
    const down = await checkStorage();
    expect(down.ok).toBe(false);
    expect(down.driver).toBe('s3');
  });
});
