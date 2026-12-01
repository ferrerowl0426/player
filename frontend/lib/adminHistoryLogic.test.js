import test from 'node:test';
import assert from 'node:assert/strict';
import { beijingHistoryParts, beijingDateTime, historyMatches } from './adminHistoryLogic.js';

test('北京时间转换显式使用 Asia/Shanghai，不随本机时区变化', () => {
  // 2026-12-01T16:00:00.000Z = 北京时间 2026-12-02 00:00
  const iso = '2026-12-01T16:00:00.000Z';
  assert.deepEqual(beijingHistoryParts(iso), { key: '2026-12-02', day: '2026年12月2日', time: '00:00' });
  assert.equal(beijingDateTime(iso), '2026年12月2日 00:00');
  assert.equal(beijingDateTime(null), null);
  assert.equal(beijingDateTime('not-a-date'), null);
});

test('历史筛选仍按北京日期与关键词匹配', () => {
  const operation = { created_at: '2026-12-01T16:00:00.000Z', practice_requirement: '练习音阶', videos: [{ title: '曲谱' }] };
  assert.equal(historyMatches(operation, { start: '2026-12-02', end: '2026-12-02', keyword: '音阶' }), true);
  assert.equal(historyMatches(operation, { start: '2026-12-01', end: '2026-12-01' }), false);
});
