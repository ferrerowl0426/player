// 学员备注专项测试：版本冲突 / 并发创建 SQL 锁顺序 / 权限（同 client）/ 无变化 /
// Unicode 码点 / 启动门禁 / 迁移时区转换。全部为 mock，不连接真实数据库。
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const SRC_DB = new URL('./db.js', import.meta.url).href;
const SRC_SERVICE = new URL('./user-admin-notes.js', import.meta.url).href;

import { assertUserAdminNotesSchema } from './user-admin-notes-schema.js';
import { migrateUserAdminNotes } from '../scripts/migrate-user-admin-notes.js';

let lastClient = null;
// NOTE_COLUMNS 的相关子查询按 updated_by_admin_id 实时取 admins.nickname。
// 用可变的 admins 映射模拟：测试可改昵称 / 删除管理员，验证子查询读的是当前值。
let admins;
function resetAdmins() {
  admins = new Map([
    [42, { username: 'teacher_zhang', nickname: '张老师' }],
    [99, { username: 'teacher_li', nickname: '李老师' }]
  ]);
}
function resolveNoteNickname(adminId) {
  const nickname = admins.get(adminId)?.nickname;
  if (typeof nickname !== 'string') return null;
  const trimmed = nickname.trim(); // 对应 BTRIM(a.nickname)
  return trimmed === '' ? null : trimmed; // 对应 NULLIF(..., '')
}
function withNickname(sql, row) {
  if (!row || !/updated_by_nickname/.test(sql)) return row;
  return { ...row, updated_by_nickname: resolveNoteNickname(row.updated_by_admin_id) };
}
const fakePool = {
  connect: async () => {
    assert.ok(!lastClient, '每个请求应各自 connect 一个 client');
    lastClient = makeClient();
    return lastClient;
  }
};

function makeClient({ userExists = true, noteRow = null, username = 'teacher_zhang' } = {}) {
  const calls = [];
  let committed = false;
  let rolledBack = false;
  let released = false;
  let currentNote = noteRow;
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (/^\s*BEGIN/.test(sql)) return {};
      if (/^\s*COMMIT/.test(sql)) { committed = true; return {}; }
      if (/^\s*ROLLBACK/.test(sql)) { rolledBack = true; return {}; }
      if (/SELECT id FROM users WHERE id = \$1 FOR UPDATE/.test(sql)) {
        return userExists ? { rows: [{ id: params[0] }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      if (/FROM user_admin_notes WHERE user_id = \$1/.test(sql)) {
        return currentNote ? { rows: [withNickname(sql, currentNote)], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      if (/SELECT username FROM admins WHERE id = \$1/.test(sql)) {
        return username ? { rows: [{ username }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      if (/INSERT INTO user_admin_notes/.test(sql)) {
        currentNote = {
          user_id: params[0], content: params[1], updated_by_admin_id: params[2],
          updated_by_username: params[3], updated_at: new Date(), revision: 1
        };
        return { rows: [withNickname(sql, currentNote)], rowCount: 1 };
      }
      if (/UPDATE user_admin_notes/.test(sql)) {
        currentNote = {
          ...currentNote, content: params[1], updated_by_admin_id: params[2],
          updated_by_username: params[3], updated_at: new Date(), revision: currentNote.revision + 1
        };
        return { rows: [withNickname(sql, currentNote)], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() { released = true; }
  };
  client._calls = calls;
  client._committed = () => committed;
  client._rolledBack = () => rolledBack;
  client._released = () => released;
  return client;
}

let service;
test.before(async () => {
  mock.module(SRC_DB, { namedExports: { pool: fakePool } });
  service = await import(SRC_SERVICE);
});
test.after(() => { mock.reset(); });

beforeEach(() => {
  lastClient = null;
  resetAdmins();
});

function allowAll(client) {
  assert.ok(client._calls, 'canManageUser 必须拿到事务 client');
  return true;
}

function existingNote(overrides = {}) {
  return {
    user_id: 7,
    content: 'old',
    updated_by_admin_id: 99,
    updated_by_username: 'teacher_li',
    updated_at: new Date('2026-01-01T00:00:00Z'),
    revision: 3,
    ...overrides
  };
}

function idx(client, pattern) {
  return client._calls.findIndex((call) => pattern.test(call.sql));
}

// ---------- 内容归一化 / Unicode 码点 ----------

test('CRLF/CR 归一为 LF，全空白归一为空串', async () => {
  assert.equal(service.normalizeNoteContent('a\r\nb\rc'), 'a\nb\nc');
  assert.equal(service.normalizeNoteContent(' \t\r\n '), '');
  assert.equal(service.normalizeNoteContent(' '.repeat(801)), '', '全空白先归空，与前端口径一致');
  assert.equal(service.normalizeNoteContent('  你好  '), '  你好  ');
});

test('800 码点（含代理对）可保存，801 码点与非字符串被拒绝', async () => {
  const ok = await service.writeUserAdminNote({
    userId: 7,
    content: '😀'.repeat(800),
    revision: 0,
    adminId: 42,
    adminUsername: 'teacher_zhang',
    canManageUser: allowAll
  });
  assert.equal(ok.status, 200);
  const insert = lastClient._calls[idx(lastClient, /INSERT INTO user_admin_notes/)];
  assert.equal(Array.from(insert.params[1]).length, 800, '按码点计数，不按 UTF-16 单元');
  assert.equal(insert.params[1], '😀'.repeat(800));

  await assert.rejects(
    () => service.writeUserAdminNote({ userId: 7, content: '😀'.repeat(801), revision: 0, adminId: 42, adminUsername: 'teacher_zhang', canManageUser: allowAll }),
    (error) => error.code === 'USER_ADMIN_NOTE_VALIDATION' && error.message.includes('800')
  );
  await assert.rejects(
    () => service.writeUserAdminNote({ userId: 7, content: 123, revision: 0, adminId: 42, adminUsername: 'teacher_zhang', canManageUser: allowAll }),
    (error) => error.code === 'USER_ADMIN_NOTE_VALIDATION'
  );
});

// ---------- revision 必填且严格 ----------

test('revision 必填：缺失/字符串/负数/小数/越界均拒绝', async () => {
  for (const revision of [undefined, null, '0', -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN]) {
    await assert.rejects(
      () => service.writeUserAdminNote({ userId: 7, content: 'hi', revision, adminId: 42, adminUsername: 'teacher_zhang', canManageUser: allowAll }),
      (error) => error.code === 'USER_ADMIN_NOTE_VALIDATION' && error.message.includes('版本'),
      `revision=${String(revision)} 应被拒绝`
    );
  }
  assert.equal(lastClient, null, '校验失败不应占用连接');
});

// ---------- 并发创建：锁顺序 / 同 client / 署名 ----------

test('首次保存：BEGIN → users FOR UPDATE → 同 client 权限校验 → 读版本 → INSERT', async () => {
  const result = await service.writeUserAdminNote({
    userId: 7,
    content: 'hello',
    revision: 0,
    adminId: 42,
    adminUsername: 'teacher_zhang',
    canManageUser: async (client) => {
      await client.query('SELECT class_id FROM teacher_classes WHERE teacher_id = $1', [42]);
      return true;
    }
  });

  assert.equal(result.status, 200);
  assert.equal(result.data.revision, 1);
  // 保留账号快照供回退显示；昵称走 updated_by_nickname 展示，二者不再互相替代。
  assert.equal(result.data.updated_by_username, 'teacher_zhang', '保留账号快照 updated_by_username');
  assert.equal(result.data.updated_by_nickname, '张老师', 'INSERT RETURNING 立即带上当前昵称');
  const lockIdx = idx(lastClient, /FROM users[\s\S]*FOR UPDATE/);
  const permIdx = idx(lastClient, /FROM teacher_classes/);
  const readIdx = idx(lastClient, /FROM user_admin_notes WHERE user_id/);
  const writeIdx = idx(lastClient, /INSERT INTO user_admin_notes/);
  const commitIdx = idx(lastClient, /^\s*COMMIT/);
  assert.equal(idx(lastClient, /^\s*BEGIN/), 0);
  assert.ok(lockIdx > 0 && permIdx > lockIdx && readIdx > permIdx && writeIdx > readIdx && commitIdx > writeIdx,
    `锁顺序错误：lock=${lockIdx} perm=${permIdx} read=${readIdx} write=${writeIdx} commit=${commitIdx}`);
  assert.ok(lastClient._committed());
  assert.ok(!lastClient._rolledBack());
  assert.ok(lastClient._released());
  // 绝不触碰作业昵称快照
  assert.ok(lastClient._calls.every((call) => !/user_assignments/.test(call.sql)));
});

test('req.admin.username 缺失时，在同一 client 查询 admins.username 署名', async () => {
  const result = await service.writeUserAdminNote({
    userId: 7,
    content: 'hello',
    revision: 0,
    adminId: 42,
    adminUsername: undefined,
    canManageUser: allowAll
  });
  assert.equal(result.data.updated_by_username, 'teacher_zhang');
  assert.equal(result.data.updated_by_nickname, '张老师', '账号回退查询不影响昵称子查询');
  assert.ok(idx(lastClient, /SELECT username FROM admins WHERE id = \$1/) > 0);
});

// ---------- 版本冲突 / 无变化 ----------

test('版本不匹配 → 409，不写入、不提交', async () => {
  fakePool.connect = async () => {
    lastClient = makeClient({ noteRow: existingNote() });
    return lastClient;
  };
  const result = await service.writeUserAdminNote({
    userId: 7,
    content: 'new',
    revision: 2,
    adminId: 42,
    adminUsername: 'teacher_zhang',
    canManageUser: allowAll
  });
  assert.equal(result.status, 409);
  assert.ok(result.message.includes('重新载入'));
  assert.equal(idx(lastClient, /INSERT INTO user_admin_notes/), -1);
  assert.equal(idx(lastClient, /UPDATE user_admin_notes/), -1);
  fakePool.connect = async () => {
    lastClient = makeClient();
    return lastClient;
  };
});

test('同内容保存 → 不写库，时间/署名账号/署名身份/昵称/revision 全部不变', async () => {
  // 原记录署名人是管理员 99（李老师），本次却以 42（张老师）身份提交同内容。
  const original = existingNote({ content: 'same text', updated_by_admin_id: 99, updated_by_username: 'teacher_li' });
  fakePool.connect = async () => {
    lastClient = makeClient({ noteRow: original });
    return lastClient;
  };
  const result = await service.writeUserAdminNote({
    userId: 7,
    content: 'same text',
    revision: 3,
    adminId: 42,
    adminUsername: 'teacher_zhang',
    canManageUser: allowAll
  });
  assert.equal(result.status, 200);
  // 子查询仍按原 updated_by_admin_id=99 读当前昵称，不因本次提交人改变。
  assert.deepEqual(result.data, { ...original, updated_by_nickname: '李老师' });
  assert.equal(idx(lastClient, /INSERT INTO user_admin_notes/), -1);
  assert.equal(idx(lastClient, /UPDATE user_admin_notes/), -1);
  assert.equal(result.data.updated_at, original.updated_at, '同内容不更新时间');
  assert.equal(result.data.updated_by_admin_id, 99, '同内容不改署名身份');
  assert.equal(result.data.updated_by_username, 'teacher_li', '账号快照保持不变');
  assert.equal(result.data.updated_by_nickname, '李老师', '昵称仍为原署名人的当前昵称');
  assert.equal(result.data.revision, 3, '同内容不递增 revision');
  fakePool.connect = async () => {
    lastClient = makeClient();
    return lastClient;
  };
});

// ---------- 权限 / 学员存在性 ----------

test('权限拒绝 → 403，回滚且不读备注、不写入', async () => {
  let checked = false;
  const result = await service.readUserAdminNote({
    userId: 7,
    canManageUser: (client) => {
      checked = true;
      assert.ok(client._calls);
      return false;
    }
  });
  assert.equal(result.status, 403);
  assert.ok(checked);
  assert.equal(idx(lastClient, /FROM user_admin_notes/), -1);
  assert.ok(lastClient._rolledBack());
  assert.ok(lastClient._released());
});

test('学员不存在 → 404，锁行后即回滚，不做权限校验或写入', async () => {
  let checked = false;
  fakePool.connect = async () => {
    lastClient = makeClient({ userExists: false });
    return lastClient;
  };
  const result = await service.writeUserAdminNote({
    userId: 7,
    content: 'x',
    revision: 0,
    adminId: 42,
    adminUsername: 'teacher_zhang',
    canManageUser: () => { checked = true; return true; }
  });
  assert.equal(result.status, 404);
  assert.equal(checked, false);
  assert.ok(lastClient._rolledBack());
  fakePool.connect = async () => {
    lastClient = makeClient();
    return lastClient;
  };
});

test('GET 返回独立备注记录（无记录时 revision 0），不依赖作业列表', async () => {
  const result = await service.readUserAdminNote({ userId: 7, canManageUser: allowAll });
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, {
    user_id: 7, content: '', updated_by_username: '', updated_by_nickname: null, updated_at: null, revision: 0
  });
  assert.equal(idx(lastClient, /FROM user_assignments/), -1);
});

// ---------- updated_by_nickname 当前昵称子查询 ----------

test('已有记录读取 admins 当前昵称，而非写入时的快照', async () => {
  fakePool.connect = async () => {
    lastClient = makeClient({ noteRow: existingNote({ updated_by_admin_id: 42, updated_by_username: 'teacher_zhang' }) });
    return lastClient;
  };
  const first = await service.readUserAdminNote({ userId: 7, canManageUser: allowAll });
  assert.equal(first.status, 200);
  assert.equal(first.data.updated_by_nickname, '张老师');
  assert.equal(first.data.updated_by_username, 'teacher_zhang', '账号快照仍保留');

  // 管理员改名后再读一次：昵称必须跟着admins当前值走，不能被记录里的旧值固化。
  admins.get(42).nickname = '张老师改名';
  lastClient = null;
  const second = await service.readUserAdminNote({ userId: 7, canManageUser: allowAll });
  assert.equal(second.data.updated_by_nickname, '张老师改名', '相关子查询读当前昵称');
  assert.equal(second.data.updated_by_username, 'teacher_zhang', '账号快照不随昵称变化');
  fakePool.connect = async () => {
    lastClient = makeClient();
    return lastClient;
  };
});

test('保存立即返回昵称：INSERT / UPDATE 的 RETURNING 都带当前昵称', async () => {
  const created = await service.writeUserAdminNote({
    userId: 7, content: 'first', revision: 0, adminId: 42,
    adminUsername: 'teacher_zhang', canManageUser: allowAll
  });
  assert.equal(created.status, 200);
  assert.equal(created.data.updated_by_nickname, '张老师', 'INSERT RETURNING 立即带当前昵称');
  assert.equal(created.data.updated_by_username, 'teacher_zhang', '账号快照同步为本次保存人');

  lastClient = null;
  fakePool.connect = async () => {
    lastClient = makeClient({ noteRow: existingNote({ content: 'old', updated_by_admin_id: 42, updated_by_username: 'teacher_zhang', revision: 3 }) });
    return lastClient;
  };
  const updated = await service.writeUserAdminNote({
    userId: 7, content: 'new', revision: 3, adminId: 42,
    adminUsername: 'teacher_zhang', canManageUser: allowAll
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.revision, 4);
  assert.equal(updated.data.updated_by_nickname, '张老师', 'UPDATE RETURNING 立即带当前昵称');
  assert.equal(updated.data.updated_by_username, 'teacher_zhang');
  fakePool.connect = async () => {
    lastClient = makeClient();
    return lastClient;
  };
});

test('空昵称 / 管理员已删除：updated_by_nickname 为 null，保留账号快照供前端回退', async () => {
  const noteRow = existingNote({ updated_by_admin_id: 42, updated_by_username: 'teacher_zhang' });
  fakePool.connect = async () => {
    lastClient = makeClient({ noteRow });
    return lastClient;
  };

  // 昵称全空白：BTRIM 后 NULLIF 归 null，账号快照仍在。
  admins.set(42, { username: 'teacher_zhang', nickname: '   ' });
  const empty = await service.readUserAdminNote({ userId: 7, canManageUser: allowAll });
  assert.equal(empty.data.updated_by_nickname, null);
  assert.equal(empty.data.updated_by_username, 'teacher_zhang');

  // 署名管理员已被删除：相关子查询取不到行，同样回退到账号快照。
  lastClient = null;
  admins.delete(42);
  const deleted = await service.readUserAdminNote({ userId: 7, canManageUser: allowAll });
  assert.equal(deleted.data.updated_by_nickname, null, '管理员已删除时无昵称');
  assert.equal(deleted.data.updated_by_username, 'teacher_zhang', '账号快照仍在，前端可回退显示');
  fakePool.connect = async () => {
    lastClient = makeClient();
    return lastClient;
  };
});

// ---------- 只读 schema 门禁 ----------

function schemaClient({ columns = null, hasTable = true, hasConstraint = true, keyConstraints = null } = {}) {
  const valid = [
    { column_name: 'user_id', data_type: 'integer', is_nullable: 'NO', column_default: null },
    { column_name: 'content', data_type: 'text', is_nullable: 'NO', column_default: "''::text" },
    { column_name: 'updated_by_admin_id', data_type: 'integer', is_nullable: 'YES', column_default: null },
    { column_name: 'updated_by_username', data_type: 'text', is_nullable: 'NO', column_default: "''::text" },
    { column_name: 'updated_at', data_type: 'timestamp with time zone', is_nullable: 'NO', column_default: "'now()'::timestamp with time zone" },
    { column_name: 'revision', data_type: 'integer', is_nullable: 'NO', column_default: '0' }
  ];
  const validKeys = [
    { contype: 'p', confdeltype: ' ', columns: ['user_id'], ref_columns: null, ref_table: null },
    { contype: 'f', confdeltype: 'c', columns: ['user_id'], ref_columns: ['id'], ref_table: 'users' },
    { contype: 'f', confdeltype: 'n', columns: ['updated_by_admin_id'], ref_columns: ['id'], ref_table: 'admins' }
  ];
  return {
    async query(sql) {
      if (/information_schema\.tables t\s+LEFT JOIN information_schema\.columns/.test(sql)) {
        return { rows: !hasTable ? [] : (columns || valid).map((column) => ({ table_name: 'user_admin_notes', ...column })) };
      }
      if (/contype IN \('p', 'f'\)/.test(sql)) {
        return { rows: keyConstraints === null ? validKeys : keyConstraints };
      }
      if (/pg_constraint/.test(sql)) return { rows: hasConstraint ? [{ ok: 1 }] : [] };
      if (/information_schema\.tables/.test(sql)) return { rows: [] };
      return { rows: [] };
    }
  };
}

test('门禁：结构正确放行；旧 TIMESTAMP / 缺列 / 缺表 / 缺约束均要求显式迁移', async () => {
  await assert.doesNotReject(() => assertUserAdminNotesSchema(schemaClient()));

  const oldType = [
    { column_name: 'user_id', data_type: 'integer', is_nullable: 'NO', column_default: null },
    { column_name: 'content', data_type: 'text', is_nullable: 'NO', column_default: "''::text" },
    { column_name: 'updated_by_admin_id', data_type: 'integer', is_nullable: 'YES', column_default: null },
    { column_name: 'updated_by_username', data_type: 'text', is_nullable: 'NO', column_default: "''::text" },
    { column_name: 'updated_at', data_type: 'timestamp without time zone', is_nullable: 'NO', column_default: "'now()'::timestamp without time zone" },
    { column_name: 'revision', data_type: 'integer', is_nullable: 'NO', column_default: '0' }
  ];
  await assert.rejects(
    () => assertUserAdminNotesSchema(schemaClient({ columns: oldType })),
    (error) => error.code === 'USER_ADMIN_NOTES_SCHEMA_REQUIRED' && error.message.includes('updated_at')
  );
  await assert.rejects(
    () => assertUserAdminNotesSchema(schemaClient({ columns: oldType.slice(1) })),
    (error) => error.code === 'USER_ADMIN_NOTES_SCHEMA_REQUIRED'
  );
  await assert.rejects(
    () => assertUserAdminNotesSchema(schemaClient({ hasTable: false })),
    (error) => error.code === 'USER_ADMIN_NOTES_SCHEMA_REQUIRED' && error.message.includes('缺')
  );
  await assert.rejects(
    () => assertUserAdminNotesSchema(schemaClient({ hasConstraint: false })),
    (error) => error.code === 'USER_ADMIN_NOTES_SCHEMA_REQUIRED'
  );
  await assert.doesNotReject(() => assertUserAdminNotesSchema(schemaClient({ hasTable: false }), { allowEmpty: true }));
});

test('门禁：真实 PG 会把 DEFAULT CURRENT_TIMESTAMP 原样存为 CURRENT_TIMESTAMP，应放行', async () => {
  const columns = [
    { column_name: 'user_id', data_type: 'integer', is_nullable: 'NO', column_default: null },
    { column_name: 'content', data_type: 'text', is_nullable: 'NO', column_default: "''::text" },
    { column_name: 'updated_by_admin_id', data_type: 'integer', is_nullable: 'YES', column_default: null },
    { column_name: 'updated_by_username', data_type: 'text', is_nullable: 'NO', column_default: "''::text" },
    { column_name: 'updated_at', data_type: 'timestamp with time zone', is_nullable: 'NO', column_default: 'CURRENT_TIMESTAMP' },
    { column_name: 'revision', data_type: 'integer', is_nullable: 'NO', column_default: '0' }
  ];
  await assert.doesNotReject(() => assertUserAdminNotesSchema(schemaClient({ columns })));
});

test('门禁：主键/外键严格校验，缺主键、错级联、错引用表均要求显式迁移', async () => {
  const missingPk = [
    { contype: 'f', confdeltype: 'c', columns: ['user_id'], ref_columns: ['id'], ref_table: 'users' },
    { contype: 'f', confdeltype: 'n', columns: ['updated_by_admin_id'], ref_columns: ['id'], ref_table: 'admins' }
  ];
  await assert.rejects(
    () => assertUserAdminNotesSchema(schemaClient({ keyConstraints: missingPk })),
    (error) => error.code === 'USER_ADMIN_NOTES_SCHEMA_REQUIRED' && error.message.includes('pkey')
  );

  const wrongCascade = [
    { contype: 'p', confdeltype: ' ', columns: ['user_id'], ref_columns: null, ref_table: null },
    { contype: 'f', confdeltype: 'a', columns: ['user_id'], ref_columns: ['id'], ref_table: 'users' },
    { contype: 'f', confdeltype: 'n', columns: ['updated_by_admin_id'], ref_columns: ['id'], ref_table: 'admins' }
  ];
  await assert.rejects(
    () => assertUserAdminNotesSchema(schemaClient({ keyConstraints: wrongCascade })),
    (error) => error.code === 'USER_ADMIN_NOTES_SCHEMA_REQUIRED' && error.message.includes('fkey(user_id)')
  );

  const wrongTable = [
    { contype: 'p', confdeltype: ' ', columns: ['user_id'], ref_columns: null, ref_table: null },
    { contype: 'f', confdeltype: 'c', columns: ['user_id'], ref_columns: ['id'], ref_table: 'users' },
    { contype: 'f', confdeltype: 'n', columns: ['updated_by_admin_id'], ref_columns: ['id'], ref_table: 'teachers' }
  ];
  await assert.rejects(
    () => assertUserAdminNotesSchema(schemaClient({ keyConstraints: wrongTable })),
    (error) => error.code === 'USER_ADMIN_NOTES_SCHEMA_REQUIRED' && error.message.includes('updated_by_admin_id')
  );
});

// ---------- 迁移幂等 / 时区转换 ----------

function migrationClient(dataType) {
  const calls = [];
  return {
    async query(sql, params) {
      calls.push({ sql, params });
      if (/information_schema\.columns/.test(sql)) return { rows: [{ data_type: dataType }] };
      return {};
    },
    _calls: calls
  };
}

test('迁移：旧 TIMESTAMP 默认按数据库会话时区解释，禁止硬编码 Asia/Shanghai', async () => {
  const legacy = migrationClient('timestamp without time zone');
  await migrateUserAdminNotes(legacy);
  assert.ok(legacy._calls.some((call) => /AT TIME ZONE current_setting\('TimeZone'\)/.test(call.sql)));
  assert.ok(legacy._calls.every((call) => !/Asia\/Shanghai/.test(call.sql)), 'SQL 文本不得出现无依据的上海时区');
  assert.ok(!legacy._calls.some((call) => /set_config/.test(call.sql)), '无显式时区时不应设置 legacy GUC');
  assert.ok(legacy._calls.some((call) => /^\s*BEGIN/.test(call.sql)));
  assert.ok(legacy._calls.some((call) => /^\s*COMMIT/.test(call.sql)));
  assert.ok(legacy._calls.some((call) => /updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP/.test(call.sql)));
});

test('迁移：显式 legacyTimezone 仅经参数绑定进入 set_config，DDL 不拼接用户值', async () => {
  const legacy = migrationClient('timestamp without time zone');
  await migrateUserAdminNotes(legacy, { legacyTimezone: 'Asia/Shanghai' });
  const validateCall = legacy._calls.find((call) => /AT TIME ZONE \$1/.test(call.sql));
  assert.deepEqual(validateCall.params, ['Asia/Shanghai'], '时区必须先经参数化校验');
  const setCall = legacy._calls.find((call) => /set_config/.test(call.sql));
  assert.ok(setCall, '应通过 set_config 绑定显式时区');
  assert.deepEqual(setCall.params, ['user_admin_notes_migration.legacy_tz', 'Asia/Shanghai']);
  assert.ok(legacy._calls.some((call) =>
    /AT TIME ZONE current_setting\('user_admin_notes_migration\.legacy_tz'\)/.test(call.sql)
  ));
  assert.ok(legacy._calls.every((call) => !/Asia\/Shanghai/.test(call.sql)), '时区值不得出现在 SQL 文本中');
});

test('迁移：USER_ADMIN_NOTES_LEGACY_TIMEZONE env 生效，且非法类型在事务前拒绝', async () => {
  const previous = process.env.USER_ADMIN_NOTES_LEGACY_TIMEZONE;
  process.env.USER_ADMIN_NOTES_LEGACY_TIMEZONE = 'Etc/GMT+8';
  try {
    const legacy = migrationClient('timestamp without time zone');
    await migrateUserAdminNotes(legacy);
    const setCall = legacy._calls.find((call) => /set_config/.test(call.sql));
    assert.deepEqual(setCall.params, ['user_admin_notes_migration.legacy_tz', 'Etc/GMT+8']);
  } finally {
    if (previous === undefined) delete process.env.USER_ADMIN_NOTES_LEGACY_TIMEZONE;
    else process.env.USER_ADMIN_NOTES_LEGACY_TIMEZONE = previous;
  }
  const bad = migrationClient('timestamp without time zone');
  await assert.rejects(
    () => migrateUserAdminNotes(bad, { legacyTimezone: 123 }),
    /时区名称字符串/
  );
  assert.equal(bad._calls.length, 0, '非法时区应在 BEGIN 之前被拒绝');
});

test('迁移幂等：已是 TIMESTAMPTZ 不重复转换、不重复平移时刻', async () => {
  const modern = migrationClient('timestamp with time zone');
  await migrateUserAdminNotes(modern);
  assert.ok(!modern._calls.some((call) => /AT TIME ZONE/.test(call.sql)), '重复执行不得二次平移时刻');
  assert.ok(modern._calls.some((call) => /^\s*COMMIT/.test(call.sql)));
});
