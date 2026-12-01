// 学员详情页「浏览器历史切换学员」的纯逻辑，不依赖 React / DOM / fetch，
// 供 node:test 直接验证；与 app/admin/users/page.js 共用同一套判定规则。
//
// 约定：由本页写入的每条历史条目都在 history.state 中带一个唯一递增索引
// adminUsersNavIndex 与对应学员 adminUsersUserId。committedIndex 表示当前展示
// 学员所在的历史条目。popstate 落到「非提交条目」时：
//   - 学员有效且无脏草稿 / 未在保存重载 → 提交（切换到目标学员）；
//   - 有脏草稿或正在保存重载 → 用 history.go 反向复位到提交条目，不新增历史
//     条目、不产生 popstate 循环；脏草稿场景额外弹既有丢弃确认并记录待办目标。
//
// 异常外部条目（eventIndex == null，例如 Next.js Link 写入、无本页索引的同页条目）：
// 不能简单 ignore，否则 URL 与当前展示学员错位。此类条目无法用 history.go 定位
// （没有索引可算位移），统一走 replaceState 兜底：
//   - 同页有效学员且无保护 → adopt：replaceState 登记新索引并提交；
//   - dirty/busy → replace-restore：replaceState 把 URL 复位到已提交学员，不 push、
//     不清草稿；dirty 记下目标（index 为 null，目标索引未知），确认丢弃后由调用方
//     replace 当前 URL 到目标并切换；
//   - 无效学员 → 同样复位 URL，避免 UI 与地址栏不一致。
// 该兜底会覆盖外部条目原本的 URL（不保留 unknown 条目原 URL），这是修复错位的合理代价；
// 常规「有索引」路径完全保持原有 history.go 行为。

const NAV_INDEX_KEY = 'adminUsersNavIndex';
const NAV_USER_KEY = 'adminUsersUserId';

// 读取历史条目上的导航索引；没有 / 非法索引返回 null（表示不由本页管理）。
export function readNavIndex(state) {
  if (!state || typeof state !== 'object') return null;
  const index = state[NAV_INDEX_KEY];
  return Number.isInteger(index) && index >= 0 ? index : null;
}

// 生成要写入 history.state 的对象：保留其他应用（如 Next.js）已有的字段，
// 只覆盖本页的两个字段，避免污染或丢失既有 state。
export function makeNavState(state, index, userId) {
  const base = state && typeof state === 'object' ? state : {};
  return { ...base, [NAV_INDEX_KEY]: index, [NAV_USER_KEY]: userId };
}

// 生成带 user 参数的学员详情 URL，保留当前查询串的其他参数与顺序。
export function buildUserUrl(search, userId) {
  const params = new URLSearchParams(search || '');
  params.set('user', String(userId));
  return `/admin/users?${params.toString()}`;
}

// 从查询串解析学员 ID；缺失 / 非法（非正数、NaN）一律返回 null。
export function userIdFromUrl(search) {
  const raw = new URLSearchParams(search || '').get('user');
  if (raw == null || raw === '') return null;
  const id = Number(raw);
  return Number.isFinite(id) && id > 0 ? id : null;
}

// 反向复位所需的相对位移：从 eventIndex 回到 committedIndex。
// 只有两边都是有效整数时才有意义，否则为 0（调用方据此跳过 history.go）。
export function navRestoreDelta(committedIndex, eventIndex) {
  if (!Number.isInteger(committedIndex) || !Number.isInteger(eventIndex)) return 0;
  return committedIndex - eventIndex;
}

// popstate 决策：纯函数，只描述「该做什么」，不操作 history / React 状态。
//
// 入参：
//   eventIndex      —— 当前历史条目上的导航索引（readNavIndex 的结果）
//   committedIndex  —— 当前展示学员所在条目的索引
//   committedUserId —— 当前展示学员 ID
//   urlUserId       —— 当前 URL 里的学员 ID（userIdFromUrl 的结果）
//   knownUserIds    —— 合法学员 ID 列表（尚未加载完时为空）
//   dirty           —— 备注草稿是否有未保存修改
//   busy            —— 是否正在保存 / 重载备注
//   pendingNav      —— 是否已有一个被脏草稿阻塞、等待确认的待办导航
//
// 返回 decision.kind：
//   commit            提交导航：切换到 urlUserId，并把 committedIndex 更新为 eventIndex
//   block-and-restore 阻塞导航并反向复位；reason 为 'dirty' 时同时弹丢弃确认并记录待办目标
//   restore-only      已有待办目标时，反复 back/forward 只复位 URL，不改待办目标
//   adopt             未索引同页条目：replaceState 登记新索引并提交（无保护 / 同用户）
//   replace-restore   未索引条目无法 history.go：replaceState 复位已提交 URL，不改草稿
//   ignore            无需处理（落回自身条目、有效索引路径上的无效学员等）
export function decidePopState({
  eventIndex,
  committedIndex,
  committedUserId,
  urlUserId,
  knownUserIds,
  dirty,
  busy,
  pendingNav
} = {}) {
  const restoreDelta = navRestoreDelta(committedIndex, eventIndex);

  // 已有一个被阻塞的导航：反复 back/forward 只把 URL 复位到提交条目，
  // 不改待办目标，避免目标在连续按键中漂移（确认后 go 的位移算错）。
  if (pendingNav) {
    // 未索引条目没有索引可算位移，history.go 无法定位，改用 replaceState 复位 URL，
    // 仍然不改待办目标。
    if (eventIndex == null) return { kind: 'replace-restore', reason: 'pending-nav' };
    return restoreDelta !== 0
      ? { kind: 'restore-only', reason: 'pending-nav', restoreDelta }
      : { kind: 'ignore', reason: 'pending-nav-restored' };
  }

  // 无本页索引的历史条目（外部页面 / 首屏之前）无法用 history.go 定位。
  // 若 URL 仍是同页有效学员，不能忽略，否则 URL 与当前展示学员错位。
  if (eventIndex == null) {
    if (urlUserId != null && knownUserIds.includes(urlUserId)) {
      // 同用户：没有实质切换，直接把条目登记为已索引（即使有草稿/忙碌也不阻塞）。
      if (urlUserId === committedUserId) {
        return { kind: 'adopt', userId: urlUserId, reason: 'unindexed-same-user' };
      }
      // 保存/重载中：只复位 URL，不 push、不清草稿、不弹确认。
      if (busy) return { kind: 'replace-restore', reason: 'busy' };
      // 脏草稿：记下目标（索引未知为 null），复位 URL 后弹既有丢弃确认，
      // 确认丢弃由调用方 replace 当前 URL 到目标并切换。
      if (dirty) {
        return {
          kind: 'replace-restore',
          reason: 'dirty',
          target: { userId: urlUserId, index: null }
        };
      }
      // 无保护：提交目标学员，并由调用方 replaceState 登记新索引。
      return { kind: 'adopt', userId: urlUserId, reason: 'unindexed-commit' };
    }
    // 无效学员（缺 user / 不存在）：复位 URL 到已提交学员，避免 UI 与地址栏不一致。
    return { kind: 'replace-restore', reason: 'invalid-user' };
  }

  // 落回提交条目：自身的反向复位，或冗余的前进/后退，忽略以防循环。
  if (committedIndex != null && eventIndex === committedIndex) {
    return { kind: 'ignore', reason: 'committed-entry' };
  }

  // 学员列表尚未加载、或 URL 学员不存在：不切换，保留当前学员状态。
  if (urlUserId == null || !knownUserIds.includes(urlUserId)) {
    return { kind: 'ignore', reason: 'invalid-user' };
  }

  // 首屏竞态：索引尚未登记（极端情况），直接提交，由提交方登记索引。
  if (committedIndex == null) {
    return { kind: 'commit', userId: urlUserId, index: eventIndex, reason: 'uncommitted' };
  }

  // 同一学员的另一条历史：没有实质切换，不受草稿 / 忙碌阻塞。
  if (urlUserId === committedUserId) {
    return { kind: 'commit', userId: urlUserId, index: eventIndex, sameUser: true };
  }

  const target = { userId: urlUserId, index: eventIndex };
  // 保存 / 重载中优先阻塞，且复位 URL，防止切走导致保存写到错误学员。
  if (busy) {
    return { kind: 'block-and-restore', reason: 'busy', target, restoreDelta };
  }
  // 有未保存草稿：先复位 URL，再弹既有丢弃确认；确认后切目标，继续编辑留当前。
  if (dirty) {
    return { kind: 'block-and-restore', reason: 'dirty', target, restoreDelta };
  }
  return { kind: 'commit', userId: urlUserId, index: eventIndex };
}
