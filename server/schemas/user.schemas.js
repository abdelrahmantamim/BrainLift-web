import { z } from 'zod';

const MAX_PREFERENCES_BYTES = 20_000;

/**
 * `PUT /api/user/profile`. Only these fields are read; anything else in the
 * body (role, subscription, email, ids, …) is dropped here and never reaches
 * a query.
 */
export const updateProfileSchema = z.object({
  name: z.string({ invalid_type_error: 'Name must be text' }).trim().min(1, 'Name cannot be empty').max(100, 'Name is too long').optional(),
  studentType: z.string().trim().min(1).max(50).nullable().optional(),
  student_type: z.string().trim().min(1).max(50).nullable().optional(),
  preferences: z.record(z.unknown(), { invalid_type_error: 'preferences must be an object' })
    .refine((value) => JSON.stringify(value).length <= MAX_PREFERENCES_BYTES, 'preferences is too large')
    .optional(),
});

/** `POST /api/user/blocklist` */
export const blockUserSchema = z.object({
  userEmail: z.string({ required_error: 'An email address is required', invalid_type_error: 'An email address is required' })
    .trim().toLowerCase().min(1, 'An email address is required').max(320, 'Enter a valid email address').email('Enter a valid email address'),
  reason: z.preprocess(
    (value) => (value === null || (typeof value === 'string' && value.trim() === '') ? undefined : value),
    z.string({ invalid_type_error: 'reason must be text' }).trim().max(500, 'Reason is too long (maximum 500 characters)').optional(),
  ),
});
