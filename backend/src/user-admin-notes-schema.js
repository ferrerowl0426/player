// 只读启动门禁：已有库若缺 user_admin_notes 表或结构不符（尤其 updated_at 仍为
// TIMESTAMP），拒绝启动并提示显式迁移；空库（或仅有历史空 videos 表）放行，
// 由 ensureAppSchema 按新口径建表。startup 不做任何回填或改列。
export const USER_ADMIN_NOTES_TABLE = 'user_admin_notes';

const EXPECTED_COLUMNS = Object.freeze({
  user_id: { type: 'integer', nullable: 'NO', default: '' },
  content: { type: 'text', nullable: 'NO', default: "''" },
  updated_by_admin_id: { type: 'integer', nullable: 'YES', default: '' },
  updated_by_username: { type: 'text', nullable: 'NO', default: "''" },
  // db.js / 迁移脚本用 DEFAULT CURRENT_TIMESTAMP 建表。真实 PG 16 会把
  // information_schema.columns.column_default 原样存成 CURRENT_TIMESTAMP，
  // 而 DEFAULT now() 才存成 now()。两者语义相同，门禁必须都接受。
  updated_at: { type: 'timestamp with time zone', nullable: 'NO', default: 'now()' },
  revision: { type: 'integer', nullable: 'NO', default: '0' }
});

function normalizeDefault(value) {
  return String(value ?? '')
    .replace(/::[a-z ]+/gi, '')
    .replace(/['"\s]/g, '')
    .toLowerCase()
    .replace(/^current_timestamp$/, 'now()');
}

function matchesDefault(actual, expected) {
  if (!expected) return true;
  return normalizeDefault(actual) === normalizeDefault(expected);
}

function sameColumns(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length &&
    actual.every((column, index) => column === expected[index]);
}

function bareTableName(refTable) {
  return String(refTable ?? '').split('.').pop().replace(/"/g, '');
}

function hasPrimaryKey(rows) {
  const primaryKeys = rows.filter((row) => row.contype === 'p');
  return primaryKeys.length === 1 && sameColumns(primaryKeys[0].columns, ['user_id']);
}

function hasForeignKey(rows, column, refTable, deleteType) {
  return rows.some((row) => row.contype === 'f' &&
    sameColumns(row.columns, [column]) &&
    sameColumns(row.ref_columns, ['id']) &&
    bareTableName(row.ref_table) === refTable &&
    row.confdeltype === deleteType);
}

export async function assertUserAdminNotesSchema(client, { allowEmpty = false } = {}) {
  const { rows } = await client.query(
    `SELECT t.table_name, c.column_name, c.data_type, c.is_nullable, c.column_default
       FROM information_schema.tables t
       LEFT JOIN information_schema.columns c
         ON c.table_schema = t.table_schema
        AND c.table_name = t.table_name
      WHERE t.table_schema = current_schema()
        AND t.table_name = $1`,
    [USER_ADMIN_NOTES_TABLE]
  );

  if (allowEmpty && rows.length === 0) {
    const existing = await client.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'"
    );
    if (existing.rows.length === 0) return;
    // 历史 init SQL 可能只建了一张空 videos 表，仍视为空库。
    if (existing.rows.length === 1 && existing.rows[0].table_name === 'videos') {
      const videos = await client.query('SELECT 1 FROM videos LIMIT 1');
      if (videos.rows.length === 0) return;
    }
  }

  if (rows.length === 0) {
    throw schemaError('缺少 user_admin_notes 表');
  }

  const columns = new Map(rows.map((row) => [row.column_name, row]));
  const invalid = [];
  for (const [name, expected] of Object.entries(EXPECTED_COLUMNS)) {
    const row = columns.get(name);
    if (
      !row ||
      row.data_type !== expected.type ||
      row.is_nullable !== expected.nullable ||
      !matchesDefault(row.column_default, expected.default)
    ) {
      invalid.push(`${USER_ADMIN_NOTES_TABLE}.${name}`);
    }
  }

  // 主键 / 外键严格门禁：user_id 是单列主键并级联到 users；
  // updated_by_admin_id 外键到 admins 且管理员删除后置空。
  // 注意 cast 成 text[]：node-pg 不会把 name[] 解析为 JS 数组（会返回 "{user_id}" 字符串）。
  const { rows: keyConstraints } = await client.query(
    `SELECT k.contype, k.confdeltype,
            (SELECT array_agg(a.attname::text ORDER BY u.ord)
               FROM unnest(k.conkey) WITH ORDINALITY u(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.attnum) AS columns,
            CASE WHEN k.confrelid <> 0 THEN
              (SELECT array_agg(a.attname::text ORDER BY u.ord)
                 FROM unnest(k.confkey) WITH ORDINALITY u(attnum, ord)
                 JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.attnum)
            END AS ref_columns,
            CASE WHEN k.confrelid <> 0 THEN k.confrelid::regclass::text END AS ref_table
       FROM pg_constraint k
       JOIN pg_class r ON r.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE n.nspname = current_schema()
        AND r.relname = $1
        AND k.contype IN ('p', 'f')`,
    [USER_ADMIN_NOTES_TABLE]
  );
  if (!hasPrimaryKey(keyConstraints)) {
    invalid.push(`${USER_ADMIN_NOTES_TABLE}.pkey(user_id)`);
  }
  if (!hasForeignKey(keyConstraints, 'user_id', 'users', 'c')) {
    invalid.push(`${USER_ADMIN_NOTES_TABLE}.fkey(user_id)->users(id) ON DELETE CASCADE`);
  }
  if (!hasForeignKey(keyConstraints, 'updated_by_admin_id', 'admins', 'n')) {
    invalid.push(`${USER_ADMIN_NOTES_TABLE}.fkey(updated_by_admin_id)->admins(id) ON DELETE SET NULL`);
  }

  const { rows: constraints } = await client.query(
    `SELECT 1 FROM pg_constraint k
       JOIN pg_class r ON r.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE n.nspname = current_schema()
        AND r.relname = $1
        AND k.conname = 'user_admin_notes_content_length_check'
        AND k.contype = 'c'
        AND k.convalidated
        AND pg_get_constraintdef(k.oid) LIKE '%char_length%'
        AND pg_get_constraintdef(k.oid) LIKE '%800%'`,
    [USER_ADMIN_NOTES_TABLE]
  );
  if (constraints.length === 0) {
    invalid.push(`${USER_ADMIN_NOTES_TABLE}.user_admin_notes_content_length_check`);
  }

  if (invalid.length) {
    throw schemaError(invalid.join(', '));
  }
}

function schemaError(invalid) {
  const error = new Error(
    `User admin notes schema upgrade required: ${invalid}. ` +
      'Back up the server database, rehearse, then run backend/scripts/migrate-user-admin-notes.js --apply with DATABASE_URL. ' +
      'Startup performs no user_admin_notes backfill or column conversion.'
  );
  error.code = 'USER_ADMIN_NOTES_SCHEMA_REQUIRED';
  return error;
}
