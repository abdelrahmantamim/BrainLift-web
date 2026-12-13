import type { AxiosRequestConfig } from 'axios';

/**
 * Every request the Settings page makes reports its outcome inside the
 * section that made it, so none of them may also raise the global error
 * toast from the response interceptor in services/api.ts.
 */
export const QUIET: AxiosRequestConfig = { silent: true };

interface ErrorLike {
  response?: {
    status?: number;
    data?: { error?: string | { message?: string } | null; message?: string } | null;
  };
}

/** HTTP status of a failed request, or undefined when no response arrived. */
export function statusOf(error: unknown): number | undefined {
  return (error as ErrorLike | null)?.response?.status;
}

/**
 * The server's own explanation when it sent one (`{ error: "…" }`,
 * `{ error: { message } }` or `{ message }`), otherwise `fallback`. A request
 * that got no response at all is described as a connection problem.
 */
export function messageOf(error: unknown, fallback: string): string {
  const response = (error as ErrorLike | null)?.response;
  if (!response) return 'Could not reach the server. Check your connection and try again.';
  const data = response.data;
  if (data && typeof data === 'object') {
    if (typeof data.error === 'string' && data.error.trim()) return data.error;
    if (data.error && typeof data.error === 'object' && typeof data.error.message === 'string' && data.error.message.trim()) {
      return data.error.message;
    }
    if (typeof data.message === 'string' && data.message.trim()) return data.message;
  }
  return fallback;
}
