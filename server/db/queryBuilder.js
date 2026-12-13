/**
 * Table helper: `db.from('table')…` / `db.rpc('fn', args)`.
 *
 * Route code was written against a chainable "resource" client: build a
 * request with `.select()/.insert()/.update()/.upsert()/.delete()`, narrow it
 * with filters, await it, and get `{ data, error, count, status }` back
 * without anything being thrown. This module keeps that call shape and turns
 * each chain into ONE parameterised SQL statement on the shared pool.
 *
 * Fidelity notes (things callers rely on):
 *  - Rows are serialised by PostgreSQL itself (`row_to_json`), so values look
 *    exactly like a JSON API would return them: timestamps are ISO strings,
 *    `bigint`/`numeric` are numbers, json/jsonb are objects, arrays are arrays.
 *  - Written values go through `json_populate_record(set)`, so objects land in
 *    json/jsonb columns, JS arrays in array columns, strings in timestamps…
 *  - Embedded relations (`select('*, profiles(name)')`) are resolved from the
 *    real foreign keys in pg_catalog: to-one gives an object or null, to-many
 *    an array.
 *  - `error.code` is the PostgreSQL SQLSTATE (`23505`…); result-shape problems
 *    use `PGRST116` (no row / several rows for `.single()`); an unreachable
 *    database gives `SERVICE_UNAVAILABLE`.
 *
 * Safety: identifiers are validated and double-quoted, every value is a bind
 * parameter, and `.or('a.eq.1,b.ilike.*x*')` strings are parsed into a filter
 * tree — nothing from a caller is ever concatenated into SQL.
 */
import { DbQueryError, DbUnavailableError, isTransientDbError } from './errors.js';

const SCHEMA = '"public"';
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_$]*$/;
const TYPE_RE = /^[A-Za-z_][A-Za-z0-9_]*(\[\])?$/;
const SQLSTATE_RE = /^[0-9A-Z]{5}$/;

/** A request that cannot be turned into SQL (bad identifier, unknown operator, unknown relation…). */
class RequestError extends Error {
  constructor(message, { code = 'PGRST100', details = null, hint = null, status = 400 } = {}) {
    super(message);
    this.requestError = true;
    this.code = code;
    this.details = details;
    this.hint = hint;
    this.status = status;
  }
}

function preview(value) {
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  text = String(text);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

function q(name, what = 'identifier') {
  if (typeof name !== 'string' || name.length > 63 || !IDENT_RE.test(name)) {
    throw new RequestError(`Invalid ${what}: ${preview(name)}`);
  }
  return `"${name}"`;
}

/** Output-name quoting for names that come from a JSON path key (any text; quotes doubled). */
function quoteAlias(name) {
  if (typeof name !== 'string' || name === '' || name.length > 63 || name.includes('\0')) {
    throw new RequestError(`Invalid column alias: ${preview(name)}`);
  }
  return `"${name.replace(/"/g, '""')}"`;
}

class Params {
  constructor() {
    this.values = [];
  }

  add(value) {
    this.values.push(value === undefined ? null : value);
    return `$${this.values.length}`;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && !(value instanceof Date) && !Buffer.isBuffer(value);
}

/** Split on `sep` outside parentheses, braces and double quotes. */
function splitTopLevel(text, sep = ',') {
  const parts = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '\\') i += 1;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === '(' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === '}') {
      depth -= 1;
      if (depth < 0) break;
    } else if (ch === sep && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (depth !== 0 || quoted) {
    throw new RequestError(`Unbalanced parentheses or quotes in ${preview(text)}`);
  }
  parts.push(text.slice(start));
  return parts;
}

// ── column references ────────────────────────────────────────────────────────

/** `col`, `col::type`, `col->key->>key2` → { column, path, cast } */
function parseColumnRef(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new RequestError(`Invalid column name: ${preview(raw)}`);
  }
  let text = raw.trim();
  let cast = null;
  const castAt = text.indexOf('::');
  if (castAt !== -1) {
    cast = text.slice(castAt + 2).trim().toLowerCase();
    text = text.slice(0, castAt).trim();
    if (!TYPE_RE.test(cast)) throw new RequestError(`Invalid cast in ${preview(raw)}`);
  }
  const path = [];
  let column = text;
  const arrow = text.indexOf('->');
  if (arrow !== -1) {
    column = text.slice(0, arrow).trim();
    let rest = text.slice(arrow);
    while (rest.length > 0) {
      const asText = rest.startsWith('->>');
      rest = rest.slice(asText ? 3 : 2);
      const next = rest.indexOf('->');
      const key = (next === -1 ? rest : rest.slice(0, next)).trim();
      rest = next === -1 ? '' : rest.slice(next);
      if (key === '') throw new RequestError(`Invalid JSON path in ${preview(raw)}`);
      path.push({ asText, key });
    }
  }
  q(column, 'column name');
  return { column, path, cast };
}

function renderRef(ref, qual, params) {
  let sql = `${qual}.${q(ref.column, 'column name')}`;
  for (const step of ref.path) {
    const op = step.asText ? '->>' : '->';
    // Keys are bound, not inlined; integer keys index arrays.
    sql += /^\d{1,9}$/.test(step.key) ? `${op}${Number(step.key)}` : `${op}${params.add(step.key)}::text`;
  }
  if (ref.path.length > 0) sql = `(${sql})`;
  if (ref.cast) sql = `CAST(${sql} AS ${ref.cast})`;
  return sql;
}

// ── select list ──────────────────────────────────────────────────────────────

const AGGREGATES = new Set(['count', 'sum', 'avg', 'min', 'max']);

function parseSelect(columns) {
  const text = String(columns ?? '*').replace(/\s+/g, '');
  if (text === '') return [{ kind: 'star' }];
  return splitTopLevel(text).filter((piece) => piece !== '').map(parseSelectItem);
}

function parseSelectItem(piece) {
  if (piece === '*') return { kind: 'star' };

  const open = piece.indexOf('(');
  if (open !== -1) {
    if (!piece.endsWith(')')) throw new RequestError(`Could not parse select item ${preview(piece)}`);
    let head = piece.slice(0, open);
    const body = piece.slice(open + 1, -1);
    if (head.startsWith('...')) {
      throw new RequestError('Spread embedding (...relation) is not supported; select the relation and flatten it in code');
    }
    let alias = null;
    const colon = head.indexOf(':');
    if (colon !== -1) {
      alias = head.slice(0, colon);
      head = head.slice(colon + 1);
    }
    const [target, ...modifiers] = head.split('!');
    if (body === '' && AGGREGATES.has(target.split('.').pop())) {
      throw new RequestError('Aggregate functions in select are not supported; use { count: \'exact\' } or SQL');
    }
    let hint = null;
    let inner = false;
    for (const modifier of modifiers) {
      if (modifier === 'inner') inner = true;
      else if (modifier === 'left') inner = false;
      else if (hint === null) hint = modifier;
      else throw new RequestError(`Could not parse select item ${preview(piece)}`);
    }
    q(target, 'relation name');
    if (alias !== null) q(alias, 'alias');
    if (hint !== null) q(hint, 'relationship hint');
    return {
      kind: 'embed',
      alias: alias ?? target,
      target,
      hint,
      inner,
      select: parseSelect(body),
      filters: [],
      order: [],
      limit: null,
      offset: null,
    };
  }

  let alias = null;
  let rest = piece;
  const aliased = /^([A-Za-z_][A-Za-z0-9_$]*):(?!:)(.*)$/.exec(piece);
  if (aliased) {
    [, alias, rest] = aliased;
  }
  const ref = parseColumnRef(rest);
  return { kind: 'column', alias, ref };
}

function hasEmbed(items) {
  return items.some((item) => item.kind === 'embed');
}

/**
 * Find how `target` relates to `parentTable`. `target` may be a table name, a
 * foreign-key constraint name, or the name of a foreign-key column of the parent.
 */
function resolveEmbed(meta, parentTable, item) {
  const { target, hint } = item;
  let candidates = [];
  for (const fk of meta.fks) {
    if (fk.table === parentTable && fk.refTable === target) {
      candidates.push({ fk, table: fk.refTable, toOne: true, pairs: fk.cols.map((col, i) => [col, fk.refCols[i]]) });
    }
    if (fk.refTable === parentTable && fk.table === target && !(fk.table === fk.refTable)) {
      candidates.push({ fk, table: fk.table, toOne: fk.unique, pairs: fk.refCols.map((col, i) => [col, fk.cols[i]]) });
    }
  }
  if (candidates.length === 0) {
    for (const fk of meta.fks) {
      if (fk.table === parentTable && (fk.name === target || (fk.cols.length === 1 && fk.cols[0] === target))) {
        candidates.push({ fk, table: fk.refTable, toOne: true, pairs: fk.cols.map((col, i) => [col, fk.refCols[i]]) });
      } else if (fk.refTable === parentTable && fk.name === target) {
        candidates.push({ fk, table: fk.table, toOne: fk.unique, pairs: fk.refCols.map((col, i) => [col, fk.cols[i]]) });
      }
    }
  }
  if (hint) {
    candidates = candidates.filter(({ fk }) => fk.name === hint || fk.cols.includes(hint));
  }
  if (candidates.length === 0) {
    throw new RequestError(
      `Could not find a relationship between '${parentTable}' and '${target}' in the schema cache`,
      {
        code: 'PGRST200',
        details: `Searched for a foreign key relationship between '${parentTable}' and '${target}'${hint ? ` using the hint '${hint}'` : ''} in the schema 'public', but no matches were found.`,
      },
    );
  }
  if (candidates.length > 1) {
    throw new RequestError(
      `Could not embed because more than one relationship was found for '${parentTable}' and '${target}'`,
      {
        code: 'PGRST201',
        details: candidates.map(({ fk }) => `${fk.table}(${fk.cols.join(',')}) -> ${fk.refTable}(${fk.refCols.join(',')}) using ${fk.name}`).join('; '),
        hint: `Try naming the foreign key: ${target}!${candidates[0].fk.name}(...)`,
        status: 300,
      },
    );
  }
  return candidates[0];
}

function embedConditions(item, relation, parentQual, alias, ctx) {
  const conditions = relation.pairs.map(
    ([parentCol, relCol]) => `${alias}.${q(relCol)} = ${parentQual}.${q(parentCol)}`,
  );
  for (const filter of item.filters) conditions.push(renderFilter(filter, alias, ctx.params));
  conditions.push(...innerConditions(item.select, alias, relation.table, ctx));
  return conditions;
}

/** `EXISTS (…)` conditions for every `!inner` embed directly under `items`. */
function innerConditions(items, qual, table, ctx) {
  const conditions = [];
  for (const item of items) {
    if (item.kind !== 'embed' || !item.inner) continue;
    const relation = resolveEmbedFor(table, item, ctx);
    ctx.seq += 1;
    const alias = `"pgrst_x${ctx.seq}"`;
    conditions.push(
      `EXISTS (SELECT 1 FROM ${SCHEMA}.${q(relation.table)} AS ${alias} WHERE ${embedConditions(item, relation, qual, alias, ctx).join(' AND ')})`,
    );
  }
  return conditions;
}

function resolveEmbedFor(table, item, ctx) {
  if (!table) {
    throw new RequestError('Embedded relations cannot be selected from a function result');
  }
  return resolveEmbed(ctx.meta, table, item);
}

function renderOrder(order, qual, params) {
  if (order.length === 0) return '';
  const terms = order.map(({ ref, ascending, nullsFirst }) => {
    let term = `${renderRef(ref, qual, params)} ${ascending ? 'ASC' : 'DESC'}`;
    if (nullsFirst === true) term += ' NULLS FIRST';
    else if (nullsFirst === false) term += ' NULLS LAST';
    return term;
  });
  return ` ORDER BY ${terms.join(', ')}`;
}

function renderLimit(limit, offset) {
  let sql = '';
  if (limit !== null) sql += ` LIMIT ${limit}`;
  if (offset !== null && offset > 0) sql += ` OFFSET ${offset}`;
  return sql;
}

function renderEmbed(item, parentQual, parentTable, ctx) {
  const relation = resolveEmbedFor(parentTable, item, ctx);
  ctx.seq += 1;
  const alias = `"pgrst_e${ctx.seq}"`;
  const row = `"pgrst_r${ctx.seq}"`;
  const list = renderSelectList(item.select, alias, relation.table, ctx);
  const where = embedConditions(item, relation, parentQual, alias, ctx).join(' AND ');
  const tail = relation.toOne
    ? ' LIMIT 1'
    : `${renderOrder(item.order, alias, ctx.params)}${renderLimit(item.limit, item.offset)}`;
  const subquery = `SELECT ${list} FROM ${SCHEMA}.${q(relation.table)} AS ${alias} WHERE ${where}${tail}`;
  return relation.toOne
    ? `(SELECT row_to_json(${row}) FROM (${subquery}) AS ${row})`
    : `COALESCE((SELECT json_agg(row_to_json(${row})) FROM (${subquery}) AS ${row}), '[]'::json)`;
}

function renderSelectList(items, qual, table, ctx) {
  const list = [];
  for (const item of items) {
    if (item.kind === 'star') {
      list.push(`${qual}.*`);
    } else if (item.kind === 'column') {
      const { ref } = item;
      const sql = renderRef(ref, qual, ctx.params);
      if (item.alias) list.push(`${sql} AS ${q(item.alias, 'alias')}`);
      else if (ref.path.length > 0) list.push(`${sql} AS ${quoteAlias(ref.path[ref.path.length - 1].key)}`);
      else if (ref.cast) list.push(`${sql} AS ${q(ref.column)}`);
      else list.push(sql);
    } else {
      list.push(`${renderEmbed(item, qual, table, ctx)} AS ${q(item.alias, 'alias')}`);
    }
  }
  if (list.length === 0) list.push(`${qual}.*`);
  return list.join(', ');
}

// ── filters ──────────────────────────────────────────────────────────────────

const COMPARISON = {
  eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=',
  like: 'LIKE', ilike: 'ILIKE', match: '~', imatch: '~*',
  cs: '@>', cd: '<@', ov: '&&',
};
const OPERATORS = new Set([...Object.keys(COMPARISON), 'is', 'in']);
const OPERATOR_ALIASES = { contains: 'cs', containedBy: 'cd', overlaps: 'ov' };

function normaliseOperator(operator) {
  const name = OPERATOR_ALIASES[operator] ?? operator;
  if (typeof name !== 'string' || !OPERATORS.has(name)) {
    throw new RequestError(`Unsupported filter operator: ${preview(operator)}`);
  }
  return name;
}

function unquoteValue(raw) {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return raw;
}

/** `(a,b,"c,d")` → ['a', 'b', 'c,d'] */
function parseListLiteral(raw) {
  const text = String(raw).trim();
  if (!text.startsWith('(') || !text.endsWith(')')) {
    throw new RequestError(`Expected a list like (a,b) but got ${preview(raw)}`);
  }
  const body = text.slice(1, -1);
  if (body.trim() === '') return [];
  return splitTopLevel(body).map((part) => unquoteValue(part.trim()));
}

/** Parse the textual filter grammar used by `.or()`: `a.eq.1,and(b.gt.2,c.is.null),d.not.in.(x,y)` */
function parseLogicString(text) {
  if (typeof text !== 'string') throw new RequestError('or() expects a filter string or an array of conditions');
  return splitTopLevel(text)
    .map((term) => term.trim())
    .filter((term) => term !== '')
    .map(parseLogicTerm);
}

function parseLogicTerm(term) {
  const group = /^(not\.)?(and|or)\(([\s\S]*)\)$/.exec(term);
  if (group) {
    return { group: group[2], negate: Boolean(group[1]), items: parseLogicString(group[3]) };
  }
  const dot = term.indexOf('.');
  if (dot <= 0) throw new RequestError(`Could not parse filter ${preview(term)}`);
  const column = term.slice(0, dot);
  let rest = term.slice(dot + 1);
  let negate = false;
  if (rest.startsWith('not.')) {
    negate = true;
    rest = rest.slice(4);
  }
  const dot2 = rest.indexOf('.');
  if (dot2 <= 0) throw new RequestError(`Could not parse filter ${preview(term)}`);
  const op = normaliseOperator(rest.slice(0, dot2));
  const raw = rest.slice(dot2 + 1);
  let value;
  if (op === 'in') value = parseListLiteral(raw);
  else if (op === 'cs' || op === 'cd' || op === 'ov') value = raw;
  else value = unquoteValue(raw);
  return { ref: parseColumnRef(column), op, value, negate };
}

/** Structured alternative to the string grammar: [[column, operator, value], { and: [...] }, …] */
function parseLogicArray(items) {
  return items.map((item) => {
    if (Array.isArray(item)) {
      const [column, operator, value] = item;
      return { ref: parseColumnRef(column), op: normaliseOperator(operator), value, negate: false, literal: true };
    }
    if (item && Array.isArray(item.and)) return { group: 'and', negate: false, items: parseLogicArray(item.and) };
    if (item && Array.isArray(item.or)) return { group: 'or', negate: false, items: parseLogicArray(item.or) };
    if (item && typeof item.column === 'string') {
      return {
        ref: parseColumnRef(item.column),
        op: normaliseOperator(item.operator ?? item.op),
        value: item.value,
        negate: Boolean(item.negate),
        literal: true,
      };
    }
    throw new RequestError(`Could not parse filter ${preview(item)}`);
  });
}

function renderFilter(filter, qual, params) {
  let sql;
  if (filter.group) {
    if (filter.items.length === 0) throw new RequestError('Empty filter group');
    const joiner = filter.group === 'or' ? ' OR ' : ' AND ';
    sql = `(${filter.items.map((item) => renderFilter(item, qual, params)).join(joiner)})`;
  } else {
    sql = renderCondition(filter, qual, params);
  }
  return filter.negate ? `NOT (${sql})` : sql;
}

function renderCondition({ ref, op, value, literal }, qual, params) {
  const column = renderRef(ref, qual, params);
  if (op === 'is') {
    const keyword = value === null ? 'null' : String(value).toLowerCase();
    if (keyword === 'null') return `${column} IS NULL`;
    if (keyword === 'true') return `${column} IS TRUE`;
    if (keyword === 'false') return `${column} IS FALSE`;
    if (keyword === 'unknown') return `${column} IS UNKNOWN`;
    throw new RequestError(`is expects null, true, false or unknown, got ${preview(value)}`);
  }
  if (op === 'in') {
    const list = Array.isArray(value) ? value : parseListLiteral(value);
    return `${column} = ANY(${params.add(list)})`;
  }
  let bound = value;
  // The textual grammar writes wildcards as `*` (a `%` would need escaping in
  // a URL); structured conditions carry the pattern exactly as given.
  if (op === 'like' || op === 'ilike') bound = literal ? String(value) : String(value).replace(/\*/g, '%');
  else if (isPlainObject(value)) bound = JSON.stringify(value);
  return `${column} ${COMPARISON[op]} ${params.add(bound)}`;
}

// ── schema metadata (foreign keys, primary keys, function signatures) ────────

const FK_SQL = `
  SELECT c.conname::text AS name, src.relname::text AS "table", tgt.relname::text AS ref_table,
         ARRAY(SELECT a.attname::text
                 FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
                 JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
                ORDER BY k.ord) AS cols,
         ARRAY(SELECT a.attname::text
                 FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
                 JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum
                ORDER BY k.ord) AS ref_cols,
         EXISTS (SELECT 1 FROM pg_index i
                  WHERE i.indrelid = c.conrelid AND i.indisunique AND i.indpred IS NULL
                    AND i.indkey::int2[] <@ c.conkey AND c.conkey <@ i.indkey::int2[]) AS is_unique
    FROM pg_constraint c
    JOIN pg_class src ON src.oid = c.conrelid
    JOIN pg_class tgt ON tgt.oid = c.confrelid
    JOIN pg_namespace sn ON sn.oid = src.relnamespace
    JOIN pg_namespace tn ON tn.oid = tgt.relnamespace
   WHERE c.contype = 'f' AND sn.nspname = 'public' AND tn.nspname = 'public'
   ORDER BY c.conname`;

const PK_SQL = `
  SELECT cl.relname::text AS "table",
         ARRAY(SELECT a.attname::text
                 FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
                 JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
                ORDER BY k.ord) AS cols
    FROM pg_index i
    JOIN pg_class cl ON cl.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = cl.relnamespace
   WHERE i.indisprimary AND n.nspname = 'public'`;

const FN_SQL = `
  SELECT p.proretset AS retset,
         format_type(p.prorettype, NULL) AS rettype,
         t.typtype::text AS typtype,
         COALESCE(p.proargnames, '{}'::text[]) AS argnames,
         COALESCE(p.proargmodes::text[], '{}'::text[]) AS argmodes,
         ARRAY(SELECT format_type(u.t, NULL)
                 FROM unnest(COALESCE(p.proallargtypes, p.proargtypes::oid[])) WITH ORDINALITY AS u(t, ord)
                ORDER BY u.ord) AS argtypes,
         p.pronargs::int AS nargs,
         p.pronargdefaults::int AS ndefaults
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_type t ON t.oid = p.prorettype
   WHERE n.nspname = 'public' AND p.proname = $1 AND p.prokind = 'f'
   ORDER BY p.oid`;

function newSchemaCache() {
  return { meta: null, loadedAt: 0, functions: new Map() };
}

function loadMeta(env, { force = false } = {}) {
  const { cache } = env;
  if (!cache.meta || force) {
    const loading = (async () => {
      const fks = await env.run(FK_SQL);
      const pks = await env.run(PK_SQL);
      return {
        fks: fks.rows.map((row) => ({
          name: row.name,
          table: row.table,
          refTable: row.ref_table,
          cols: row.cols,
          refCols: row.ref_cols,
          unique: row.is_unique,
        })),
        pks: new Map(pks.rows.map((row) => [row.table, row.cols])),
      };
    })();
    cache.meta = loading;
    cache.loadedAt = Date.now();
    // A failed load (database down) must not be remembered.
    loading.catch(() => {
      if (cache.meta === loading) cache.meta = null;
    });
  }
  return cache.meta;
}

async function loadFunction(env, name, keys, { force = false } = {}) {
  const { cache } = env;
  if (force) cache.functions.delete(name);
  let overloads = cache.functions.get(name);
  if (!overloads) {
    const { rows } = await env.run(FN_SQL, [name]);
    overloads = rows.map((row) => {
      const inputs = [];
      row.argtypes.forEach((type, index) => {
        const mode = row.argmodes[index] ?? 'i';
        if (mode === 'i' || mode === 'b' || mode === 'v') inputs.push({ name: row.argnames[index] || null, type });
      });
      // A function with OUT / INOUT / TABLE columns produces rows (objects keyed by
      // those names) even when there is only one such column.
      const hasOutColumns = row.argmodes.some((mode) => mode === 'o' || mode === 'b' || mode === 't');
      return {
        inputs,
        required: inputs.slice(0, Math.max(0, row.nargs - row.ndefaults)),
        returnsSet: row.retset,
        returnsVoid: row.rettype === 'void',
        returnsRows: row.typtype === 'c' || hasOutColumns,
      };
    });
    if (overloads.length > 0) cache.functions.set(name, overloads);
  }
  const match = overloads.find((fn) => {
    const names = new Set(fn.inputs.map((input) => input.name));
    return keys.every((key) => names.has(key)) && fn.required.every((input) => input.name !== null && keys.includes(input.name));
  });
  if (!match) {
    throw new RequestError(
      `Could not find the function public.${name}${keys.length ? `(${keys.join(', ')})` : ' without parameters'} in the schema cache`,
      { code: 'PGRST202', status: 404, hint: overloads.length ? 'A function with this name exists but takes different parameters' : null },
    );
  }
  return match;
}

function functionArgument(value, type) {
  if (value === undefined || value === null) return null;
  if (type === 'json' || type === 'jsonb') return JSON.stringify(value);
  if (isPlainObject(value)) return JSON.stringify(value);
  return value;
}

// ── execution ────────────────────────────────────────────────────────────────

async function runStatement(env, text, values) {
  if (!env.savepoints) return env.run(text, values);
  // Inside a transaction a failed statement would poison everything after it.
  // A savepoint keeps the "returns { error }, caller decides" contract intact.
  await env.run('SAVEPOINT pgrst_statement');
  try {
    const result = await env.run(text, values);
    await env.run('RELEASE SAVEPOINT pgrst_statement');
    return result;
  } catch (error) {
    await env.run('ROLLBACK TO SAVEPOINT pgrst_statement').catch(() => {});
    await env.run('RELEASE SAVEPOINT pgrst_statement').catch(() => {});
    throw error;
  }
}

const STATUS_BY_SQLSTATE = { 23505: 409, 23503: 409, 42501: 403, '42P01': 404, 42883: 404 };
const STALE_CACHE_STATES = new Set(['42703', '42883', '42P01', '42704']);

function failure(env, error) {
  if (error && error.requestError) {
    return {
      data: null,
      error: new DbQueryError({ message: error.message, code: error.code, details: error.details, hint: error.hint }),
      count: null,
      status: error.status,
      statusText: 'Bad Request',
    };
  }
  if (isTransientDbError(error)) {
    const unavailable = error instanceof DbUnavailableError ? error : new DbUnavailableError(undefined, { cause: error });
    if (unavailable.details === undefined) unavailable.details = null;
    if (unavailable.hint === undefined) unavailable.hint = null;
    return { data: null, error: unavailable, count: null, status: 503, statusText: 'Service Unavailable' };
  }
  const code = error && error.code !== undefined && error.code !== null ? String(error.code) : null;
  if (code && STALE_CACHE_STATES.has(code)) {
    env.cache.meta = null;
    env.cache.functions.clear();
  }
  const isSqlState = code !== null && SQLSTATE_RE.test(code);
  return {
    data: null,
    error: new DbQueryError({
      message: (error && error.message) || String(error),
      code,
      details: (error && error.detail) || null,
      hint: (error && error.hint) || null,
      cause: error instanceof Error ? error : undefined,
    }),
    count: null,
    status: isSqlState ? (STATUS_BY_SQLSTATE[code] ?? 400) : 500,
    statusText: isSqlState ? 'Bad Request' : 'Internal Server Error',
  };
}

function toNonNegativeInt(value, what) {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isInteger(number) || number < 0) {
    throw new RequestError(`${what} must be a non-negative integer, got ${preview(value)}`);
  }
  return number;
}

class QueryBuilder {
  constructor(env, source) {
    this._env = env;
    this._table = source.table ?? null;
    this._fn = source.fn ?? null;
    this._args = source.args ?? {};
    this._op = this._fn ? 'rpc' : 'select';
    this._columns = '*';
    this._returning = false;
    this._count = Boolean(source.options && source.options.count);
    this._head = Boolean(source.options && source.options.head);
    this._payload = null;
    this._upsert = null;
    this._filters = [];
    this._order = [];
    this._limit = null;
    this._offset = null;
    this._embedLimits = [];
    this._cardinality = null; // 'single' | 'maybe'
    this._throw = false;
    this._deferred = null; // first argument error, reported when the chain is awaited
  }

  _guard(fn) {
    try {
      fn();
    } catch (error) {
      if (!this._deferred) this._deferred = error;
    }
    return this;
  }

  // ── verbs ──

  select(columns = '*', options = {}) {
    if (this._op === 'select' || this._op === 'rpc') {
      this._columns = columns ?? '*';
      if (options && options.count) this._count = true;
      if (options && options.head) this._head = true;
    } else {
      this._returning = true;
      this._columns = columns ?? '*';
    }
    return this;
  }

  insert(values, options = {}) {
    this._op = 'insert';
    this._payload = values;
    this._count = Boolean(options && options.count);
    return this;
  }

  upsert(values, options = {}) {
    this._op = 'insert';
    this._payload = values;
    this._upsert = {
      onConflict: options && options.onConflict ? options.onConflict : null,
      ignoreDuplicates: Boolean(options && options.ignoreDuplicates),
    };
    this._count = Boolean(options && options.count);
    return this;
  }

  update(values, options = {}) {
    this._op = 'update';
    this._payload = values;
    this._count = Boolean(options && options.count);
    return this;
  }

  delete(options = {}) {
    this._op = 'delete';
    this._count = Boolean(options && options.count);
    return this;
  }

  // ── filters ──

  _where(column, operator, value, { negate = false } = {}) {
    return this._guard(() => {
      if (typeof column !== 'string') throw new RequestError(`Invalid column name: ${preview(column)}`);
      const op = normaliseOperator(operator);
      // `relation.column` filters the embedded relation, not the parent row.
      const dot = column.indexOf('.');
      const arrow = column.indexOf('->');
      if (dot > 0 && (arrow === -1 || dot < arrow)) {
        this._filters.push({ embed: column.slice(0, dot), ref: parseColumnRef(column.slice(dot + 1)), op, value, negate });
      } else {
        this._filters.push({ ref: parseColumnRef(column), op, value, negate });
      }
    });
  }

  eq(column, value) { return this._where(column, 'eq', value); }

  neq(column, value) { return this._where(column, 'neq', value); }

  gt(column, value) { return this._where(column, 'gt', value); }

  gte(column, value) { return this._where(column, 'gte', value); }

  lt(column, value) { return this._where(column, 'lt', value); }

  lte(column, value) { return this._where(column, 'lte', value); }

  like(column, pattern) { return this._where(column, 'like', pattern); }

  ilike(column, pattern) { return this._where(column, 'ilike', pattern); }

  is(column, value) { return this._where(column, 'is', value); }

  in(column, values) {
    return this._guard(() => {
      if (!Array.isArray(values)) throw new RequestError(`in() expects an array, got ${preview(values)}`);
      this._where(column, 'in', values);
    });
  }

  contains(column, value) { return this._where(column, 'cs', value); }

  containedBy(column, value) { return this._where(column, 'cd', value); }

  overlaps(column, value) { return this._where(column, 'ov', value); }

  match(query) {
    return this._guard(() => {
      if (!isPlainObject(query)) throw new RequestError('match() expects an object of column/value pairs');
      for (const [column, value] of Object.entries(query)) this._where(column, 'eq', value);
    });
  }

  not(column, operator, value) { return this._where(column, operator, value, { negate: true }); }

  filter(column, operator, value) { return this._where(column, operator, value); }

  /**
   * Any of several conditions. Accepts the textual grammar
   * (`'email.ilike.*a*,full_name.ilike.*a*'`) or, for values that come from a
   * request, the structured form `[['email', 'ilike', pattern], …]`, which
   * needs no escaping at all (the pattern is used as is: `%` and `_` are the
   * only wildcards, `*` is an ordinary character).
   */
  or(filters, options = {}) {
    return this._guard(() => {
      const items = Array.isArray(filters) ? parseLogicArray(filters) : parseLogicString(filters);
      if (items.length === 0) throw new RequestError('or() needs at least one condition');
      const embed = (options && (options.referencedTable ?? options.foreignTable)) || undefined;
      this._filters.push({ group: 'or', negate: false, items, embed });
    });
  }

  // ── modifiers ──

  order(column, options = {}) {
    return this._guard(() => {
      const { ascending = true, nullsFirst } = options || {};
      const embed = (options && (options.referencedTable ?? options.foreignTable)) || undefined;
      this._order.push({ ref: parseColumnRef(column), ascending: ascending !== false, nullsFirst, embed });
    });
  }

  limit(count, options = {}) {
    return this._guard(() => {
      const value = toNonNegativeInt(count, 'limit');
      const embed = (options && (options.referencedTable ?? options.foreignTable)) || undefined;
      if (embed) this._embedLimits.push({ embed, limit: value, offset: null });
      else this._limit = value;
    });
  }

  range(from, to, options = {}) {
    return this._guard(() => {
      const start = toNonNegativeInt(from, 'range start');
      const end = toNonNegativeInt(to, 'range end');
      const size = Math.max(0, end - start + 1);
      const embed = (options && (options.referencedTable ?? options.foreignTable)) || undefined;
      if (embed) {
        this._embedLimits.push({ embed, limit: size, offset: start });
      } else {
        this._offset = start;
        this._limit = size;
      }
    });
  }

  single() {
    this._cardinality = 'single';
    return this;
  }

  maybeSingle() {
    this._cardinality = 'maybe';
    return this;
  }

  throwOnError() {
    this._throw = true;
    return this;
  }

  abortSignal() { return this; }

  returns() { return this; }

  overrideTypes() { return this; }

  // ── thenable ──

  then(onFulfilled, onRejected) {
    return this._execute().then(onFulfilled, onRejected);
  }

  catch(onRejected) {
    return this._execute().catch(onRejected);
  }

  finally(onFinally) {
    return this._execute().finally(onFinally);
  }

  async _execute() {
    const result = await this._attempt();
    if (this._throw && result.error) throw result.error;
    return result;
  }

  async _attempt() {
    const env = this._env;
    try {
      if (this._deferred) throw this._deferred;
      let plan;
      try {
        plan = await this._plan(false);
      } catch (error) {
        // The catalog snapshot may predate a migration; look once more before giving up.
        const missing = error && error.requestError && ['PGRST200', 'PGRST202', 'PGRST204'].includes(error.code);
        const stale = missing && (error.code === 'PGRST202' || Date.now() - env.cache.loadedAt > 1000);
        if (!stale) throw error;
        plan = await this._plan(true);
      }
      if (plan.noop) return plan.noop;
      const result = await runStatement(env, plan.text, plan.values);
      return this._shape(plan, result);
    } catch (error) {
      return failure(env, error);
    }
  }

  // ── planning ──

  async _plan(refresh) {
    if (this._op === 'rpc') return this._planRpc(refresh);
    q(this._table, 'table name');
    const items = parseSelect(this._columns);
    const needsMeta = hasEmbed(items) || (this._upsert && !this._upsert.onConflict);
    const meta = needsMeta ? await loadMeta(this._env, { force: refresh }) : null;
    const ctx = { params: new Params(), meta, seq: 0 };
    const filters = this._distribute(items);
    if (this._op === 'select') {
      return this._planRead(ctx, items, filters, {
        from: `${SCHEMA}.${q(this._table)}`,
        qual: q(this._table),
        table: this._table,
      });
    }
    return this._planWrite(ctx, items, filters);
  }

  /** Hand `relation.column` filters / orders / limits to their embedded relation. */
  _distribute(items) {
    const embeds = new Map(items.filter((item) => item.kind === 'embed').map((item) => [item.alias, item]));
    const find = (alias) => {
      const embed = embeds.get(alias);
      if (!embed) {
        throw new RequestError(`'${preview(alias)}' is not an embedded relation of this select`, { code: 'PGRST108' });
      }
      return embed;
    };
    const own = { filters: [], order: [] };
    for (const filter of this._filters) {
      if (filter.embed) find(filter.embed).filters.push(filter);
      else own.filters.push(filter);
    }
    for (const order of this._order) {
      if (order.embed) find(order.embed).order.push(order);
      else own.order.push(order);
    }
    for (const { embed, limit, offset } of this._embedLimits) {
      const item = find(embed);
      item.limit = limit;
      item.offset = offset;
    }
    return own;
  }

  _planRead(ctx, items, own, source) {
    const { from, qual, table } = source;
    const where = () => {
      const conditions = [
        ...own.filters.map((filter) => renderFilter(filter, qual, ctx.params)),
        ...innerConditions(items, qual, table, ctx),
      ];
      return conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
    };
    if (this._head) {
      return { kind: 'head', text: `SELECT count(*) AS total FROM ${from}${where()}`, values: ctx.params.values };
    }
    const list = renderSelectList(items, qual, table, ctx);
    // single()/maybeSingle() only need to know whether there is exactly one row.
    const limit = this._limit === null && this._cardinality ? 2 : this._limit;
    const inner = `SELECT ${list} FROM ${from}${where()}${renderOrder(own.order, qual, ctx.params)}${renderLimit(limit, this._offset)}`;
    const total = this._count ? `, (SELECT count(*) FROM ${from}${where()}) AS total` : '';
    return {
      kind: 'rows',
      status: 200,
      text: `WITH pgrst_source AS (${inner}) SELECT COALESCE(json_agg(row_to_json(pgrst_source)), '[]'::json) AS data${total} FROM pgrst_source`,
      values: ctx.params.values,
    };
  }

  _planWrite(ctx, items, own) {
    const table = this._table;
    const qual = q(table);
    const from = `${SCHEMA}.${qual}`;
    const { params } = ctx;
    const empty = (status) => ({
      noop: this._finish(this._returning ? [] : null, this._count ? 0 : null, status),
    });

    let statement;
    let status;
    if (this._op === 'delete') {
      const conditions = own.filters.map((filter) => renderFilter(filter, qual, params));
      if (conditions.length === 0) {
        throw new RequestError('DELETE requires a WHERE clause', { code: '21000' });
      }
      statement = `DELETE FROM ${from} WHERE ${conditions.join(' AND ')}`;
      status = this._returning ? 200 : 204;
    } else {
      // Through JSON once: drops undefined, turns Dates into ISO strings — what a JSON API body would carry.
      let body;
      try {
        body = JSON.parse(JSON.stringify(this._payload ?? null));
      } catch (error) {
        throw new RequestError(`Values could not be serialised: ${error.message}`);
      }
      const many = Array.isArray(body);
      const rows = many ? body : [body];
      if (rows.some((row) => !isPlainObject(row))) {
        throw new RequestError('insert/update/upsert expect an object (or an array of objects)');
      }
      const columns = [];
      for (const row of rows) {
        for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);
      }
      const quoted = columns.map((column) => q(column, 'column name'));

      if (this._op === 'update') {
        if (many) throw new RequestError('update() expects a single object');
        const conditions = own.filters.map((filter) => renderFilter(filter, qual, params));
        if (conditions.length === 0) {
          throw new RequestError('UPDATE requires a WHERE clause', { code: '21000' });
        }
        if (columns.length === 0) return empty(this._returning ? 200 : 204);
        const assignments = quoted.map((column) => `${column} = pgrst_body.${column}`);
        statement = `UPDATE ${from} SET ${assignments.join(', ')} FROM (SELECT * FROM json_populate_record(NULL::${from}, ${params.add(JSON.stringify(rows[0]))}::json)) AS pgrst_body WHERE ${conditions.join(' AND ')}`;
        status = this._returning ? 200 : 204;
      } else {
        if (rows.length === 0) return empty(201);
        if (columns.length === 0) {
          if (rows.length > 1) throw new RequestError('Cannot insert several rows without any columns');
          statement = `INSERT INTO ${from} DEFAULT VALUES`;
        } else {
          statement = `INSERT INTO ${from} (${quoted.join(', ')}) SELECT ${quoted.join(', ')} FROM json_populate_recordset(NULL::${from}, ${params.add(JSON.stringify(rows))}::json)`;
        }
        if (this._upsert) {
          let target;
          if (this._upsert.onConflict) {
            target = String(this._upsert.onConflict).split(',').map((column) => column.trim()).filter(Boolean);
          } else {
            target = ctx.meta.pks.get(table);
            if (!target) {
              throw new RequestError(`Table '${table}' has no primary key; pass onConflict to upsert()`, { code: 'PGRST204' });
            }
          }
          const conflict = target.map((column) => q(column, 'conflict column')).join(', ');
          if (this._upsert.ignoreDuplicates || columns.length === 0) {
            statement += ` ON CONFLICT (${conflict}) DO NOTHING`;
          } else {
            statement += ` ON CONFLICT (${conflict}) DO UPDATE SET ${quoted.map((column) => `${column} = EXCLUDED.${column}`).join(', ')}`;
          }
        }
        status = 201;
      }
    }

    if (!this._returning) {
      return { kind: 'affected', status, text: statement, values: params.values };
    }
    const source = '"pgrst_source"';
    const list = renderSelectList(items, source, table, ctx);
    const inner = innerConditions(items, source, table, ctx);
    const outer = `SELECT ${list} FROM pgrst_source${inner.length ? ` WHERE ${inner.join(' AND ')}` : ''}${renderOrder(own.order, source, params)}${renderLimit(this._limit, this._offset)}`;
    return {
      kind: 'rows',
      status,
      text: `WITH pgrst_source AS (${statement} RETURNING ${qual}.*) SELECT COALESCE(json_agg(row_to_json(pgrst_p)), '[]'::json) AS data, (SELECT count(*) FROM pgrst_source) AS total FROM (${outer}) AS pgrst_p`,
      values: params.values,
    };
  }

  async _planRpc(refresh) {
    q(this._fn, 'function name');
    const args = this._args ?? {};
    if (!isPlainObject(args)) throw new RequestError('rpc() arguments must be an object of named parameters');
    const keys = Object.keys(args).filter((key) => args[key] !== undefined);
    keys.forEach((key) => q(key, 'parameter name'));
    const fn = await loadFunction(this._env, this._fn, keys, { force: refresh });
    const ctx = { params: new Params(), meta: null, seq: 0 };
    const passed = fn.inputs
      .filter((input) => keys.includes(input.name))
      .map((input) => `${q(input.name)} => ${ctx.params.add(functionArgument(args[input.name], input.type))}::${input.type}`);
    const call = `${SCHEMA}.${q(this._fn)}(${passed.join(', ')})`;

    if (fn.returnsVoid) {
      return { kind: 'void', text: `SELECT ${call}`, values: ctx.params.values };
    }
    if (fn.returnsRows && fn.returnsSet) {
      const items = parseSelect(this._columns);
      const own = this._distribute(items);
      return this._planRead(ctx, items, own, { from: `${call} AS "pgrst_fn"`, qual: '"pgrst_fn"', table: null });
    }
    if (this._filters.length || this._order.length) {
      throw new RequestError(`Filters and ordering need a function that returns a set of rows; ${this._fn} does not`);
    }
    if (fn.returnsRows) {
      return { kind: 'value', text: `SELECT row_to_json("pgrst_fn") AS data FROM ${call} AS "pgrst_fn"`, values: ctx.params.values };
    }
    if (fn.returnsSet) {
      return {
        kind: 'rows',
        status: 200,
        text: `SELECT COALESCE(json_agg("pgrst_fn"."pgrst_value"), '[]'::json) AS data FROM ${call} AS "pgrst_fn"("pgrst_value")${renderLimit(this._limit, this._offset)}`,
        values: ctx.params.values,
      };
    }
    return {
      kind: 'value',
      text: `SELECT to_json("pgrst_fn"."pgrst_value") AS data FROM ${call} AS "pgrst_fn"("pgrst_value")`,
      values: ctx.params.values,
    };
  }

  // ── result shaping ──

  _shape(plan, result) {
    const row = result.rows && result.rows[0];
    if (plan.kind === 'head') {
      return { data: null, error: null, count: this._count ? Number(row.total) : null, status: 200, statusText: 'OK' };
    }
    if (plan.kind === 'void') {
      return { data: null, error: null, count: null, status: 204, statusText: 'No Content' };
    }
    if (plan.kind === 'value') {
      // A function returning one value / one row: the value itself, with or without single().
      return { data: row ? row.data ?? null : null, error: null, count: null, status: 200, statusText: 'OK' };
    }
    if (plan.kind === 'affected') {
      return this._finish(null, this._count ? result.rowCount ?? 0 : null, plan.status);
    }
    const rows = row && Array.isArray(row.data) ? row.data : [];
    const total = row && row.total !== undefined ? Number(row.total) : null;
    return this._finish(rows, this._count ? total : null, plan.status);
  }

  _finish(rows, count, status) {
    if (rows !== null && this._cardinality) {
      if (rows.length === 1) return { data: rows[0], error: null, count, status, statusText: 'OK' };
      if (rows.length === 0 && this._cardinality === 'maybe') {
        return { data: null, error: null, count, status, statusText: 'OK' };
      }
      return {
        data: null,
        error: new DbQueryError({
          message: 'JSON object requested, multiple (or no) rows returned',
          code: 'PGRST116',
          details: rows.length === 0 ? 'The result contains 0 rows' : 'The result contains more than one row',
          hint: null,
        }),
        count: null,
        status: 406,
        statusText: 'Not Acceptable',
      };
    }
    return { data: rows, error: null, count, status, statusText: status === 201 ? 'Created' : status === 204 ? 'No Content' : 'OK' };
  }
}

/**
 * @param {(text: string, params?: unknown[]) => Promise<import('pg').QueryResult>} run
 *        executes one statement and throws DbUnavailableError when the database is unreachable
 * @param {{ savepoints?: boolean, schemaCache?: object }} [options]
 *        `savepoints` for a transaction-bound helper; `schemaCache` to share catalog lookups
 */
export function createDb(run, { savepoints = false, schemaCache } = {}) {
  const cache = schemaCache ?? newSchemaCache();
  const env = { run, cache, savepoints };
  const helper = {
    from: (table) => new QueryBuilder(env, { table }),
    rpc: (fn, args = {}, options = {}) => new QueryBuilder(env, { fn, args, options }),
    schemaCache: cache,
    /** Forget foreign keys / function signatures (after migrations, or when the pool is repointed). */
    clearSchemaCache() {
      cache.meta = null;
      cache.loadedAt = 0;
      cache.functions.clear();
    },
  };
  // Only tables and functions live here. Fail loudly instead of returning undefined.
  Object.defineProperty(helper, 'storage', {
    enumerable: false,
    get() {
      throw new Error('The database client has no file storage. Use getStorage() from server/storage/index.js.');
    },
  });
  Object.defineProperty(helper, 'auth', {
    enumerable: false,
    get() {
      throw new Error('The database client has no auth API. Sessions and users are handled by Better Auth (server/config/better-auth.config.js); files by server/storage.');
    },
  });
  return helper;
}
