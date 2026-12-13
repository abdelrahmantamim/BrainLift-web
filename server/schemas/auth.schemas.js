import { z } from 'zod';

// Fields that decide what an account may do or who it is. They are only ever
// written by the server (or directly in the database, for `role`), so a
// request that carries one is refused instead of silently trimmed — that
// makes a privilege-escalation attempt visible in tests and logs.
export const PRIVILEGED_FIELDS = [
  'role', 'roles', 'isAdmin', 'is_admin', 'admin',
  'emailVerified', 'email_verified',
  'metadata', 'id', 'uid', 'userId', 'user_id',
  'createdAt', 'updatedAt', 'created_at', 'updated_at',
  'banned', 'subscription_tier', 'subscriptionTier', 'tier',
];

const STUDENT_TYPES = ['elementary', 'middle_school', 'high_school', 'college', 'adult'];

/** Wrap an object schema: privileged keys are an error, other unknown keys are dropped. */
const withoutPrivilegedFields = (schema) => z
  .unknown()
  .superRefine((value, ctx) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    for (const field of PRIVILEGED_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(value, field)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: 'This field cannot be set' });
      }
    }
  })
  .pipe(schema);

const email = z.string().trim().toLowerCase().email('Invalid email address').max(320);
// Not trimmed or altered in any way: the password is hashed exactly as typed.
const password = z.string().min(8, 'Password must be at least 8 characters').max(128, 'Password must be at most 128 characters');
const studentType = z.enum(STUDENT_TYPES).optional().catch(undefined);

export const signUpSchema = withoutPrivilegedFields(z.object({
  email,
  password,
  name: z.string().trim().min(1, 'Name is required').max(100).optional(),
  username: z.string().trim().max(50).optional(),
  studentType,
  student_type: studentType,
}));

export const signInSchema = z.object({
  email,
  password: z.string().min(1, 'Password is required').max(1024),
});

export const adminLoginSchema = z.object({
  email,
  password: z.string().min(1, 'Password is required').max(1024),
});

export const forgotPasswordSchema = z.object({
  email,
  redirectTo: z.string().max(2048).optional(),
});

export const resetPasswordSchema = z.object({
  token: z.string().min(1, 'Reset token is required').max(512),
  newPassword: password,
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required').max(1024),
  newPassword: z.string().min(1, 'New password is required').max(1024),
});

export const updateUserSchema = withoutPrivilegedFields(z.object({
  name: z.string().trim().min(1, 'Name cannot be empty').max(100).optional(),
  image: z.string().trim().max(2048).nullable().optional(),
}));

export const exchangeCodeSchema = z.object({
  code: z.string().min(1, 'Code is required').max(200),
});
