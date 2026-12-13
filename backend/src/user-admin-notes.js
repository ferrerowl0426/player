// 学员备注独立服务：GET/PUT 都在同一个事务 client 内锁 users 行、校验班级权限、
// 读取当前版本并写入。与作业列表解耦，单独查询失败不会影响历史作业返回。
import { pool } from './db.js';

export const NOTE_MAX_CODE_POINTS = 800;
// 读写响应均读取修改人的当前昵称；保留账号快照，兼容管理员已删除的记录。
const NOTE_COLUMNS = `user_id, content, updated_by_username, updated_at, revision,
  (SELECT NULLIF(BTRIM(a.nickname), '') FROM admins a
   WHERE a.id = user_admin_notes.updated_by_admin_id) AS updated_by_nickname`;

class UserAdminNoteError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function normalizeNoteContent(value) {
  if (typeof value !== 'string') {
    throw new UserAdminNoteError(400, '备注内容必须为文本', 'USER_ADMIN_NOTE_VALIDATION');
  }
  const normalized = value.replace(/\r\n?/g, '\n');
  const content = normalized.trim() === '' ? '' : normalized;
  if (Array.from(content).length > NOTE_MAX_CODE_POINTS) {
    throw new UserAdminNoteError(400, `备注最多${NOTE_MAX_CODE_POINTS}字`, 'USER_ADMIN_NOTE_VALIDATION');
  }
  return content.trim() === '' ? '' : content;
}

// revision 必填，且必须是非负安全整数；字符串 / 小数 / 负数 / 越界值一律拒绝。
export function validateNoteRevision(revision) {
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new UserAdminNoteError(400, '备注版本无效', 'USER_ADMIN_NOTE_VALIDATION');
  }
  return revision;
}

function emptyNote(userId) {
  return {
    user_id: userId,
    content: '',
    updated_by_username: '',
    updated_by_nickname: null,
    updated_at: null,
    revision: 0
  };
}

async function withNoteTransaction({ userId, canManageUser, deniedMessage }, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 所有备注写入都先锁同一行 users，保证并发创建/更新串行化。
    const userLock = await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (userLock.rowCount === 0) {
      await client.query('ROLLBACK');
      return { status: 404, message: '学员不存在' };
    }
    // 权限校验复用管理端 helper，但必须走同一个 client（同一事务/快照）。
    if (!(await canManageUser(client))) {
      await client.query('ROLLBACK');
      return { status: 403, message: deniedMessage };
    }
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// req.admin.username 来自 auth 回查后的当前管理员记录；缺失时才在同一事务内查 admins。
async function resolveAdminUsername(client, adminId, adminUsername) {
  if (typeof adminUsername === 'string' && adminUsername.trim() !== '') {
    return adminUsername;
  }
  const { rows } = await client.query('SELECT username FROM admins WHERE id = $1', [adminId]);
  if (rows.length && typeof rows[0].username === 'string' && rows[0].username !== '') {
    return rows[0].username;
  }
  throw new UserAdminNoteError(401, '管理员登录已过期，请重新登录', 'USER_ADMIN_NOTE_AUTH');
}

export async function readUserAdminNote({ userId, canManageUser }) {
  return withNoteTransaction({ userId, canManageUser, deniedMessage: '无权查看该学员备注' }, async (client) => {
    const { rows } = await client.query(
      `SELECT ${NOTE_COLUMNS} FROM user_admin_notes WHERE user_id = $1`,
      [userId]
    );
    return { status: 200, data: rows[0] || emptyNote(userId) };
  });
}

export async function writeUserAdminNote({ userId, content, revision, adminId, adminUsername, canManageUser }) {
  const normalizedContent = normalizeNoteContent(content);
  const expectedRevision = validateNoteRevision(revision);

  return withNoteTransaction({ userId, canManageUser, deniedMessage: '无权修改该学员备注' }, async (client) => {
    const { rows } = await client.query(
      `SELECT ${NOTE_COLUMNS} FROM user_admin_notes WHERE user_id = $1`,
      [userId]
    );
    const current = rows[0] || emptyNote(userId);
    if (current.revision !== expectedRevision) {
      return { status: 409, message: '备注已被其他老师修改，请重新载入后再编辑' };
    }
    // 内容未变化：不写库，直接返回原记录（revision/时间/署名全部保持不变）。
    if (current.content === normalizedContent) {
      return { status: 200, data: current };
    }

    const username = await resolveAdminUsername(client, adminId, adminUsername);
    const params = [userId, normalizedContent, adminId, username];
    const result = rows.length === 0
      ? await client.query(
          `INSERT INTO user_admin_notes (user_id, content, updated_by_admin_id, updated_by_username, updated_at, revision)
           VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, 1)
           RETURNING ${NOTE_COLUMNS}`,
          params
        )
      : await client.query(
          `UPDATE user_admin_notes
              SET content = $2,
                  updated_by_admin_id = $3,
                  updated_by_username = $4,
                  updated_at = CURRENT_TIMESTAMP,
                  revision = revision + 1
            WHERE user_id = $1
           RETURNING ${NOTE_COLUMNS}`,
          params
        );
    return { status: 200, data: result.rows[0] };
  });
}
