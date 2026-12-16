'use strict';
// 끊긴 백그라운드 작업 표시 시험. 창을 다시 불러오면 그 창의 Claude 세션이 다시 시작되고, 돌던 백그라운드 셸·Monitor·에이전트는
// "didn't finish before the previous session ended" 알림만 남긴 채 꺼진다. 쉬던 세션은 이 알림으로 다시 움직이지 않아
// 밤새 멈춘 일이 있었다(12-15 17:54, 85번 SEMES HMI 관문). 그 뒤 답이 없는 세션을 목록에 표시하고 한 번 알린다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const fx = require('./helpers/fixture');

const { home, project, markers } = fx.makeHome();
const { rec } = fx;
const stub = require('./helpers/vscode-stub').install({
  extDir: path.join(__dirname, '..'), language: 'en', workspace: project,
  config: { attentionMarkerDir: markers, pollSeconds: 2, notifyWaiting: true },
});
const S = require('../scanner.js');
const ext = require('../extension.js');

const now = Date.now();
const MIN = 60000;
const SID_CUT = 'c0700000-1111-4111-8111-111111111111';
const SID_BACK = 'c0700000-2222-4222-8222-222222222222';
const SID_KILL = 'c0700000-3333-4333-8333-333333333333';

const ans = (ts, text) => ({ parentUuid: null, isSidechain: false, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, cwd: project, timestamp: fx.iso(ts) });
const bg = (ts, id, description) => rec.toolUse(project, ts, id, 'Bash', { command: 'bash tools/pc_gate.sh --logs out', description, run_in_background: true });
// Claude Code가 다시 시작된 세션에 남기는 알림(실제 기록과 같은 모양: 사용자 줄, origin.kind = task-notification)
const note = (ts, id, status, summary) => ({
  parentUuid: null, isSidechain: false, type: 'user', origin: { kind: 'task-notification' }, cwd: project, timestamp: fx.iso(ts),
  message: { role: 'user', content: `<task-notification>\n<task-id>b${id}</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>` },
});
const CUT = "Background shell command didn't finish before the previous session ended";

// 끊긴 뒤 아무 답이 없는 세션
const fileCut = fx.claudeSession(home, project, SID_CUT, [
  rec.user(project, now - 40 * MIN, 'Run the PC gate'),
  rec.aiTitle(SID_CUT, 'Gate worker'),
  bg(now - 38 * MIN, 'toolu_gate', 'Run the PC gate in the background'),
  ans(now - 37 * MIN, 'The gate runs; I will check it when it ends.'),
  note(now - 20 * MIN, 'toolu_gate', 'stopped', CUT),
]);
// 끊겼지만 그 뒤 답을 이어 간 세션(차례 도중에 끊겨 "Continue from where you left off"로 이어 간 경우)
fx.claudeSession(home, project, SID_BACK, [
  rec.user(project, now - 40 * MIN, 'Watch the workers'),
  rec.aiTitle(SID_BACK, 'Leader that resumed'),
  bg(now - 38 * MIN, 'toolu_watch', 'Watch the workers'),
  note(now - 20 * MIN, 'toolu_watch', 'stopped', CUT),
  ans(now - 19 * MIN, 'The watch was cut; starting it again.'),
]);
// 일부러 멈춘 작업(killed)은 끊긴 것이 아니다
fx.claudeSession(home, project, SID_KILL, [
  rec.user(project, now - 40 * MIN, 'Stop the tail'),
  rec.aiTitle(SID_KILL, 'Stopped on purpose'),
  bg(now - 38 * MIN, 'toolu_tail', 'Follow the log'),
  note(now - 20 * MIN, 'toolu_tail', 'killed', 'Background command "Follow the log" was stopped'),
]);
for (const [pid, sid] of [[process.pid, SID_CUT], [process.ppid, SID_BACK]]) fx.registerSession(home, pid, sid, { status: 'idle', cwd: project, statusUpdatedAt: now - 20 * MIN });

const fileOf = (sid) => path.join(home, '.claude', 'projects', fx.encode(project), sid + '.jsonl');

test('기록 읽기: 끊김 알림 뒤 답이 없으면 끊긴 작업과 그 작업의 설명을 남긴다', () => {
  const st = S.scanOne(fileCut, 'claude');
  assert.ok(st.cut, '끊긴 작업이 없다고 읽었다');
  assert.deepStrictEqual(st.cut.what, ['Run the PC gate in the background'], '시작한 명령의 설명을 찾아야 함');
  assert.strictEqual(st.cut.ts, now - 20 * MIN);
  assert.strictEqual(S.scanOne(fileOf(SID_BACK), 'claude').cut, null, '그 뒤 답을 이어 간 세션은 끊긴 작업이 없다');
  assert.ok(!S.scanOne(fileOf(SID_KILL), 'claude').cut, '일부러 멈춘 작업은 끊긴 것이 아니다');
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('기다리다 시간 초과: ' + what);
    await sleep(50);
  }
}
const TREE = 'claudeSessionChanges.tree';
const item = (sid) => {
  const el = stub.trees[TREE].provider.getChildren().find((e) => e.t === 'session' && e.s.sid === sid);
  return el ? stub.trees[TREE].provider.getTreeItem(el) : null;
};
const cutNotes = (re) => stub.calls.filter((c) => c[0] === 'warn' && re.test(c[1]));

test.before(async () => {
  ext.activate(stub.context);
  await waitFor(() => item(SID_CUT), '첫 읽기');
});
test.after(async () => { await ext.deactivate(); });

test('확장: 끊긴 뒤 쉬는 세션은 목록에 표시되고 한 번 알린다. 답을 이어 가면 표시가 사라진다', async () => {
  await waitFor(() => cutNotes(/"Gate worker"/).length, '끊긴 작업 알림');
  const it = item(SID_CUT);
  assert.match(it.description, /background task cut/, '목록 설명에 끊긴 작업이 보여야 함');
  assert.match(it.tooltip, /Run the PC gate in the background/, '설명에 끊긴 작업 이름이 있어야 함');
  assert.match(cutNotes(/"Gate worker"/)[0][1], /Run the PC gate in the background/);
  assert.doesNotMatch(item(SID_BACK).description, /background task cut/, '답을 이어 간 세션에는 표시가 없다');
  assert.strictEqual(cutNotes(/"Leader that resumed"/).length, 0);

  await sleep(2500); // 다음 읽기에서도 같은 끊김을 다시 알리지 않는다
  assert.strictEqual(cutNotes(/"Gate worker"/).length, 1, '같은 끊김은 한 번만 알린다');

  fs.appendFileSync(fileCut, JSON.stringify(ans(Date.now(), 'Checking the cut gate now.')) + '\n');
  await waitFor(() => !/background task cut/.test(item(SID_CUT).description), '답을 이어 가면 표시가 사라짐');
});
