// 学员备注的纯逻辑，不依赖 React / DOM / fetch，便于 Node 内置 test 直接验证。
// 与后端 user-admin-notes.js 的约束保持一致：Unicode 码点上限、CRLF 归一、全空白归空。

export const NOTE_MAX_CODE_POINTS = 800;

// 按 Unicode 码点计数（代理对算一个字符），不是 UTF-16 code unit。
export function countNoteCodePoints(value) {
  return Array.from(typeof value === 'string' ? value : '').length;
}

// 与后端 normalizeNoteContent 完全一致：CRLF/CR 归一为 LF；全空白内容归一为空串。
export function normalizeNoteContent(value) {
  if (typeof value !== 'string') return '';
  const content = value.replace(/\r\n?/g, '\n');
  return content.trim() === '' ? '' : content;
}

// 字数按归一化后的正文计算；超长不截断、不修改原文，只用于禁用保存与提示。
export function isNoteOverLimit(value) {
  return countNoteCodePoints(normalizeNoteContent(value)) > NOTE_MAX_CODE_POINTS;
}

// 草稿与已保存正文是否有实质差异（归一后比较，全空白等同空串）。
export function isNoteDirty(draft, saved) {
  return normalizeNoteContent(draft) !== normalizeNoteContent(saved);
}

// 后端 409 表示 revision 冲突；兼容 body.code 与 HTTP status 两种识别方式。
export function isNoteConflict(error) {
  if (!error || typeof error !== 'object') return false;
  return error.status === 409 || error.code === 'NOTE_CONFLICT' || error.code === 'USER_ADMIN_NOTE_CONFLICT';
}

// 取消的请求不应产生错误提示或状态回写。
export function isAbortError(error) {
  if (!error || typeof error !== 'object') return false;
  return error.name === 'AbortError' || error.code === 'ABORT_ERR';
}

// note 请求守卫：每次开始请求都递增序号并绑定 userId。
// 切学员、URL 回退、重复点击都会让旧 token 失效，迟到响应必须丢弃。
export function createNoteRequestGuard() {
  let version = 0;
  let userId = null;
  return {
    begin(nextUserId) {
      version += 1;
      userId = nextUserId;
      return { version, userId };
    },
    invalidate() {
      version += 1;
    },
    isCurrent(token) {
      return Boolean(token) && token.version === version && String(token.userId) === String(userId);
    },
    getUserId() {
      return userId;
    }
  };
}

// 编辑入口只在备注已加载且未在保存中时可用。
export function canOpenNoteEditor({ loaded, busy } = {}) {
  return Boolean(loaded) && !busy;
}

// 保存按钮：已加载、未保存中、未超长、且有实质改动。
export function canSaveNote({ loaded, busy, overLimit, draft, saved } = {}) {
  return Boolean(loaded) && !busy && !overLimit && isNoteDirty(draft, saved);
}
