/**
 * Shared plumbing for the database command-line scripts.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import pg from 'pg';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_CANNOT_CONNECT = 2;

/** `--name value`, `--name=value` and bare `--flag` → { name: value | true }, plus positionals in `_`. */
export function parseArgs(argv, { flags = [] } = {}) {
  const options = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      options._.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s);
    if (inline !== undefined) options[name] = inline;
    else if (flags.includes(name) || i + 1 >= argv.length || argv[i + 1].startsWith('--')) options[name] = true;
    else options[name] = argv[(i += 1)];
  }
  return options;
}

/** The database to work on: `--url`, else DATABASE_URL (from the environment or server/.env). */
export function resolveDatabaseUrl(options) {
  if (typeof options.url === 'string') return options.url;
  if (!process.env.DATABASE_URL) dotenv.config({ path: path.join(serverDir, '.env'), quiet: true });
  return process.env.DATABASE_URL || null;
}

/** "database on host:port" without credentials, for messages. */
export function describeDatabase(connectionString) {
  try {
    const url = new URL(connectionString);
    const database = decodeURIComponent(url.pathname.replace(/^\//, '')) || '(default)';
    return `${database} on ${url.hostname}${url.port ? `:${url.port}` : ''}`;
  } catch {
    return 'the configured database';
  }
}

function sslOption(connectionString) {
  const mode = process.env.DATABASE_SSL;
  if (mode === 'disable' || mode === 'false') return false;
  if (mode === 'require' || mode === 'true') return { rejectUnauthorized: false };
  if (mode === 'verify-full') return { rejectUnauthorized: true };
  if (/sslmode=(require|verify-ca|verify-full)/.test(connectionString || '')) return { rejectUnauthorized: false };
  return undefined;
}

/**
 * Open one connection. Resolves to `{ client }` or `{ error }`: a script
 * reports "cannot connect" differently from "the migration failed".
 */
export async function connect(connectionString) {
  const client = new pg.Client({
    connectionString,
    ssl: sslOption(connectionString),
    connectionTimeoutMillis: Number(process.env.DATABASE_CONNECT_TIMEOUT_MS || 10_000),
  });
  // A dropped connection must end the script with a message, not an unhandled 'error' event.
  client.on('error', () => {});
  try {
    await client.connect();
    return { client };
  } catch (error) {
    await client.end().catch(() => {});
    return { error };
  }
}

/** True when this module is the script node was started with. */
export function isMain(importMetaUrl) {
  return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(importMetaUrl);
}
