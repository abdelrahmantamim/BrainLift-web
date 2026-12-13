/**
 * The transport seam over HTTP.
 *
 * Sync deliberately does NOT go through the shared `@/services/api` client:
 * that client attaches whatever token is in localStorage when the request
 * leaves and, after a 401, retries with the newest token — which, once a
 * second student has signed in on this browser, would send the first
 * student's unsent work under the second student's session. Here every
 * request carries a token that was read together with a check that the
 * signed-in user is the owner of the database being synced, sends no
 * cookies, and is never retried under another identity. It uses the same
 * base URL and bearer scheme, adds nothing to the shared client's
 * interceptors and raises no toasts; failures surface through the sync
 * status instead.
 */
import axios, { type AxiosInstance, type AxiosRequestConfig } from 'axios';
import { API_BASE_URL, TOKEN_KEY } from '@/config/constants';
import { serverMessage } from '@/lib/apiErrors';
import { currentUserId } from '@/lib/userStorage';
import {
  TransportError,
  type Change,
  type HistoryQuery,
  type PullResponse,
  type PushRequest,
  type PushResponse,
  type SyncTransport,
  type UploadPayload,
  type WireHistoryEntry,
} from './types';

/** A dead connection or a captive portal must look like "offline" quickly. */
export const SYNC_TIMEOUT_MS = 10_000;
/** Uploads are large; only a connection that stops moving for this long is given up on. */
const UPLOAD_TIMEOUT_MS = 5 * 60_000;

export interface HttpTransportOptions {
  baseURL?: string;
  /** Who is signed in on this browser right now, and with which token. */
  identity?: () => { userId: string | null; token: string | null };
  client?: AxiosInstance;
}

function storedIdentity(): { userId: string | null; token: string | null } {
  let token: string | null = null;
  try {
    token = localStorage.getItem(TOKEN_KEY);
  } catch {
    token = null;
  }
  // Read after the token: sign-in stores the token first and the user second,
  // so a matching user read afterwards means the token is that user's.
  return { token, userId: currentUserId() };
}

interface ErrorBody {
  error?: { code?: unknown; details?: unknown };
}

/** The server's per-file reason, when the answer was about one file of a multipart request. */
function fileReason(data: unknown): string | null {
  const details = (data as ErrorBody | undefined)?.error?.details;
  if (!Array.isArray(details) || details.length === 0) return null;
  const first = details[0] as { error?: unknown; message?: unknown } | null;
  if (typeof first?.error === 'string' && first.error) return first.error;
  if (typeof first?.message === 'string' && first.message) return first.message;
  return null;
}

function toTransportError(error: unknown, upload: boolean): TransportError {
  if (error instanceof TransportError) return error;
  if (axios.isAxiosError(error) && error.response) {
    const { status, data } = error.response;
    const code = (data as ErrorBody | undefined)?.error?.code;
    const message = (upload ? fileReason(data) : null) ?? serverMessage(data) ?? `Request failed (${status})`;
    if (status === 401) return new TransportError('auth', message, status);
    if (upload) {
      // The same upload is still running on the server (a retry that overtook its first attempt).
      if (status === 503 && code === 'UPLOAD_IN_PROGRESS') return new TransportError('busy', message, status);
      // The connection broke mid-body; the file itself is fine.
      if (code === 'UPLOAD_INCOMPLETE') return new TransportError('network', message, status);
      // A used-up allowance (plan or storage) will not be different in a minute; a rate limit will.
      if (status === 429 && typeof code === 'string' && code !== 'RATE_LIMITED') return new TransportError('refused', message, status);
    }
    if (status >= 500) return new TransportError('network', message, status);
    if (status === 429) return new TransportError('busy', message, status);
    if (status === 408) return new TransportError('network', message, status);
    // 402 (plan does not include the web app) and 403 mean this session may
    // not sync at all; nothing is wrong with the individual changes.
    if (!upload && (status === 402 || status === 403)) return new TransportError('auth', message, status);
    return new TransportError('refused', message, status);
  }
  return new TransportError('network', error instanceof Error ? error.message : 'Network error');
}

export function createHttpTransport(options: HttpTransportOptions = {}): SyncTransport {
  const client =
    options.client ??
    axios.create({
      baseURL: options.baseURL ?? API_BASE_URL,
      timeout: SYNC_TIMEOUT_MS,
      // Bearer only: the cookie jar is shared by every account on this browser.
      withCredentials: false,
    });
  const identity = options.identity ?? storedIdentity;

  async function send<T>(owner: string, config: AxiosRequestConfig, upload = false): Promise<T> {
    const { userId, token } = identity();
    if (!token || userId !== owner) {
      throw new TransportError('auth', 'Not signed in as the owner of this data');
    }
    try {
      const response = await client.request<T>({
        ...config,
        headers: { ...(config.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` },
      });
      return response.data;
    } catch (error) {
      throw toTransportError(error, upload);
    }
  }

  return {
    push: (owner, request: PushRequest) => send<PushResponse>(owner, { method: 'post', url: '/sync/push', data: request }),

    pull: (owner, cursor, limit) => send<PullResponse>(owner, { method: 'get', url: '/sync/pull', params: { cursor, limit } }),

    history: (owner, query: HistoryQuery) =>
      send<{ entries: WireHistoryEntry[] }>(owner, { method: 'get', url: '/sync/history', params: query }),

    restore: (owner, historyId) =>
      send<{ records: Change[] }>(owner, { method: 'post', url: `/sync/history/${encodeURIComponent(historyId)}/restore`, data: {} }),

    uploadFile: async (owner, upload: UploadPayload, signal) => {
      const form = new FormData();
      form.append('files', upload.blob, upload.name);
      if (upload.folderId) form.append('folderId', upload.folderId);
      await send<unknown>(
        owner,
        {
          method: 'post',
          url: '/files/upload',
          data: form,
          timeout: UPLOAD_TIMEOUT_MS,
          signal,
          headers: { 'Idempotency-Key': upload.id },
        },
        true,
      );
    },
  };
}
