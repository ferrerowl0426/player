// 所有历史记录展示和日期筛选统一采用北京时间。
export function beijingHistoryParts(value) {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date).map(({ type, value: text }) => [type, text]));
  return { key: `${parts.year}-${parts.month}-${parts.day}`, day: `${parts.year}年${Number(parts.month)}月${Number(parts.day)}日`, time: `${parts.hour}:${parts.minute}` };
}

// 备注署名时间：显式 Asia/Shanghai，格式 YYYY年M月D日 HH:mm，不依赖本机时区。
export function beijingDateTime(value) {
  const parts = beijingHistoryParts(value);
  return parts ? `${parts.day} ${parts.time}` : null;
}

export function historyMatches(operation, { keyword = '', start = '', end = '' } = {}) {
  if (start && end && start > end) return false;
  const day = beijingHistoryParts(operation.created_at)?.key;
  if ((start || end) && (!day || (start && day < start) || (end && day > end))) return false;
  const text = [operation.practice_requirement, ...(operation.videos || []).map((item) => item.title)].filter(Boolean).join(' ').toLowerCase();
  return text.includes(keyword.trim().toLowerCase());
}
