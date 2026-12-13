#!/usr/bin/env node
/**
 * Give or take away admin rights. An admin is a user whose role is 'admin';
 * the person must already have an account (sign up first).
 *
 *   npm run admin:grant -- person@example.com
 *   npm run admin:revoke -- person@example.com
 *   npm run admin:grant -- person@example.com --url <postgres url>
 *
 * Prints the resulting list of admins. The change applies to the user's next
 * request; nobody is signed out.
 *
 * Exit code: 0 done, 1 no such user (or ambiguous), 2 could not connect.
 */
import {
  EXIT_CANNOT_CONNECT, EXIT_FAILED, EXIT_OK,
  connect, describeDatabase, isMain, parseArgs, resolveDatabaseUrl,
} from './lib/cli.js';

/**
 * @param {import('pg').ClientBase} client
 * @param {'grant' | 'revoke'} action
 * @param {string} email
 * @returns {Promise<{ ok: boolean, message: string, changed?: boolean, admins: string[] }>}
 */
export async function setAdmin(client, action, email) {
  const role = action === 'grant' ? 'admin' : 'user';
  const listAdmins = async () =>
    (await client.query(`SELECT email FROM "user" WHERE role = 'admin' ORDER BY email`)).rows.map((r) => r.email);

  const { rows: matches } = await client.query(
    'SELECT id, email, role FROM "user" WHERE lower(email) = lower($1) ORDER BY email',
    [email],
  );
  // Addresses are compared without regard to letter case; if that is ambiguous the exact spelling decides.
  const exact = matches.filter((u) => u.email === email);
  const target = matches.length === 1 ? matches[0] : exact.length === 1 ? exact[0] : null;
  if (!target) {
    const message = matches.length === 0
      ? `No user with the e-mail address ${email}. The person has to sign up before they can be made an admin.`
      : `Several users match ${email} (${matches.map((u) => u.email).join(', ')}). Use the exact spelling of one of them.`;
    return { ok: false, message, admins: await listAdmins() };
  }

  const { rowCount } = await client.query(
    'UPDATE "user" SET role = $1, "updatedAt" = now() WHERE id = $2 AND role IS DISTINCT FROM $1',
    [role, target.id],
  );
  const changed = rowCount > 0;
  const message = action === 'grant'
    ? (changed ? `${target.email} is now an admin.` : `${target.email} already is an admin.`)
    : (changed ? `${target.email} is no longer an admin.` : `${target.email} was not an admin.`);
  return { ok: true, message, changed, admins: await listAdmins() };
}

export async function main(argv = process.argv.slice(2), out = console) {
  const options = parseArgs(argv, { flags: ['help'] });
  const [action, email] = options._;
  if (options.help || !['grant', 'revoke'].includes(action) || !email || !email.includes('@')) {
    out.error('Usage: npm run admin:grant -- <email>   |   npm run admin:revoke -- <email>   [--url <postgres url>]');
    return options.help ? EXIT_OK : EXIT_FAILED;
  }
  const url = resolveDatabaseUrl(options);
  if (!url) {
    out.error('No database: set DATABASE_URL or pass --url <postgres url>.');
    return EXIT_CANNOT_CONNECT;
  }
  const { client, error: connectError } = await connect(url);
  if (connectError) {
    out.error(`Cannot connect to ${describeDatabase(url)}: ${connectError.message}`);
    return EXIT_CANNOT_CONNECT;
  }
  try {
    const result = await setAdmin(client, action, email);
    (result.ok ? out.log : out.error).call(out, result.message);
    out.log(result.admins.length ? `Admins: ${result.admins.join(', ')}` : 'Admins: none');
    return result.ok ? EXIT_OK : EXIT_FAILED;
  } catch (error) {
    out.error(`Could not update the role: ${error.message}`);
    return EXIT_FAILED;
  } finally {
    await client.end().catch(() => {});
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
