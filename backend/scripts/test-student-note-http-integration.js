// 学员备注“最终响应不泄露”的真实 HTTP 集成验证。
//
// 安全边界：
// - 只连接本地 127.0.0.1:15432 的 postgres/postgres，只 CREATE/DROP 一个专属库
//   vp_notes_http_it_*；绝不连接、读写、迁移业务库 video_player。
// - 用真实 Express app 挂载真实 admin/user/miniprogram router、真实 pg pool、
//   真实 HTTP fetch；不 mock handler、不 mock serialize、不模拟最终 DTO。
// - 备注正文与编辑者用户名均带唯一随机串；既检查响应原文不出现这些唯一值，
//   也检查具体 DTO 字段。作业自带的 created_at / teacher_name 等合法字段不受
//   “同名字段全局拒绝”误伤——只按备注唯一值 + 具体 DTO 字段判断。
//
// 运行（托管 Node）：
//   node scripts/test-student-note-http-integration.js
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';

const { Client } = pg;
const ADMIN_DB = 'postgres';
const CONNECTION = { host: '127.0.0.1', port: 15432, user: 'postgres', password: 'postgres' };
const TEST_DB = `vp_notes_http_it_${Date.now()}_${process.pid}_${randomBytes(2).toString('hex')}`;
if (!/^vp_notes_http_it_[0-9]+_[0-9]+_[0-9a-f]+$/.test(TEST_DB) || TEST_DB === 'video_player') {
  throw new Error('invalid isolated test db name');
}
const TEST_URL = `postgresql://postgres:postgres@127.0.0.1:15432/${TEST_DB}`;

// db.js 在模块加载时读取 DATABASE_URL，必须在 import 任何 src 模块前设置。
// config.js 的 dotenv 默认不覆盖已存在的 process.env，因此业务库地址不会生效。
process.env.DATABASE_URL = TEST_URL;
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.COOKIE_SECURE = 'false';

const NOTE_SECRET = `NOTE_SECRET_${randomBytes(16).toString('hex')}`;
const EDITOR_USERNAME = `NOTE_EDITOR_${randomBytes(6).toString('hex')}`;
const NOTE_TIMESTAMP = '2031-07-08T09:10:11.000Z';
const NOTE_REVISION = 4242;
const suffix = randomBytes(5).toString('hex');
const studentUsername = `student_${suffix}`;
const otherStudentUsername = `other_${suffix}`;
const teacherUsername = `teacher_${suffix}`;
const otherTeacherUsername = `teacher_b_${suffix}`;
const studentPassword = `Stu${randomBytes(8).toString('hex')}Aa1!`;

let adminClient;
let pool;
let server;
let passed = 0;

function check(value, label) {
  assert.ok(value, label);
  passed += 1;
  console.log('PASS ' + label);
}

// 备注服务的 DTO 字段：学生/登录 DTO 本就不该有这些字段；作业 DTO 则只按唯一值判断。
const NOTE_DTO_FIELDS = [
  'content', 'note', 'adminNote', 'admin_note', 'noteContent', 'note_content',
  'updatedByUsername', 'updated_by_username', 'updatedByAdminId', 'updated_by_admin_id',
  'revision', 'updatedAt', 'updated_at'
];

function assertNoNoteLeak(body, label) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  assert.ok(!text.includes(NOTE_SECRET), `${label}: 最终响应不得出现唯一备注正文`);
  assert.ok(!text.includes(EDITOR_USERNAME), `${label}: 最终响应不得出现备注编辑者署名`);
  assert.ok(!text.includes(NOTE_TIMESTAMP), `${label}: 最终响应不得出现备注更新时间`);
  const visit = (node) => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'content' && value === NOTE_SECRET) {
        assert.fail(`${label}: DTO 字段 content 泄露备注正文`);
      }
      if ((key === 'updated_by_username' || key === 'updatedByUsername') && value === EDITOR_USERNAME) {
        assert.fail(`${label}: DTO 字段 ${key} 泄露备注署名`);
      }
      if ((key === 'updated_at' || key === 'updatedAt') && String(value) === NOTE_TIMESTAMP) {
        assert.fail(`${label}: DTO 字段 ${key} 泄露备注时间`);
      }
      if (key === 'revision' && value === NOTE_REVISION) {
        assert.fail(`${label}: DTO 字段 revision 泄露备注版本`);
      }
      visit(value);
    }
  };
  visit(body);
  return text.length;
}

function assertStudentDto(dto, label) {
  assert.ok(dto && typeof dto === 'object', `${label}: 学生 DTO 必须是对象`);
  for (const key of NOTE_DTO_FIELDS) {
    assert.equal(Object.hasOwn(dto, key), false, `${label}: 学生 DTO 不得含备注字段 ${key}`);
  }
}

async function verifyStudentEndpoint(label, resp, dtoGetter) {
  assert.equal(
    resp.status, 200,
    `${label}: 期望 HTTP 200，实际 ${resp.status}；body=${resp.text.slice(0, 300)}`
  );
  const size = assertNoNoteLeak(resp.json, label);
  if (dtoGetter) assertStudentDto(dtoGetter(resp.json), label);
  check(true, `${label} → ${resp.status}，${size} 字节，无备注正文/署名/时间/revision`);
}

try {
  // 1) 建专属隔离库：先确保同名旧库不存在，再新建。绝不碰 video_player。
  adminClient = new Client({ ...CONNECTION, database: ADMIN_DB });
  await adminClient.connect();
  await adminClient.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await adminClient.query(`CREATE DATABASE ${TEST_DB}`);
  console.log('ISOLATED_DB ' + TEST_DB + ' @ 127.0.0.1:15432');

  // 2) 加载真实 db/pool 并建全量 schema（只在新库上）。
  const dbModule = await import('../src/db.js');
  pool = dbModule.pool;
  await dbModule.ensureAppSchema();

  const { default: bcrypt } = await import('bcryptjs');
  const hash = await bcrypt.hash(studentPassword, 10);
  const dummyHash = await bcrypt.hash(`dummy_${suffix}`, 10);

  const teacher = (await pool.query(
    "INSERT INTO admins (username, account, nickname, password_hash, role, status) VALUES ($1,$2,$3,$4,'teacher','active') RETURNING id, username, auth_version",
    [teacherUsername, teacherUsername, teacherUsername, dummyHash]
  )).rows[0];
  const teacherB = (await pool.query(
    "INSERT INTO admins (username, account, nickname, password_hash, role, status) VALUES ($1,$2,$3,$4,'teacher','active') RETURNING id, username, auth_version",
    [otherTeacherUsername, otherTeacherUsername, otherTeacherUsername, dummyHash]
  )).rows[0];
  const classA = (await pool.query(
    'INSERT INTO teaching_classes (name, teacher_id) VALUES ($1,$2) RETURNING id',
    [`A_${suffix}`, teacher.id]
  )).rows[0];
  const classB = (await pool.query(
    'INSERT INTO teaching_classes (name, teacher_id) VALUES ($1,$2) RETURNING id',
    [`B_${suffix}`, teacherB.id]
  )).rows[0];
  await pool.query('INSERT INTO teacher_classes (teacher_id, class_id) VALUES ($1,$2)', [teacher.id, classA.id]);
  await pool.query('INSERT INTO teacher_classes (teacher_id, class_id) VALUES ($1,$2)', [teacherB.id, classB.id]);

  const student = (await pool.query(
    "INSERT INTO users (username, account, nickname, password_hash, status, is_active, class_id) VALUES ($1,$2,$3,$4,'active',TRUE,$5) RETURNING id, username, auth_version",
    [studentUsername, studentUsername, studentUsername, hash, classA.id]
  )).rows[0];
  const otherStudent = (await pool.query(
    "INSERT INTO users (username, account, nickname, password_hash, status, is_active, class_id) VALUES ($1,$2,$3,$4,'active',TRUE,$5) RETURNING id, username, auth_version",
    [otherStudentUsername, otherStudentUsername, otherStudentUsername, dummyHash, classB.id]
  )).rows[0];

  // 唯一备注：正文、署名、时间、revision 都是可识别的独特值。
  await pool.query(
    `INSERT INTO user_admin_notes (user_id, content, updated_by_admin_id, updated_by_username, updated_at, revision)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [student.id, NOTE_SECRET, teacher.id, EDITOR_USERNAME, NOTE_TIMESTAMP, NOTE_REVISION]
  );
  const noteRow = (await pool.query(
    'SELECT content, updated_by_username, updated_at, revision FROM user_admin_notes WHERE user_id = $1',
    [student.id]
  )).rows[0];
  check(
    noteRow.content === NOTE_SECRET && noteRow.updated_by_username === EDITOR_USERNAME &&
      noteRow.revision === NOTE_REVISION,
    '隔离库真实备注含唯一正文 / 署名 / revision（泄露检查非空转）'
  );

  // 真实作业行：让 today / history 返回真实 DTO，而不是空数组。
  const video = (await pool.query(
    'INSERT INTO videos (title, description, video_url, cover_url) VALUES ($1,$2,$3,$4) RETURNING id',
    [`VIDEO_${suffix}`, `DESC_${suffix}`, `https://example.test/${suffix}.mp4`, `https://example.test/${suffix}.jpg`]
  )).rows[0];
  await pool.query(
    `INSERT INTO user_assignments
       (user_id, video_id, object_type, object_id, assigned_video_title, assigned_object_title,
        assigned_by_admin_id, assigned_by_nickname_snapshot, practice_requirement, submit_requirement,
        operation_id, created_at)
     VALUES ($1,$2,'video',$2,$3,$3,$4,$5,'练习要求','提交要求',77,NOW())`,
    [student.id, video.id, `VIDEO_${suffix}`, teacher.id, teacherUsername]
  );
  await pool.query(
    `INSERT INTO user_assignments (user_id, object_type, message, practice_requirement, operation_id, created_at)
     VALUES ($1,'message',$2,$2,77,NOW())`,
    [student.id, `MESSAGE_${suffix}`]
  );

  // 3) 真实 Express app + 真实 router。
  const { default: express } = await import('express');
  const { default: cookieParser } = await import('cookie-parser');
  const { adminRouter } = await import('../src/admin.routes.js');
  const { userAuthRouter } = await import('../src/user-auth.routes.js');
  const { miniprogramRouter } = await import('../src/miniprogram.routes.js');
  const { signAdminToken } = await import('../src/auth.js');

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/admin', adminRouter);
  app.use('/api/user', userAuthRouter);
  app.use('/api/miniprogram', miniprogramRouter);
  app.use((err, req, res, next) => res.status(err.status || 500).json({ message: err.message }));

  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function call(path, { cookie, token, body, method = 'GET' } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (cookie) headers.Cookie = cookie;
    if (token) headers.Authorization = 'Bearer ' + token;
    const response = await fetch(base + path, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    const text = await response.text();
    let json;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: response.status, headers: response.headers, text, json };
  }

  // ---------- 学生 Web：login / me / 首页作业 / 历史作业 ----------
  const webLogin = await call('/api/user/login', {
    method: 'POST', body: { username: studentUsername, password: studentPassword }
  });
  await verifyStudentEndpoint('Web POST /api/user/login', webLogin, (j) => j.data);
  const setCookies = webLogin.headers.getSetCookie
    ? webLogin.headers.getSetCookie()
    : [webLogin.headers.get('set-cookie')];
  const webCookie = setCookies.filter(Boolean).map((s) => s.split(';')[0])
    .find((s) => s.startsWith('user_token='));
  check(!!webCookie, 'Web 登录写入 user_token Cookie（真实登录态）');

  const webMe = await call('/api/user/me', { cookie: webCookie });
  await verifyStudentEndpoint('Web GET /api/user/me', webMe, (j) => j.data);

  const webToday = await call('/api/user/assignments/today', { cookie: webCookie });
  await verifyStudentEndpoint('Web GET /api/user/assignments/today', webToday);
  check(webToday.json.data.assignments.length > 0, 'Web 今日作业返回真实作业行（非模拟 DTO）');
  check(
    Object.hasOwn(webToday.json.data.assignments[0], 'created_at'),
    'Web 作业保留合法 created_at 字段（未全局拒绝同名字段）'
  );

  const webHistory = await call('/api/user/assignments/history', { cookie: webCookie });
  await verifyStudentEndpoint('Web GET /api/user/assignments/history', webHistory);
  check(webHistory.json.data.operations.length > 0, 'Web 历史作业返回真实批次（非模拟 DTO）');

  // ---------- 小程序：login / me / today / history ----------
  const miniLogin = await call('/api/miniprogram/login', {
    method: 'POST', body: { account: studentUsername, password: studentPassword }
  });
  await verifyStudentEndpoint('小程序 POST /api/miniprogram/login', miniLogin, (j) => j.data.student);
  const miniToken = miniLogin.json.data.token;
  check(typeof miniToken === 'string' && miniToken.length > 20, '小程序登录返回 Bearer token（真实登录态）');

  const miniMe = await call('/api/miniprogram/me', { token: miniToken });
  await verifyStudentEndpoint('小程序 GET /api/miniprogram/me', miniMe, (j) => j.data.student);

  const miniToday = await call('/api/miniprogram/homework/today', { token: miniToken });
  await verifyStudentEndpoint('小程序 GET /api/miniprogram/homework/today', miniToday);
  check(!!miniToday.json.data.latestHomework, '小程序今日作业返回真实批次（非模拟 DTO）');

  const miniHistory = await call('/api/miniprogram/homework/history', { token: miniToken });
  await verifyStudentEndpoint('小程序 GET /api/miniprogram/homework/history', miniHistory);
  check(miniHistory.json.data.items.length > 0, '小程序历史作业返回真实批次（非模拟 DTO）');

  // ---------- 真实权限：游客/学生/越权老师不可 GET/PUT 管理备注 ----------
  const notePath = `/api/admin/users/${student.id}/note`;
  const otherPath = `/api/admin/users/${otherStudent.id}/note`;
  const putBody = { content: 'tamper', revision: NOTE_REVISION };

  check((await call(notePath)).status === 401, `游客 GET ${notePath} → 401`);
  check((await call(notePath, { method: 'PUT', body: putBody })).status === 401, `游客 PUT ${notePath} → 401`);
  check((await call(notePath, { cookie: webCookie })).status === 401, '学生 Web Cookie GET 管理备注 → 401');
  check((await call(notePath, { method: 'PUT', cookie: webCookie, body: putBody })).status === 401, '学生 Web Cookie PUT 管理备注 → 401');
  check((await call(notePath, { token: miniToken })).status === 401, '学生 Bearer GET 管理备注 → 401');
  check((await call(notePath, { method: 'PUT', token: miniToken, body: putBody })).status === 401, '学生 Bearer PUT 管理备注 → 401');
  check(
    (await call(notePath, { cookie: 'admin_token=' + miniToken })).status === 401,
    '学生 token 伪装成 admin_token 访问管理备注 → 401'
  );

  const teacherCookie = 'admin_token=' + signAdminToken({ ...teacher, auth_version: teacher.auth_version });
  const adminGet = await call(notePath, { cookie: teacherCookie });
  check(
    adminGet.status === 200 && adminGet.json.data.content === NOTE_SECRET,
    '有权限老师 GET 管理备注 → 200 且读到唯一正文（证明备注真实存在且可达）'
  );
  check((await call(otherPath, { cookie: teacherCookie })).status === 403, '老师越权 GET 他班学员备注 → 403');
  check(
    (await call(otherPath, { method: 'PUT', cookie: teacherCookie, body: putBody })).status === 403,
    '老师越权 PUT 他班学员备注 → 403'
  );

  console.log(`RESULT ${passed} checks passed; isolated database will be dropped`);
} finally {
  // 先关 HTTP server 与 pg pool，确保无残留连接后再删自己的库。
  if (server) await new Promise((resolve) => server.close(resolve));
  if (pool) await pool.end();
  if (adminClient) {
    try {
      await adminClient.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
      console.log('CLEANED ' + TEST_DB);
    } catch (error) {
      console.error('CLEANUP FAILED ' + TEST_DB + ': ' + error.message);
    }
    await adminClient.end();
  }
}
