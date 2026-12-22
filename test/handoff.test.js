'use strict';
// 대화 크기 색(첫 답보다 커진 만큼)·식음 표시·"새 세션으로 넘기기" 시험.
// 넘기기(0.62.0): 옛 대화를 저장하지 않는 복제본(claude -p --resume --fork-session --no-session-persistence)으로 열어 인계 글을 받고,
// 같은 계열의 최신 모델로 새 세션을 만들어(첫 질문에 인계 글을 넣어) 열고, 그룹 자리·역할·대장 지위를 새 세션으로 옮긴다.
// 복제가 실패하면 예전처럼 인계를 부탁하는 글을 클립보드에 넣고 옛 세션을 연다 → 인계 파일이 생기면 이어 간다
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const fx = require('./helpers/fixture');

const { home, project, markers } = fx.makeHome();
const stub = require('./helpers/vscode-stub').install({
  extDir: path.join(__dirname, '..'), language: 'en', workspace: project,
  config: { attentionMarkerDir: markers, pollSeconds: 1, notifyStuckMinutes: 0, notifyWaiting: false },
});
const ext = require('../extension.js');
const T = ext._test;

const projDir = path.join(home, '.claude', 'projects', fx.encode(project));
const OLD = 'aaaaaaaa-1111-4222-8333-444444444444';
const MATE = 'bbbbbbbb-1111-4222-8333-444444444444';
const now = Date.now();
const usage = (n) => ({ input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: n - 2, output_tokens: 1 });
const reply = (n, ts) => ({ type: 'assistant', sessionId: OLD, isSidechain: false, timestamp: new Date(ts).toISOString(), message: { id: 'm' + n, model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: usage(n) } });
const ask = (t) => ({ type: 'user', sessionId: OLD, cwd: project, message: { role: 'user', content: t } });
const oldFile = fx.claudeSession(home, project, OLD, [
  ask('일 시작'), reply(80000, now - 3 * 3600e3), ask('계속'), reply(190000, now - 2 * 3600e3),
  { type: 'custom-title', sessionId: OLD, customTitle: '조아 대장' },
]);
fx.claudeSession(home, project, MATE, [ask('x'), reply(50000, now - 60e3), { type: 'custom-title', sessionId: MATE, customTitle: '관리 앱' }]);
fx.registerSession(home, process.pid, OLD, { status: 'idle', cwd: project, name: 'a', nameSource: 'derived', statusUpdatedAt: now - 2 * 3600e3 });
const groupsFile = () => path.join(stub.context.globalStorageUri.fsPath, 'session-groups.json');
fs.mkdirSync(path.dirname(groupsFile()), { recursive: true });
fs.writeFileSync(groupsFile(), JSON.stringify({ groups: [{ id: 'g1', name: '조아', lead: OLD, members: { [OLD]: { role: '대장', at: 1 }, [MATE]: { role: '관리 앱', at: 2 } } }] }));

const log = path.join(home, 'fake-claude.log');
const forkLog = path.join(home, 'fake-fork.log');
const forkFail = path.join(home, 'fork-fail');
const fakeBin = path.join(home, 'fake-claude');
fs.writeFileSync(fakeBin, `#!/bin/sh
case " $* " in *" --fork-session "*)
  printf '%s\\n' "$PWD" "$@" > '${forkLog}'
  cat >> '${forkLog}'
  if [ -f '${forkFail}' ]; then printf '%s\\n' '{"type":"result","is_error":true,"result":"Session not found"}'; exit 1; fi
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"# 인계\\n목표: 판 만들기"}'
  exit 0;;
esac
printf '%s\\n' "$PWD" "$@" > '${log}'
cat >> '${log}'
sid=''; prev=''
for a in "$@"; do [ "$prev" = "--session-id" ] && sid="$a"; prev="$a"; done
printf '%s\\n' '{"type":"user","entrypoint":"sdk-cli","sessionId":"'$sid'","cwd":"'$PWD'","message":{"role":"user","content":"hi"}}' '{"type":"assistant","entrypoint":"sdk-cli","sessionId":"'$sid'","message":{"model":"claude-opus-5-5","role":"assistant","content":[{"type":"text","text":"ready"}]}}' > '${projDir}'/$sid.jsonl
echo ready
`);
fs.chmodSync(fakeBin, 0o755);

ext.activate(stub.context);
T.setClaudeBin(fakeBin);
const web = stub.openWebview('claudeSessionChanges.sessions');
web.send({ type: 'ready' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, ms = 8000) {
  const until = Date.now() + ms;
  while (Date.now() < until) { const v = fn(); if (v) return v; await sleep(30); }
  assert.fail('기다렸지만 안 됨: ' + what);
}
const rowOf = (sid) => {
  const p = web.lastPayload();
  const all = [...(p.mine || []), ...((p.teams || []).flatMap((t) => t.rows)), ...((p.groups || []).flatMap((g) => g.rows || []))];
  return all.find((r) => r.sid === sid);
};

test('색은 첫 답보다 커진 만큼: +5만 미만 초록 · +10만 미만 노랑 · 그 이상 빨강, 첫 답을 모르면 옛 % 기준', () => {
  const g = (used, start) => T.contextGauge({ used, window: 300000, source: 'setting', start }).level;
  assert.strictEqual(g(120000, 80000), 'lo');
  assert.strictEqual(g(140000, 80000), 'mid');
  assert.strictEqual(g(185000, 80000), 'hi');
  assert.strictEqual(g(160000, 0), 'mid', '첫 답 모름: 300k의 50% 넘음');
  assert.strictEqual(g(100000, 0), 'lo');
  const z = T.contextGauge({ used: 185000, window: 300000, source: 'setting', start: 80000 });
  assert.strictEqual(z.grow, 105000);
  assert.match(z.tip, /Every reply re-reads about 185k tokens \(first reply 80k, \+105k since\)/);
  assert.match(z.tip, /hand this one off/);
});

test('식음: 살아 있고 쉬는 노랑·빨강 세션의 마지막 답이 1시간 넘었을 때만', () => {
  const s = (o) => ({ alive: true, status: 'idle', context: { ts: now - 2 * 3600e3 }, ...o });
  const hi = { level: 'hi' };
  assert.strictEqual(T.coldOf(s(), hi, now), true);
  assert.strictEqual(T.coldOf(s({ context: { ts: now - 30 * 60e3 } }), hi, now), false, '30분');
  assert.strictEqual(T.coldOf(s({ status: 'busy' }), hi, now), false, '작업 중');
  assert.strictEqual(T.coldOf(s(), { level: 'lo' }, now), false, '넘겨도 줄 것이 없는 크기');
  assert.strictEqual(T.coldOf(s({ alive: false }), hi, now), false, '꺼진 세션');
  assert.strictEqual(T.coldOf(s(), { level: 'hi', compacted: true }, now), false, '압축 직후');
});

test('넘기기를 막는 경우: Codex·작업 중·worktree·대장이 연 일꾼·오케스트레이션이 켜진 그룹의 대장', () => {
  const s = { sid: OLD, title: 't', alive: true, status: 'idle' };
  const none = new Set();
  assert.strictEqual(T.handoffBlock(s, null, none), '');
  assert.match(T.handoffBlock({ ...s, agent: 'codex' }, null, none), /Claude Code/);
  assert.match(T.handoffBlock({ ...s, status: 'busy' }, null, none), /working right now/);
  assert.match(T.handoffBlock({ ...s, worktree: 'w1' }, null, none), /worktree/);
  assert.match(T.handoffBlock(s, null, new Set([OLD])), /wt-orch/);
  assert.match(T.handoffBlock(s, { orch: true, lead: OLD, members: { [OLD]: { role: '' } } }, none), /orchestration on/);
  assert.strictEqual(T.handoffBlock(s, { lead: OLD, members: { [OLD]: { role: '' } } }, none), '', '스위치가 꺼진 그룹의 대장은 된다');
});

test('넘기기 전에 묻는 경우: 승인·답을 기다리는 세션(옛 세션이 답을 받으면 이어서 일한다)', () => {
  const s = { sid: OLD, title: 't', alive: true, status: 'idle' };
  assert.strictEqual(T.handoffAsk(s), '');
  assert.match(T.handoffAsk({ ...s, status: 'waiting', waitingFor: 'permission prompt' }), /waiting for your approval or answer/);
  assert.match(T.handoffAsk({ ...s, status: 'waiting', waitingFor: 'input needed' }), /waiting for your approval or answer/);
});

test('줄에 크기 막대·식음·넘기기 단추 정보가 실린다', async () => {
  const r = await waitFor(() => rowOf(OLD), '옛 세션 줄');
  assert.strictEqual(r.ctx.level, 'hi');
  assert.strictEqual(r.ctx.start, 80000);
  assert.strictEqual(r.cold, true);
  assert.strictEqual(r.handoff, true);
  // 막대는 셋째 줄에 따로: 글은 '크기 · 시작보다 +늘어난 양'(0.61.0, 이 시험은 영어 화면)
  assert.match(r.gauge.text, /^\d+k · \+\d+k since start$/, '막대 글: ' + r.gauge.text);
});

test('오케스트레이션이 켜진 그룹의 대장·대장이 연 일꾼 줄에는 넘기기 단추가 없고 까닭은 툴팁에', async () => {
  const before = fs.readFileSync(groupsFile(), 'utf8');
  const d = JSON.parse(before);
  d.groups[0].orch = true;
  fs.writeFileSync(groupsFile(), JSON.stringify(d));
  try {
    const r = await waitFor(() => { const x = rowOf(OLD); return x && x.handoff === false && x; }, '단추가 빠진 대장 줄');
    assert.ok(r.gauge, '막대는 그대로');
    assert.match(r.tip, /orchestration on/);
    // 그래도 눌렸으면(단추가 빠지기 전) 거절은 가운데 확인 창으로: 오른쪽 아래 알림은 곧 알림 센터로 숨어 못 보고 지나친다(0.62.5)
    stub.calls.length = 0;
    web.send({ type: 'handoff', sid: OLD });
    const w = await waitFor(() => stub.calls.find((c) => c[0] === 'warn' && /orchestration/.test(c[1])), '거절 알림');
    assert.deepStrictEqual(w[2][0], { modal: true }, '거절은 확인 창');
  } finally { fs.writeFileSync(groupsFile(), before); }
  await waitFor(() => { const x = rowOf(OLD); return x && x.handoff === true; }, '스위치를 끄면 단추가 돌아온다');
  // 다른 대장이 연 일꾼으로 적힌 세션
  const LEAD2 = 'cccccccc-1111-4222-8333-444444444444';
  const ledgers = path.join(home, '.claude', 'session-watchtower', 'orch', 'ledgers');
  fs.mkdirSync(ledgers, { recursive: true });
  const lf = path.join(ledgers, LEAD2 + '.json');
  fs.writeFileSync(lf, JSON.stringify({ v: 1, leader: LEAD2, workers: [{ sid: OLD, name: '일꾼' }], tasks: [] }));
  web.send({ type: 'ready' }); // 장부만 바뀌면 다시 그리지 않는다(실제로는 일꾼 줄이 늘 바뀌어 곧 다시 그린다)
  try {
    const r = await waitFor(() => { const x = rowOf(OLD); return x && x.handoff === false && x; }, '단추가 빠진 일꾼 줄');
    assert.match(r.tip, /wt-orch/);
  } finally { fs.rmSync(lf, { force: true }); }
  web.send({ type: 'ready' });
  await waitFor(() => { const x = rowOf(OLD); return x && x.handoff === true; }, '장부에서 빠지면 단추가 돌아온다');
});

test('넘기기: 복제본이 쓴 인계 글 → 같은 계열 최신 모델의 새 세션, 그룹 자리와 대장 지위를 옮긴다(붙여 넣기 없음)', async () => {
  stub.calls.length = 0;
  stub.state.clipboard = '';
  fs.rmSync(log, { force: true });
  web.send({ type: 'handoff', sid: OLD });
  const made = await waitFor(() => stub.calls.find((c) => c[0] === 'claude-vscode.editor.open' && c[1] !== OLD), '새 세션 열기');
  assert.strictEqual(stub.state.clipboard, '', '클립보드는 쓰지 않는다');
  // 복제본: 옛 세션을 저장하지 않는 복제로, 같은 모델(캐시)·plan 모드(읽기만)·훅 끔
  const [fcwd, ...frest] = fs.readFileSync(forkLog, 'utf8').split('\n');
  assert.strictEqual(fcwd, project);
  const ftext = frest.join('\n');
  assert.match(ftext, new RegExp('--resume\n' + OLD + '\n--fork-session\n--no-session-persistence\n--model\nclaude-opus-5-5\n--permission-mode\nplan\n'), '복제 인자: ' + ftext.slice(0, 300));
  const sf = ftext.match(/--settings\n(.+)\n/);
  assert.ok(sf && JSON.parse(fs.readFileSync(sf[1], 'utf8')).disableAllHooks === true, '훅을 끈 설정 파일');
  assert.doesNotMatch(ftext, /--tools\n/, '도구 목록은 그대로(바꾸면 프롬프트 캐시가 깨진다)');
  assert.match(ftext, /temporary copy/, '복제본에게 복제본임을 알린다');
  assert.ok(ftext.includes(oldFile), '옛 대화 기록 경로');
  const note = path.join(home, '.claude', 'session-watchtower', 'handoff', OLD + '.md');
  assert.strictEqual(fs.readFileSync(note, 'utf8'), '# 인계\n목표: 판 만들기\n', '복제본의 답이 인계 파일이 된다');
  assert.strictEqual(fs.statSync(note).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(path.dirname(note)).mode & 0o777, 0o700);
  const sid = made[1];
  const [cwd, ...rest] = fs.readFileSync(log, 'utf8').split('\n');
  assert.strictEqual(cwd, project);
  const text = rest.join('\n');
  assert.match(text, /--model\nopus\n/, '새 세션은 별명으로 띄운다: 옛 판(5.5)을 물려받지 않고 Claude Code가 아는 최신 판을 쓴다');
  assert.match(text, /This conversation was started by Session Watchtower to set its model\./, '첫 질문은 모델 정하기 질문으로 시작한다(시작 크기에서 빠진다)');
  assert.ok(text.includes('목표: 판 만들기'), '인계 글을 첫 질문에 넣는다');
  const title = fs.readFileSync(path.join(projDir, sid + '.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((o) => o.type === 'custom-title').pop().customTitle;
  assert.strictEqual(title, '조아 대장 (2)', '넘길 때마다 끝 번호를 올린다(같은 이름이면 옛 탭을 가려 닫지 못한다)');
  const g = JSON.parse(fs.readFileSync(groupsFile(), 'utf8')).groups[0];
  assert.deepStrictEqual(Object.keys(g.members).sort(), [MATE, sid].sort(), '옛 세션 자리를 새 세션이 받는다');
  assert.strictEqual(g.members[sid].role, '대장');
  assert.strictEqual(g.lead, sid);
});

test('넘기기: 복제가 실패하면 묻고, 고르면 예전처럼 요청 글을 복사해 옛 세션을 열고 인계 파일을 기다린다', async () => {
  stub.calls.length = 0;
  stub.state.clipboard = '';
  fs.writeFileSync(forkFail, '');
  const note = path.join(home, '.claude', 'session-watchtower', 'handoff', OLD + '.md');
  fs.rmSync(note, { force: true });
  stub.state.answer = (m, b) => (b.includes('Copy the request instead') ? 'Copy the request instead' : undefined);
  web.send({ type: 'handoff', sid: OLD });
  await waitFor(() => stub.state.clipboard, '클립보드');
  assert.ok(stub.state.clipboard.includes(note), '인계 파일 경로');
  assert.ok(stub.state.clipboard.includes(oldFile), '옛 대화 기록 경로');
  assert.ok(stub.calls.some((c) => c[0] === 'claude-vscode.editor.open' && c[1] === OLD), '옛 세션을 연다');
  fs.writeFileSync(note, '# 인계\n목표: 다시\n');
  await waitFor(() => stub.calls.find((c) => c[0] === 'claude-vscode.editor.open' && c[1] !== OLD), '새 세션 열기');
  fs.rmSync(forkFail, { force: true });
  stub.state.answer = null;
  const fail = stub.calls.find((c) => c[0] === 'warn' && /Session not found/.test(c[1]));
  assert.ok(fail, '실패 까닭을 보인다');
  assert.deepStrictEqual(fail[2][0], { modal: true }, '수십 초 기다린 끝의 실패도 확인 창으로');
});

test('보드 표의 제목 짝짓기는 "(n)"·"(continued)"·"(이어서)"를 떼고 본다', () => {
  assert.strictEqual(T.sameBoardTitle('조아 대장 (continued)'), '조아 대장');
  assert.strictEqual(T.sameBoardTitle('조아 대장 (이어서)'), '조아 대장');
  assert.strictEqual(T.sameBoardTitle('조아 대장 (3)'), '조아 대장');
  assert.strictEqual(T.sameBoardTitle('조아 대장'), '조아 대장');
  assert.strictEqual(T.sameBoardTitle('comibot-3'), 'comibot-3', '괄호 없는 끝 숫자는 이름의 일부');
});

test('넘긴 세션 이름: 끝 번호를 하나씩 올린다', () => {
  assert.strictEqual(T.nextHandoffTitle('세션 워치타워'), '세션 워치타워 (2)');
  assert.strictEqual(T.nextHandoffTitle('세션 워치타워 (이어서)'), '세션 워치타워 (2)', '예전 꼬리는 1번째로 본다');
  assert.strictEqual(T.nextHandoffTitle('세션 워치타워 (2)'), '세션 워치타워 (3)');
  assert.strictEqual(T.nextHandoffTitle('세션 워치타워 (9)'), '세션 워치타워 (10)');
  assert.strictEqual(T.nextHandoffTitle('comibot-3'), 'comibot-3 (2)', '이름 끝 숫자는 건드리지 않는다');
});

test('넘긴 새 세션의 모델: 계열 별명, 계열을 모르면 옛 ID 그대로', () => {
  const m = (model) => T.handoffNewModel({ context: { model } });
  assert.strictEqual(m('claude-opus-5-5'), 'opus');
  assert.strictEqual(m('claude-sonnet-5-6'), 'sonnet');
  assert.strictEqual(m('claude-fable-5-2'), 'fable');
  assert.strictEqual(m('my-gateway-model'), 'my-gateway-model');
  assert.strictEqual(T.handoffNewModel({}), 'opus');
});

test('돌고 있을지 모르는 백그라운드 작업: 끝 알림이 없는 12시간 안의 것만', () => {
  const S = require('../scanner.js');
  const t = (h) => new Date(now - h * 3600e3).toISOString();
  const start = (id, h, input, name) => ({ type: 'assistant', isSidechain: false, timestamp: t(h), message: { role: 'assistant', content: [{ type: 'tool_use', id, name: name || 'Bash', input }] } });
  const f = path.join(home, 'bg.jsonl');
  fs.writeFileSync(f, [
    start('t1', 1, { command: 'npm test', description: '시험', run_in_background: true }),
    start('t2', 1, { command: 'make', description: '빌드', run_in_background: true }),
    start('t3', 20, { command: 'old', description: '옛 작업', run_in_background: true }),
    start('t4', 0.5, { command: 'tail -f x', description: '로그 보기' }, 'Monitor'),
    start('t5', 0.5, { command: 'ls', description: '앞 작업' }),
    { type: 'queue-operation', operation: 'enqueue', content: '<task-notification><tool-use-id>t2</tool-use-id><status>completed</status></task-notification>' },
  ].map((o) => JSON.stringify(o)).join('\n') + '\n');
  assert.deepStrictEqual(S.runningBackground(f, now).map((x) => x.what).sort(), ['로그 보기', '시험'].sort());
});

test.after(() => { ext.deactivate(); });
