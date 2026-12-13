'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import AppNav from '../../../components/ui/AppNav.js';
import NoteModal from '../../../components/ui/NoteModal.js';
import styles from './page.module.css';
import {
  createUserAssignment,
  deleteOperation,
  fetchAdminMe,
  fetchClasses,
  fetchKnowledgeLibrary,
  fetchKnowledgePointById,
  fetchLatestUserAssignment,
  fetchManagedUserNote,
  fetchManagedUsers,
  fetchTrackById,
  fetchTrackLibrary,
  fetchUserAssignments,
  updateManagedUserMark,
  clearManagedUserMarks,
  updateManagedUserNote
} from '../../../lib/api.js';
import {
  buildSelectionFromLatest,
  isResponseCurrent,
  latestRequirements,
  mergeContentOptionsWithSelection
} from '../../../lib/assignmentViewLogic.js';

import { beijingDateTime, beijingHistoryParts, historyMatches } from '../../../lib/adminHistoryLogic.js';
import {
  buildUserUrl,
  decidePopState,
  makeNavState,
  readNavIndex,
  userIdFromUrl
} from '../../../lib/userNavigationLogic.js';
import {
  NOTE_MAX_CODE_POINTS,
  countNoteCodePoints,
  normalizeNoteContent,
  isNoteOverLimit,
  isNoteDirty,
  isNoteConflict,
  isAbortError,
  createNoteRequestGuard,
  canOpenNoteEditor
} from '../../../lib/noteLogic.js';

const REQUIREMENT_MAX_LENGTH = 1000;
const MAX_ASSIGNMENTS = 5;
const STUDENT_LIST_SCROLL_KEY = 'admin:users:student-list-scroll-top';
const HISTORY_LIST_SCROLL_PREFIX = 'admin:users:history-list-scroll-top:';


function dayLabel(dateString) {
  if (!dateString) return '—';
  return beijingHistoryParts(dateString)?.day || '—';
}

function timeLabel(dateString) {
  if (!dateString) return '—';
  return beijingHistoryParts(dateString)?.time || '—';
}

function initial(name) {
  return String(name || '学').slice(0, 1);
}

function optionKindLabel(kind) {
  if (kind === 'collection') return '合集';
  if (kind === 'part') return '单 P';
  return '单课';
}

function optionClass(kind) {
  if (kind === 'collection') return 't-col';
  if (kind === 'part') return 't-par';
  return 't-les';
}

function objectKey(item) {
  if (item.kind === 'part' || item.objectType?.endsWith('_part')) {
    return `${item.objectType}:${item.partId || item.objectId}:${item.partId || item.objectId}`;
  }
  return `${item.objectType}:${item.objectId}:0`;
}

export default function AdminUsersPage() {
  const router = useRouter();
  const [admin, setAdmin] = useState(null);
  const [users, setUsers] = useState([]);
  const [classes, setClasses] = useState([]);
  const [selectedClassIds, setSelectedClassIds] = useState([]);
  const [isClassPickerOpen, setIsClassPickerOpen] = useState(false);
  const [studentKeyword, setStudentKeyword] = useState('');
  const [selectedUserId, setSelectedUserId] = useState(null);
  const [selectedUser, setSelectedUser] = useState(null);
  const [operations, setOperations] = useState([]);
  const [practiceRequirement, setPracticeRequirement] = useState('');
  const [submitRequirement, setSubmitRequirement] = useState('');
  const [historyKeyword, setHistoryKeyword] = useState('');
  const [historyStart, setHistoryStart] = useState('');
  const [historyEnd, setHistoryEnd] = useState('');
  // 备注独立于作业列表加载：null 表示未加载，失败时保留错误但不阻塞历史作业。
  const [studentNote, setStudentNote] = useState(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [noteLoading, setNoteLoading] = useState(false);
  const [noteError, setNoteError] = useState('');
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteModal, setNoteModal] = useState(null); // { view: 'edit'|'discard'|'conflict'|'reload-confirm', error, reloadError }
  const [modal, setModal] = useState(null);
  const [selectedObjects, setSelectedObjects] = useState([]);
  const [pushKeyword, setPushKeyword] = useState('');
  const [pushScope, setPushScope] = useState('all');
  const [contentOptions, setContentOptions] = useState([]);
  const [isPickerOpen, setIsPickerOpen] = useState(false);
  const pickerRef = useRef(null);
  const classPickerRef = useRef(null);
  const studentListRef = useRef(null);
  const historyListRef = useRef(null);
  const [status, setStatus] = useState('正在检查老师登录状态...');
  const [busy, setBusy] = useState(false);
  const [fillBusy, setFillBusy] = useState(false);

  // 竞态保护：切学员或重复回填/加载时旧响应必须丢弃，不能覆盖当前学员状态。
  const selectedUserIdRef = useRef(null);
  const assignmentsRequestRef = useRef({ userId: null, version: 0 });
  const fillRequestRef = useRef({ userId: null, version: 0 });
  const noteGuardRef = useRef(null);
  if (!noteGuardRef.current) noteGuardRef.current = createNoteRequestGuard();
  const noteAbortRef = useRef(null);
  const editNoteButtonRef = useRef(null);

  // 浏览器历史导航：每条由本页写入的历史条目带唯一递增索引与学员 ID。
  // committedIdxRef 是当前展示学员所在条目；pendingNavRef 是被脏草稿阻塞的待办目标。
  const committedIdxRef = useRef(null);
  const pendingNavRef = useRef(null);
  // 备注弹窗绑定的学员：保存/重载必须写到打开弹窗的那位学员，不能被切人改写。
  const noteModalUserIdRef = useRef(null);
  // popstate 回调用 ref 读取最新值，避免 React 闭包过期误判脏草稿 / 忙碌。
  const noteDraftRef = useRef('');
  const studentNoteRef = useRef(null);
  const noteBusyRef = useRef(false);
  // 备注弹窗是否挂载：只有弹窗打开时的草稿才算「未保存」，
  // 避免弹窗已关闭但 noteDraft 残留脏值引发误确认。
  const noteModalRef = useRef(null);
  const usersRef = useRef([]);
  const studentNoteContentRef = useRef(null);

  useEffect(() => { noteDraftRef.current = noteDraft; }, [noteDraft]);
  useEffect(() => { studentNoteRef.current = studentNote; }, [studentNote]);
  useEffect(() => { noteBusyRef.current = noteBusy; }, [noteBusy]);
  useEffect(() => { noteModalRef.current = noteModal; }, [noteModal]);
  useEffect(() => { usersRef.current = users; }, [users]);

  const isSuperAdmin = admin?.role === 'super_admin';

  function readSavedScroll(key) {
    if (typeof window === 'undefined') return 0;
    const value = Number(window.sessionStorage.getItem(key));
    return Number.isFinite(value) && value > 0 ? value : 0;
  }

  function saveScroll(key, top) {
    if (typeof window === 'undefined') return;
    window.sessionStorage.setItem(key, String(Math.max(0, Math.round(top || 0))));
  }

  // 同步地址栏：push 用于列表点击（唯一新增历史条目的入口，且带索引），
  // replace 用于首屏 / URL 已带 user 时补齐索引。两条路径都不产生重复条目。
  function syncSelectedUserUrl(userId, { replace = false } = {}) {
    if (typeof window === 'undefined') return;
    const nextUrl = buildUserUrl(window.location.search, userId);
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    const currentState = window.history.state;
    const currentIdx = readNavIndex(currentState);

    if (currentUrl === nextUrl) {
      // URL 已是目标：不新增历史条目；仅在没有索引时补齐（首屏带 user 参数），
      // 或把已有索引登记为基准，供后续前进/后退判定使用。
      if (currentIdx == null) {
        const idx = committedIdxRef.current ?? 0;
        window.history.replaceState(makeNavState(currentState, idx, userId), '', nextUrl);
        committedIdxRef.current = idx;
      } else {
        committedIdxRef.current = currentIdx;
      }
      return;
    }

    const nextIndex = replace
      ? (currentIdx ?? committedIdxRef.current ?? 0)
      : (committedIdxRef.current ?? currentIdx ?? 0) + 1;
    window.history[replace ? 'replaceState' : 'pushState'](
      makeNavState(currentState, nextIndex, userId),
      '',
      nextUrl
    );
    committedIdxRef.current = nextIndex;
  }

  function invalidatePendingRequests() {
    assignmentsRequestRef.current.version += 1;
    fillRequestRef.current.version += 1;
    noteGuardRef.current.invalidate();
  }

  // 所有切换学员的入口（列表点击、URL popstate）都走这里：先失效在途请求并同步 ref，
  // 迟到响应不得回写新学员状态；URL 回退不需要再写 history。
  function applySelectedUser(userId, { syncUrl = true, replace = false } = {}) {
    if (userId == null) return;
    if (userId !== selectedUserIdRef.current) {
      if (studentListRef.current) saveScroll(STUDENT_LIST_SCROLL_KEY, studentListRef.current.scrollTop);
      if (historyListRef.current && selectedUserIdRef.current) saveScroll(`${HISTORY_LIST_SCROLL_PREFIX}${selectedUserIdRef.current}`, historyListRef.current.scrollTop);
      invalidatePendingRequests();
      selectedUserIdRef.current = userId;
      setSelectedUserId(userId);
    }
    if (syncUrl) syncSelectedUserUrl(userId, { replace });
  }

  function selectUser(userId, { replace = false } = {}) {
    applySelectedUser(userId, { replace });
  }

  // 提交一次历史导航：登记索引、切到目标学员。
  // navigate=true 表示浏览器还停在提交条目（确认丢弃后需要 go 到目标条目）；
  // popstate 直接提交时浏览器已到目标条目，传 false 避免再次 go。
  function commitNavigation(userId, index, { navigate = true } = {}) {
    const delta = index - committedIdxRef.current;
    committedIdxRef.current = index;
    pendingNavRef.current = null;
    if (navigate && Number.isInteger(delta) && delta !== 0 && typeof window !== 'undefined') {
      window.history.go(delta);
    }
    applySelectedUser(userId, { syncUrl: false });
  }

  // 将 URL 反向复位到当前提交条目：history.go 不改变历史条目数量，
  // 不会像 pushState 那样污染历史；随后的 popstate 因索引等于 committed 被忽略。
  function restoreCommittedUrl(delta) {
    if (Number.isInteger(delta) && delta !== 0 && typeof window !== 'undefined') {
      window.history.go(delta);
    }
  }

  // 未索引外部条目无法用 history.go 定位（没有索引可算位移）：用 replaceState
  // 覆盖当前条目的 URL 并登记新索引后提交。不 push、不新增历史条目；
  // 不保留外部条目原 URL 是该异常兜底修复错位的合理代价，常规索引路径不受影响。
  function commitUnindexedNavigation(userId) {
    if (typeof window === 'undefined') return;
    const state = window.history.state;
    const nextIndex = (committedIdxRef.current ?? 0) + 1;
    const nextUrl = buildUserUrl(window.location.search, userId);
    window.history.replaceState(makeNavState(state, nextIndex, userId), '', nextUrl);
    committedIdxRef.current = nextIndex;
    pendingNavRef.current = null;
    applySelectedUser(userId, { syncUrl: false });
  }

  // 未索引条目上的保护性复位：replaceState 把地址栏写回已提交学员，
  // 不 push、不清草稿、不改待办目标；因无索引可算位移，不能用 history.go。
  function restoreCommittedUrlViaReplace() {
    if (typeof window === 'undefined') return;
    const userId = selectedUserIdRef.current;
    if (userId == null) return;
    const state = window.history.state;
    const index = committedIdxRef.current ?? 0;
    const nextUrl = buildUserUrl(window.location.search, userId);
    window.history.replaceState(makeNavState(state, index, userId), '', nextUrl);
    committedIdxRef.current = index;
  }

  useEffect(() => {
    document.body.classList.add('student-manage-page');
    return () => document.body.classList.remove('student-manage-page');
  }, []);

  async function loadUsers() {
    const result = await fetchManagedUsers();
    setUsers(result.data || []);
  }

  async function loadAssignments(userId) {
    if (!userId) return;
    const version = ++assignmentsRequestRef.current.version;
    assignmentsRequestRef.current.userId = userId;
    try {
      const result = await fetchUserAssignments(userId);
      // 版本与学员 ID 双校验：切学员后的旧响应/旧错误都不得回写当前学员状态。
      if (!isResponseCurrent({ requestVersion: version, currentVersion: assignmentsRequestRef.current.version, requestedUserId: userId, currentUserId: selectedUserIdRef.current })) return;
      setSelectedUser(result.data.user);
      setOperations(result.data.operations || []);
      setPracticeRequirement('');
      setSubmitRequirement('');
      setStatus('');
    } catch (error) {
      if (!isResponseCurrent({ requestVersion: version, currentVersion: assignmentsRequestRef.current.version, requestedUserId: userId, currentUserId: selectedUserIdRef.current })) return;
      setStatus(error.message || '获取推送记录失败');
    }
  }

  async function loadContentOptions() {
    const [trackLibrary, knowledgeLibrary] = await Promise.all([fetchTrackLibrary(''), fetchKnowledgeLibrary('')]);
    const tracks = trackLibrary.data.track_points || [];
    const trackCollections = trackLibrary.data.track_collections || [];
    const knowledgePoints = knowledgeLibrary.data.knowledge_points || knowledgeLibrary.data.points || [];
    const knowledgeCollections = knowledgeLibrary.data.knowledge_collections || [];

    const [trackDetails, knowledgeDetails] = await Promise.all([
      Promise.all(tracks.map((track) => fetchTrackById(track.id).then((result) => result.data).catch(() => ({ ...track, parts: [] })))),
      Promise.all(knowledgePoints.map((point) => fetchKnowledgePointById(point.id).then((result) => result.data).catch(() => ({ ...point, parts: [] }))))
    ]);

    const options = [
      ...trackCollections.map((item) => ({ kind: 'collection', objectType: 'track_collection', objectId: item.id, title: item.name, meta: `曲谱集 · 收录 ${item.track_count || 0} 首` })),
      ...knowledgeCollections.map((item) => ({ kind: 'collection', objectType: 'knowledge_collection', objectId: item.id, title: item.name, meta: `知识点集 · 收录 ${item.point_count || 0} 个` })),
      ...tracks.map((item) => ({ kind: 'lesson', objectType: 'track_point', objectId: item.id, title: item.name, meta: `单曲目 · ${item.part_count || 0} 个 P` })),
      ...knowledgePoints.map((item) => ({ kind: 'lesson', objectType: 'knowledge_point', objectId: item.id, title: item.name, meta: `单知识点 · ${item.part_count || 0} 个 P` })),
      ...trackDetails.flatMap((track) => (track.parts || []).map((part) => ({
        kind: 'part',
        objectType: 'track_part',
        objectId: track.id,
        partId: part.id,
        title: `${track.name}-${part.title}`,
        meta: `所属：${track.name}`
      }))),
      ...knowledgeDetails.flatMap((point) => (point.parts || []).map((part) => ({
        kind: 'part',
        objectType: 'knowledge_part',
        objectId: point.id,
        partId: part.id,
        title: `${point.name}-${part.title}`,
        meta: `所属：${point.name}`
      })))
    ];
    setContentOptions(options);
  }

  useEffect(() => {
    async function initPage() {
      try {
        const me = await fetchAdminMe();
        setAdmin(me.data);
        if (me.data.role === 'teacher' && me.data.status === 'disabled') {
          setStatus('');
          return;
        }
        const [classesResult] = await Promise.all([fetchClasses(), loadUsers(), loadContentOptions()]);
        const classList = classesResult.data || [];
        setClasses(classList);
        setSelectedClassIds(classList.map((item) => item.id));
        setStatus('');
      } catch (error) {
        router.replace('/admin/login');
      }
    }
    initPage();
  }, [router]);

  useEffect(() => {
    if (users.length === 0) return;
    const urlUserId = userIdFromUrl(window.location.search);
    const fallbackId = users[0].id;
    const nextUserId = users.some((user) => user.id === urlUserId) ? urlUserId : fallbackId;
    setSelectedUserId((current) => current || nextUserId);
    // 无论 URL 是否已是目标学员，都走一次同步：URL 不一致时修正，
    // 一致时只补齐 / 登记 history.state 索引，保证前进后退判定有基准。
    syncSelectedUserUrl(nextUserId, { replace: true });
  }, [users]);

  useEffect(() => {
    selectedUserIdRef.current = selectedUserId;
    // 切学员立即失效所有在途请求并取消旧备注请求；迟到响应/错误不得回写当前学员。
    invalidatePendingRequests();
    noteAbortRef.current?.abort();
    const controller = new AbortController();
    noteAbortRef.current = controller;

    // 立即清空上一位学员的残留状态（含备注、草稿、错误、日期筛选）。
    setSelectedUser(null);
    setOperations([]);
    setStudentNote(null);
    setNoteDraft('');
    setNoteLoading(false);
    setNoteError('');
    setNoteBusy(false);
    setNoteModal(null);
    setHistoryKeyword('');
    setHistoryStart('');
    setHistoryEnd('');
    setSelectedObjects([]);
    // 右栏作业草稿与回填 busy 也要清空，避免上一位学员的练习/提交要求残留到新学员。
    setPracticeRequirement('');
    setSubmitRequirement('');
    setFillBusy(false);
    setStatus('');
    // 切学员时备注正文显式回到顶部（正文带 key=user 会重挂载，这里兜底）。
    requestAnimationFrame(() => { if (studentNoteContentRef.current) studentNoteContentRef.current.scrollTop = 0; });

    if (!selectedUserId) return () => controller.abort();

    loadAssignments(selectedUserId);
    loadNote(selectedUserId, { signal: controller.signal });
    return () => controller.abort();
  }, [selectedUserId]);

  useEffect(() => {
    if (!modal && !noteModal) return undefined;
    function handleEscape(event) {
      if (event.key !== 'Escape') return;
      // 保存/重载中由 requestCloseNoteModal 拦截；其余情况正常关闭。
      if (noteModal) requestCloseNoteModal();
      else setModal(null);
    }
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [modal, noteModal, noteBusy, noteDraft, studentNote]);

  // 浏览器前进/后退改变 URL 时按纯逻辑判定：提交 / 反向复位 / 忽略。
  // 判定数据全部来自 ref，避免闭包过期；反向复位用 history.go，不新增历史条目。
  useEffect(() => {
    function handlePopState(event) {
      const eventIndex = readNavIndex(event.state);
      const urlUserId = userIdFromUrl(window.location.search);
      const decision = decidePopState({
        eventIndex,
        committedIndex: committedIdxRef.current,
        committedUserId: selectedUserIdRef.current,
        urlUserId,
        knownUserIds: usersRef.current.map((user) => user.id),
        // 只有备注弹窗打开时的脏草稿才触发丢弃确认；弹窗已关闭则视为无保护。
        dirty: Boolean(noteModalRef.current)
          && isNoteDirty(noteDraftRef.current, studentNoteRef.current?.content || ''),
        busy: noteBusyRef.current,
        pendingNav: pendingNavRef.current
      });

      if (decision.kind === 'ignore') return;

      if (decision.kind === 'restore-only') {
        restoreCommittedUrl(decision.restoreDelta);
        return;
      }

      if (decision.kind === 'adopt') {
        // 外部未索引条目：不 push、不 go，replaceState 登记索引并提交目标学员。
        commitUnindexedNavigation(decision.userId);
        return;
      }

      if (decision.kind === 'replace-restore') {
        if (decision.reason === 'dirty') {
          // 目标索引未知：记下待办目标，复位 URL 后弹既有丢弃确认；
          // 确认后由 discardNoteDraft 用 replace 覆盖当前 URL 并切换。
          pendingNavRef.current = decision.target;
          const targetUser = usersRef.current.find((user) => user.id === decision.target.userId);
          setNoteModal((current) => ({
            ...(current || { error: '', reloadError: '' }),
            view: 'discard',
            fromNavigation: true,
            navTargetLabel: targetUser ? (targetUser.nickname || targetUser.username) : '',
            returnView: current?.view === 'discard' ? current.returnView : (current?.view || 'edit')
          }));
        }
        // busy / invalid-user / pending-nav：只复位 URL，不清草稿、不弹窗、不改待办目标。
        restoreCommittedUrlViaReplace();
        return;
      }

      if (decision.kind === 'block-and-restore') {
        if (decision.reason === 'dirty') {
          // 记住目标学员，先复位地址栏再弹既有丢弃确认；
          // 确认丢弃切目标，继续编辑则保留当前学员。
          pendingNavRef.current = decision.target;
          setNoteModal((current) => ({
            ...(current || { error: '', reloadError: '' }),
            view: 'discard',
            returnView: current?.view === 'discard' ? current.returnView : (current?.view || 'edit')
          }));
        }
        // busy 不清草稿、不弹窗，只保留当前学员 URL。
        restoreCommittedUrl(decision.restoreDelta);
        return;
      }

      if (decision.kind === 'commit') {
        // 浏览器已到目标条目，不再 go；只更新索引并切学员。
        commitNavigation(decision.userId, decision.index, { navigate: false });
      }
    }
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    function closePicker(event) {
      if (pickerRef.current && !pickerRef.current.contains(event.target)) setIsPickerOpen(false);
      if (classPickerRef.current && !classPickerRef.current.contains(event.target)) setIsClassPickerOpen(false);
    }
    document.addEventListener('mousedown', closePicker);
    return () => document.removeEventListener('mousedown', closePicker);
  }, []);

  const activeClasses = useMemo(() => classes.filter((item) => item.is_active !== false), [classes]);
  const classNameById = useMemo(() => new Map(classes.map((item) => [item.id, item.name])), [classes]);

  const visibleUsers = useMemo(() => {
    const keyword = studentKeyword.trim().toLowerCase();
    return [...users]
      .filter((user) => selectedClassIds.length === 0 || selectedClassIds.includes(user.class_id))
      .filter((user) => !keyword || String(user.nickname || user.username).toLowerCase().includes(keyword) || String(user.username).toLowerCase().includes(keyword))
      .sort((a, b) => Number(b.is_active) - Number(a.is_active));
  }, [selectedClassIds, studentKeyword, users]);

  useEffect(() => {
    if (!studentListRef.current || visibleUsers.length === 0) return;
    const savedTop = readSavedScroll(STUDENT_LIST_SCROLL_KEY);
    if (savedTop > 0) requestAnimationFrame(() => { if (studentListRef.current) studentListRef.current.scrollTop = savedTop; });
  }, [visibleUsers.length]);

  const filteredOptions = useMemo(() => {
    const keyword = pushKeyword.trim().toLowerCase();
    return contentOptions
      .filter((item) => pushScope === 'all' || item.kind === pushScope)
      .filter((item) => !keyword || `${item.title} ${item.meta}`.toLowerCase().includes(keyword))
      .slice(0, 24);
  }, [contentOptions, pushKeyword, pushScope]);

  const filteredOperations = useMemo(() => {
    return operations.filter((operation) => historyMatches(operation, { keyword: historyKeyword, start: historyStart, end: historyEnd }));
  }, [historyKeyword, historyStart, historyEnd, operations]);
  const invalidHistoryRange = Boolean(historyStart && historyEnd && historyStart > historyEnd);

  useEffect(() => {
    if (!historyListRef.current || !selectedUserId) return;
    const savedTop = readSavedScroll(`${HISTORY_LIST_SCROLL_PREFIX}${selectedUserId}`);
    requestAnimationFrame(() => { if (historyListRef.current) historyListRef.current.scrollTop = savedTop; });
  }, [filteredOperations.length, selectedUserId]);

  const selectedKeys = useMemo(() => new Set(selectedObjects.map(objectKey)), [selectedObjects]);
  const markedCount = useMemo(() => users.filter((user) => user.is_marked && user.is_active).length, [users]);
  const latestActiveOperationId = useMemo(() => operations.filter((operation) => !operation.is_deleted).sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0]?.operation_id, [operations]);
  const isSelectedUserDisabled = selectedUser?.is_active === false;

  function toggleClass(classId) {
    setSelectedClassIds((current) => current.includes(classId) ? current.filter((id) => id !== classId) : [...current, classId]);
  }

  function selectAllClasses() {
    setSelectedClassIds(classes.map((item) => item.id));
  }

  function clearAllClasses() {
    setSelectedClassIds([]);
  }

  function toggleObject(item) {
    const key = objectKey(item);
    setSelectedObjects((current) => {
      if (current.some((selected) => objectKey(selected) === key)) {
        return current.filter((selected) => objectKey(selected) !== key);
      }
      if (current.length >= MAX_ASSIGNMENTS) {
        setStatus(`本次最多选择 ${MAX_ASSIGNMENTS} 个作业对象`);
        return current;
      }
      return [...current, item];
    });
  }

  async function fillLastAssignment() {
    if (!selectedUserId || busy || fillBusy) return;
    const userId = selectedUserId;
    const version = ++fillRequestRef.current.version;
    fillRequestRef.current.userId = userId;
    setFillBusy(true);
    try {
      setStatus('正在回填上次作业...');
      const result = await fetchLatestUserAssignment(userId);
      // 回填期间切换学员或重复点击产生旧响应，一律丢弃。
      if (!isResponseCurrent({ requestVersion: version, currentVersion: fillRequestRef.current.version, requestedUserId: userId, currentUserId: selectedUserIdRef.current })) return;
      const data = result.data || {};
      const selected = buildSelectionFromLatest(data.objects || [], MAX_ASSIGNMENTS);
      const requirements = latestRequirements(data);

      // 按稳定 ID 直接构造勾选项并补入候选；当前标题/序号不被旧候选同名覆盖。
      setSelectedObjects(selected);
      setContentOptions((current) => mergeContentOptionsWithSelection(current, selected));
      setPracticeRequirement(requirements.practiceRequirement);
      setSubmitRequirement(requirements.submitRequirement);

      if (!data.operationId) {
        setStatus('暂无可回填的作业数据');
        return;
      }
      const when = `${dayLabel(data.assignmentDate)} ${timeLabel(data.assignmentDate)}`;
      if (selected.length === 0) {
        // 最新批次目标全部失效：不回退旧批次，仍回填该批次要求。
        setStatus(`已回填上次作业（${when} 布置）的练习/提交要求，原资源当前不可访问`);
      } else {
        setStatus(`已回填上次作业（${when} 布置，${selected.length} 项），可修改后再推送`);
      }
    } catch (error) {
      if (isResponseCurrent({ requestVersion: version, currentVersion: fillRequestRef.current.version, requestedUserId: userId, currentUserId: selectedUserIdRef.current })) {
        setStatus(error?.message || '回填上次作业失败');
      }
    } finally {
      // 只有当前版本的回填能解除 busy；旧版本不得清空新请求的 busy 状态。
      if (version === fillRequestRef.current.version) setFillBusy(false);
    }
  }

  async function submitAssignment(event) {
    event.preventDefault();
    if (!selectedUserId || busy) return;
    const trimmedPracticeRequirement = practiceRequirement.trim();
    const trimmedSubmitRequirement = submitRequirement.trim();
    if (selectedObjects.length === 0 && !trimmedPracticeRequirement && !trimmedSubmitRequirement) {
      setStatus('请至少填写一项作业内容（视频作业、练习要求或提交要求）');
      return;
    }
    if (trimmedPracticeRequirement.length > REQUIREMENT_MAX_LENGTH || trimmedSubmitRequirement.length > REQUIREMENT_MAX_LENGTH) {
      setStatus(`练习要求和提交要求各最多 ${REQUIREMENT_MAX_LENGTH} 个字`);
      return;
    }
    if (isSelectedUserDisabled) {
      setStatus('停用学员不可布置新作业');
      return;
    }

    setBusy(true);
    try {
      setStatus('正在推送作业...');
      await createUserAssignment({ userId: selectedUserId, objects: selectedObjects, practiceRequirement: trimmedPracticeRequirement, submitRequirement: trimmedSubmitRequirement });
      setSelectedObjects([]);
      setPracticeRequirement('');
      setSubmitRequirement('');
      setIsPickerOpen(false);
      await loadAssignments(selectedUserId);
      setStatus('作业已推送');
    } catch (error) {
      setStatus(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteOperation(operationId, reason) {
    if (!reason?.trim()) {
      setStatus('请填写删除原因');
      return;
    }
    try {
      setStatus('正在删除历史记录...');
      await deleteOperation({ operationId, reason: reason.trim() });
      setModal(null);
      await loadAssignments(selectedUserId);
    } catch (error) {
      setStatus(error.message);
    }
  }


  // ---- 学员备注：独立加载 / 错误 / 重试，失败不阻塞历史作业 ----
  async function loadNote(userId, { signal, retry = false } = {}) {
    if (!userId) return null;
    const guard = noteGuardRef.current;
    const token = guard.begin(userId);
    setNoteLoading(true);
    setNoteError('');
    if (!retry) {
      setStudentNote(null);
      setNoteDraft('');
    }
    try {
      const result = await fetchManagedUserNote({ userId, signal });
      if (!guard.isCurrent(token)) return null;
      const note = result.data || { content: '', updated_by_username: '', updated_at: null, revision: 0 };
      setStudentNote(note);
      setNoteDraft(note.content || '');
      return note;
    } catch (error) {
      if (!guard.isCurrent(token) || isAbortError(error)) return null;
      setNoteError(error.message || '获取学员备注失败');
      setStudentNote(null);
      return null;
    } finally {
      if (guard.isCurrent(token)) setNoteLoading(false);
    }
  }

  function retryLoadNote() {
    if (!selectedUserId) return;
    noteAbortRef.current?.abort();
    const controller = new AbortController();
    noteAbortRef.current = controller;
    loadNote(selectedUserId, { signal: controller.signal, retry: true });
  }

  function openNoteEditor() {
    if (!canOpenNoteEditor({ loaded: Boolean(studentNote), busy: noteBusy })) return;
    setModal(null);
    // 保存/重载绑定打开弹窗时的学员，后续任何切人都不得改写请求对象。
    noteModalUserIdRef.current = selectedUserIdRef.current;
    setNoteDraft(studentNote.content || '');
    setNoteModal({ view: 'edit', error: '', reloadError: '' });
  }

  function closeNoteModal() {
    setNoteModal(null);
    // 关闭后把焦点还给「修改备注」按钮。
    requestAnimationFrame(() => editNoteButtonRef.current?.focus());
  }

  function requestCloseNoteModal() {
    if (noteBusy) return; // 保存/重载中禁止关闭（Esc、遮罩、取消按钮统一走这里）
    // 重载确认视图不是“丢弃已确认”：Esc / 遮罩先退回冲突视图，不静默重载。
    if (noteModal?.view === 'reload-confirm') {
      setNoteModal((current) => current ? { ...current, view: 'conflict', reloadError: '' } : current);
      return;
    }
    if (isNoteDirty(noteDraft, studentNote?.content || '')) {
      // 主动关闭触发的丢弃确认：明确不是导航，避免沿用上一次导航文案。
      setNoteModal((current) => current ? {
        ...current,
        view: 'discard',
        fromNavigation: false,
        navTargetLabel: '',
        returnView: current.view === 'discard' ? current.returnView : current.view
      } : current);
      return;
    }
    closeNoteModal();
  }

  function discardNoteDraft() {
    const pending = pendingNavRef.current;
    setNoteDraft(studentNoteRef.current?.content || '');
    closeNoteModal();
    if (!pending) return;
    if (pending.index == null) {
      // 外部未索引条目：目标索引未知，无法 history.go；
      // 丢弃后 replace 当前 URL 到目标并切换。
      commitUnindexedNavigation(pending.userId);
    } else {
      // 常规索引路径：切到目标学员并 go 到目标历史条目。
      commitNavigation(pending.userId, pending.index);
    }
  }

  function continueEditNote() {
    // 继续编辑即放弃待办的历史导航，保留当前学员与已复位的 URL。
    pendingNavRef.current = null;
    setNoteModal((current) => current ? { ...current, view: current.returnView || 'edit' } : current);
  }

  async function reloadNoteFromConflict() {
    const userId = noteModalUserIdRef.current ?? selectedUserIdRef.current;
    if (!userId || noteBusy) return;
    const guard = noteGuardRef.current;
    const token = guard.begin(userId);
    setNoteBusy(true);
    setNoteModal((current) => current ? { ...current, reloadError: '' } : current);
    try {
      const result = await fetchManagedUserNote({ userId });
      if (!guard.isCurrent(token)) return;
      const note = result.data || { content: '', updated_by_username: '', updated_at: null, revision: 0 };
      setStudentNote(note);
      setNoteDraft(note.content || '');
      setNoteModal((current) => current ? { ...current, view: 'edit', reloadError: '' } : current);
    } catch (error) {
      if (!guard.isCurrent(token) || isAbortError(error)) return;
      // 重载失败：草稿与旧版本都保留，允许再次重试。
      setNoteModal((current) => current ? { ...current, reloadError: error.message || '重新载入失败，请重试' } : current);
    } finally {
      if (guard.isCurrent(token)) setNoteBusy(false);
    }
  }

  async function saveStudentNote() {
    // 写回对象固定为打开弹窗的学员，避免历史切换 / 竞态把备注写到别人名下。
    const userId = noteModalUserIdRef.current ?? selectedUserIdRef.current;
    if (!userId || noteBusy || !studentNote) return false;
    const guard = noteGuardRef.current;
    // 捕获 userId 与请求序号：切学员后迟到的保存响应不得关闭新学员弹窗。
    const token = guard.begin(userId);
    const revision = studentNote.revision;
    const content = normalizeNoteContent(noteDraft);
    if (isNoteOverLimit(content)) {
      setNoteModal((current) => current ? { ...current, error: `备注最多 ${NOTE_MAX_CODE_POINTS} 字` } : current);
      return false;
    }
    setNoteBusy(true);
    setNoteModal((current) => current ? { ...current, error: '' } : current);
    try {
      const result = await updateManagedUserNote({ userId, content, revision });
      if (!guard.isCurrent(token)) return false;
      const note = result.data || studentNote;
      setStudentNote(note);
      setNoteDraft(note.content || '');
      setStatus('学员备注已保存');
      return true;
    } catch (error) {
      if (!guard.isCurrent(token)) return false;
      if (isNoteConflict(error)) {
        // 409：保留草稿，展示重新载入 / 确认丢弃。
        setNoteModal((current) => current ? { ...current, view: 'conflict', error: '', reloadError: '' } : current);
      } else {
        setNoteModal((current) => current ? { ...current, error: error.message || '保存学员备注失败' } : current);
      }
      return false;
    } finally {
      if (guard.isCurrent(token)) setNoteBusy(false);
    }
  }

  async function handleToggleMark(user) {
    if (!isSuperAdmin || !user?.is_active) return;
    try {
      await updateManagedUserMark({ id: user.id, isMarked: !user.is_marked });
      await loadUsers();
      await loadAssignments(user.id);
      setStatus(`${user.is_marked ? '已取消标记' : '已标记'}「${user.nickname || user.username}」`);
    } catch (error) {
      setStatus(error.message);
    }
  }

  async function handleClearMarks() {
    try {
      const result = await clearManagedUserMarks();
      setModal(null);
      await loadUsers();
      if (selectedUserId) await loadAssignments(selectedUserId);
      setStatus(`已清除全部标记（${result.data.clearedCount} 位学生）`);
    } catch (error) {
      setStatus(error.message);
    }
  }

  if (!admin) return <p className="empty-text">正在检查老师登录状态...</p>;

  const accountName = admin.nickname || admin.username;
  const isDisabledTeacher = admin.role === 'teacher' && admin.status === 'disabled';
  const noClass = classes.length === 0 && !isSuperAdmin;
  // 备注署名时间显式按 Asia/Shanghai 解析，不依赖浏览器本机时区。
  const noteSignatureTime = studentNote?.updated_at ? beijingDateTime(studentNote.updated_at) : null;
  const noteSignatureName = studentNote?.updated_by_nickname || studentNote?.updated_by_username;

  if (isDisabledTeacher) {
    return (
      <>
        <AppNav role={admin.role} accountName={accountName} nickname={admin.nickname} username={admin.username} homeHref="/tracks" actions={<span className="role-tag">老师 · {accountName}</span>} />
        <main className={`${styles.studentManage} home student-manage`}>
          <div className="noclass-mask show" role="alert">
            <div className="disabled-note">
              <h3>此账号已停用</h3>
              <p>请联系教导主任获取工作内容。停用期间无法查看学生记录与布置作业。</p>
            </div>
          </div>
        </main>
      </>
    );
  }

  return (
    <>
      <AppNav role={admin.role} accountName={accountName} nickname={admin.nickname} username={admin.username} homeHref="/tracks" actions={<span className="role-tag">{isSuperAdmin ? '教导主任' : '老师'} · {accountName}</span>} />
      <main className={`${styles.studentManage} home student-manage`}>
        <div className="cols rise d1">
          <section className="zone side">
            <div className="zone-head">
              <h2>选择学生</h2>
              <span className="meta num">共 {visibleUsers.length} 人</span>
              {isSuperAdmin && markedCount > 0 ? <button type="button" className="mk-clear" title={`清除全部标记（${markedCount} 人）`} aria-label={`清除全部标记（${markedCount} 人）`} onClick={() => setModal({ type: 'clearMarks' })}><span className="mk-clear-dot">{markedCount}</span><span className="mk-clear-text">清标</span></button> : null}
            </div>
            <div className="filters">
              <div>
                <div className="f-lbl">班级</div>
                <div className={`cls-dd${isClassPickerOpen ? ' open' : ''}`} ref={classPickerRef}>
                  <button type="button" className="cls-dd-btn" aria-haspopup="listbox" aria-expanded={isClassPickerOpen} onClick={() => setIsClassPickerOpen((open) => !open)}>
                    <span className="lb">{selectedClassIds.length === classes.length ? '全部班级' : selectedClassIds.length === 0 ? '未选择班级' : `已选 ${selectedClassIds.length} 个班级`}</span>
                    <ChevronIcon />
                  </button>
                  <div className="cls-dd-panel">
                    <div className="cls-dd-ops">
                      <button type="button" onClick={selectAllClasses} disabled={selectedClassIds.length === classes.length}>全选</button>
                      <button type="button" onClick={clearAllClasses} disabled={selectedClassIds.length === 0}>全不选</button>
                    </div>
                    <div className="cls-dd-list" role="listbox" aria-multiselectable="true">
                      {classes.map((cls) => <button type="button" role="option" aria-selected={selectedClassIds.includes(cls.id)} className={`cls-opt${selectedClassIds.includes(cls.id) ? ' on' : ''}`} onClick={() => toggleClass(cls.id)} key={cls.id}><span className="cbx">{selectedClassIds.includes(cls.id) ? '✓' : ''}</span><span>{cls.name}</span></button>)}
                    </div>
                  </div>
                </div>
              </div>
              <div>
                <div className="f-lbl">学生 <span>（支持搜索）</span></div>
                <label className="stu-search" style={{ marginTop: 6 }}>
                  <SearchIcon />
                  <input type="text" value={studentKeyword} onChange={(event) => setStudentKeyword(event.target.value)} placeholder="搜索学生昵称…" />
                </label>
              </div>
            </div>
            <div className="stu-list scroll" ref={studentListRef} onScroll={(event) => saveScroll(STUDENT_LIST_SCROLL_KEY, event.currentTarget.scrollTop)}>
              {visibleUsers.map((user) => (
                <div role="button" tabIndex={0} className={`stu-item${selectedUserId === user.id ? ' on' : ''}${user.is_active ? '' : ' dis'}`} onClick={() => selectUser(user.id)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') selectUser(user.id); }} key={user.id}>
                  <span className="ava">{initial(user.nickname || user.username)}</span>
                  <span className="info"><span className="nm">{user.nickname || user.username}</span><span className="cls">{classNameById.get(user.class_id) || '未分班'}</span></span>
                  {!user.is_active ? <span className="st">停用</span> : null}
                  {isSuperAdmin && user.is_active ? <button type="button" className={`mk${user.is_marked ? ' on' : ''}`} title={user.is_marked ? '取消标记' : '标记学生'} aria-label={`${user.is_marked ? '取消标记' : '标记'} ${user.nickname || user.username}`} onClick={(event) => { event.stopPropagation(); handleToggleMark(user); }}><i /></button> : null}
                </div>
              ))}
              {visibleUsers.length === 0 ? <p className="stu-empty">未找到匹配的学生。</p> : null}
            </div>
          </section>

          <section className="main">
            <div className="zone history-zone">
              <div className="zone-head history-head">
                <h2>历史作业</h2>
                <span className="meta num">{operations.length ? `${filteredOperations.length}/${operations.length} 次记录` : '—'}</span>
                <button type="button" className="hist-top" onClick={() => historyListRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}>回到顶部</button>
                <button ref={editNoteButtonRef} type="button" className="hist-top" onClick={openNoteEditor} disabled={!canOpenNoteEditor({ loaded: Boolean(studentNote), busy: noteBusy })}>修改备注</button>
              </div>
              {selectedUser ? (
                <section className="student-note" aria-label="学员备注">
                  <div className="student-note-head">
                    <strong>学员备注</strong>
                    <span className="student-note-meta" title={`${selectedUser.nickname || ''} ${selectedUser.username || ''}`}>
                      {selectedUser.nickname || selectedUser.username}{selectedUser.nickname && selectedUser.username ? `（${selectedUser.username}）` : ''}
                      {noteSignatureName ? ` · ${noteSignatureName}${noteSignatureTime ? ` ${noteSignatureTime}` : ''} 修改` : ''}
                    </span>
                    <span className="student-note-count">{countNoteCodePoints(studentNote?.content || '')} / {NOTE_MAX_CODE_POINTS}</span>
                  </div>
                  <div
                    key={`note-content:${selectedUserId}`}
                    ref={studentNoteContentRef}
                    className="student-note-content"
                  >
                    {noteLoading ? '正在载入备注…' : noteError ? <span className="note-load-error">{noteError}<button type="button" className="note-retry" onClick={retryLoadNote}>重试</button></span> : (studentNote?.content || '暂无学员备注')}
                  </div>
                </section>
              ) : null}
              <div className={`hist-search${invalidHistoryRange ? ' invalid' : ''}`} aria-label="历史作业筛选">
                <HistoryDate label="开始日期" value={historyStart} onChange={setHistoryStart} />
                <span className="history-date-sep">至</span>
                <HistoryDate label="结束日期" value={historyEnd} onChange={setHistoryEnd} />
                <SearchIcon />
                <input type="text" value={historyKeyword} onChange={(event) => setHistoryKeyword(event.target.value)} placeholder="搜索练习内容 / 推送标题" aria-label="历史作业关键词" />
              </div>
              <div className="rec-list scroll" ref={historyListRef} onScroll={(event) => selectedUserId && saveScroll(`${HISTORY_LIST_SCROLL_PREFIX}${selectedUserId}`, event.currentTarget.scrollTop)}>
                {filteredOperations.map((operation) => (
                  <div className={`hw-item${operation.is_deleted ? ' deleted' : ''}`} key={operation.operation_id}>
                    <div className="hw-main">
                      <div className="history-record-heading">{dayLabel(operation.created_at)}　　{operation.admin_username || '老师'}　{timeLabel(operation.created_at)}</div>
                      <div className="hw-items snapshot">
                        {(operation.videos || []).map((item) => <span className="it" key={item.assignment_id}>{item.title}</span>)}
                      </div>
                      {(operation.practice_requirement || operation.submit_requirement) ? <div className="hw-msg-pair">
                        {operation.practice_requirement ? <div className="hw-msg-line"><span className="hw-msg-label">练习要求：</span><span className="hw-msg-text">{operation.practice_requirement}</span></div> : null}
                        {operation.submit_requirement ? <div className="hw-msg-line"><span className="hw-msg-label">提交要求：</span><span className="hw-msg-text">{operation.submit_requirement}</span></div> : null}
                      </div> : null}
                      {operation.is_deleted ? <div className="hw-delnote"><b>已删除：</b>{operation.delete_reason || '记录已删除'}</div> : null}
                    </div>
                    <span className="hw-action">{!operation.is_deleted ? <button type="button" className={`hw-del${latestActiveOperationId === operation.operation_id ? ' latest' : ''}`} disabled={latestActiveOperationId === operation.operation_id} title={latestActiveOperationId === operation.operation_id ? '最新作业不能删除，请先布置一条新的作业' : '删除这条记录'} onClick={() => latestActiveOperationId !== operation.operation_id && setModal({ type: 'deleteOperation', operation })}>删除</button> : null}</span>
                  </div>
                ))}
                {filteredOperations.length === 0 ? <p className="rec-empty">{invalidHistoryRange ? '开始日期不能晚于结束日期，请重新选择。' : selectedUser ? (operations.length ? '没有匹配的历史作业。' : '还没有历史作业。') : '在左侧选择一位学生，查看 TA 的历史作业'}</p> : null}
              </div>
            </div>
          </section>

          <section className="aside">
            <div className="zone">
              <div className="zone-head"><h2>布置作业</h2></div>
              <form className="push-body" onSubmit={submitAssignment}>
                {isSelectedUserDisabled ? <div className="push-notice show"><b>该学员账号已停用</b> · {isSuperAdmin ? '请先恢复账号后再布置作业' : '请联系教导主任启用账号'}</div> : null}
                <div className={`hw-picker${isSelectedUserDisabled ? ' disabled' : ''}`} ref={pickerRef}>
                  <div className="stu-search">
                    <SearchIcon />
                    <input type="text" disabled={isSelectedUserDisabled} value={pushKeyword} onFocus={() => setIsPickerOpen(true)} onChange={(event) => { setPushKeyword(event.target.value); setIsPickerOpen(true); }} placeholder="搜索合集 / 单课 / 单 P 名称…" />
                    <select disabled={isSelectedUserDisabled} className="hw-scope" value={pushScope} onChange={(event) => setPushScope(event.target.value)} aria-label="搜索范围">
                      <option value="all">范围：不限</option>
                      <option value="collection">合集</option>
                      <option value="lesson">单课</option>
                      <option value="part">单 P</option>
                    </select>
                  </div>
                  <div className={`hw-drop${isPickerOpen ? ' open' : ''}`} aria-hidden={!isPickerOpen}>
                    {filteredOptions.map((item) => {
                      const key = objectKey(item);
                      const selected = selectedKeys.has(key);
                      return (
                        <button type="button" disabled={isSelectedUserDisabled} className={`hw-item${selected ? ' off' : ''}`} onClick={() => { toggleObject(item); setIsPickerOpen(false); }} key={key}>
                          <span className={`ptag ${optionClass(item.kind)}`}>{optionKindLabel(item.kind)}</span>
                          <span className="hnm">{item.title}</span>
                          <span className="hmeta">{selected ? '已选择' : item.meta}</span>
                        </button>
                      );
                    })}
                    {filteredOptions.length === 0 ? <div className="pick-empty show">未找到匹配的内容，换个关键词试试</div> : null}
                  </div>
                </div>
                <div className="picked-box show">
                  <div className="picked-lbl">已选作业 <b className="num">{selectedObjects.length}/{MAX_ASSIGNMENTS}</b> · 点击 × 可移除</div>
                  <div className="picked-list">
                    {selectedObjects.length === 0 ? <div className="picked-empty">还没有选择作业内容，用上方搜索添加（最多 {MAX_ASSIGNMENTS} 项）</div> : null}
                    {selectedObjects.map((item) => (
                      <div className="picked-item" key={objectKey(item)}>
                        <span className="pk-kind">{optionKindLabel(item.kind)}</span>
                        <span className="pn">{item.title}</span>
                        <button type="button" className="pk-del" disabled={isSelectedUserDisabled} onClick={() => toggleObject(item)}>×</button>
                      </div>
                    ))}
                  </div>
                </div>
                <div className="msg-pair">
                  <textarea className="msg-box" disabled={isSelectedUserDisabled} maxLength={REQUIREMENT_MAX_LENGTH} value={practiceRequirement} onChange={(event) => setPracticeRequirement(event.target.value)} placeholder="练习要求（选填）…" aria-label="练习要求" />
                  <textarea className="msg-box" disabled={isSelectedUserDisabled} maxLength={REQUIREMENT_MAX_LENGTH} value={submitRequirement} onChange={(event) => setSubmitRequirement(event.target.value)} placeholder="视频提交要求（选填）…" aria-label="视频提交要求" />
                </div>
                <div className="push-foot">
                  <button type="button" className="btn-shortcut" disabled={busy || fillBusy || isSelectedUserDisabled || !selectedUser} onClick={fillLastAssignment}>{fillBusy ? '回填中' : '上次作业'}</button>
                  <button className="btn-main" type="submit" disabled={busy || noClass || !selectedUserId || isSelectedUserDisabled}>{busy ? '推送作业中' : '推送作业'}</button>
                  {status ? <span className="tip">{status}</span> : null}
                </div>
              </form>
            </div>
          </section>
        </div>

        {noClass ? (
          <div className="noclass-mask show" role="alert"><div className="disabled-note"><h3>暂无带班班级</h3><p>请联系教导主任获取工作内容</p></div></div>
        ) : null}

        {modal || noteModal ? (
          <div
            className="manage-modal-mask"
            role="dialog"
            aria-modal="true"
            onMouseDown={(event) => {
              if (event.target !== event.currentTarget) return;
              if (noteModal) requestCloseNoteModal();
              else setModal(null);
            }}
          >
            <div className={`manage-modal${noteModal ? ' note-modal' : ''}`}>
              {modal?.type === 'deleteOperation' ? (
                <>
                  <h3>删除历史作业</h3>
                  <p>删除后仅保留记录和删除原因，不会物理清除数据。</p>
                  <label>删除原因<textarea autoFocus value={modal.reason || ''} onChange={(event) => setModal({ ...modal, reason: event.target.value })} placeholder="如：手滑布置错了" maxLength={200} /></label>
                  <div className="manage-modal-ops"><button type="button" className="mbtn" onClick={() => setModal(null)}>取消</button><button type="button" className="mbtn danger" onClick={() => handleDeleteOperation(modal.operation.operation_id, modal.reason)}>确认删除</button></div>
                </>
              ) : null}
              {modal?.type === 'clearMarks' ? (
                <>
                  <h3>清除全部标记</h3>
                  <p>将清除全部 active 学员的标记，不受当前班级和搜索筛选影响。</p>
                  <div className="manage-modal-ops"><button type="button" className="mbtn" onClick={() => setModal(null)}>取消</button><button type="button" className="mbtn mark" onClick={handleClearMarks}>确认清除</button></div>
                </>
              ) : null}
              {noteModal ? (
                <NoteModal
                  user={selectedUser}
                  note={studentNote}
                  draft={noteDraft}
                  busy={noteBusy}
                  view={noteModal.view}
                  error={noteModal.error}
                  reloadError={noteModal.reloadError}
                  fromNavigation={noteModal.fromNavigation}
                  navTargetLabel={noteModal.navTargetLabel}
                  onDraftChange={setNoteDraft}
                  onCloseRequest={requestCloseNoteModal}
                  onDiscardConfirm={discardNoteDraft}
                  onContinueEdit={continueEditNote}
                  onSave={async () => { const saved = await saveStudentNote(); if (saved) closeNoteModal(); }}
                  onReload={reloadNoteFromConflict}
                  onRequestReload={() => setNoteModal((current) => current ? { ...current, view: 'reload-confirm', reloadError: '' } : current)}
                  onBackFromReloadConfirm={() => setNoteModal((current) => current ? { ...current, view: 'conflict', reloadError: '' } : current)}
                  onDiscardFromConflict={discardNoteDraft}
                />
              ) : null}
            </div>
          </div>
        ) : null}
      </main>
    </>
  );
}

function HistoryDate({ label, value, onChange }) {
  const input = useRef(null);
  function openCalendar() {
    try { input.current?.showPicker?.(); } catch { input.current?.focus(); }
  }
  return <label className="history-date" onClick={openCalendar}>
    <span>{value ? value.replaceAll('-', ' / ') : '年 / 月 / 日'}</span>
    <input ref={input} type="date" value={value} onChange={(event) => onChange(event.target.value)} aria-label={label} />
  </label>;
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

function ChevronIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>;
}
