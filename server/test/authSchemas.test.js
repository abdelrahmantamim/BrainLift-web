// What a request may and may not say about an account.
import { describe, expect, it } from 'vitest';
import {
  PRIVILEGED_FIELDS, changePasswordSchema, exchangeCodeSchema, forgotPasswordSchema,
  resetPasswordSchema, signInSchema, signUpSchema, updateUserSchema,
} from '../schemas/auth.schemas.js';
import { sanitizeInput } from '../middleware/xssProtection.middleware.js';
import { validatePassword } from '../utils/passwordPolicy.js';

const validSignUp = { email: 'student@example.com', password: 'correct horse 42', name: 'Student' };

describe('sign-up body', () => {
  it('accepts the fields the apps send and normalises the address', () => {
    const parsed = signUpSchema.parse({ ...validSignUp, email: '  Student@Example.COM ', studentType: 'college' });
    expect(parsed).toEqual({ email: 'student@example.com', password: 'correct horse 42', name: 'Student', studentType: 'college' });
  });

  it.each(PRIVILEGED_FIELDS)('refuses a body that tries to set "%s"', (field) => {
    for (const value of ['admin', true, 1, null, { nested: true }]) {
      const result = signUpSchema.safeParse({ ...validSignUp, [field]: value });
      expect(result.success).toBe(false);
      expect(result.error.issues.map((issue) => issue.path.join('.'))).toContain(field);
    }
  });

  it('covers the fields that decide privileges', () => {
    expect(PRIVILEGED_FIELDS).toEqual(expect.arrayContaining(['role', 'isAdmin', 'emailVerified', 'metadata', 'id', 'subscription_tier']));
  });

  it('drops unknown harmless fields instead of passing them on', () => {
    const parsed = signUpSchema.parse({ ...validSignUp, callbackURL: 'https://evil.example', rememberMe: true, image: 'x' });
    expect(Object.keys(parsed).sort()).toEqual(['email', 'name', 'password']);
  });

  it('ignores an unknown study level rather than failing the sign-up', () => {
    expect(signUpSchema.parse({ ...validSignUp, studentType: 'wizard' }).studentType).toBeUndefined();
  });

  it('leaves the password exactly as typed', () => {
    const password = '  <b>Sp4ces & tags</b>  ';
    expect(signUpSchema.parse({ ...validSignUp, password }).password).toBe(password);
    expect(signInSchema.parse({ email: 'a@example.com', password }).password).toBe(password);
    expect(resetPasswordSchema.parse({ token: 't', newPassword: password }).newPassword).toBe(password);
    expect(changePasswordSchema.parse({ currentPassword: password, newPassword: password })).toEqual({ currentPassword: password, newPassword: password });
  });

  it.each([
    [{ ...validSignUp, email: 'not-an-email' }],
    [{ ...validSignUp, password: 'short' }],
    [{ ...validSignUp, password: 'x'.repeat(129) }],
    [{ email: 'student@example.com' }],
    [null],
    ['a string'],
    [[validSignUp]],
  ])('rejects %j', (body) => {
    expect(signUpSchema.safeParse(body).success).toBe(false);
  });
});

describe('profile update body', () => {
  it('allows the display name and picture only', () => {
    expect(updateUserSchema.parse({ name: ' New Name ', image: null, theme: 'dark' })).toEqual({ name: 'New Name', image: null });
  });

  it.each(PRIVILEGED_FIELDS)('refuses "%s"', (field) => {
    expect(updateUserSchema.safeParse({ name: 'New Name', [field]: 'admin' }).success).toBe(false);
  });

  it('is not fooled by prototype tricks', () => {
    const body = JSON.parse('{"name":"New Name","__proto__":{"role":"admin"},"constructor":{"prototype":{"role":"admin"}}}');
    const parsed = updateUserSchema.parse(body);
    expect(parsed).toEqual({ name: 'New Name' });
    expect(parsed.role).toBeUndefined();
    expect({}.role).toBeUndefined();
  });
});

describe('other credential bodies', () => {
  it('sign-in and reset requests normalise the address the same way sign-up does', () => {
    expect(signInSchema.parse({ email: ' Student@Example.COM', password: 'x' }).email).toBe('student@example.com');
    expect(forgotPasswordSchema.parse({ email: 'Student@Example.COM ' }).email).toBe('student@example.com');
  });

  it('a one-time code must be a bounded string', () => {
    expect(exchangeCodeSchema.safeParse({ code: 'abc' }).success).toBe(true);
    for (const code of [undefined, '', 42, ['abc'], 'x'.repeat(201)]) {
      expect(exchangeCodeSchema.safeParse({ code }).success).toBe(false);
    }
  });
});

describe('the global input filter and credentials', () => {
  function filtered(body) {
    const req = { body, query: {}, params: {} };
    sanitizeInput(req, {}, () => {});
    return req.body;
  }

  it('leaves every password field untouched and still strips markup elsewhere', () => {
    const body = filtered({
      name: 'Ada <script>alert(1)</script>Example',
      password: 'a<b>c</b>d<3',
      newPassword: '<img src=x>secret',
      currentPassword: 'x<y',
      confirmPassword: '<<>>',
      nested: { password: '<b>deep</b>', note: '<b>bold</b>' },
    });

    expect(body.password).toBe('a<b>c</b>d<3');
    expect(body.newPassword).toBe('<img src=x>secret');
    expect(body.currentPassword).toBe('x<y');
    expect(body.confirmPassword).toBe('<<>>');
    expect(body.nested.password).toBe('<b>deep</b>');
    expect(body.name).toBe('Ada Example');
    expect(body.nested.note).toBe('bold');
  });
});

describe('password policy for change and reset', () => {
  it('accepts anything sign-up accepts: length is the rule, not character classes', () => {
    for (const password of ['correct horse 42', 'alllowercaseletters', '12345678901234', 'pass phrase with spaces', 'Sh0rt!ok']) {
      expect(validatePassword(password).valid).toBe(true);
    }
  });

  it('refuses the too short, the too long, the notorious and the self-describing', () => {
    expect(validatePassword('short').valid).toBe(false);
    expect(validatePassword('x'.repeat(129)).valid).toBe(false);
    expect(validatePassword('password123').valid).toBe(false);
    expect(validatePassword('Password123').valid).toBe(false);
    expect(validatePassword('student2024!', { email: 'student2024@example.com' }).valid).toBe(false);
    // A common word inside a longer password is fine.
    expect(validatePassword('my password is long').valid).toBe(true);
  });
});
