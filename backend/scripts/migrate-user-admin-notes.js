// 学员备注显式迁移。不会被 server/db.js 自动执行。
// 用法：备份数据库并在隔离副本演练后，执行 node scripts/migrate-user-admin-notes.js --apply
// 只读取环境变量 DATABASE_URL，不读取 dotenv 或应用配置。
import { pathToFileURL } from 'node:url';

export const USER_ADMIN_NOTES_MIGRATION_SQL = `
SELECT pg_advisory_xact_lock(73281031);
CREATE TABLE IF NOT EXISTS user_admin_notes (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  content TEXT NOT NULL DEFAULT '' CONSTRAINT user_admin_notes_content_length_check CHECK (char_length(content) <= 800),
  updated_by_admin_id INTEGER REFERENCES admins(id) ON DELETE SET NULL,
  updated_by_username TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_user_admin_notes_updated_at ON user_admin_notes (updated_at DESC);
`;

export async function migrateUserAdminNotes(client) {
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query(USER_ADMIN_NOTES_MIGRATION_SQL);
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
  const { Client } = await import('pg');
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await migrateUserAdminNotes(client);
    console.log('User admin notes migration completed.');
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
