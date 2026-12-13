// Rows of the PostgreSQL tables as the server reads and writes them
// (server/db/migrations/0001_baseline.sql). Timestamps and dates are ISO
// strings, which is how they leave the API; `jsonb` columns are typed as
// loosely as the code that fills them.

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/**
 * Study level chosen at sign-up, or afterwards for accounts created with
 * Google or Apple. These are the values the web app writes; the column is
 * plain text, so rows from before this list existed may hold other strings.
 */
export type StudentType = 'elementary' | 'middle_school' | 'high_school' | 'college' | 'adult';
export const STUDENT_TYPES: readonly StudentType[] = ['elementary', 'middle_school', 'high_school', 'college', 'adult'];

export type SubscriptionTier = 'free' | 'premium' | 'ultra';
export type UserRole = 'user' | 'admin';
export type ChatRole = 'user' | 'assistant' | 'system';
export type FileProcessingStatus = 'processing' | 'completed' | 'failed';

/**
 * Sign-in table `"user"` (quoted camelCase columns). `id` is the canonical
 * user id: a UUID string, equal to `profiles.id`.
 */
export interface UserRow {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  role: UserRole | null;
  metadata: JsonObject | null;
  createdAt: string;
  updatedAt: string;
}

/** `profiles` — one row per user, keyed by the user's id. */
export interface ProfileRow {
  id: string;
  email: string | null;
  full_name: string | null;
  name: string | null;
  username: string | null;
  avatar_url: string | null;
  chat_background_url: string | null;
  /** Null until the user has chosen a study level. */
  student_type: StudentType | null;
  preferences: JsonObject;
  subscription_tier: SubscriptionTier;
  subscription_end_date: string | null;
  is_active: boolean;
  deleted_at: string | null;
  last_seen: string | null;
  last_active_at: string | null;
  push_token: string | null;
  daily_ai_requests: number;
  monthly_ai_requests: number;
  total_ai_requests: number;
  last_request_date: string | null;
  week_start_date: string | null;
  daily_feature_usage: JsonObject;
  weekly_feature_usage: JsonObject;
  lifetime_feature_usage: JsonObject;
  cumulative_generation_count: number;
  total_xp: number;
  current_level: number;
  level_name: string;
  study_streak: number;
  share_quiz_results: boolean;
  accept_shares_from_anyone: boolean;
  created_at: string;
  updated_at: string;
}

/** `study_sessions` — a tutor chat session; its messages are `chat_conversations` rows. */
export interface StudySessionRow {
  id: string;
  user_id: string;
  title: string | null;
  subject: string | null;
  created_at: string;
  updated_at: string;
}

/** `files` — an uploaded study file. Its extracted text lives in `file_chunks`. */
export interface FileRow {
  id: string;
  user_id: string;
  name: string;
  size: number | null;
  /** MIME type. */
  type: string | null;
  /** Storage key of the uploaded object; null when only the extracted text was kept. */
  path: string | null;
  folder_id: string | null;
  status: string | null;
  /** Added by 0006_files_storage.sql. */
  processing_status: FileProcessingStatus;
  processing_error: string | null;
  uploaded_at: string;
  created_at: string;
}

/** `chat_conversations` — one message of a tutor chat session. */
export interface ChatConversationRow {
  id: string;
  user_id: string;
  session_id: string | null;
  message_id: string | null;
  role: ChatRole;
  content: string | null;
  metadata: JsonObject | null;
  created_at: string;
}

/** `user_achievements` — one row per achievement a user has unlocked. */
export interface UserAchievementRow {
  id: string;
  user_id: string;
  achievement_type: string;
  achievement_key: string;
  achievement_name: string;
  achievement_description: string | null;
  icon: string | null;
  points_awarded: number | null;
  unlocked_at: string | null;
  metadata: JsonObject | null;
}
