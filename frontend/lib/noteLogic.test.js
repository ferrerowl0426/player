import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NOTE_MAX_CODE_POINTS,
  countNoteCodePoints,
  normalizeNoteContent,
  isNoteOverLimit,
  isNoteDirty,
  isNoteConflict,
  isAbortError,
  createNoteRequestGuard,
  canOpenNoteEditor,
  canSaveNote
} from './noteLogic.js';

test('码点计数：代理对、组合音标与中文各算一个字符', () => {
  assert.equal(countNoteCodePoints('abc'), 3);
  assert.equal(countNoteCodePoints('吉他'), 2);
  assert.equal(countNoteCodePoints('🎸🎸'), 2); // emoji 代理对不按 UTF-16 长度算
  assert.equal(countNoteCodePoints('e\u0301'), 2); // 组合音标是独立码点
  assert.equal(countNoteCodePoints(null), 0);
});

test('CRLF/CR 归一；全空白归空；非空白内容原样保留换行', () => {
  assert.equal(normalizeNoteContent('a\r\nb\rc\nd'), 'a\nb\nc\nd');
  assert.equal(normalizeNoteContent('   \r\n\t \n '), '');
  assert.equal(normalizeNoteContent('  正文  '), '  正文  ');
  assert.equal(normalizeNoteContent(undefined), '');
});

test('字数上限：归一后按码点判定，超长不截断原文', () => {
  const exact = '吉'.repeat(NOTE_MAX_CODE_POINTS);
  const over = `${exact}吉`;
  assert.equal(isNoteOverLimit(exact), false);
  assert.equal(isNoteOverLimit(over), true);
  assert.equal(isNoteOverLimit('  \r\n '.repeat(1000)), false); // 全空白归一为空
  assert.equal(normalizeNoteContent(over), over); // 逻辑不修改原文
});

test('脏检查：全空白等同空串，CRLF 差异不算改动', () => {
  assert.equal(isNoteDirty('   ', ''), false);
  assert.equal(isNoteDirty('a\r\nb', 'a\nb'), false);
  assert.equal(isNoteDirty('a', 'b'), true);
  assert.equal(isNoteDirty('a', 'a '), true); // 非全空白的首尾空格是正文差异
});

test('409 冲突与取消请求识别', () => {
  assert.equal(isNoteConflict({ status: 409 }), true);
  assert.equal(isNoteConflict({ code: 'NOTE_CONFLICT' }), true);
  assert.equal(isNoteConflict({ status: 500 }), false);
  assert.equal(isNoteConflict(null), false);
  assert.equal(isAbortError({ name: 'AbortError' }), true);
  assert.equal(isAbortError({ code: 'ABORT_ERR' }), true);
  assert.equal(isAbortError(new Error('网络错误')), false);
});

test('请求守卫：切学员使旧 token 失效，重入只认最新', () => {
  const guard = createNoteRequestGuard();
  const first = guard.begin(1);
  assert.equal(guard.isCurrent(first), true);
  const second = guard.begin(2);
  assert.equal(guard.isCurrent(first), false);
  assert.equal(guard.isCurrent(second), true);
  guard.invalidate(); // 切学员时立即失效，旧的加载/保存响应一律丢弃
  assert.equal(guard.isCurrent(second), false);
  const third = guard.begin(2);
  assert.equal(guard.isCurrent(third), true);
  assert.equal(guard.getUserId(), 2);
});

test('编辑与保存的可用条件', () => {
  assert.equal(canOpenNoteEditor({ loaded: true, busy: false }), true);
  assert.equal(canOpenNoteEditor({ loaded: false, busy: false }), false);
  assert.equal(canOpenNoteEditor({ loaded: true, busy: true }), false);
  assert.equal(canSaveNote({ loaded: true, busy: false, overLimit: false, draft: '新', saved: '旧' }), true);
  assert.equal(canSaveNote({ loaded: true, busy: false, overLimit: false, draft: '同', saved: '同' }), false);
  assert.equal(canSaveNote({ loaded: true, busy: false, overLimit: true, draft: '新', saved: '旧' }), false);
  assert.equal(canSaveNote({ loaded: false, busy: false, overLimit: false, draft: '新', saved: '旧' }), false);
  assert.equal(canSaveNote({ loaded: true, busy: true, overLimit: false, draft: '新', saved: '旧' }), false);
});
