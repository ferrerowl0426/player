import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readNavIndex,
  makeNavState,
  buildUserUrl,
  userIdFromUrl,
  navRestoreDelta,
  decidePopState
} from './userNavigationLogic.js';

test('history.state 索引读写：非法索引与空 state 返回 null，既有字段不被丢失', () => {
  assert.equal(readNavIndex(null), null);
  assert.equal(readNavIndex({}), null);
  assert.equal(readNavIndex({ adminUsersNavIndex: -1 }), null);
  assert.equal(readNavIndex({ adminUsersNavIndex: 1.5 }), null);
  assert.equal(readNavIndex({ adminUsersNavIndex: '2' }), null);
  assert.equal(readNavIndex({ adminUsersNavIndex: 0 }), 0);
  assert.equal(readNavIndex({ adminUsersNavIndex: 7 }), 7);

  // Next.js 等框架会往 history.state 写自己的字段，写入导航字段时必须保留。
  const merged = makeNavState({ __NA: true, foo: 'bar', adminUsersNavIndex: 99 }, 3, 12);
  assert.deepEqual(merged, { __NA: true, foo: 'bar', adminUsersNavIndex: 3, adminUsersUserId: 12 });
  assert.deepEqual(makeNavState(null, 0, 1), { adminUsersNavIndex: 0, adminUsersUserId: 1 });
});

test('URL 学员解析与构造：保留其他查询参数，非法值归 null', () => {
  assert.equal(userIdFromUrl('?user=12'), 12);
  assert.equal(userIdFromUrl('?user=12&kw=a'), 12);
  assert.equal(userIdFromUrl('?kw=a'), null);
  assert.equal(userIdFromUrl('?user='), null);
  assert.equal(userIdFromUrl('?user=0'), null);
  assert.equal(userIdFromUrl('?user=-3'), null);
  assert.equal(userIdFromUrl('?user=abc'), null);
  assert.equal(userIdFromUrl(''), null);

  // 构造时只覆盖 user，其他参数与顺序保持不变。
  assert.equal(buildUserUrl('?kw=a&user=1&scope=x', 2), '/admin/users?kw=a&user=2&scope=x');
  assert.equal(buildUserUrl('', 5), '/admin/users?user=5');
});

test('复位位移：前后双向都从目标条目指回提交条目；无效索引位移为 0', () => {
  // 用户后退：提交条目 2，落到条目 1 → 位移 +1（前进回 2）。
  assert.equal(navRestoreDelta(2, 1), 1);
  // 用户前进：提交条目 1，落到条目 2 → 位移 -1（后退回 1）。
  assert.equal(navRestoreDelta(1, 2), -1);
  assert.equal(navRestoreDelta(0, 0), 0);
  assert.equal(navRestoreDelta(null, 2), 0);
  assert.equal(navRestoreDelta(2, null), 0);
});

const base = {
  committedIndex: 2,
  committedUserId: 20,
  knownUserIds: [10, 20, 30],
  dirty: false,
  busy: false,
  pendingNav: false
};

test('正常前进/后退：提交目标学员并登记新索引', () => {
  const decision = decidePopState({ ...base, eventIndex: 1, urlUserId: 10 });
  assert.deepEqual(decision, { kind: 'commit', userId: 10, index: 1 });

  const forward = decidePopState({ ...base, eventIndex: 3, urlUserId: 30 });
  assert.deepEqual(forward, { kind: 'commit', userId: 30, index: 3 });
});

test('落回自身提交条目 / 有效索引路径上的无效学员：忽略，不写 history', () => {
  assert.equal(decidePopState({ ...base, eventIndex: 2, urlUserId: 20 }).reason, 'committed-entry');
  assert.equal(decidePopState({ ...base, eventIndex: 1, urlUserId: 999 }).reason, 'invalid-user');
  assert.equal(decidePopState({ ...base, eventIndex: 1, urlUserId: null }).reason, 'invalid-user');
  assert.equal(decidePopState({ ...base, eventIndex: 1, urlUserId: 10, knownUserIds: [] }).reason, 'invalid-user');
});

test('同一学员的另一条历史：即使有草稿也不阻塞提交', () => {
  const decision = decidePopState({ ...base, eventIndex: 1, urlUserId: 20, dirty: true, busy: true });
  assert.deepEqual(decision, { kind: 'commit', userId: 20, index: 1, sameUser: true });
});

test('脏草稿：阻塞并反向复位，记录待办目标（前进/后退两个方向）', () => {
  const back = decidePopState({ ...base, eventIndex: 1, urlUserId: 10, dirty: true });
  assert.equal(back.kind, 'block-and-restore');
  assert.equal(back.reason, 'dirty');
  assert.deepEqual(back.target, { userId: 10, index: 1 });
  assert.equal(back.restoreDelta, 1);

  const forward = decidePopState({ ...base, committedIndex: 1, committedUserId: 10, eventIndex: 2, urlUserId: 20, dirty: true });
  assert.equal(forward.kind, 'block-and-restore');
  assert.equal(forward.restoreDelta, -1);
  assert.deepEqual(forward.target, { userId: 20, index: 2 });
});

test('保存/重载 busy：优先阻塞并复位 URL，且不因脏草稿弹确认', () => {
  const decision = decidePopState({ ...base, eventIndex: 1, urlUserId: 10, busy: true, dirty: true });
  assert.equal(decision.kind, 'block-and-restore');
  assert.equal(decision.reason, 'busy');
  assert.equal(decision.restoreDelta, 1);
});

test('已有待办目标时反复 back/forward：只复位 URL，不改待办目标', () => {
  const pending = { userId: 10, index: 1 };
  const back = decidePopState({ ...base, eventIndex: 1, urlUserId: 10, pendingNav: pending });
  assert.equal(back.kind, 'restore-only');
  assert.equal(back.restoreDelta, 1);
  assert.equal(back.target, undefined); // 不产生新目标，确认后仍切原先的 10

  // 已被复位到提交条目时无需再次 history.go。
  const restored = decidePopState({ ...base, eventIndex: 2, urlUserId: 20, pendingNav: pending });
  assert.deepEqual(restored, { kind: 'ignore', reason: 'pending-nav-restored' });
});

test('待办目标优先级高于一切：即使 busy 也不改目标', () => {
  const decision = decidePopState({
    ...base,
    eventIndex: 1,
    urlUserId: 30,
    busy: true,
    dirty: true,
    pendingNav: { userId: 10, index: 1 }
  });
  assert.equal(decision.kind, 'restore-only');
  assert.equal(decision.restoreDelta, 1);
});

test('首屏索引未登记竞态：有效学员直接提交，由提交方登记索引', () => {
  const decision = decidePopState({ ...base, committedIndex: null, eventIndex: 4, urlUserId: 30 });
  assert.equal(decision.kind, 'commit');
  assert.equal(decision.index, 4);
  assert.equal(decision.reason, 'uncommitted');
});

test('未索引同页条目：无保护时 adopt，由调用方 replaceState 登记索引并提交', () => {
  const adopt = decidePopState({ ...base, eventIndex: null, urlUserId: 10 });
  assert.deepEqual(adopt, { kind: 'adopt', userId: 10, reason: 'unindexed-commit' });

  // 同用户没有实质切换，即使有草稿 / 忙碌也直接 adopt（登记索引即可）。
  const same = decidePopState({ ...base, eventIndex: null, urlUserId: 20, dirty: true, busy: true });
  assert.deepEqual(same, { kind: 'adopt', userId: 20, reason: 'unindexed-same-user' });
});

test('未索引同页条目：dirty/busy 无法 history.go，用 replace-restore 复位 URL', () => {
  const busy = decidePopState({ ...base, eventIndex: null, urlUserId: 10, busy: true, dirty: true });
  assert.deepEqual(busy, { kind: 'replace-restore', reason: 'busy' });
  assert.equal(busy.target, undefined); // busy 不记录待办目标、不弹确认

  const dirty = decidePopState({ ...base, eventIndex: null, urlUserId: 10, dirty: true });
  assert.deepEqual(dirty, {
    kind: 'replace-restore',
    reason: 'dirty',
    target: { userId: 10, index: null } // 目标索引未知，确认后用 replace 而非 go
  });
});

test('未索引条目无效学员 / 待办中：replace-restore 复位 URL，不动待办目标', () => {
  assert.deepEqual(
    decidePopState({ ...base, eventIndex: null, urlUserId: 999 }),
    { kind: 'replace-restore', reason: 'invalid-user' }
  );
  assert.deepEqual(
    decidePopState({ ...base, eventIndex: null, urlUserId: null }),
    { kind: 'replace-restore', reason: 'invalid-user' }
  );
  // 列表尚未加载时同样按无效学员复位，避免 UI 与地址栏不一致。
  assert.deepEqual(
    decidePopState({ ...base, eventIndex: null, urlUserId: 10, knownUserIds: [] }),
    { kind: 'replace-restore', reason: 'invalid-user' }
  );

  const pending = { userId: 10, index: null };
  const repeated = decidePopState({ ...base, eventIndex: null, urlUserId: 30, pendingNav: pending });
  assert.deepEqual(repeated, { kind: 'replace-restore', reason: 'pending-nav' });
  assert.deepEqual(pending, { userId: 10, index: null }); // 目标未被改写
});

test('未索引 dirty 完整往返：记目标→复位 URL→确认走 index=null 的 replace 分支', () => {
  let pendingNav = null;
  const blocked = decidePopState({ ...base, eventIndex: null, urlUserId: 10, dirty: true, pendingNav });
  assert.equal(blocked.kind, 'replace-restore');
  assert.equal(blocked.reason, 'dirty');
  pendingNav = blocked.target;
  assert.deepEqual(pendingNav, { userId: 10, index: null });

  // 确认丢弃：调用方见 index 为 null，不 history.go，而是 replace 当前 URL 到目标并切换；
  // 此处仅验证纯逻辑给出的目标足以驱动该分支。
  assert.equal(pendingNav.index, null);
  pendingNav = null;

  // 复位后常规「有索引」路径保持原行为：仍按 commit 走。
  const indexed = decidePopState({ ...base, eventIndex: 3, urlUserId: 30 });
  assert.deepEqual(indexed, { kind: 'commit', userId: 30, index: 3 });
});

test('完整往返：脏草稿阻塞→反复后退只复位→确认丢弃仍切原目标→复位自身不再触发', () => {
  // 提交条目 idx2（学员 20），用户后退到 idx1（学员 10），此时有未保存草稿。
  let committedIndex = 2;
  let committedUserId = 20;
  let pendingNav = null;
  const input = (eventIndex, urlUserId) => ({
    ...base,
    committedIndex,
    committedUserId,
    urlUserId,
    eventIndex,
    dirty: true,
    pendingNav
  });

  const blocked = decidePopState(input(1, 10));
  assert.equal(blocked.kind, 'block-and-restore');
  assert.equal(blocked.reason, 'dirty');
  pendingNav = blocked.target; // { userId: 10, index: 1 }
  assert.equal(blocked.restoreDelta, 1); // go(+1) 回到提交条目 2

  // 复位产生的 popstate 落在提交条目：pending 优先，delta=0 → 忽略，不会递归。
  const restorePop = decidePopState(input(2, 20));
  assert.deepEqual(restorePop, { kind: 'ignore', reason: 'pending-nav-restored' });

  // 用户又按一次后退（再次到 idx1）：只复位，不改待办目标。
  const repeated = decidePopState(input(1, 10));
  assert.equal(repeated.kind, 'restore-only');
  assert.equal(repeated.restoreDelta, 1);
  assert.deepEqual(pendingNav, { userId: 10, index: 1 });

  // 确认丢弃：按待办目标提交；提交方把 committedIndex 更新为 1 并 go(-1) 到 idx1。
  const target = pendingNav;
  const confirmDelta = target.index - committedIndex; // -1
  committedIndex = target.index;
  committedUserId = target.userId;
  pendingNav = null;
  assert.equal(confirmDelta, -1);
  assert.equal(committedUserId, 10);

  // go 产生的 popstate 落在新的提交条目 idx1：忽略，无 history.go 循环。
  const afterConfirm = decidePopState(input(1, 10));
  assert.deepEqual(afterConfirm, { kind: 'ignore', reason: 'committed-entry' });
});
