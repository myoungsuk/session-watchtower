'use strict';
// 그룹 보드의 "작업 목록" 읽기·갱신 멈춤 경고, 메모의 "결정 대기" 절, 모델 짧은 이름 시험.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const fx = require('./helpers/fixture');

const { home, project, markers } = fx.makeHome();
const stub = require('./helpers/vscode-stub').install({
  extDir: path.join(__dirname, '..'), language: 'en', workspace: project,
  config: { attentionMarkerDir: markers, pollSeconds: 2, notifyStuckMinutes: 0, notifyWaiting: false },
});
const ext = require('../extension.js');
ext.activate(stub.context);
test.after(() => { ext.deactivate(); });

const { tasksView, parseWhen, memoWaitingSection, modelShort } = ext._test;

const HOUR = 3600000;
// 오늘이 아닌 고정 시각: 보드의 시각 글자가 늘 "월/일 시:분"이 된다
const NOW = new Date(2026, 0, 15, 12, 0, 0).getTime();
const pad = (n) => String(n).padStart(2, '0');
const stamp = (ms) => { const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

let seq = 0;
function write(content) {
  const file = path.join(home, `tasks-${++seq}.json`);
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}
const view = (content, sessions = [], now = NOW) => tasksView(write(content), sessions, now);
const session = (title, lastActivity) => ({ title, lastActivity });

test('parseWhen: 0보다 큰 숫자는 그대로, 0·음수·NaN은 NaN', () => {
  assert.strictEqual(parseWhen(1), 1);
  assert.strictEqual(parseWhen(NOW), NOW);
  for (const v of [0, -1, NaN]) assert.ok(Number.isNaN(parseWhen(v)), String(v));
});

test('parseWhen: "연-월-일 시:분(:초)"는 지역 시각, ISO는 Date.parse', () => {
  assert.strictEqual(parseWhen('2026-12-14 13:58'), new Date(2026, 11, 14, 13, 58).getTime());
  assert.strictEqual(parseWhen(' 2026-12-14 13:58:07 '), new Date(2026, 11, 14, 13, 58, 7).getTime());
  assert.strictEqual(parseWhen('2026-12-14T13:58'), new Date(2026, 11, 14, 13, 58).getTime());
  // 대장이 손으로 적기 쉬운 모양: 한 자리 시, 시각 없는 날짜(그날 0시)
  assert.strictEqual(parseWhen('2026-12-14 9:58'), new Date(2026, 11, 14, 9, 58).getTime());
  assert.strictEqual(parseWhen('2026-12-14'), new Date(2026, 11, 14).getTime());
  assert.ok(Number.isNaN(parseWhen('2026-12-14 24:00')), '없는 시각');
  for (const iso of ['2026-12-14T04:58:00Z', '2026-12-14T13:58:00+09:00', '2026-12-14T04:58:00.123Z']) assert.strictEqual(parseWhen(iso), Date.parse(iso), iso);
});

test('parseWhen: 빈 글자·null·글자가 아닌 것·쓰레기는 NaN', () => {
  for (const v of ['', '   ', null, undefined, {}, [], true, 'abc', '어제', '13:58']) assert.ok(Number.isNaN(parseWhen(v)), JSON.stringify(v));
});

test('parseWhen: 연도 없는 글자는 NaN', () => {
  for (const v of ['12-14 13:58', '12/14 13:58', '12/10']) assert.ok(Number.isNaN(parseWhen(v)), `${v} → ${new Date(parseWhen(v)).getFullYear()}`);
});

test('parseWhen: 범위를 벗어난 날짜·시각은 NaN', () => {
  for (const v of ['2026-13-45 99:99', '2026-02-30 10:00']) assert.ok(Number.isNaN(parseWhen(v)), `${v} → ${new Date(parseWhen(v)).toString()}`);
});

test('tasksView: 파일을 지정하지 않으면 {file:""}', () => {
  assert.deepStrictEqual(tasksView('', [], NOW), { file: '' });
});

test('tasksView: 없는 파일·깨진 JSON·목록 없음은 error 칸', () => {
  const missing = tasksView(path.join(home, 'none.json'), [], NOW);
  assert.match(missing.error, /cannot be read/);
  assert.strictEqual(missing.name, 'none.json');
  assert.match(view('{"items": [').error, /not valid JSON/);
  assert.match(view('').error, /not valid JSON/);
  for (const body of ['{}', 'null', '[]', '1', '"x"', '{"groups":{},"items":"x"}']) {
    const v = view(body);
    assert.match(v.error, /no "groups" or "items"/, body);
    assert.strictEqual(v.items, undefined);
  }
});

test('tasksView: 2MB를 넘으면 error, 딱 2MB까지는 읽는다', () => {
  const body = '{"items":[]}';
  const limit = 2 * 1024 * 1024;
  assert.match(view(body + ' '.repeat(limit - body.length + 1)).error, /too large/);
  assert.strictEqual(view(body + ' '.repeat(limit - body.length)).error, undefined);
});

test('tasksView: items 배열이 있는 첫 묶음을 보여 준다', () => {
  const v = view({ groups: [{ title: 'no list' }, null, { title: 'today', note: ' a\n  b ', items: [{ title: 'one' }] }, { title: 'later', items: [{ title: 'two' }] }] });
  assert.strictEqual(v.error, undefined);
  assert.strictEqual(v.title, 'today');
  assert.strictEqual(v.note, 'a b');
  assert.deepStrictEqual(v.items.map((i) => i.title), ['one']);
});

test('tasksView: 최상위 items만 있는 평평한 모양도 받고, 빈 groups는 빈 목록', () => {
  const flat = view({ items: [{ title: 'one', who: 'lead' }] });
  assert.strictEqual(flat.title, '');
  assert.deepStrictEqual(flat.items, [{ title: 'one', status: 'todo', who: 'lead', note: '', at: '' }]);
  const empty = view({ groups: [] });
  assert.strictEqual(empty.error, undefined);
  assert.deepStrictEqual(empty.items, []);
  assert.deepStrictEqual(empty.counts, { doing: 0, wait: 0, todo: 0, done: 0 });
});

test('tasksView: status를 네 가지로 맞추고 센다', () => {
  const map = {
    doing: ['doing', 'in_progress', 'in-progress', 'active', 'DOING'],
    wait: ['wait', 'waiting', 'blocked'],
    done: ['done', 'completed'],
    todo: ['todo', 'pending', 'someday', '', undefined, null, 5],
  };
  const inputs = Object.entries(map).flatMap(([want, list]) => list.map((status) => ({ want, status })));
  const v = view({ items: inputs.map((x) => ({ title: String(x.status), status: x.status })) });
  assert.deepStrictEqual(v.items.map((i) => i.status), inputs.map((x) => x.want));
  assert.deepStrictEqual(v.counts, { doing: 5, wait: 3, todo: 7, done: 2 });
});

test('tasksView: 객체 내장 이름과 같은 status도 todo', () => {
  const v = view({ items: [{ title: 'x', status: 'constructor' }] });
  assert.strictEqual(v.items[0].status, 'todo');
});

test('tasksView: 객체가 아닌 항목은 빼고, 글자는 공백을 줄여 자른다', () => {
  const v = view({ items: [null, 'text', 3, { title: ' a \n\t b ', note: 'x  '.repeat(400), who: 'w'.repeat(100) }, { title: 't'.repeat(400), note: 7 }] });
  assert.strictEqual(v.items.length, 2);
  assert.strictEqual(v.items[0].title, 'a b');
  assert.strictEqual(v.items[0].note, 'x '.repeat(200));
  assert.strictEqual(v.items[0].note.length, 400);
  assert.strictEqual(v.items[0].who.length, 60);
  assert.strictEqual(v.items[1].title.length, 300);
  assert.strictEqual(v.items[1].note, '');
});

test('tasksView: 줄은 300개까지, counts는 전부 센다', () => {
  const v = view({ items: Array.from({ length: 301 }, (_, i) => ({ title: `t${i}`, status: i === 300 ? 'done' : 'todo' })) });
  assert.strictEqual(v.items.length, 300);
  assert.strictEqual(v.items[299].title, 't299');
  assert.deepStrictEqual(v.counts, { doing: 0, wait: 0, todo: 300, done: 1 });
});

test('tasksView: 항목 시각은 checked가 먼저, 없으면 since', () => {
  const v = view({ items: [{ checked: NOW - HOUR, since: NOW - 2 * HOUR }, { since: NOW - 2 * HOUR }, { checked: 'x', since: NOW - 3 * HOUR }, {}] });
  assert.deepStrictEqual(v.items.map((i) => i.at), [stamp(NOW - HOUR), stamp(NOW - 2 * HOUR), stamp(NOW - 3 * HOUR), '']);
});

test('tasksView: last는 updated와 모든 묶음의 checked·since 중 가장 늦은 것', () => {
  const late = NOW - HOUR;
  const older = NOW - 5 * HOUR;
  assert.strictEqual(view({ updated: older, groups: [{ items: [{ checked: older }] }, { items: [{ since: late }] }] }).last, stamp(late));
  assert.strictEqual(view({ updated: older, groups: [{ items: [] }, { items: [{ checked: late }] }] }).last, stamp(late));
  assert.strictEqual(view({ updated: late, items: [{ checked: older }] }).last, stamp(late));
});

test('tasksView: now+60초를 넘는 checked·since는 무시', () => {
  const base = NOW - HOUR;
  assert.strictEqual(view({ updated: base, items: [{ checked: NOW + 60001, since: NOW + 24 * HOUR }] }).last, stamp(base));
  assert.strictEqual(view({ updated: base, items: [{ checked: NOW + 60000 }] }).last, stamp(NOW + 60000));
});

test('tasksView: now+60초를 넘는 updated도 무시', () => {
  const real = NOW - 3 * HOUR;
  const v = view({ updated: NOW + 365 * 24 * HOUR, items: [{ checked: real }] }, [session('a', NOW)]);
  assert.strictEqual(v.last, stamp(real));
  assert.strictEqual(v.stale, true);
});

test('tasksView: 시각이 하나도 없으면 파일 수정 시각', () => {
  const file = write({ items: [{ title: 'x', since: 'soon' }] });
  const when = NOW - 4 * HOUR;
  fs.utimesSync(file, new Date(when), new Date(when));
  const v = tasksView(file, [session('a', NOW)], NOW);
  assert.strictEqual(v.last, stamp(when));
  assert.strictEqual(v.stale, true);
  assert.strictEqual(v.staleHours, 4);
});

test('tasksView: 2시간 넘게 그대로이고 그 뒤에 일한 세션이 있으면 경고', () => {
  const last = NOW - 3 * HOUR;
  const v = view({ updated: last, items: [] }, [session('worker', NOW - HOUR), session('idle', last - HOUR)]);
  assert.strictEqual(v.stale, true);
  assert.deepStrictEqual(v.staleBy, ['worker']);
  assert.strictEqual(v.staleHours, 3);
});

test('tasksView: 딱 2시간이면 아직 경고하지 않는다', () => {
  const sessions = [session('a', NOW)];
  assert.strictEqual(view({ updated: NOW - 2 * HOUR, items: [] }, sessions).stale, false);
  assert.strictEqual(view({ updated: NOW - 2 * HOUR - 1, items: [] }, sessions).stale, true);
});

test('tasksView: 아무도 일하지 않았으면 오래돼도 경고하지 않는다', () => {
  const last = NOW - 48 * HOUR;
  assert.strictEqual(view({ updated: last, items: [] }, []).stale, false);
  // 마지막 갱신 60초 안의 활동은 "갱신하면서 일한 것"으로 본다
  const within = view({ updated: last, items: [] }, [session('a', last + 60000), session('b', 0), { title: 'c' }]);
  assert.strictEqual(within.stale, false);
  assert.deepStrictEqual(within.staleBy, []);
  assert.strictEqual(view({ updated: last, items: [] }, [session('a', last + 60001)]).stale, true);
});

test('tasksView: staleBy는 6개까지', () => {
  const sessions = Array.from({ length: 8 }, (_, i) => session(`s${i}`, NOW));
  const v = view({ updated: NOW - 3 * HOUR, items: [] }, sessions);
  assert.deepStrictEqual(v.staleBy, ['s0', 's1', 's2', 's3', 's4', 's5']);
});

test('tasksView: 묶음 제목의 날짜로 재지 않는다("12/10 지금 할 일"이어도 항목이 오늘 고쳐졌으면 경고 없음)', () => {
  const file = { updated: '2026-01-11 09:00', groups: [{ title: '12/10 지금 할 일', items: [{ title: 'x', status: 'doing', checked: '2026-01-15 11:30' }] }] };
  const v = view(file, [session('a', NOW)]);
  assert.strictEqual(v.title, '12/10 지금 할 일');
  assert.strictEqual(v.last, stamp(new Date(2026, 0, 15, 11, 30).getTime()));
  assert.strictEqual(v.stale, false);
});

test('tasksView: now를 주지 않으면 지금 시각 기준', () => {
  const v = tasksView(write({ updated: Date.now() - 3 * HOUR, items: [] }), [session('a', Date.now())]);
  assert.strictEqual(v.stale, true);
  assert.strictEqual(v.lastAgo, '3h ago');
});

test('memoWaitingSection: "결정 대기" 절을 다음 같은 깊이 제목 전까지 돌려준다', () => {
  const memo = ['# 협업보드', '', '## 0. 사용자 결정 대기 (2건)', '', '- 하나', '### 자세히', '- 둘', '', '## 1. 진행', '- 셋'].join('\n');
  assert.strictEqual(memoWaitingSection(memo), '- 하나\n### 자세히\n- 둘');
  assert.strictEqual(memoWaitingSection(memo.replace(/\n/g, '\r\n')), '- 하나\n### 자세히\n- 둘');
});

test('memoWaitingSection: 영어 제목, 더 얕은 제목에서 끊기, 파일 끝까지', () => {
  assert.strictEqual(memoWaitingSection('## Decisions waiting\n- a\n# Next\n- b'), '- a');
  assert.strictEqual(memoWaitingSection('### Decision waiting\n\n- a\n#### more\n- b\n'), '- a\n#### more\n- b');
});

test('memoWaitingSection: 절이 없거나 비었으면 빈 글자', () => {
  for (const v of ['', null, undefined, '## 진행\n- a', '사용자 결정 대기\n- a', '## 결정 대기\n\n## 다음\n- a']) assert.strictEqual(memoWaitingSection(v), '', JSON.stringify(v));
});

test('modelShort: 모델 ID에서 짧은 이름과 판 번호', () => {
  assert.strictEqual(modelShort('claude-opus-5-5'), 'opus 5.5');
  assert.strictEqual(modelShort('claude-opus-5-6'), 'opus 5.6');
  assert.strictEqual(modelShort('claude-sonnet-5-6[1m]'), 'sonnet 5.6');
  assert.strictEqual(modelShort('claude-opus-5'), 'opus 5');
  assert.strictEqual(modelShort('claude-haiku-4-5-20251001'), 'haiku 4.5', '날짜는 뺀다');
  assert.strictEqual(modelShort('claude-sonnet-4-20250514'), 'sonnet 4', '날짜를 판 번호로 읽지 않는다');
  assert.strictEqual(modelShort('claude-3-5-sonnet-20241022'), 'sonnet', '옛 이름 순서는 이름만');
  assert.strictEqual(modelShort('opus'), 'opus', '별명은 그대로');
  assert.strictEqual(modelShort(''), '');
  assert.strictEqual(modelShort(undefined), '');
});
