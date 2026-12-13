import axios, { AxiosError, type AxiosInstance, type AxiosRequestConfig } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE_URL, TOKEN_KEY, USER_KEY } from '@/config/constants';
import { SYNC_TIMEOUT_MS, createHttpTransport } from '../httpTransport';
import { TransportError } from '../types';

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

function fakeClient(answer: (config: AxiosRequestConfig) => unknown = () => ({ data: { ok: true } })) {
  const requests: AxiosRequestConfig[] = [];
  const client = {
    request: vi.fn(async (config: AxiosRequestConfig) => {
      requests.push(config);
      return answer(config);
    }),
  } as unknown as AxiosInstance;
  return { client, requests };
}

function httpError(status: number, data: unknown = {}): AxiosError {
  return new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_RESPONSE', undefined, {}, {
    status,
    data,
    statusText: '',
    headers: {},
    config: {} as never,
  });
}

const signedInAs = (userId: string | null, token: string | null = 'token-of-' + userId) => () => ({ userId, token });

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('http transport', () => {
  it('sends push, pull, history and restore to the sync endpoints with the owner’s bearer token', async () => {
    const { client, requests } = fakeClient();
    const transport = createHttpTransport({ client, identity: signedInAs(OWNER) });

    await transport.push(OWNER, { deviceId: 'd', deviceLabel: 'Chrome on Windows', ops: [] });
    await transport.pull(OWNER, 42, 500);
    await transport.history(OWNER, { section: 'quizzes' });
    await transport.restore(OWNER, 'h/1');

    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ['post', '/sync/push'],
      ['get', '/sync/pull'],
      ['get', '/sync/history'],
      ['post', '/sync/history/h%2F1/restore'],
    ]);
    expect(requests[0].data).toEqual({ deviceId: 'd', deviceLabel: 'Chrome on Windows', ops: [] });
    expect(requests[1].params).toEqual({ cursor: 42, limit: 500 });
    expect(requests[2].params).toEqual({ section: 'quizzes' });
    for (const request of requests) expect(request.headers).toMatchObject({ Authorization: `Bearer token-of-${OWNER}` });
  });

  it.each([
    ['someone else is signed in', signedInAs(OTHER)],
    ['nobody is signed in', signedInAs(null, null)],
    ['there is no token', signedInAs(OWNER, null)],
  ])('makes no request at all when %s', async (_name, identity) => {
    const { client, requests } = fakeClient();
    const transport = createHttpTransport({ client, identity });
    const blob = new Blob(['x']);

    for (const call of [
      () => transport.push(OWNER, { deviceId: 'd', deviceLabel: 'l', ops: [] }),
      () => transport.pull(OWNER, 0, 100),
      () => transport.history(OWNER, { section: 'flashcards' }),
      () => transport.restore(OWNER, 'h1'),
      () => transport.uploadFile(OWNER, { id: 'u1', name: 'a.pdf', type: 'application/pdf', folderId: null, blob }),
    ]) {
      await expect(call()).rejects.toMatchObject({ kind: 'auth' });
    }
    expect(requests).toEqual([]);
  });

  it('reads who is signed in from the same place the app stores it, at the moment of each request', async () => {
    const { client, requests } = fakeClient();
    const transport = createHttpTransport({ client });

    await expect(transport.pull(OWNER, 0, 100)).rejects.toMatchObject({ kind: 'auth' });
    localStorage.setItem(TOKEN_KEY, 'owner-token');
    localStorage.setItem(USER_KEY, JSON.stringify({ id: OWNER }));
    await transport.pull(OWNER, 0, 100);
    expect(requests).toHaveLength(1);
    expect(requests[0].headers).toMatchObject({ Authorization: 'Bearer owner-token' });

    // Another student signs in: the first student's data stays put.
    localStorage.setItem(TOKEN_KEY, 'other-token');
    localStorage.setItem(USER_KEY, JSON.stringify({ id: OTHER }));
    await expect(transport.push(OWNER, { deviceId: 'd', deviceLabel: 'l', ops: [] })).rejects.toMatchObject({ kind: 'auth' });
    expect(requests).toHaveLength(1);
  });

  it('uses its own client: app base URL, 10 s timeout, no cookies', () => {
    const create = vi.spyOn(axios, 'create');
    createHttpTransport();
    expect(SYNC_TIMEOUT_MS).toBe(10_000);
    expect(create).toHaveBeenCalledWith({ baseURL: API_BASE_URL, timeout: 10_000, withCredentials: false });
  });

  it('uploads as multipart field "files" with the queue id as the idempotency key', async () => {
    const { client, requests } = fakeClient();
    const transport = createHttpTransport({ client, identity: signedInAs(OWNER) });
    const abort = new AbortController();
    const blob = new Blob(['pdf bytes'], { type: 'application/pdf' });

    await transport.uploadFile(OWNER, { id: 'queue-id-1', name: 'notes.pdf', type: 'application/pdf', folderId: 'folder-9', blob }, abort.signal);
    await transport.uploadFile(OWNER, { id: 'queue-id-2', name: 'root.pdf', type: 'application/pdf', folderId: null, blob });

    const [first, second] = requests;
    expect(first).toMatchObject({ method: 'post', url: '/files/upload', signal: abort.signal });
    expect(first.headers).toMatchObject({ 'Idempotency-Key': 'queue-id-1', Authorization: `Bearer token-of-${OWNER}` });
    expect(first.timeout).toBeGreaterThan(SYNC_TIMEOUT_MS);
    const form = first.data as FormData;
    const file = form.get('files') as File;
    expect(file.name).toBe('notes.pdf');
    expect(file.size).toBe(9);
    expect(form.get('folderId')).toBe('folder-9');
    expect((second.data as FormData).has('folderId')).toBe(false);
    expect(second.headers).toMatchObject({ 'Idempotency-Key': 'queue-id-2' });
  });

  describe('failures', () => {
    const failWith = (error: unknown) =>
      createHttpTransport({
        client: fakeClient(() => {
          throw error;
        }).client,
        identity: signedInAs(OWNER),
      });
    const upload = { id: 'u', name: 'a.pdf', type: 'application/pdf', folderId: null, blob: new Blob(['x']) };

    it.each([
      [401, 'auth'],
      [402, 'auth'],
      [403, 'auth'],
      [408, 'network'],
      [429, 'busy'],
      [400, 'refused'],
      [413, 'refused'],
      [500, 'network'],
      [503, 'network'],
    ])('sync request answered %i → %s', async (status, kind) => {
      const transport = failWith(httpError(status, { error: { message: 'Server says no' } }));
      const error = await transport.push(OWNER, { deviceId: 'd', deviceLabel: 'l', ops: [] }).catch((caught) => caught);
      expect(error).toBeInstanceOf(TransportError);
      expect(error).toMatchObject({ kind, status, message: 'Server says no' });
    });

    it('no response at all (offline, timeout, DNS) is a network failure', async () => {
      const timeout = new AxiosError('timeout of 10000ms exceeded', 'ECONNABORTED');
      await expect(failWith(timeout).pull(OWNER, 0, 100)).rejects.toMatchObject({ kind: 'network' });
      await expect(failWith(new TypeError('Failed to fetch')).pull(OWNER, 0, 100)).rejects.toMatchObject({ kind: 'network' });
    });

    it('an upload the server refuses carries the server’s reason', async () => {
      const tooBig = failWith(httpError(413, { error: { message: 'This file is larger than 10 MB', code: 'FILE_TOO_LARGE' } }));
      await expect(tooBig.uploadFile(OWNER, upload)).rejects.toMatchObject({ kind: 'refused', message: 'This file is larger than 10 MB' });
      // 403 on an upload is about this file (plan, type), not about the session.
      await expect(failWith(httpError(403, { error: { message: 'Uploads are not part of your plan' } })).uploadFile(OWNER, upload)).rejects.toMatchObject({ kind: 'refused' });
    });

    it('an upload over an allowance fails for good; a rate limit is retried', async () => {
      const plan = failWith(httpError(429, { error: { message: 'You have used all your uploads', code: 'LIFETIME_LIMIT_REACHED' } }));
      await expect(plan.uploadFile(OWNER, upload)).rejects.toMatchObject({ kind: 'refused', message: 'You have used all your uploads' });
      const storage = failWith(httpError(429, { error: { message: 'File storage limit reached. You have 10/10 files.', code: 'FILE_STORAGE_LIMIT_REACHED' } }));
      await expect(storage.uploadFile(OWNER, upload)).rejects.toMatchObject({ kind: 'refused', message: 'File storage limit reached. You have 10/10 files.' });

      await expect(failWith(httpError(429, { error: { message: 'Upload limit exceeded. Maximum 10 uploads per minute.', retryAfter: 12 } })).uploadFile(OWNER, upload)).rejects.toMatchObject({ kind: 'busy' });
      await expect(failWith(httpError(429, { error: { message: 'Slow down', code: 'RATE_LIMITED' } })).uploadFile(OWNER, upload)).rejects.toMatchObject({ kind: 'busy' });
      await expect(failWith(httpError(401)).uploadFile(OWNER, upload)).rejects.toMatchObject({ kind: 'auth' });
      await expect(failWith(httpError(502)).uploadFile(OWNER, upload)).rejects.toMatchObject({ kind: 'network' });
    });

    it('uses the reason the server gives for the file itself', async () => {
      const unreadable = failWith(httpError(422, { error: { message: 'Failed to upload any files', details: [{ name: 'a.pdf', error: 'This PDF is password protected' }] } }));
      await expect(unreadable.uploadFile(OWNER, upload)).rejects.toMatchObject({ kind: 'refused', message: 'This PDF is password protected' });
      const unsupported = failWith(httpError(400, { error: { message: 'Some files have unsupported formats', details: [{ name: 'a.exe', message: 'Executable files are not supported' }] } }));
      await expect(unsupported.uploadFile(OWNER, upload)).rejects.toMatchObject({ kind: 'refused', message: 'Executable files are not supported' });
    });

    it('an upload that is still running, or was cut off mid-way, is sent again rather than failed', async () => {
      const running = failWith(httpError(503, { error: { message: 'This upload is still being processed.', code: 'UPLOAD_IN_PROGRESS' } }));
      await expect(running.uploadFile(OWNER, upload)).rejects.toMatchObject({ kind: 'busy' });
      const cut = failWith(httpError(400, { error: { message: 'The upload was interrupted before it finished. Please try again.', code: 'UPLOAD_INCOMPLETE' } }));
      await expect(cut.uploadFile(OWNER, upload)).rejects.toMatchObject({ kind: 'network' });
    });
  });
});
