// 学员备注显式迁移。不会被 server/db.js 自动执行。
// 用法：备份数据库并在隔离副本演练后，执行 node scripts/migrate-user-admin-notes.js --apply
// 只读取环境变量 DATABASE_URL 与 USER_ADMIN_NOTES_LEGACY_TIMEZONE，不读取 dotenv 或应用配置。
// 幂等：可重复执行。旧 updated_at TIMESTAMP 是挂钟时间，按其产生时数据库的时区解释后再转成
// TIMESTAMPTZ。默认使用执行迁移会话的 current_setting('TimeZone')（本地 Docker PG 为 Etc/UTC），
// 绝不硬编码 Asia/Shanghai；只有在有据可查的历史时区不同时，才显式传入 legacyTimezone
// （函数参数或 USER_ADMIN_NOTES_LEGACY_TIMEZONE），并以 SQL 参数安全绑定。
import { pathToFileURL } from 'node:url';

export const LEGACY_TIMEZONE_ENV = 'USER_ADMIN_NOTES_LEGACY_TIMEZONE';
const LEGACY_TZ_GUC = 'user_admin_notes_migration.legacy_tz';

export const USER_ADMIN_NOTES_MIGRATION_SQL = `
SELECT pg_advisory_xact_lock(73281031);
CREATE TABLE IF NOT EXISTS user_admin_notes (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  content TEXT NOT NULL DEFAULT '' CONSTRAINT user_admin_notes_content_length_check CHECK (char_length(content) <= 800),
  updated_by_admin_id INTEGER REFERENCES admins(id) ON DELETE SET NULL,
  updated_by_username TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_user_admin_notes_updated_at ON user_admin_notes (updated_at DESC);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'user_admin_notes_content_length_check'
       AND conrelid = 'user_admin_notes'::regclass
  ) THEN
    ALTER TABLE user_admin_notes ADD CONSTRAINT user_admin_notes_content_length_check CHECK (char_length(content) <= 800);
  END IF;
END $$;
ALTER TABLE user_admin_notes ALTER COLUMN content SET DEFAULT '';
ALTER TABLE user_admin_notes ALTER COLUMN content SET NOT NULL;
ALTER TABLE user_admin_notes ALTER COLUMN updated_by_username SET DEFAULT '';
ALTER TABLE user_admin_notes ALTER COLUMN updated_by_username SET NOT NULL;
ALTER TABLE user_admin_notes ALTER COLUMN revision SET DEFAULT 0;
ALTER TABLE user_admin_notes ALTER COLUMN revision SET NOT NULL;
`;

// 只有非空字符串才是“显式历史时区”；undefined/null/空串都表示使用数据库会话时区。
// 不接受非字符串，避免把数字/对象拼进 SQL 或造成误判。
export function resolveLegacyTimezone(legacyTimezone, env = process.env) {
  const value = legacyTimezone ?? env[LEGACY_TIMEZONE_ENV];
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new Error(`${LEGACY_TIMEZONE_ENV} / legacyTimezone 必须是 IANA 时区名称字符串`);
  }
  return value;
}

export async function migrateUserAdminNotes(client, options = {}) {
  const legacyTimezone = resolveLegacyTimezone(options.legacyTimezone);

  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query(USER_ADMIN_NOTES_MIGRATION_SQL);

    // 只有旧 TIMESTAMP 列需要时区解释；已是 TIMESTAMPTZ 时不能再次 AT TIME ZONE，
    // 否则会把时刻错误地平移一次。
    const { rows } = await client.query(
      `SELECT data_type FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'user_admin_notes'
          AND column_name = 'updated_at'`
    );
    if (rows.length && rows[0].data_type === 'timestamp without time zone') {
      if (legacyTimezone) {
        // 先用参数化 SELECT 校验时区名（DDL 的 USING 表达式对无法识别的时区会
        // 静默按 UTC 处理，必须在此之前拦下拼写错误 / 注入串）。
        await client.query(
          `SELECT timestamp '2000-01-01 00:00:00' AT TIME ZONE $1`,
          [legacyTimezone]
        );
        // 时区名称经占位符绑定，绝不拼接进 SQL 文本。set_config 是普通函数调用，
        // 可用参数；DDL 中再读取该 GUC，避免 DDL 无法使用 $n 参数的限制。
        await client.query(
          `SELECT set_config($1, $2, true)`,
          [LEGACY_TZ_GUC, legacyTimezone]
        );
        // DDL 本身不接受 $n 参数；GUC 名称是代码里的固定常量，用户值只经上面的
        // set_config 参数绑定进入会话，不存在 SQL 拼接/注入面。
        await client.query(
          `ALTER TABLE user_admin_notes ALTER COLUMN updated_at TYPE TIMESTAMPTZ
           USING (updated_at AT TIME ZONE current_setting('${LEGACY_TZ_GUC}'))`
        );
      } else {
        // 无显式依据时，按旧库自身时区解释挂钟时间（本地 Docker PG 为 Etc/UTC）。
        await client.query(
          `ALTER TABLE user_admin_notes ALTER COLUMN updated_at TYPE TIMESTAMPTZ
           USING (updated_at AT TIME ZONE current_setting('TimeZone'))`
        );
      }
    }
    await client.query('ALTER TABLE user_admin_notes ALTER COLUMN updated_at SET DEFAULT CURRENT_TIMESTAMP');
    await client.query('ALTER TABLE user_admin_notes ALTER COLUMN updated_at SET NOT NULL');

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function main() {
  if (process.argv.length !== 3 || process.argv[2] !== '--apply') {
    throw new Error('Explicit --apply required; back up and rehearse in an isolated database first.');
  }
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required (not loaded from files).');
  const legacyTimezone = resolveLegacyTimezone();
  const { Client } = await import('pg');
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await migrateUserAdminNotes(client, { legacyTimezone });
    const tzDesc = legacyTimezone
      ? `explicit legacyTimezone=${legacyTimezone}`
      : "legacy values interpreted in the database session TimeZone (current_setting('TimeZone'))";
    console.log(`User admin notes migration completed. updated_at is TIMESTAMPTZ (${tzDesc}).`);
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
