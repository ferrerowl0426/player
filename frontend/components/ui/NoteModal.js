'use client';

import { useEffect, useRef, useState } from 'react';
import {
  NOTE_MAX_CODE_POINTS,
  countNoteCodePoints,
  normalizeNoteContent,
  isNoteDirty
} from '../../lib/noteLogic.js';

// 学员备注编辑弹窗：编辑 / 未保存丢弃确认 / 冲突 / 重载丢弃确认四种视图。
// 保存中禁用一切输入与关闭入口，并用哨兵元素把 Tab 焦点锁在弹窗内；
// 输入法组合期间禁止保存；超长只提示不截断。
export default function NoteModal({
  user,
  note,
  draft,
  busy,
  view,
  error,
  reloadError,
  fromNavigation,
  navTargetLabel,
  onDraftChange,
  onCloseRequest,
  onDiscardConfirm,
  onContinueEdit,
  onSave,
  onReload,
  onRequestReload,
  onBackFromReloadConfirm,
  onDiscardFromConflict
}) {
  const rootRef = useRef(null);
  const textareaRef = useRef(null);
  const composingRef = useRef(false);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const [composing, setComposing] = useState(false);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;
    const focusables = () => {
      const items = Array.from(root.querySelectorAll('textarea:not([disabled]), button:not([disabled])'));
      // busy 时真实控件全部禁用，用哨兵保留一个可聚焦节点，Tab 不会逸出弹窗。
      const sentinel = root.querySelector('[data-note-sentinel]');
      if (sentinel && busyRef.current) items.push(sentinel);
      return items;
    };
    const initial = view === 'edit' && textareaRef.current && !busyRef.current
      ? textareaRef.current
      : focusables()[0];
    initial?.focus();

    function trapTab(event) {
      if (event.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    // busy 期间任何落到弹窗外的焦点都拉回哨兵，防止 Tab / 程序化聚焦逸出。
    function keepFocus(event) {
      if (!busyRef.current || root.contains(event.target)) return;
      (root.querySelector('[data-note-sentinel]') || root).focus?.();
    }

    root.addEventListener('keydown', trapTab);
    document.addEventListener('focusin', keepFocus);
    return () => {
      root.removeEventListener('keydown', trapTab);
      document.removeEventListener('focusin', keepFocus);
    };
  }, [view]);

  useEffect(() => {
    // 进入 busy 的瞬间真实控件被禁用，浏览器可能把焦点丢到 body；主动收拢到哨兵。
    if (busy) rootRef.current?.querySelector('[data-note-sentinel]')?.focus();
  }, [busy]);

  function startComposition() {
    composingRef.current = true;
    setComposing(true);
  }

  function endComposition() {
    composingRef.current = false;
    // 组合结束后的最终 onChange 稍后到达，晚一拍再解锁保存，避免输入法期间误保存或闪错误。
    setTimeout(() => { if (!composingRef.current) setComposing(false); }, 0);
  }

  const savedContent = note?.content || '';
  const normalizedLength = countNoteCodePoints(normalizeNoteContent(draft));
  const overLimit = normalizedLength > NOTE_MAX_CODE_POINTS;
  const showOverLimit = overLimit && !composing;
  const dirty = isNoteDirty(draft, savedContent);
  const studentLabel = user
    ? `${user.nickname || user.username}${user.nickname && user.username ? `（${user.username}）` : ''}`
    : '';
  // 导航触发的丢弃确认由浏览器前进/后退引起，不是「关闭弹窗」；明确说出后果更清楚。
  const discardConsequence = fromNavigation
    ? (navTargetLabel ? `切换到学员「${navTargetLabel}」后` : '切换学员后')
    : '关闭弹窗后';
  const sentinel = <span data-note-sentinel tabIndex={busy ? 0 : -1} className="note-modal-sentinel" aria-hidden="true" />;

  if (view === 'discard') {
    return (
      <div className="note-modal-body" ref={rootRef}>
        {sentinel}
        <h3>放弃未保存的修改？</h3>
        <p>学员「{studentLabel}」的备注尚未保存，{discardConsequence}这些修改将丢失。</p>
        <div className="manage-modal-ops">
          <button type="button" className="mbtn" onClick={onContinueEdit}>继续编辑</button>
          <button type="button" className="mbtn danger" onClick={onDiscardConfirm}>确认丢弃</button>
        </div>
      </div>
    );
  }

  if (view === 'conflict') {
    return (
      <div className="note-modal-body" ref={rootRef}>
        {sentinel}
        <h3>备注已被其他老师修改</h3>
        <p>你编辑的是旧版本（第 {note?.revision ?? 0} 版），草稿已为你保留。可重新载入最新备注后继续编辑，或丢弃草稿。</p>
        <div className="manage-modal-ops">
          <button type="button" className="mbtn" disabled={busy} onClick={onDiscardFromConflict}>确认丢弃</button>
          <button type="button" className="mbtn primary" disabled={busy} onClick={onRequestReload}>重新载入</button>
        </div>
      </div>
    );
  }

  if (view === 'reload-confirm') {
    return (
      <div className="note-modal-body" ref={rootRef}>
        {sentinel}
        <h3>重新载入并丢弃草稿？</h3>
        <p>重新载入会用服务器最新正文替换草稿，你未保存的修改将丢失且无法恢复。确认要继续吗？</p>
        {reloadError ? <div className="note-modal-error">{reloadError}<button type="button" className="note-retry" disabled={busy} onClick={onReload}>重试</button></div> : null}
        <div className="manage-modal-ops">
          <button type="button" className="mbtn" disabled={busy} onClick={onBackFromReloadConfirm}>返回</button>
          <button type="button" className="mbtn danger" disabled={busy} onClick={onReload}>{busy ? '重新载入中…' : '确认丢弃并重新载入'}</button>
        </div>
      </div>
    );
  }

  return (
    <div className="note-modal-body" ref={rootRef}>
      {sentinel}
      <h3>修改学员备注</h3>
      <p className="note-modal-student">学员：{studentLabel}</p>
      <p>仅教师及教导主任可见，不会进入学生端作业或小程序。</p>
      <textarea
        ref={textareaRef}
        className="note-modal-input"
        value={draft}
        disabled={busy}
        onChange={(event) => onDraftChange(event.target.value)}
        onCompositionStart={startComposition}
        onCompositionEnd={endComposition}
        aria-label="学员备注内容"
      />
      <div className={`note-modal-count${showOverLimit ? ' over' : ''}`}>
        {normalizedLength} / {NOTE_MAX_CODE_POINTS}{composing ? ' · 输入法组合中，结束后可保存' : showOverLimit ? ' · 已超出字数，请删减后保存' : ''}
      </div>
      {error ? <div className="note-modal-error">{error}</div> : null}
      <div className="manage-modal-ops">
        <button type="button" className="mbtn" disabled={busy} onClick={onCloseRequest}>取消</button>
        <button type="button" className="mbtn primary" disabled={busy || composing || overLimit || !dirty} onClick={onSave}>{busy ? '保存中…' : '保存备注'}</button>
      </div>
    </div>
  );
}
