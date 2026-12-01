// 学生端（Web /me、小程序 /me 与登录序列化）绝不输出管理员备注字段。
// 即使查询行因 Join/SELECT * 意外带入备注列，白名单序列化也必须把它们丢弃。
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const SRC_DB = new URL('./db.js', import.meta.url).href;

const NOTE_SECRET = 'SECRET_ADMIN_NOTE_SHOULD_NOT_LEAK';
const craftedRow = {
  id: 7,
  username: 'student7',
  account: 's7',
  nickname: '学生七',
  status: 'active',
  is_active: true,
  auth_version: 0,
  class_id: 3,
  class_name: '三年级',
  teacher_name: '王老师',
  // 意外带入的备注字段（模拟 SELECT * / 误加 Join），必须在学生端被丢弃。
  content: NOTE_SECRET,
  note: NOTE_SECRET,
  admin_note: NOTE_SECRET,
  note_content: NOTE_SECRET,
  updated_by_username: 'teacher_zhang',
  updated_by_admin_id: 42,
  updated_at: new Date('2026-01-01T00:00:00Z'),
  revision: 9
};

const state = { queries: [] };
const fakePool = {
  async query(sql) {
    state.queries.push(sql);
    if (/FROM users u\s+LEFT JOIN teaching_classes/.test(sql)) {
      return { rows: [craftedRow], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }
};

let miniprogramAuth;
let userAuth;
test.before(async () => {
  mock.module(SRC_DB, { namedExports: { pool: fakePool } });
  miniprogramAuth = await import('./miniprogram.auth.js');
  userAuth = await import('./user-auth.routes.js');
});
test.after(() => { mock.reset(); });
test.beforeEach(() => { state.queries = []; });

function assertNoNoteLeak(output) {
  const text = JSON.stringify(output);
  assert.ok(!text.includes(NOTE_SECRET), '输出中不得出现备注内容');
  for (const key of ['content', 'note', 'adminNote', 'admin_note', 'noteContent', 'note_content',
    'updatedByUsername', 'updated_by_username', 'updatedByAdminId', 'updated_by_admin_id',
    'revision', 'updatedAt', 'updated_at']) {
    assert.equal(Object.hasOwn(output, key), false, `输出不得包含备注字段 ${key}`);
  }
}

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
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; }
  };
}

test('小程序 serializeStudent 白名单丢弃意外带入的备注列', () => {
  const student = miniprogramAuth.serializeStudent(craftedRow);
  assertNoNoteLeak(student);
  assert.equal(student.id, '7');
  assert.equal(student.classId, '3');
});

test('小程序 /me 输出的学生对象无备注字段', async () => {
  const { miniprogramRouter } = await import('./miniprogram.routes.js');
  const handler = extractHandler(miniprogramRouter, '/me', 'get');
  const res = makeRes();
  await handler({ student: miniprogramAuth.serializeStudent(craftedRow) }, res, () => {});
  assertNoNoteLeak(res.body.data.student);
});

test('学生 Web /me：SQL 不查询备注表，响应无备注字段', async () => {
  const handler = extractHandler(userAuth.userAuthRouter, '/me', 'get');
  const res = makeRes();
  await handler({ user: { userId: 7 } }, res, (error) => { throw error; });
  assert.equal(res.statusCode, 200);
  assert.ok(state.queries.every((sql) => !/user_admin_notes/.test(sql)), '学生 Web /me 不得查询备注表');
  assertNoNoteLeak(res.body.data);
});
