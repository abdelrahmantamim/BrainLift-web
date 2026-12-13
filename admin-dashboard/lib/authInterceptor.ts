import axios from 'axios'
import type { AxiosError, AxiosInstance, InternalAxiosRequestConfig } from 'axios'

/**
 * unauthorized – the server answered and says the session is not valid (401).
 * forbidden    – the server answered and says this account may not do it (403).
 * unavailable  – no answer, a timeout, 5xx or 429: says nothing about the session.
 */
export type FailureKind = 'unauthorized' | 'forbidden' | 'unavailable' | 'other'

export function classifyFailure(error: unknown): FailureKind {
  if (!axios.isAxiosError(error)) return 'other'
  const status = error.response?.status
  if (status === undefined) return 'unavailable'
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status >= 500 || status === 429) return 'unavailable'
  return 'other'
}

export const UNAVAILABLE_MESSAGE = "Can't reach the server right now. Please try again in a moment."

/** The server's own message when it sent one, otherwise a message that fits the kind of failure. */
export function failureMessage(error: unknown, fallback: string): string {
  if (axios.isAxiosError(error)) {
    const body: unknown = error.response?.data
    if (body && typeof body === 'object') {
      const envelope = (body as { error?: unknown }).error
      if (typeof envelope === 'string' && envelope) return envelope
      if (envelope && typeof envelope === 'object') {
        const message = (envelope as { message?: unknown }).message
        if (typeof message === 'string' && message) return message
      }
    }
    if (classifyFailure(error) === 'unavailable') return UNAVAILABLE_MESSAGE
  }
  return fallback
}

export interface AuthInterceptorOptions {
  getToken(): string | undefined
  /**
   * Exchange the current token for a fresh one. Must not go through the
   * instance the interceptor is installed on. Rejects when it cannot.
   */
  refresh(token: string): Promise<string>
  /** The session is gone for good: clear it and send the admin to sign in. */
  onExpired(): void
}

type RetriableConfig = InternalAxiosRequestConfig & { _authRetried?: boolean }

// Their 401s mean "wrong password" or are handled by the caller, never "refresh and retry".
const AUTH_ENDPOINT = /\/admin\/auth\/(login|refresh|logout)(\?|$)/

/**
 * On a 401, refresh the token once and replay the request once.
 * It cannot loop: a replayed request is never replayed again, the auth
 * endpoints are never replayed, and concurrent 401s share a single refresh.
 * A refresh that fails because the server is unreachable leaves the session alone.
 */
export function installAuthInterceptor(instance: AxiosInstance, options: AuthInterceptorOptions): () => void {
  let refreshing: Promise<string> | null = null

  const refreshOnce = (token: string): Promise<string> => {
    if (!refreshing) {
      refreshing = options.refresh(token).finally(() => {
        refreshing = null
      })
    }
    return refreshing
  }

  const id = instance.interceptors.response.use(undefined, async (error: AxiosError) => {
    const config = error.config as RetriableConfig | undefined
    if (error.response?.status !== 401 || !config || AUTH_ENDPOINT.test(config.url ?? '')) {
      return Promise.reject(error)
    }

    const token = options.getToken()
    if (config._authRetried || !token) {
      options.onExpired()
      return Promise.reject(error)
    }
    config._authRetried = true

    let fresh: string
    try {
      fresh = await refreshOnce(token)
    } catch (refreshError) {
      if (classifyFailure(refreshError) === 'unavailable') {
        return Promise.reject(refreshError)
      }
      options.onExpired()
      return Promise.reject(error)
    }

    config.headers.set('Authorization', `Bearer ${fresh}`)
    return instance.request(config)
  })

  return () => instance.interceptors.response.eject(id)
}
