import Cookies from 'js-cookie'

const DEFAULT_API_URL = 'http://localhost:3001/api'

// The one place the API base URL is decided. NEXT_PUBLIC_* values are inlined
// at build time, so a deployment must set it before `next build`.
export const API_URL = (process.env.NEXT_PUBLIC_API_URL || DEFAULT_API_URL).replace(/\/+$/, '')

const TOKEN_COOKIE = 'adminToken'
const USER_COOKIE = 'adminUser'
const COOKIE_DAYS = 7

export interface AdminUser {
  id: string
  email: string
  name?: string
  role?: string
}

function cookieOptions(): Cookies.CookieAttributes {
  return {
    expires: COOKIE_DAYS,
    sameSite: 'strict',
    // A production build is only ever served over HTTPS; the protocol check
    // also covers a development build opened through an HTTPS tunnel.
    secure: process.env.NODE_ENV === 'production' || window.location.protocol === 'https:',
  }
}

// js-cookie decodes the value; reading document.cookie by hand breaks on
// tokens that contain "=" or percent-encoded characters.
export function getAdminToken(): string | undefined {
  return Cookies.get(TOKEN_COOKIE)
}

export function getStoredAdminUser(): AdminUser | null {
  const raw = Cookies.get(USER_COOKIE)
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && typeof (parsed as AdminUser).email === 'string') {
      return parsed as AdminUser
    }
  } catch {
    // A corrupt cookie is the same as no cookie.
  }
  return null
}

export function storeAdminToken(token: string): void {
  Cookies.set(TOKEN_COOKIE, token, cookieOptions())
}

export function storeAdminUser(user: AdminUser): void {
  Cookies.set(USER_COOKIE, JSON.stringify(user), cookieOptions())
}

export function clearAdminSession(): void {
  Cookies.remove(TOKEN_COOKIE)
  Cookies.remove(USER_COOKIE)
}

export function bearer(token: string | undefined): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {}
}

let unauthorizedHandler: (() => void) | null = null

/** Registered by the auth provider; called when a `fetch` request is answered with 401. */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler
}

/**
 * `fetch` against the API with the admin token attached. axios calls get the
 * same treatment from the interceptor installed by the auth provider.
 */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  const token = getAdminToken()
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`)
  }
  const response = await fetch(`${API_URL}${path}`, { ...init, headers })
  if (response.status === 401) {
    unauthorizedHandler?.()
  }
  return response
}
