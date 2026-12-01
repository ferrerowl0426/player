// 真实 PostgreSQL 集成验证（备注）：并发 / 转班 / 无变化 / 时区迁移幂等 / 启动门禁。
//
// 范围说明：
// - 只连接本地 Docker 容器 video_player_postgres（127.0.0.1:15432, postgres/postgres），
//   并只新建专属测试数据库 vp_notes_it_*，结束时删除该库；绝不读写/备份/迁移业务库 video_player。
// - “真实并发”通过实际读写服务 user-admin-notes.js 的 writeUserAdminNote 发起（不是 HTTP 层），
//   服务用 SELECT users ... FOR UPDATE 行锁把同一学员的写入串行化；HTTP 层只是透传该服务。
// - 权限 canManageUser 用与 admin.routes.js 的 ensureAdminCanManageUser 完全一致的 SQL，
//   并复用服务传入的同一事务 client（同一快照）。
//
// 运行：node --test scripts/test-user-admin-notes-postgres.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { assertUserAdminNotesSchema } from '../src/user-admin-notes-schema.js';
import { migrateUserAdminNotes } from './migrate-user-admin-notes.js';

const { Client } = pg;
const ADMIN_DB = 'postgres';
const CONNECTION = {
  host: '127.0.0.1',
  port: 15432,
  user: 'postgres',
  password: 'postgres'
};
const TEST_DB = `vp_notes_it_${Date.now()}_${process.pid}`;
if (!/^vp_notes_it_[0-9]+_[0-9]+$/.test(TEST_DB)) throw new Error('invalid test db name');

const testUrl = `postgresql://postgres:postgres@127.0.0.1:15432/${TEST_DB}`;
let adminClient;
let dbClient;      // 测试库通用客户端（DDL/断言）
let service;       // 真实读写服务（import 时读取 process.env.DATABASE_URL）
let appDb;
let note;

test.before(async () => {
  adminClient = new Client({ ...CONNECTION, database: ADMIN_DB });
  await adminClient.connect();
  await adminClient.query(`CREATE DATABASE ${TEST_DB}`);

  dbClient = new Client({ ...CONNECTION, database: TEST_DB });
  await dbClient.connect();
  await dbClient.query(`
    CREATE TABLE users (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL DEFAULT '',
      account TEXT NOT NULL DEFAULT '',
      nickname TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      auth_version INTEGER NOT NULL DEFAULT 0,
      class_id INTEGER
    );
    CREATE TABLE admins (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL DEFAULT '',
      account TEXT NOT NULL DEFAULT '',
      nickname TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'teacher',
      status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE teaching_classes (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      teacher_id INTEGER REFERENCES admins(id) ON DELETE SET NULL
    );
    CREATE TABLE teacher_classes (
      teacher_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
      class_id INTEGER NOT NULL REFERENCES teaching_classes(id) ON DELETE CASCADE,
      PRIMARY KEY (teacher_id, class_id)
    );
    CREATE TABLE user_admin_notes (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      content TEXT NOT NULL DEFAULT '' CONSTRAINT user_admin_notes_content_length_check CHECK (char_length(content) <= 800),
      updated_by_admin_id INTEGER REFERENCES admins(id) ON DELETE SET NULL,
      updated_by_username TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_user_admin_notes_updated_at ON user_admin_notes (updated_at DESC);
    INSERT INTO admins (id, username, role) VALUES (1, 'teacherA', 'teacher'), (2, 'teacherB', 'teacher');
    INSERT INTO teaching_classes (id, name, teacher_id) VALUES (1, '一班', 1), (2, '二班', 2);
    INSERT INTO teacher_classes (teacher_id, class_id) VALUES (1, 1), (2, 2);
    INSERT INTO users (id, username, account, nickname, class_id) VALUES (1, 'student1', 's1', '学生一', 1);
  `);

  // 先在该测试库验证“真实 PG + DEFAULT CURRENT_TIMESTAMP”能通过只读门禁。
  await assertUserAdminNotesSchema(dbClient);

  // 必须在 import 服务之前设置：db.js 的 pool 在模块加载时读取 DATABASE_URL。
  process.env.DATABASE_URL = testUrl;
  service = await import('../src/user-admin-notes.js');
  appDb = await import('../src/db.js');
  note = await import('../src/user-admin-notes.js');
});

test.after(async () => {
  if (appDb) await appDb.pool.end();
  if (dbClient) await dbClient.end();
  if (adminClient) {
    await adminClient.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await adminClient.end();
  }
});

function canManage(adminId, userId) {
  // 与 admin.routes.js ensureAdminCanManageUser 一致，且使用服务传入的同一事务 client。
  return async (client) => {
    const { rows } = await client.query(
      `SELECT class_id FROM teacher_classes WHERE teacher_id = $1
       UNION
       SELECT id FROM teaching_classes WHERE teacher_id = $1`,
      [adminId]
    );
    const classIds = rows.map((row) => row.class_id || row.id);
    if (classIds.length === 0) return false;
    const result = await client.query(
      'SELECT id FROM users WHERE id = $1 AND class_id = ANY($2::int[])',
      [userId, classIds]
    );
    return result.rowCount > 0;
  };
}

async function readNoteRow() {
  const { rows } = await dbClient.query(
    'SELECT user_id, content, updated_by_username, updated_at, revision FROM user_admin_notes WHERE user_id = 1'
  );
  return rows[0];
}

test('真实 PG：新表（DEFAULT CURRENT_TIMESTAMP）通过只读门禁', async () => {
  await assert.doesNotReject(() => assertUserAdminNotesSchema(dbClient));
  const { rows } = await dbClient.query(
    "SELECT column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='user_admin_notes' AND column_name='updated_at'"
  );
  assert.equal(rows[0].column_default, 'CURRENT_TIMESTAMP', '核对真实 PG 原样存储的关键字');
});

test('真实并发：8 个写请求经实际服务串行化，只有一个成功，其余 409', async () => {
  await dbClient.query('DELETE FROM user_admin_notes WHERE user_id = 1');
  const writers = Array.from({ length: 8 }, (_, index) =>
    service.writeUserAdminNote({
      userId: 1,
      content: `writer-${index}`,
      revision: 0,
      adminId: 1,
      adminUsername: 'teacherA',
      canManageUser: canManage(1, 1)
    })
  );
  const results = await Promise.all(writers);
  const ok = results.filter((result) => result.status === 200);
  const conflict = results.filter((result) => result.status === 409);
  assert.equal(ok.length, 1, '只有一个请求应以 revision 0 写入');
  assert.equal(conflict.length, 7, '其余请求应收到版本冲突');
  assert.ok(conflict.every((result) => /重新载入/.test(result.message)));

  const row = await readNoteRow();
  assert.equal(row.revision, 1);
  assert.equal(row.content, ok[0].data.content, '最终内容必须等于唯一成功者');
  assert.equal(row.updated_by_username, 'teacherA');
  assert.ok(row.updated_at instanceof Date, 'updated_at 必须是 timestamptz');
});

test('转班：备注随学员保留，权限随班级切换；新班级老师可继续编辑', async () => {
  // 当前学员在一班，teacherA 可读、teacherB 不可读。
  const beforeA = await service.readUserAdminNote({ userId: 1, canManageUser: canManage(1, 1) });
  const beforeB = await service.readUserAdminNote({ userId: 1, canManageUser: canManage(2, 1) });
  assert.equal(beforeA.status, 200);
  assert.equal(beforeB.status, 403);

  await dbClient.query('UPDATE users SET class_id = 2 WHERE id = 1');
  const afterA = await service.readUserAdminNote({ userId: 1, canManageUser: canManage(1, 1) });
  const afterB = await service.readUserAdminNote({ userId: 1, canManageUser: canManage(2, 1) });
  assert.equal(afterA.status, 403, '转班后原班级老师失去权限');
  assert.equal(afterB.status, 200, '转班后新班级老师获得权限');
  assert.equal(afterB.data.content, beforeA.data.content, '备注内容不因转班丢失');
  assert.equal(afterB.data.revision, 1);

  const write = await service.writeUserAdminNote({
    userId: 1,
    content: '二班老师更新',
    revision: 1,
    adminId: 2,
    adminUsername: 'teacherB',
    canManageUser: canManage(2, 1)
  });
  assert.equal(write.status, 200);
  assert.equal(write.data.revision, 2);
  assert.equal(write.data.updated_by_username, 'teacherB');

  await dbClient.query('UPDATE users SET class_id = 1 WHERE id = 1');
  const restored = await service.readUserAdminNote({ userId: 1, canManageUser: canManage(1, 1) });
  assert.equal(restored.status, 200);
  assert.equal(restored.data.revision, 2, '转回原班级后仍看到同一条备注');
});

test('无变化保存：revision / 时间 / 署名全部不变，且不写库', async () => {
  const current = await service.readUserAdminNote({ userId: 1, canManageUser: canManage(1, 1) });
  const rowBefore = await readNoteRow();
  const result = await service.writeUserAdminNote({
    userId: 1,
    content: current.data.content,
    revision: current.data.revision,
    adminId: 2,
    adminUsername: 'teacherB',
    canManageUser: canManage(1, 1)
  });
  assert.equal(result.status, 200);
  assert.equal(result.data.revision, current.data.revision);
  assert.equal(result.data.updated_by_username, current.data.updated_by_username);
  assert.equal(new Date(result.data.updated_at).getTime(), new Date(current.data.updated_at).getTime());

  const rowAfter = await readNoteRow();
  assert.equal(rowAfter.revision, rowBefore.revision);
  assert.equal(rowAfter.updated_at.getTime(), rowBefore.updated_at.getTime(), 'updated_at 不应被刷新');
  assert.equal(rowAfter.updated_by_username, rowBefore.updated_by_username);
});

// ---------- 时区迁移：真实 PG 上验证默认时区与显式时区、幂等、参数安全 ----------

async function makeLegacySchema(schemaName) {
  await dbClient.query(`CREATE SCHEMA ${schemaName}`);
  const client = new Client({ ...CONNECTION, database: TEST_DB, options: `-c search_path=${schemaName}` });
  await client.connect();
  await client.query(`SET TimeZone = 'Etc/UTC'`);
  await client.query(`
    CREATE TABLE users (id INTEGER PRIMARY KEY);
    CREATE TABLE admins (id INTEGER PRIMARY KEY);
    CREATE TABLE user_admin_notes (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      content TEXT NOT NULL DEFAULT '' CONSTRAINT user_admin_notes_content_length_check CHECK (char_length(content) <= 800),
      updated_by_admin_id INTEGER REFERENCES admins(id) ON DELETE SET NULL,
      updated_by_username TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_user_admin_notes_updated_at ON user_admin_notes (updated_at DESC);
    INSERT INTO users (id) VALUES (1);
    INSERT INTO admins (id) VALUES (1);
    INSERT INTO user_admin_notes (user_id, content, updated_at)
      VALUES (1, 'legacy note', TIMESTAMP '2026-01-02 03:04:05');
  `);
  return client;
}

test('时区迁移：默认按数据库会话时区 Etc/UTC 解释，重复执行不二次平移，门禁放行', async () => {
  const client = await makeLegacySchema('legacy_default');
  try {
    assert.equal((await client.query('SHOW TimeZone')).rows[0].TimeZone, 'Etc/UTC');
    await migrateUserAdminNotes(client);
    const first = await client.query('SELECT updated_at::text AS ts FROM user_admin_notes WHERE user_id = 1');
    assert.equal(first.rows[0].ts, '2026-01-02 03:04:05+00');

    await migrateUserAdminNotes(client); // 幂等
    const second = await client.query('SELECT updated_at::text AS ts FROM user_admin_notes WHERE user_id = 1');
    assert.equal(second.rows[0].ts, '2026-01-02 03:04:05+00', '第二次执行不得再次平移 8 小时');
    const typeCheck = await client.query(
      "SELECT data_type, column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='user_admin_notes' AND column_name='updated_at'"
    );
    assert.equal(typeCheck.rows[0].data_type, 'timestamp with time zone');
    assert.equal(typeCheck.rows[0].column_default, 'CURRENT_TIMESTAMP');
    await assert.doesNotReject(() => assertUserAdminNotesSchema(client));
  } finally {
    await client.end();
  }
});

test('时区迁移：显式 legacyTimezone（有据历史时区）按参数绑定生效', async () => {
  const client = await makeLegacySchema('legacy_explicit');
  try {
    await migrateUserAdminNotes(client, { legacyTimezone: 'Asia/Shanghai' });
    const { rows } = await client.query('SELECT updated_at::text AS ts FROM user_admin_notes WHERE user_id = 1');
    assert.equal(rows[0].ts, '2026-01-01 19:04:05+00', '显式上海时区时按 UTC+8 反解挂钟时间');
  } finally {
    await client.end();
  }
});

test('时区迁移：恶意时区字符串被当作参数绑定，不拼接 SQL、不破坏表', async () => {
  const client = await makeLegacySchema('legacy_injection');
  try {
    await assert.rejects(
      () => migrateUserAdminNotes(client, {
        legacyTimezone: "UTC'); DROP SCHEMA legacy_injection CASCADE; --"
      }),
      (error) => /time zone|时区/i.test(error.message)
    );
    // 事务回滚：表仍在，旧列未变，数据不变。
    const { rows } = await client.query('SELECT updated_at::text AS ts FROM user_admin_notes WHERE user_id = 1');
    assert.equal(rows[0].ts, '2026-01-02 03:04:05');
    const typeCheck = await client.query(
      "SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='user_admin_notes' AND column_name='updated_at'"
    );
    assert.equal(typeCheck.rows[0].data_type, 'timestamp without time zone');
  } finally {
    await client.end();
  }
});
