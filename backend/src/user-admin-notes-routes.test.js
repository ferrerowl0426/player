// 备注 HTTP 路由契约：校验失败 400 / 冲突 409 / 权限 403 / 成功 200；
// 作业列表不再读取 user_admin_notes，备注 GET 失败不会拖累历史作业。
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const SRC_DB = new URL('./db.js', import.meta.url).href;
const SRC_ADMIN = new URL('./admin.routes.js', import.meta.url).href;

let state;
const fakePool = {
  connect: async () => makeClient(),
  async query(sql, params) {
    state.poolQueries.push(sql);
    if (/FROM users[\s\S]*WHERE id = \$1/.test(sql)) {
      return { rows: [{ id: params[0], username: 'u7', nickname: 'U', class_id: 1, is_active: true, is_marked: false, created_at: new Date() }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }
};

// NOTE_COLUMNS 的相关子查询按 updated_by_admin_id 实时取 admins.nickname。
function noteWithNickname(sql, row) {
  if (!row || !/updated_by_nickname/.test(sql)) return row;
  const nickname = state.admins.get(row.updated_by_admin_id)?.nickname;
  const trimmed = typeof nickname === 'string' ? nickname.trim() : '';
  return { ...row, updated_by_nickname: trimmed === '' ? null : trimmed };
}

function makeClient() {
  const calls = [];
  const note = state.noteRow;
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      state.clientQueries.push(sql);
      if (/^\s*BEGIN|^\s*COMMIT|^\s*ROLLBACK/.test(sql)) return {};
      if (/SELECT id FROM users WHERE id = \$1 FOR UPDATE/.test(sql)) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (/FROM teacher_classes/.test(sql)) return { rows: [], rowCount: 0 }; // 老师无带班
      if (/FROM user_admin_notes WHERE user_id = \$1/.test(sql)) return note ? { rows: [noteWithNickname(sql, note)], rowCount: 1 } : { rows: [], rowCount: 0 };
      if (/INSERT INTO user_admin_notes/.test(sql)) return { rows: [noteWithNickname(sql, { user_id: params[0], content: params[1], updated_by_admin_id: params[2], updated_by_username: params[3], updated_at: new Date(), revision: 1 })], rowCount: 1 };
      if (/UPDATE user_admin_notes/.test(sql)) return { rows: [noteWithNickname(sql, { ...note, content: params[1], updated_by_admin_id: params[2], updated_by_username: params[3], revision: note.revision + 1 })], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
    release() {}
  };
  state.lastClient = client;
  return client;
}

let mod;
test.before(async () => {
  mock.module(SRC_DB, { namedExports: { pool: fakePool } });
  mod = await import(SRC_ADMIN);
});
test.after(() => { mock.reset(); });

beforeEach(() => {
  state = {
    noteRow: null,
    poolQueries: [],
    clientQueries: [],
    lastClient: null,
    admins: new Map([[42, { username: 'teacher_zhang', nickname: '张老师' }]])
  };
});

function extractHandler(router, path, method) {
  for (const layer of router.stack) {
    const route = layer.route;
    if (route && route.path === path && route.methods[method]) {
      return route.stack[route.stack.length - 1].handle;
    }
  }
  throw new Error(`handler ${method.toUpperCase()} ${path} not found`);
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    set(name, value) { this.headers[name] = value; return this; },
    json(value) { this.body = value; return this; }
  };
}

const adminReq = (body) => ({
  params: { userId: '7' },
  admin: { adminId: 42, username: 'teacher_zhang', role: 'super_admin' },
  body
});

test('PUT revision 缺失 / 非安全整数 → 400', async () => {
  const handler = extractHandler(mod.adminRouter, '/users/:userId/note', 'put');
  for (const revision of [undefined, null, '0', -1, 1.5]) {
    const res = makeRes();
    await handler(adminReq({ content: 'hi', revision }), res, (error) => { throw error; });
    assert.equal(res.statusCode, 400, `revision=${String(revision)} 应 400`);
    assert.match(res.body.message, /版本/);
  }
  assert.equal(state.lastClient, null, '校验失败不应开启事务');
});

test('PUT 版本冲突 → 409，不写入', async () => {
  state.noteRow = { user_id: 7, content: 'old', updated_by_username: 'teacher_li', updated_at: new Date(), revision: 3 };
  const handler = extractHandler(mod.adminRouter, '/users/:userId/note', 'put');
  const res = makeRes();
  await handler(adminReq({ content: 'new', revision: 2 }), res, (error) => { throw error; });
  assert.equal(res.statusCode, 409);
  assert.ok(!state.clientQueries.some((sql) => /INSERT INTO|UPDATE user_admin_notes/.test(sql)));
});

test('PUT 非超管且无带班 → 403', async () => {
  const handler = extractHandler(mod.adminRouter, '/users/:userId/note', 'put');
  const res = makeRes();
  const req = adminReq({ content: 'new', revision: 0 });
  req.admin.role = 'teacher';
  await handler(req, res, (error) => { throw error; });
  assert.equal(res.statusCode, 403);
  assert.match(res.body.message, /无权修改/);
});

test('GET 成功返回独立备注，带 no-store，昵称取 admins 当前值', async () => {
  state.noteRow = { user_id: 7, content: 'note', updated_by_admin_id: 42, updated_by_username: 'teacher_zhang', updated_at: new Date(), revision: 2 };
  const handler = extractHandler(mod.adminRouter, '/users/:userId/note', 'get');
  const res = makeRes();
  await handler(adminReq(), res, (error) => { throw error; });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.content, 'note');
  assert.equal(res.body.data.updated_by_username, 'teacher_zhang', '保留账号快照');
  assert.equal(res.body.data.updated_by_nickname, '张老师', '昵称走当前值，非快照替代账号');
  assert.equal(res.headers['Cache-Control'], 'no-store');
});

test('PUT 保存立即返回昵称，并保留账号快照', async () => {
  const handler = extractHandler(mod.adminRouter, '/users/:userId/note', 'put');
  const res = makeRes();
  await handler(adminReq({ content: 'new', revision: 0 }), res, (error) => { throw error; });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.updated_by_username, 'teacher_zhang', '保留账号快照 updated_by_username');
  assert.equal(res.body.data.updated_by_nickname, '张老师', 'INSERT RETURNING 立即带当前昵称');
});

test('PUT 空昵称 / 管理员已删除：昵称回退到账号快照', async () => {
  const handler = extractHandler(mod.adminRouter, '/users/:userId/note', 'put');

  state.admins.set(42, { username: 'teacher_zhang', nickname: '   ' });
  const empty = makeRes();
  await handler(adminReq({ content: 'new', revision: 0 }), empty, (error) => { throw error; });
  assert.equal(empty.statusCode, 200);
  assert.equal(empty.body.data.updated_by_nickname, null);
  assert.equal(empty.body.data.updated_by_username, 'teacher_zhang', '账号快照仍在，供前端回退');

  state.admins.delete(42);
  const deleted = makeRes();
  await handler(adminReq({ content: 'new2', revision: 0 }), deleted, (error) => { throw error; });
  assert.equal(deleted.statusCode, 200);
  assert.equal(deleted.body.data.updated_by_nickname, null, '管理员已删除时子查询无昵称');
  assert.equal(deleted.body.data.updated_by_username, 'teacher_zhang', '账号快照仍在');
});

test('GET /me 响应包含当前管理员昵称', async () => {
  const handler = extractHandler(mod.adminRouter, '/me', 'get');
  const res = makeRes();
  const req = { admin: { adminId: 42, username: 'teacher_zhang', nickname: '张老师', role: 'super_admin', status: 'active' } };
  await handler(req, res, (error) => { throw error; });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.nickname, '张老师');
  assert.equal(res.body.data.username, 'teacher_zhang');
});

test('作业列表不再读取备注表，响应不含 note 字段', async () => {
  const handler = extractHandler(mod.adminRouter, '/users/:userId/assignments', 'get');
  const res = makeRes();
  await handler(adminReq(), res, (error) => { throw error; });
  assert.equal(res.statusCode, 200);
  assert.ok(!state.poolQueries.some((sql) => /user_admin_notes/.test(sql)), '作业列表不得查询备注表');
  assert.equal(Object.hasOwn(res.body.data, 'note'), false);
  assert.ok(Array.isArray(res.body.data.operations));
});
