// 作业老师昵称快照显式迁移。不会被 server/db.js 自动执行。
// 用法：备份数据库并在隔离副本演练后，执行 node scripts/migrate-assignment-teacher-snapshot.js --apply
// 只读取环境变量 DATABASE_URL，不读取 dotenv 或应用配置。
//
// 重要：本迁移只能把旧记录的空快照回填为「当前」admins.nickname。
// 历史昵称无法还原——如果老师在布置后改过昵称，回填得到的不是布置当时的昵称。
// 从迁移执行之时起，新增作业会在 INSERT 时写入快照，改名不再影响历史作业。
import { pathToFileURL } from 'node:url';

export const ASSIGNMENT_TEACHER_SNAPSHOT_MIGRATION_SQL = `
SELECT pg_advisory_xact_lock(73281032);
ALTER TABLE user_assignments ADD COLUMN IF NOT EXISTS assigned_by_nickname_snapshot TEXT NOT NULL DEFAULT '';
UPDATE user_assignments ua
   SET assigned_by_nickname_snapshot = COALESCE(NULLIF(a.nickname, ''), '老师')
  FROM admins a
 WHERE a.id = ua.assigned_by_admin_id
   AND ua.assigned_by_nickname_snapshot = '';
`;

export async function migrateAssignmentTeacherSnapshot(client) {
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query(ASSIGNMENT_TEACHER_SNAPSHOT_MIGRATION_SQL);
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
    await migrateAssignmentTeacherSnapshot(client);
    console.log('Assignment teacher nickname snapshot migration completed.');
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
