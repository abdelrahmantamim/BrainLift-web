// HTTP contract of sign-in between the server and its clients.

import type { StudentType, UserRole } from './database.types';

export type OAuthProvider = 'google' | 'apple';

/** GET /api/auth/providers — which sign-in buttons to show. */
export interface AuthProvidersResponse {
  google: boolean;
  apple: boolean;
  /** True when the buttons lead to the local development stand-in instead of the real providers. */
  standIn: boolean;
}

/**
 * The signed-in user as the API returns it. `id` is the canonical user id
 * (a UUID string) under which all of the user's data is stored.
 */
export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  emailVerified: boolean;
  image?: string | null;
  username?: string;
  /** Absent or empty until the user has chosen a study level (new Google/Apple accounts). */
  studentType?: StudentType | '' | null;
  avatarUrl?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface SessionInfo {
  id: string;
  userId: string;
  expiresAt: string;
}

/** POST /api/auth/sign-in/email and /sign-up/email. */
export interface SignInResponse {
  user: SessionUser;
  /** Session token; sent back as `Authorization: Bearer <token>`. */
  token: string;
  session?: SessionInfo;
}

/** GET /api/auth/get-session — null when there is no valid session. */
export type GetSessionResponse = { user: SessionUser; session: SessionInfo } | null;

/**
 * password_reset_required – a verified Google/Apple identity was linked to an
 * account whose password had never been verified by email; that password was
 * removed and every existing session revoked.
 */
export type OAuthNotice = 'password_reset_required';

/** POST /api/oauth/web/exchange */
export interface OAuthExchangeRequest {
  /** One-time code from the `#code=` fragment of /auth/callback. Single use, expires after 60 seconds. */
  code: string;
}

export interface OAuthExchangeResponse {
  token: string;
  user: SessionUser;
  isNewUser: boolean;
  notice?: OAuthNotice;
}

/** An admin is a normal user whose role is `admin`. */
export interface AdminUser {
  id: string;
  email: string;
  name?: string;
  role: 'admin';
}

/** POST /api/admin/auth/login and /refresh. `token` is a server session token. */
export interface AdminAuthResponse {
  success: true;
  token: string;
  user: AdminUser;
}

/** GET /api/admin/auth/check */
export interface AdminCheckResponse {
  success: true;
  user: AdminUser;
}

/** Error body used by every endpoint. */
export interface ApiErrorBody {
  error: {
    message: string;
    code?: string;
    retryable?: boolean;
  };
}
