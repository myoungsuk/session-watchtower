'use strict';
// 대장 오케스트레이션 시험: wt-orch 명령(orch.js)의 장부와, 확장이 열기·닫기 요청을 받아 일꾼을 여는 흐름.
// 실제 Claude는 부르지 않는다(가짜 claude). 살아 있는 세션은 ~/.claude/sessions/<pid>.json에 이 시험 프로세스 pid로 지어 넣는다.
process.env.WT_ORCH_CLOSE_WAIT_MS = '600';
process.env.WT_ORCH_WATCH_MS = '50'; // watch 시험이 빨리 돌게(extension.js가 orch.js를 먼저 불러오므로 맨 위에 둔다)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const fx = require('./helpers/fixture');

const { home, project, markers } = fx.makeHome();
const stub = require('./helpers/vscode-stub').install({
  extDir: path.join(__dirname, '..'), language: 'ko', workspace: project,
  config: { attentionMarkerDir: markers, pollSeconds: 2, notifyStuckMinutes: 0, notifyWaiting: false },
});
const ext = require('../extension.js');
const orch = require('../orch.js');

const LEADER = 'aaaaaaaa-1111-4222-8333-444444444444';
const OTHER_LEADER = 'bbbbbbbb-1111-4222-8333-444444444444';
const MEMBER = 'cccccccc-1111-4222-8333-444444444444'; // 대장 그룹의 대장 아닌 구성원
const LONER = 'dddddddd-1111-4222-8333-444444444444'; // 그룹 밖 세션
const NOLEAD = 'eeeeeeee-1111-4222-8333-444444444444'; // 대장 없는 그룹의 구성원
const encode = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');
const projDir = path.join(home, '.claude', 'projects', encode(project));
const sessDir = path.join(home, '.claude', 'sessions');
fs.mkdirSync(sessDir, { recursive: true });
let fakePid = 0;
// 살아 있는 세션 하나를 지어 넣는다(pid는 이 시험 프로세스라 살아 있다. 파일 이름만 달리한다)
function liveSession(sid, name, extra) {
  fakePid++;
  fs.writeFileSync(path.join(sessDir, `${900000 + fakePid}.json`), JSON.stringify({ pid: process.pid, sessionId: sid, cwd: project, name, status: 'idle', ...extra }));
}
function setLiveName(sid, name) {
  for (const n of fs.readdirSync(sessDir)) {
    const f = path.join(sessDir, n);
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (d.sessionId === sid) fs.writeFileSync(f, JSON.stringify({ ...d, name }));
  }
}
function setStatus(sid, status) {
  for (const n of fs.readdirSync(sessDir)) {
    const f = path.join(sessDir, n);
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (d.sessionId === sid) fs.writeFileSync(f, JSON.stringify({ ...d, status }));
  }
}
// 탭 닫기 흉내: 닫은 탭은 목록에서 빠진다(keep이면 "닫았다"고만 답하고 남는다)
function closingTabs(keep) {
  const closed = [];
  stub.vscode.window.tabGroups.close = async (t) => {
    closed.push(t.label);
    if (!keep) for (const g of stub.vscode.window.tabGroups.all) g.tabs = g.tabs.filter((x) => x !== t);
    return true;
  };
  return closed;
}
const openTabs = () => stub.vscode.window.tabGroups.all.flatMap((g) => g.tabs);
// 앞 탭 바꾸기 흉내: 탭 객체는 그대로 두고 앞에 있는 탭만 바꾼다(VS Code도 같은 탭이면 같은 객체를 준다)
const activate = (label) => { for (const t of openTabs()) t.isActive = t.label === label; };
const frontTab = () => (openTabs().find((t) => t.isActive) || {}).label;
fx.claudeSession(home, project, LEADER, [{ type: 'user', sessionId: LEADER, cwd: project, message: { role: 'user', content: 'lead' } }, { type: 'custom-title', sessionId: LEADER, customTitle: '시험대장' }]);
liveSession(LEADER, '시험대장');
liveSession(MEMBER, '구성원');
liveSession(LONER, '혼자');
// 사용자가 만든 그룹: 시험대장이 대장이고 오케스트레이션 스위치가 켜져 있다. 대장 없는 그룹도 하나 둔다
fs.writeFileSync(path.join(stub.context.globalStorageUri.fsPath, 'session-groups.json'), JSON.stringify({ groups: [
  { id: 'gtest', name: '시험 그룹', memo: '', lead: LEADER, orch: true, at: 1, members: { [LEADER]: { role: '대장', at: 1 }, [MEMBER]: { role: '개발', at: 1 } } },
  { id: 'gnolead', name: '대장 없는 그룹', memo: '', lead: '__none__', at: 1, members: { [NOLEAD]: { role: '조사', at: 1 } } },
] }));

// 가짜 claude: --session-id의 기록 파일을 SDK 표시로 쓴다(Claude Code의 -p와 같은 모양)
const bin = path.join(home, 'fake-claude');
fs.writeFileSync(bin, `#!/bin/sh
cat > '${home}/last-prompt.txt'
sid=''; prev=''
for a in "$@"; do [ "$prev" = "--session-id" ] && sid="$a"; prev="$a"; done
d='${projDir}'
mkdir -p "$d"
printf '%s\\n' '{"type":"user","entrypoint":"sdk-cli","sessionId":"'$sid'","cwd":"'$PWD'","message":{"role":"user","content":"hi"}}' > "$d/$sid.jsonl"
echo ready
`);
fs.chmodSync(bin, 0o755);

// 탭을 열면 Claude Code가 그 세션을 띄운 것처럼 살아 있는 세션 파일을 만든다(이름 = 기록의 제목)
stub.state.onCommand = (id, sid) => {
  if (id !== 'claude-vscode.editor.open' || !orch.UUID_RE.test(String(sid))) return;
  const f = path.join(projDir, sid + '.jsonl');
  const t = fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.type === 'custom-title').pop();
  liveSession(sid, t ? t.customTitle : sid.slice(0, 8));
};

ext.activate(stub.context);
ext._test.setClaudeBin(bin);

// 명령 부르기: 출력과 종료 코드를 모은다. 요청을 쓰는 명령은 확장이 받을 때까지 요청을 넘겨준다
async function run(args, sid) {
  const out = [];
  const err = [];
  const p = orch.main(args, { CLAUDE_CODE_SESSION_ID: sid }, home, { out: (s) => out.push(s), err: (s) => err.push(s) });
  const pump = setInterval(() => { ext._test.takeOrchRequests(); }, 50);
  let code;
  try { code = await p; } finally { clearInterval(pump); }
  return { code, out: out.join(''), err: err.join('') };
}
const groups = () => JSON.parse(fs.readFileSync(path.join(stub.context.globalStorageUri.fsPath, 'session-groups.json'), 'utf8')).groups;

const modesDir = path.join(path.dirname(stub.context.globalStorageUri.fsPath), 'anthropic.claude-code', 'session-permission-modes');
const modeOf = (sid) => { try { return JSON.parse(fs.readFileSync(path.join(modesDir, sid + '.json'), 'utf8')).mode; } catch { return ''; } };
let worker1 = '';
const BACK = 'workbench.action.openPreviousRecentlyUsedEditor';
const backs = () => stub.calls.filter((c) => c[0] === BACK).length;
test('대장이 open하면 그 모델로 세션을 만들어 탭으로 열고, 대장 그룹에 넣고, 장부에 적고, SendMessage 주소를 알려 준다', async () => {
  // 대장 탭의 권한 모드(Claude Code 패널이 세션마다 적어 두는 파일)를 새 일꾼도 쓴다
  fs.mkdirSync(modesDir, { recursive: true });
  fs.writeFileSync(path.join(modesDir, LEADER + '.json'), JSON.stringify({ mode: 'auto', updatedAt: 1 }));
  // 사용자는 대장 탭을 보고 있다. 일꾼 탭은 열리면서 앞으로 온다(Claude Code 동작)
  const P = 'mainThreadWebview-claudeVSCodePanel';
  stub.setTabs([[{ label: '시험대장', viewType: P, active: true }]]);
  const onCommand = stub.state.onCommand;
  stub.state.onCommand = (id, sid) => {
    onCommand(id, sid);
    if (id === 'claude-vscode.editor.open' && sid !== LEADER) {
      stub.setTabs([[{ label: '시험대장', viewType: P }, { label: '조사 일꾼', viewType: P, active: true }]]);
      // Claude Code는 새 탭을 연 뒤 1초 안에(입력칸 포커스 확인) 그 탭을 한 번 더 앞으로 올릴 수 있다
      setTimeout(() => activate('조사 일꾼'), 300);
    }
    if (id === BACK) activate('시험대장');
  };
  let r;
  let front;
  try {
    r = await run(['open', '--model', 'sonnet', '--title', '조사 일꾼'], LEADER);
    await new Promise((res) => setTimeout(res, 400));
    front = frontTab();
  } finally { stub.state.onCommand = onCommand; stub.setTabs([]); }
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(front, '시험대장', 'Claude Code가 새 탭을 한 번 더 올린 뒤에 돌아가서 보던 탭이 앞에 남는다');
  assert.match(r.out, /Opened worker "조사 일꾼" \(model sonnet, permission mode auto like yours\)/);
  assert.strictEqual(modeOf(orch.readLedger(LEADER, home).workers[0].sid), 'auto', '일꾼 탭도 대장과 같은 모드로 열린다');
  assert.match(r.out, /SendMessage to: 조사 일꾼/);
  const d = orch.readLedger(LEADER, home);
  assert.strictEqual(d.workers.length, 1);
  worker1 = d.workers[0].sid;
  assert.strictEqual(d.leaderName, '시험대장');
  assert.strictEqual(d.workers[0].model, 'sonnet');
  const g = groups().find((x) => x.members[LEADER]);
  assert.ok(g && g.id === 'gtest', '대장이 이끄는 그룹에 넣는다(새 그룹을 만들지 않는다)');
  assert.strictEqual(g.lead, LEADER);
  assert.strictEqual(groups().length, 2);
  assert.strictEqual(g.members[worker1].role, '일꾼');
  const text = fs.readFileSync(path.join(projDir, worker1 + '.jsonl'), 'utf8');
  assert.ok(text.includes('"entrypoint":"cli"') && !text.includes('sdk-cli'), '패널에서 열 수 있게 표시를 바꾼다');
  assert.ok(stub.calls.some((c) => c[0] === 'claude-vscode.editor.open' && c[1] === worker1), '탭으로 연다');
  const seq = stub.calls.filter((c) => c[0] === 'claude-vscode.editor.open' || c[0] === BACK).map((c) => c[1] || c[0]);
  assert.deepStrictEqual(seq.slice(-2), [worker1, BACK], '일꾼이 뜬 뒤 열기 전에 보던 탭으로 돌아간다');
  const shim = path.join(home, '.claude', 'session-watchtower', 'bin', 'wt-orch');
  assert.ok(fs.existsSync(shim) && (fs.statSync(shim).mode & 0o111), '명령 파일을 둔다');
});

test('assign·report·list: 일꾼이 끝 보고(done·failed·blocked)를 장부에 적고 대장 이름을 알려 준다', async () => {
  let r = await run(['assign', '조사 일꾼', 'README에서 설정 목록 뽑기'], LEADER);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /Task 1 -> 조사 일꾼/);
  r = await run(['report', 'finished', 'x'], worker1);
  assert.strictEqual(r.code, 1, '정해진 결과 종류만 받는다');
  r = await run(['report', 'done', '설정 12개 정리함'], worker1);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /Task 1 is now done\. Now tell the leader with SendMessage \(to: 시험대장\)/);
  assert.match(r.out, /If your first message named a Ledger, update it before that\./);
  const t = orch.readLedger(LEADER, home).tasks[0];
  assert.strictEqual(t.status, 'done');
  assert.strictEqual(t.result, '설정 12개 정리함');
  r = await run(['list'], LEADER);
  assert.match(r.out, /^Note: the leader guide has changed since you last read it/, '안내문을 안 읽은 대장에게 다시 읽으라고 알린다');
  assert.strictEqual((await run(['help'], LEADER)).code, 0);
  assert.doesNotMatch((await run(['list'], LEADER)).out, /leader guide has changed/, '읽은 뒤에는 알리지 않는다');
  fs.writeFileSync(path.join(home, '.claude', 'session-watchtower', 'orch', 'help-seen', LEADER), '00000000');
  assert.match((await run(['list'], LEADER)).out, /leader guide has changed/, '안내문이 바뀌면 다시 알린다');
  assert.doesNotMatch((await run(['report', 'finished', 'x'], worker1)).out, /leader guide/, '일꾼 보고에는 알리지 않는다');
  r = await run(['help'], LEADER);
  r = await run(['list'], LEADER);
  assert.match(r.out, /Workers \(1\/3 open\):\n {2}조사 일꾼 · sonnet · idle/);
  assert.match(r.out, /1\. \[done\] README에서 설정 목록 뽑기 — 조사 일꾼 — 설정 12개 정리함/);
  r = await run(['report', 'done', 'x'], LEADER);
  assert.strictEqual(r.code, 1, '일꾼이 아닌 세션은 보고할 장부가 없다');
  // 대장이 assign을 안 한 일: --title이 있으면 그것을, 없으면 일꾼 탭 이름을 제목으로 쓴다("(not assigned)"를 쓰지 않는다)
  r = await run(['report', 'done', '안내 글을 고침', '--title', '안내 글 고치기'], worker1);
  assert.strictEqual(r.code, 0, r.err);
  r = await run(['report', 'done', '목록을 다시 셈'], worker1);
  assert.strictEqual(r.code, 0, r.err);
  const ts = orch.readLedger(LEADER, home).tasks;
  assert.strictEqual(ts[1].title, '안내 글 고치기');
  assert.strictEqual(ts[2].title, '조사 일꾼');
});

test('일꾼은 일꾼을 열지 못하고, 같은 이름·잘못된 모델은 막는다', async () => {
  let r = await run(['open', '--model', 'sonnet', '--title', '손자'], worker1);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /a worker session cannot open workers/);
  r = await run(['open', '--model', 'sonnet', '--title', '조사 일꾼'], LEADER);
  assert.match(r.err, /already open/);
  r = await run(['open', '--model', 'son net;rm', '--title', 'x'], LEADER);
  assert.match(r.err, /invalid model/);
  assert.strictEqual(orch.readLedger(LEADER, home).workers.length, 1);
});

test('대장마다 3개까지만 연다. 다른 대장의 장부는 따로다', async () => {
  // 패널이 적어 둔 모드가 없으면 대장 기록의 마지막 모드를 따른다. 계획 모드는 따르지 않는다(일꾼이 일을 못 한다)
  fs.rmSync(path.join(modesDir, LEADER + '.json'));
  const leaderLog = path.join(projDir, LEADER + '.jsonl');
  const said = (mode) => fs.appendFileSync(leaderLog, JSON.stringify({ type: 'user', sessionId: LEADER, cwd: project, permissionMode: mode, message: { role: 'user', content: 'x' } }) + '\n');
  said('acceptEdits');
  // 모드는 사람이 쓴 줄에만 있다. 그 뒤로 큰 도구 출력이 이어져 마지막 모드가 기록 끝에서 한참 앞(512KB 넘게)에 있어도 찾는다
  fs.appendFileSync(leaderLog, JSON.stringify({ type: 'user', sessionId: LEADER, cwd: project, message: { role: 'user', content: [{ type: 'tool_result', content: '가'.repeat(400 * 1024) }] } }) + '\n');
  assert.match((await run(['open', '--model', 'opus', '--title', '넷째', '--task', ' '], LEADER)).err, /give the task in one line/, '빈 할 일은 열기 전에 막는다');
  let r0 = await run(['open', '--model', 'opus', '--title', '검토 일꾼', '--task', '설정 검토'], LEADER);
  assert.strictEqual(r0.code, 0, r0.err);
  assert.match(r0.out, /Task \d+ -> 검토 일꾼: 설정 검토/, '열면서 할 일도 적는다');
  const t0 = orch.readLedger(LEADER, home).tasks.find((t) => t.title === '설정 검토');
  assert.ok(t0 && t0.status === 'doing' && t0.worker === orch.readLedger(LEADER, home).workers.find((w) => w.title === '검토 일꾼').sid, '할 일이 그 일꾼에게 묶인다');
  said('plan');
  assert.strictEqual((await run(['open', '--model', 'opus', '--title', '구현 일꾼'], LEADER)).code, 0);
  const ws = orch.readLedger(LEADER, home).workers;
  assert.strictEqual(modeOf(ws.find((w) => w.title === '검토 일꾼').sid), 'acceptEdits');
  assert.strictEqual(modeOf(ws.find((w) => w.title === '구현 일꾼').sid), '', '계획 모드는 따르지 않아 패널 기본값으로 열린다');
  const r = await run(['open', '--model', 'opus', '--title', '넷째'], LEADER);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /already has 3 open workers/);
  // 장부를 건너뛴 요청 파일도 확장이 다시 막는다
  fs.mkdirSync(orch.dirOf('requests', home), { recursive: true });
  fs.writeFileSync(path.join(orch.dirOf('requests', home), '0123456789abcdef.json'), JSON.stringify({ v: 1, op: 'open', leader: LEADER, model: 'opus', title: '몰래', at: Date.now() }));
  await ext._test.takeOrchRequests();
  const resp = JSON.parse(fs.readFileSync(path.join(orch.dirOf('responses', home), '0123456789abcdef.json'), 'utf8'));
  assert.strictEqual(resp.ok, false);
  assert.match(resp.error, /already has 3 open workers/);
  assert.strictEqual(orch.openWorkers(orch.readLedger(OTHER_LEADER, home)).length, 0);
});

test('close: 일하는 중이면 거절하고(--force 제외), 닫으면 탭을 닫고 장부에 닫힘으로 적는다', async () => {
  setStatus(worker1, 'busy');
  let r = await run(['close', '조사 일꾼'], LEADER);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /still busy after/);
  setStatus(worker1, 'waiting');
  const t0 = Date.now();
  r = await run(['close', '조사 일꾼'], LEADER);
  assert.match(r.err, /is waiting for the user/);
  assert.ok(Date.now() - t0 < 500, '사용자를 기다리는 일꾼은 기다리지 않고 바로 거절한다');
  setStatus(worker1, 'idle');
  // 세션 목록에서 한 번 더 열면 같은 이름 탭이 둘이 된다: 둘 다 닫아야 한다
  const panel = { label: '조사 일꾼', viewType: 'mainThreadWebview-claudeVSCodePanel' };
  stub.setTabs([[panel, { ...panel }], [{ ...panel }]]);
  const closed = closingTabs();
  r = await run(['close', '조사 일꾼'], LEADER);
  assert.strictEqual(r.code, 1, '인계 파일이 없으면 닫지 않는다');
  assert.match(r.err, /has no handoff file/);
  assert.deepStrictEqual(closed, []);
  r = await run(['close', '조사 일꾼', '--handoff', path.join(home, 'nope.md')], LEADER);
  assert.match(r.err, /does not exist/);
  const hf = path.join(home, '조사-인계.md');
  fs.writeFileSync(hf, '# 인계\n');
  assert.ok(groups().find((g) => g.id === 'gtest').members[worker1], '닫기 전에는 대장 그룹에 있다');
  r = await run(['close', '조사 일꾼', '--handoff', hf], LEADER);
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(closed, ['조사 일꾼', '조사 일꾼', '조사 일꾼']);
  assert.strictEqual(openTabs().length, 0, '같은 이름 탭이 모두 닫힌다');
  assert.doesNotMatch(r.out, /not found|still open/);
  assert.ok(!groups().find((g) => g.id === 'gtest').members[worker1], '닫으면 대장 그룹에서도 빠진다');
  const w = orch.readLedger(LEADER, home).workers.find((x) => x.sid === worker1);
  assert.ok(w.closedAt > 0);
  r = await run(['list'], LEADER);
  assert.match(r.out, /Workers \(2\/3 open\)/);
  assert.match(r.out, /조사 일꾼 · sonnet · closed/);
});

test('close: 이미 닫힌 일꾼에 다시 하면 남은 탭만 닫고, 닫았다는 탭이 남아 있으면 그렇다고 알린다', async () => {
  const panel = { label: '조사 일꾼', viewType: 'mainThreadWebview-claudeVSCodePanel' };
  stub.setTabs([[panel, { label: 'README' }]]);
  let closed = closingTabs();
  let r = await run(['close', '조사 일꾼'], LEADER);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /"조사 일꾼" was already closed\. Closed 1 leftover tab\./);
  assert.deepStrictEqual(closed, ['조사 일꾼']);
  assert.deepStrictEqual(openTabs().map((t) => t.label), ['README'], '다른 탭은 건드리지 않는다');
  r = await run(['close', '조사 일꾼'], LEADER);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /"조사 일꾼" was already closed\. No tab of it is open in this window\./);
  // 닫기가 "닫았다"고 답해도 탭이 그대로면 사실대로 알린다
  stub.setTabs([[panel]]);
  closed = closingTabs(true);
  r = await run(['close', '조사 일꾼'], LEADER);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /1 tab of it is still open: close it by hand\./);
  const w = orch.readLedger(LEADER, home).workers.find((x) => x.sid === worker1);
  assert.ok(w.closedAt > 0, '장부는 그대로 닫힘');
});

test('claude가 실패하면 이유를 돌려주고 잡아 둔 자리를 비운다', async () => {
  const bad = path.join(home, 'fake-claude-fail');
  fs.writeFileSync(bad, "#!/bin/sh\ncat > /dev/null\necho 'API Error: model not found: nosuch' >&2\nexit 1\n");
  fs.chmodSync(bad, 0o755);
  ext._test.setClaudeBin(bad);
  const r = await run(['open', '--model', 'nosuch', '--title', '실패 일꾼'], LEADER);
  ext._test.setClaudeBin(bin);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /model not found: nosuch/);
  const d = orch.readLedger(LEADER, home);
  assert.ok(!d.workers.some((w) => w.pending), '자리를 비운다');
  assert.strictEqual(orch.openWorkers(d).length, 2);
});

test('대장 폴더가 이 창에 없거나 대장이 꺼져 있으면 요청을 가져가지 않는다(새 창을 열지 않는다)', async () => {
  const id = 'fedcba9876543210';
  const f = path.join(orch.dirOf('requests', home), id + '.json');
  fs.writeFileSync(f, JSON.stringify({ v: 1, op: 'open', leader: OTHER_LEADER, model: 'opus', title: 'x', at: Date.now() }));
  await ext._test.takeOrchRequests();
  assert.ok(fs.existsSync(f), '꺼진 대장의 요청은 그대로 둔다');
  fs.writeFileSync(f, JSON.stringify({ v: 1, op: 'open', leader: OTHER_LEADER, model: 'opus', title: 'x', at: Date.now() - 3 * 60 * 1000 }));
  await ext._test.takeOrchRequests();
  assert.ok(!fs.existsSync(f), '오래된 요청은 지운다');
});

test('그룹 대장만, 그 그룹 스위치가 켜져 있을 때만 연다. 그룹 밖·구성원은 바로 거절하고, 스위치는 그룹 첫 줄에 있다', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.ok(!pkg.contributes.configuration.properties['claudeSessionChanges.orchestration.enabled'], '창·전역 설정은 없다(그룹마다 켠다)');
  assert.ok(!pkg.contributes.commands.some((c) => /orchO(n|ff)$/.test(c.command)), '창 단위 켜기·끄기 명령은 없다');

  // 그룹 밖 세션과 대장 아닌 구성원은 4분 기다리지 않고 이유를 바로 받는다
  for (const sid of [LONER, MEMBER]) {
    const r = await run(['open', '--model', 'sonnet', '--title', '못열어'], sid);
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /일꾼은 그룹의 대장만 열 수 있습니다/);
  }
  assert.ok(!groups().some((g) => g.name === '혼자'), '그룹을 저절로 만들지 않는다');

  // 그룹 첫 줄 스위치: 화면 자료에 켜짐과 열린 일꾼 수가 실리고, 누르면 꺼진다
  const web = stub.openWebview('claudeSessionChanges.sessions');
  web.send({ type: 'ready' });
  await new Promise((r) => setTimeout(r, 300));
  assert.match(web.view.webview.html, /data-act="orchGroup"/, '그룹마다 스위치를 그린다');
  const team = () => web.lastPayload().teams.find((t) => t.id === 'gtest');
  assert.strictEqual(team().orch, true);
  assert.strictEqual(team().workers, 2);
  assert.strictEqual(web.lastPayload().strings.orch, '오케스트레이션');
  web.send({ type: 'orchGroup', team: 'gtest' });
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual(groups().find((g) => g.id === 'gtest').orch, undefined, '끄면 그룹 파일에서 표시를 뺀다');
  assert.strictEqual(team().orch, false, '스위치가 꺼짐으로 다시 그려진다');
  const r2 = await run(['open', '--model', 'sonnet', '--title', '꺼진그룹'], LEADER);
  assert.strictEqual(r2.code, 1);
  assert.match(r2.err, /"시험 그룹" 그룹의 오케스트레이션이 꺼져 있습니다/);
  assert.strictEqual((await run(['list'], LEADER)).code, 0, '꺼져도 장부 보기는 된다');

  // 대장이 없는 그룹은 켜지 않고 이유를 알린다
  stub.calls.length = 0;
  web.send({ type: 'orchGroup', team: 'gnolead' });
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(stub.calls.some((c) => c[0] === 'info' && /먼저 이 그룹의 대장을 정하세요/.test(c[1])));
  assert.ok(!groups().find((g) => g.id === 'gnolead').orch);

  web.send({ type: 'orchGroup', team: 'gtest' });
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual(groups().find((g) => g.id === 'gtest').orch, true, '다시 켜진다');
});

test('대장이 일꾼 역할을 정하고 바꾼다. 배포·대장 역할은 일꾼에게 줄 수 없다. CLAUDE.md가 없으면 알려 준다', async () => {
  let r = await run(['open', '--model', 'sonnet', '--title', '역할 일꾼', '--role', '배포'], LEADER);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /cannot take a deploy or release role/);
  r = await run(['open', '--model', 'sonnet', '--title', '역할 일꾼', '--role', '검토'], LEADER);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /\(model sonnet, role 검토\)/);
  assert.match(r.out, /has no CLAUDE\.md/, '프로젝트 안내가 없으면 대장에게 먼저 쓰라고 알린다');
  const w = orch.readLedger(LEADER, home).workers.find((x) => x.title === '역할 일꾼' && !x.closedAt);
  assert.strictEqual(w.role, '검토');
  assert.strictEqual(groups().find((g) => g.id === 'gtest').members[w.sid].role, '검토', '그룹 역할도 대장이 정한 것');
  // 장부를 건너뛴 요청 파일의 배포 역할도 확장이 막는다
  const id = '00112233445566ff';
  fs.writeFileSync(path.join(orch.dirOf('requests', home), id + '.json'), JSON.stringify({ v: 1, op: 'open', leader: LEADER, model: 'opus', title: '몰래배포', role: 'release', at: Date.now() }));
  await ext._test.takeOrchRequests();
  assert.match(JSON.parse(fs.readFileSync(path.join(orch.dirOf('responses', home), id + '.json'), 'utf8')).error, /deploy or release role/);

  r = await run(['role', '역할 일꾼', '문서'], LEADER);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(groups().find((g) => g.id === 'gtest').members[w.sid].role, '문서');
  assert.strictEqual(orch.readLedger(LEADER, home).workers.find((x) => x.sid === w.sid).role, '문서');
  for (const bad of ['대장', 'release 담당']) {
    r = await run(['role', '역할 일꾼', bad], LEADER);
    assert.strictEqual(r.code, 1, bad);
  }
  assert.strictEqual(groups().find((g) => g.id === 'gtest').members[w.sid].role, '문서');
  r = await run(['role', '없는 일꾼', '문서'], LEADER);
  assert.match(r.err, /no open worker/);
});

test('인계: 일꾼이 report --handoff로 파일을 남기면 닫을 수 있고, 없으면 --no-handoff로만 닫는다. 보드에 장부가 보인다', async () => {
  const w = orch.readLedger(LEADER, home).workers.find((x) => x.title === '역할 일꾼' && !x.closedAt);
  let r = await run(['report', 'done', '문서 정리 끝', '--handoff', path.join(home, '없음.md')], w.sid);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /does not exist/);
  const hf = path.join(home, '문서-인계.md');
  fs.writeFileSync(hf, '# 한 일\n');
  r = await run(['report', 'done', '문서 정리 끝', '--handoff', hf], w.sid);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /Handoff: .*문서-인계\.md/);
  const d = orch.readLedger(LEADER, home);
  assert.strictEqual(d.workers.find((x) => x.sid === w.sid).handoff, hf);
  assert.strictEqual(d.tasks.find((t) => t.worker === w.sid).handoff, hf);
  r = await run(['list'], LEADER);
  assert.match(r.out, /역할 일꾼 \(문서\) · sonnet · idle · handoff .*문서-인계\.md/);

  // 보드: 오케스트레이션이 켜진 그룹은 "일꾼과 할 일"에 장부를 보인다
  const p = await ext._test.boardPayload('gtest');
  assert.strictEqual(p.strings.orchTitle, '일꾼과 할 일');
  const bw = p.ledger.workers.find((x) => x.sid === w.sid);
  assert.strictEqual(bw.role, '문서');
  assert.strictEqual(bw.handoff, hf);
  assert.ok(p.ledger.tasks.some((t) => t.status === 'done' && t.handoff === hf && t.result === '문서 정리 끝'));
  assert.ok(!p.ledger.workers.some((x) => x.closed), '닫힌 일꾼은 칩에서 뺀다(결과·인계 파일은 할 일 카드에 남는다)');
  orch.updateLedger(LEADER, home, (x) => { x.tasks.push({ n: 900, status: 'done', title: '어제 끝난 일', who: '조사 일꾼', worker: '', result: '끝', checked: Date.now() - 2 * 86400e3 }); });
  const p3 = await ext._test.boardPayload('gtest');
  assert.ok(p3.ledger.old.some((t) => t.n === 900) && !p3.ledger.tasks.some((t) => t.n === 900), '오늘 전에 끝난 일은 "지난 일"로 접는다');
  assert.ok(p3.ledger.tasks.some((t) => t.result === '문서 정리 끝'), '오늘 끝난 일은 펼친다');
  assert.strictEqual(p3.ledger.oldTotal, p3.ledger.old.length);
  const p2 = await ext._test.boardPayload('gnolead');
  assert.strictEqual(p2.ledger, null, '꺼진 그룹·대장 없는 그룹에는 장부 칸이 없다');

  r = await run(['close', '역할 일꾼'], LEADER);
  assert.strictEqual(r.code, 0, '인계 파일이 있으면 그냥 닫힌다: ' + r.err);
  r = await run(['close', '구현 일꾼'], LEADER);
  assert.match(r.err, /has no handoff file/);
  r = await run(['close', '구현 일꾼', '--no-handoff'], LEADER);
  assert.strictEqual(r.code, 0, r.err);
});

test('일꾼 세션 이름을 바꾸면 보드와 wt-orch list가 지금 이름을 쓰고, 지금 이름으로도 찾는다. 장부는 그대로', async () => {
  const w = orch.readLedger(LEADER, home).workers.find((x) => x.title === '검토 일꾼' && !x.closedAt);
  assert.ok(w, '검토 일꾼이 열려 있다');
  let r = await run(['assign', '검토 일꾼', '이름 바꾸기 확인'], LEADER);
  assert.strictEqual(r.code, 0, r.err);
  // 사용자가 이름을 바꾼 것처럼: 살아 있는 세션 파일의 name과 기록의 custom-title을 바꾼다
  for (const n of fs.readdirSync(sessDir)) {
    const f = path.join(sessDir, n);
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (d.sessionId === w.sid) fs.writeFileSync(f, JSON.stringify({ ...d, name: '새 검토' }));
  }
  fs.appendFileSync(path.join(projDir, w.sid + '.jsonl'), JSON.stringify({ type: 'custom-title', sessionId: w.sid, customTitle: '새 검토' }) + '\n');
  r = await run(['list'], LEADER);
  assert.match(r.out, /새 검토 \(opened as "검토 일꾼"\)/);
  assert.match(r.out, /이름 바꾸기 확인 — 새 검토/);
  r = await run(['role', '새 검토', '검토'], LEADER);
  assert.strictEqual(r.code, 0, '지금 이름으로 찾는다: ' + r.err);
  assert.strictEqual(orch.readLedger(LEADER, home).workers.find((x) => x.sid === w.sid).name, '검토 일꾼', '장부 파일의 이름은 고치지 않는다');
  let p;
  for (let i = 0; i < 40; i++) {
    p = await ext._test.boardPayload('gtest');
    if (p.ledger.workers.some((x) => x.sid === w.sid && x.name === '새 검토')) break;
    await new Promise((res) => setTimeout(res, 250));
  }
  assert.ok(p.ledger.workers.some((x) => x.sid === w.sid && x.name === '새 검토'), '보드 일꾼 칩은 지금 이름');
  assert.ok(p.ledger.tasks.some((t) => t.title === '이름 바꾸기 확인' && t.who === '새 검토'), '맡긴 일 이름표도 지금 이름');
  // 열린 일꾼 카드에는 "역할 안내" 단추를 두지 않는다(대장이 첫 지시로 알려 준다). 사람이 넣은 구성원은 그대로
  assert.strictEqual(p.members.find((m) => m.sid === w.sid).worker, true, '열린 일꾼');
  assert.strictEqual(p.members.find((m) => m.sid === MEMBER).worker, false, '사람이 넣은 구성원');

  // 보드 맞추기: 열린 일꾼은 "그룹에만 있는 세션"으로 잡지 않는다(일꾼 목록은 장부가 맡는다). 사람이 넣은 구성원은 그대로 잡는다
  const memo = path.join(home, 'orch-board.md');
  // 대장이 표에 적어 둔 일꾼 줄(열린 일꾼 = 지금 이름, 닫힌 일꾼 = 연 이름)은 "보드에만 있는 세션"으로 잡지 않는다
  const closedW = orch.readLedger(LEADER, home).workers.find((x) => x.closedAt);
  assert.ok(closedW, '닫힌 일꾼이 있다');
  fs.writeFileSync(memo, ['# Team board', '', '## 1. Sessions and roles', '| Role | Session name | Scope | Doing now |', '|---|---|---|---|', '| Lead | **시험대장** | | |', '| 검토 | **새 검토** | | |', `| 조사 | **${closedW.title}** | | |`, '', '## 2. Tasks', ''].join('\n'));
  const setMemo = (m) => {
    const f = path.join(stub.context.globalStorageUri.fsPath, 'session-groups.json');
    const data = JSON.parse(fs.readFileSync(f, 'utf8'));
    data.groups.find((x) => x.id === 'gtest').memo = m;
    fs.writeFileSync(f, JSON.stringify(data));
    const t = new Date(Date.now() + Math.random() * 1000);
    fs.utimesSync(f, t, t);
  };
  setMemo(memo);
  try {
    p = await ext._test.boardPayload('gtest');
    assert.strictEqual(p.memo.file, memo);
    assert.deepStrictEqual(p.sync && p.sync.groupOnly.map((x) => x.sid), [MEMBER], '구성원만 잡고 일꾼은 뺀다');
    assert.deepStrictEqual(p.sync.boardOnly.map((x) => x.name), [], '표의 일꾼 줄은 보드에만 있는 세션이 아니다');
  } finally {
    setMemo('');
  }
});

test('close: 글을 한 번도 받지 않은 일꾼(시험으로 연 일꾼)의 일은 실패로 남기지 않고 장부에서 지운다', async () => {
  let r = await run(['open', '--model', 'haiku', '--title', '시험 일꾼', '--task', '아무 일 없음'], LEADER);
  assert.strictEqual(r.code, 0, r.err);
  const w = orch.readLedger(LEADER, home).workers.find((x) => x.title === '시험 일꾼' && !x.closedAt);
  // 실제 일꾼 기록처럼: Watchtower의 모델 정하기 질문과 답만 있다
  const f = path.join(projDir, w.sid + '.jsonl');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('"content":"hi"', '"content":"This conversation was started by Session Watchtower to set its model. Reply with the single word: ready"'));
  const n = orch.readLedger(LEADER, home).tasks.find((t) => t.worker === w.sid).n;
  r = await run(['close', '시험 일꾼', '--no-handoff'], LEADER);
  assert.strictEqual(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /now failed/);
  assert.match(r.out, new RegExp(`never sent a message, so task ${n} was never started and is removed`));
  assert.ok(!orch.readLedger(LEADER, home).tasks.some((t) => t.worker === w.sid), '그 일꾼의 일이 장부에 없다');
});

test('사용자가 보던 일꾼 탭이 닫히면, 뒤로 열어 둔 새 일꾼 탭이 아니라 그 앞에 보던 탭으로 간다', async () => {
  const P = 'mainThreadWebview-claudeVSCodePanel';
  let r = await run(['open', '--model', 'haiku', '--title', '보던 일꾼'], LEADER);
  assert.strictEqual(r.code, 0, r.err);
  // 사용자는 대장 탭을 보다가 '보던 일꾼' 탭으로 옮겼다. VS Code는 최근에 앞에 있던 차례(mru)를 기억한다
  let mru = ['보던 일꾼', '시험대장'];
  stub.setTabs([[{ label: '시험대장', viewType: P }, { label: '보던 일꾼', viewType: P, active: true }]]);
  const show = (label) => { activate(label); mru = [label, ...mru.filter((x) => x !== label)]; };
  const onCommand = stub.state.onCommand;
  stub.state.onCommand = (id, sid) => {
    onCommand(id, sid);
    if (id === 'claude-vscode.editor.open') { stub.vscode.window.tabGroups.all[0].tabs.push({ label: '새 일꾼', isActive: false, input: { viewType: P } }); show('새 일꾼'); }
    if (id === BACK || id === 'workbench.action.openPreviousRecentlyUsedEditorInGroup') show(mru[1]);
  };
  // 앞에 있던 탭을 닫으면 VS Code는 가장 최근에 앞에 있던 탭을 연다
  const close = stub.vscode.window.tabGroups.close;
  stub.vscode.window.tabGroups.close = async (t) => {
    for (const g of stub.vscode.window.tabGroups.all) g.tabs = g.tabs.filter((x) => x !== t);
    mru = mru.filter((x) => x !== t.label);
    if (t.isActive) show(mru[0]);
    return true;
  };
  try {
    r = await run(['open', '--model', 'haiku', '--title', '새 일꾼'], LEADER);
    assert.strictEqual(r.code, 0, r.err);
    assert.strictEqual(frontTab(), '보던 일꾼', '새 일꾼을 연 뒤 보던 탭으로 돌아온다');
    r = await run(['close', '보던 일꾼', '--no-handoff'], LEADER);
    assert.strictEqual(r.code, 0, r.err);
    assert.strictEqual(frontTab(), '시험대장', '잠깐 앞에 왔던 새 일꾼 탭이 아니라 그 앞에 보던 대장 탭으로 간다');
  } finally { stub.state.onCommand = onCommand; stub.vscode.window.tabGroups.close = close; stub.setTabs([]); }
  assert.strictEqual((await run(['close', '새 일꾼', '--no-handoff'], LEADER)).code, 0);
});

test('일꾼 탭이 사용자가 보던 칸과 다른 칸(편집기 묶음)에 열리면, 그 칸은 앞서 보이던 탭으로, 포커스는 보던 칸으로 돌아간다', async () => {
  const P = 'mainThreadWebview-claudeVSCodePanel';
  // 왼쪽 칸(1)은 Claude 탭 묶음이고 대장 탭이 보인다. 사용자는 오른쪽 칸(2)의 시안 화면을 보고 있다(이 칸이 앞 칸)
  stub.setTabs([[{ label: '시험대장', viewType: P, active: true }], [{ label: '시안 화면', active: true }]]);
  const G = () => stub.vscode.window.tabGroups.all;
  const focusGroup = (gi) => G().forEach((g, i) => { g.isActive = i === gi; });
  const show = (gi, label) => { for (const t of G()[gi].tabs) t.isActive = t.label === label; focusGroup(gi); };
  focusGroup(1);
  const onCommand = stub.state.onCommand;
  stub.state.onCommand = (id, sid) => {
    onCommand(id, sid);
    // Claude Code는 일꾼 탭을 Claude 칸에 열고 그 칸을 앞 칸으로 만든다
    if (id === 'claude-vscode.editor.open') { G()[0].tabs.push({ label: '칸 일꾼', isActive: false, input: { viewType: P } }); show(0, '칸 일꾼'); }
    // 앞서 쓴 편집기(전체): 바로 전 앞 탭인 오른쪽 칸 시안으로 포커스만 옮긴다. 왼쪽 칸은 일꾼 탭이 그대로 보인다
    if (id === BACK) show(1, '시안 화면');
    // 앞서 쓴 편집기(이 칸 안): 앞 칸에서 바로 전에 보이던 탭
    if (id === 'workbench.action.openPreviousRecentlyUsedEditorInGroup' && G()[0].isActive) show(0, '시험대장');
    if (id === 'workbench.action.focusSecondEditorGroup') focusGroup(1);
  };
  try {
    const r = await run(['open', '--model', 'haiku', '--title', '칸 일꾼'], LEADER);
    assert.strictEqual(r.code, 0, r.err);
    assert.strictEqual(G()[0].tabs.find((t) => t.isActive).label, '시험대장', '왼쪽 칸은 열기 전에 보이던 대장 탭이 다시 보인다');
    assert.ok(G()[1].isActive, '포커스는 사용자가 보던 오른쪽 칸에 있다');
    assert.strictEqual(G()[1].tabs.find((t) => t.isActive).label, '시안 화면');
  } finally { stub.state.onCommand = onCommand; stub.setTabs([]); }
  assert.strictEqual((await run(['close', '칸 일꾼', '--no-handoff'], LEADER)).code, 0);
});

test('다른 칸을 보는 동안 Claude 칸에 보이던 일꾼 탭이 닫히면, 그 칸은 아직 안 본 새 일꾼이 아니라 그 앞에 보이던 탭을 보인다', async () => {
  const P = 'mainThreadWebview-claudeVSCodePanel';
  const IN_GROUP = 'workbench.action.openPreviousRecentlyUsedEditorInGroup';
  // 왼쪽 칸(1)은 Claude 칸, 오른쪽 칸(2)은 사용자가 보는 화면. 칸마다 최근에 앞에 있던 차례(mru)를 둔다
  stub.setTabs([[{ label: '시험대장', viewType: P, active: true }], [{ label: '시안 화면', active: true }]]);
  const G = () => stub.vscode.window.tabGroups.all;
  const mru = [['시험대장'], ['시안 화면']];
  const focusGroup = (gi) => G().forEach((g, i) => { g.isActive = i === gi; });
  const front = (gi) => { for (const t of G()[gi].tabs) t.isActive = t.label === mru[gi][0]; };
  const show = (gi, label) => { mru[gi] = [label, ...mru[gi].filter((x) => x !== label)]; front(gi); focusGroup(gi); };
  const activeIdx = () => G().findIndex((g) => g.isActive);
  focusGroup(1);
  let opening = '';
  const onCommand = stub.state.onCommand;
  stub.state.onCommand = (id, sid) => {
    onCommand(id, sid);
    if (id === 'claude-vscode.editor.open' && opening) { G()[0].tabs.push({ label: opening, isActive: false, input: { viewType: P } }); show(0, opening); }
    if (id === IN_GROUP) { const gi = activeIdx(); if (mru[gi][1]) show(gi, mru[gi][1]); }
    if (id === BACK) assert.fail('칸이 나뉜 창에서 전체 되돌리기를 쓰지 않는다');
    if (id === 'workbench.action.focusFirstEditorGroup') focusGroup(0);
    if (id === 'workbench.action.focusSecondEditorGroup') focusGroup(1);
  };
  // 탭을 닫으면 그 칸은 그 칸에서 가장 최근에 앞에 있던 탭을 보인다. 앞 칸은 바뀌지 않는다
  const close = stub.vscode.window.tabGroups.close;
  stub.vscode.window.tabGroups.close = async (t) => {
    G().forEach((g, gi) => { if (g.tabs.includes(t)) { g.tabs = g.tabs.filter((x) => x !== t); mru[gi] = mru[gi].filter((x) => x !== t.label); if (t.isActive) front(gi); } });
    return true;
  };
  try {
    opening = '보던 일꾼2';
    let r = await run(['open', '--model', 'haiku', '--title', opening], LEADER);
    assert.strictEqual(r.code, 0, r.err);
    // 사용자는 왼쪽 칸에서 그 일꾼 탭을 눌러 본 뒤 오른쪽 칸으로 돌아갔다
    show(0, '보던 일꾼2');
    focusGroup(1);
    opening = '새 일꾼2';
    r = await run(['open', '--model', 'haiku', '--title', opening], LEADER);
    assert.strictEqual(r.code, 0, r.err);
    assert.strictEqual(mru[0][0], '보던 일꾼2', '새 일꾼2를 연 뒤 왼쪽 칸은 보던 일꾼2를 보인다');
    r = await run(['close', '보던 일꾼2', '--no-handoff'], LEADER);
    assert.strictEqual(r.code, 0, r.err);
    assert.strictEqual(mru[0][0], '시험대장', '왼쪽 칸은 아직 안 본 새 일꾼2가 아니라 그 앞에 보이던 대장 탭을 보인다');
    assert.strictEqual(activeIdx(), 1, '포커스는 사용자가 보던 오른쪽 칸에 있다');
  } finally { stub.state.onCommand = onCommand; stub.vscode.window.tabGroups.close = close; stub.setTabs([]); }
  assert.strictEqual((await run(['close', '새 일꾼2', '--no-handoff'], LEADER)).code, 0);
});

test('보고 없이 멈춘 일: 오래 쉬거나 꺼진 일꾼의 하는 중인 일을 찾는다. 막 맡긴 일·바쁜 일꾼·권한 질문·닫힌 일꾼은 아니다', () => {
  const now = Date.now();
  const min = 60000;
  const d = {
    workers: [{ sid: 'w1', name: '가' }, { sid: 'w2', name: '나' }, { sid: 'w3', name: '다' }, { sid: 'w4', name: '라', closedAt: 1 }, { sid: 'w5', name: '마' }],
    tasks: [
      { n: 1, status: 'doing', worker: 'w1', since: now - 20 * min },
      { n: 2, status: 'doing', worker: 'w2', since: now - 20 * min },
      { n: 3, status: 'doing', worker: 'w3', since: now - 5 * min },
      { n: 4, status: 'done', worker: 'w1', since: now - 30 * min },
      { n: 5, status: 'doing', worker: 'w1', since: now - 3 * min },
      { n: 6, status: 'doing', worker: 'w4', since: now - 30 * min },
      { n: 7, status: 'doing', worker: 'w5', since: now - 30 * min },
      { n: 8, status: 'doing', worker: 'w3', since: now - 1 * min },
    ],
  };
  const live = new Map([
    ['w1', { status: 'idle', since: now - 15 * min }],
    ['w2', { status: 'busy', since: now - 15 * min }],
    ['w5', { status: 'waiting', since: now - 15 * min }],
  ]);
  const got = orch.stalledTasks(d, live, now).map((x) => [x.t.n, x.why, x.min]);
  assert.deepStrictEqual(got, [[1, 'idle', 15], [3, 'gone', 0]]);
});

test('멈춘 일은 대장 명령 맨 위와 보드에 알리고, 일꾼을 닫으면 보고 없던 일은 실패가 아니라 보고 확인 필요로 적고, 대장이 결과를 적을 수 있다', async () => {
  const w = orch.readLedger(LEADER, home).workers.find((x) => x.title === '검토 일꾼' && !x.closedAt);
  assert.ok(w, '검토 일꾼이 열려 있다');
  // 일을 맡긴 지 20분, 일꾼은 15분째 쉼
  orch.updateLedger(LEADER, home, (d) => { for (const t of d.tasks) if (t.worker === w.sid && t.status === 'doing') t.since = Date.now() - 20 * 60000; });
  for (const n of fs.readdirSync(sessDir)) {
    const f = path.join(sessDir, n);
    const x = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (x.sessionId === w.sid) fs.writeFileSync(f, JSON.stringify({ ...x, status: 'idle', statusUpdatedAt: Date.now() - 15 * 60000 }));
  }
  let r = await run(['list'], LEADER);
  assert.match(r.out, /Stalled: task \d+ "설정 검토" — 새 검토 has been idle for 15 min and has not reported/);
  const p = await ext._test.boardPayload('gtest');
  assert.ok(p.ledger.tasks.some((t) => t.title === '설정 검토' && t.stall === '보고 없이 15분째 쉬고 있습니다.'), '보드 할 일 카드에 경고');
  assert.doesNotMatch((await run(['report', 'finished', 'x'], w.sid)).out, /Stalled/, '일꾼 명령에는 띄우지 않는다');
  r = await run(['close', '새 검토', '--no-handoff'], LEADER);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /had no wt-orch report and is now unreported/);
  const left = orch.readLedger(LEADER, home).tasks.filter((t) => t.worker === w.sid);
  assert.ok(left.length >= 2 && left.every((t) => t.status === 'unreported'), '하는 중이던 일이 모두 보고 확인 필요로');
  assert.doesNotMatch((await run(['list'], LEADER)).out, /Stalled/, '닫으면 더 알리지 않는다');
  const p2 = await ext._test.boardPayload('gtest');
  assert.ok(p2.ledger.tasks.some((t) => t.title === '설정 검토' && t.status === 'unreported' && t.result === '보고 없이 닫혔습니다.'));
  assert.strictEqual(p2.ledger.counts.unreported, left.length);
  assert.strictEqual(p2.ledger.counts.blocked, p.ledger.counts.blocked, '막힘·실패 숫자에 넣지 않는다');
  // 일꾼이 메시지로만 알린 결과를 대장이 적는다. 이미 결과가 있는 일과 남의 일은 못 바꾼다
  const n = String(left[0].n);
  assert.strictEqual((await run(['report', 'done', '메시지로 받은 결과', '--task', n], LEADER)).code, 0);
  const fixed = orch.readLedger(LEADER, home).tasks.find((t) => String(t.n) === n);
  assert.deepStrictEqual([fixed.status, fixed.result, fixed.noReport], ['done', '메시지로 받은 결과', undefined]);
  assert.match((await run(['report', 'failed', 'x', '--task', n], LEADER)).err, /no unreported task/);
  assert.strictEqual((await run(['report', 'done', 'x', '--task', n], OTHER_LEADER)).code, 1);
  // 0.64.0 전에 failed + noReport로 적힌 일도 보고 확인 필요로 보인다
  assert.strictEqual(orch.taskStatus({ status: 'failed', noReport: true }), 'unreported');
});

test('시작 크기는 사람이 준 첫 질문의 첫 답이다(Watchtower의 모델 정하기 답은 뺀다). 첫 답보다 10만 커지면 large', () => {
  const sid = 'ffffffff-1111-4222-8333-555555555555';
  const f = path.join(projDir, sid + '.jsonl');
  const u = (n) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 0, cache_read_input_tokens: n, output_tokens: 0 } } });
  const q = (t) => JSON.stringify({ type: 'user', message: { role: 'user', content: t } });
  const tool = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'x' }] } });
  fs.writeFileSync(f, [q('This conversation was started by Session Watchtower to set its model. Reply with the single word: ready'), u(31000), q('일 시작'), u(80000), tool, u(175000)].join('\n') + '\n');
  let z = orch.convSize(sid, project, home);
  assert.strictEqual(z.start, 80000, '모델 정하기 답(31k)이 아니라 첫 일의 답');
  assert.strictEqual(z.large, false, '95k 커짐은 아직 아니다');
  fs.appendFileSync(f, u(185000) + '\n');
  z = orch.convSize(sid, project, home);
  assert.strictEqual(z.large, true, '105k 커지면 large');
  fs.writeFileSync(f, [q('This conversation was started by Session Watchtower to set its model. Reply with the single word: ready'), u(31000)].join('\n') + '\n');
  assert.strictEqual(orch.convSize(sid, project, home).start, 0, '모델 정하기 답만 있으면 시작 전');
  fs.unlinkSync(f);
});

test('대화 크기: wt-orch list와 보드 일꾼 칸에 보이고, 첫 답보다 10만 넘게 커지면 대장 명령 맨 위에 Large 줄', async () => {
  const o = await run(['open', '--model', 'sonnet', '--title', '크기 일꾼', '--task', '크기 보기'], LEADER);
  assert.strictEqual(o.code, 0, o.err);
  const w = orch.readLedger(LEADER, home).workers.find((x) => x.title === '크기 일꾼' && !x.closedAt);
  liveSession(w.sid, '크기 일꾼');
  const usage = (n) => JSON.stringify({ type: 'assistant', isSidechain: false, message: { id: 'm' + n, model: 'claude-sonnet-5-6', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 2, cache_read_input_tokens: n, output_tokens: 10 } }, timestamp: new Date().toISOString() }) + '\n';
  // 처음에는 작다: Large 줄이 없다
  fs.appendFileSync(path.join(projDir, w.sid + '.jsonl'), JSON.stringify({ type: 'user', message: { role: 'user', content: '크기 보기 시작' } }) + '\n' + usage(20000));
  fs.appendFileSync(path.join(projDir, LEADER + '.jsonl'), usage(60000));
  let r = await run(['list'], LEADER);
  assert.match(r.out, /· conversation 20k \/ \d+k \(\d+%\), 20k at its first reply/, r.out);
  assert.doesNotMatch(r.out, /Large:/);
  // 일꾼이 길어지고 대장도 길어짐
  fs.appendFileSync(path.join(projDir, w.sid + '.jsonl'), usage(190000));
  fs.appendFileSync(path.join(projDir, LEADER + '.jsonl'), usage(185000));
  r = await run(['list'], LEADER);
  assert.match(r.out, new RegExp("Large: " + orch.liveSessions(home).get(w.sid).name + "'s conversation is 190k / \\d+k \\(\\d+%\\)"), r.out);
  assert.match(r.out, /When the step it is on is done \(not in the middle of one\), have it write a handoff file/, '일 중간이 아니라 단계 경계에서 바꾸라고 알린다');
  assert.match(r.out, /Your conversation: 185k \/ \d+k \(\d+%\), 60k at its first reply — large/);
  assert.doesNotMatch(r.out, /Large: your own/, 'list에서는 대장 크기를 Your conversation 줄로만 보인다');
  r = await run(['close', '없는 일꾼'], LEADER);
  assert.match(r.out, /Large: your own conversation is 185k/, '다른 대장 명령에는 대장 자신의 Large 줄');
  assert.match(r.out, /do not open result files or logs to check their work/, '대장은 결과 파일을 직접 열지 말라고 알린다');
  assert.doesNotMatch((await run(['report', 'finished', 'x'], w.sid)).out, /Large/, '일꾼 명령에는 띄우지 않는다');
  // 권한 질문에서 사용자를 기다리는 일꾼은 대장 명령에 Waiting 줄
  for (const n of fs.readdirSync(sessDir)) {
    const f = path.join(sessDir, n);
    const x = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (x.sessionId === w.sid) fs.writeFileSync(f, JSON.stringify({ ...x, status: 'waiting', waitingFor: 'permission' }));
  }
  assert.match((await run(['list'], LEADER)).out, /Waiting: 크기 일꾼 is waiting for the user \(permission\)\. You cannot answer it: tell the user to open the tab "크기 일꾼"/);
  setStatus(w.sid, 'idle');
  assert.doesNotMatch((await run(['list'], LEADER)).out, /Waiting:/);
  assert.match(orch.HELP, /If the user talks to you directly in your tab, send the leader one line/);
  let p;
  for (let i = 0; i < 40; i++) {
    p = await ext._test.boardPayload('gtest');
    if (p.ledger.workers.some((x) => x.sid === w.sid && x.big)) break;
    await new Promise((res) => setTimeout(res, 100));
  }
  const chip = p.ledger.workers.find((x) => x.sid === w.sid);
  assert.strictEqual(chip.model, 'sonnet 5.6', '연 때 적은 별명이 아니라 기록에 남은 실제 판');
  assert.ok(chip && chip.big && /^190k \/ \d+k$/.test(chip.size), '보드 일꾼 칸에 크기와 경고: ' + JSON.stringify(chip));
  // 보드 일꾼 레인에도 옆 창과 같은 막대(0.61.0). 넘기기 단추는 두지 않는다(대장이 연 일꾼은 넘기기를 막는다)
  assert.ok(chip.gauge && ['lo', 'mid', 'hi'].includes(chip.gauge.level) && chip.gauge.w >= 0 && chip.gauge.text, '보드 일꾼 막대: ' + JSON.stringify(chip.gauge));
  assert.ok(!('handoffBtn' in chip) && !chip.canHandoff, '보드 일꾼에는 넘기기 단추 정보가 없다');
  // 보드 일꾼 칸과 그 일꾼의 할 일 카드에 그 일꾼이 쓴 토큰(20012 + 190012 = 210k)
  let tp;
  for (let i = 0; i < 40; i++) {
    tp = await ext._test.boardPayload('gtest');
    const c = tp.ledger.workers.find((x) => x.sid === w.sid);
    if (c && c.tok === '토큰 210k') break;
    await new Promise((res) => setTimeout(res, 100));
  }
  const tchip = tp.ledger.workers.find((x) => x.sid === w.sid);
  assert.strictEqual(tchip.tok, '토큰 210k', '보드 일꾼 칸에 토큰: ' + JSON.stringify(tchip));
  assert.match(tchip.tokTip, /210k/);
  const tcard = tp.ledger.tasks.find((t) => t.title === '크기 보기');
  assert.strictEqual(tcard.tok, '토큰 210k', '그 일꾼의 할 일 카드에도 토큰: ' + JSON.stringify(tcard));
  assert.doesNotMatch(tcard.tokTip, /일 \d+개/, '일 하나뿐이면 여러 일 합계라는 말이 없다');
  assert.strictEqual((await run(['close', '크기 일꾼', '--no-handoff'], LEADER)).code, 0);
});

test('watch: 일꾼이 사용자를 기다리면 끝나며 Waiting 줄을 찍고(대장을 깨움), 같은 기다림으로 두 번 깨우지 않는다', async () => {
  const W = 'ffffffff-1111-4222-8333-444444444444'; // 장부가 없는 세션
  const none = await orch.main(['watch'], { CLAUDE_CODE_SESSION_ID: W }, home, { out: () => {}, err: () => {} });
  assert.strictEqual(none, 1, '장부가 없으면 볼 것이 없다');
  const o = await run(['open', '--model', 'sonnet', '--title', '깨우기 일꾼', '--task', '깨우기 보기'], LEADER);
  assert.strictEqual(o.code, 0, o.err);
  assert.match(o.out, /Watch: not running\. Start "~\/\.claude\/session-watchtower\/bin\/wt-orch watch" with Bash run_in_background/);
  const w = orch.readLedger(LEADER, home).workers.find((x) => x.title === '깨우기 일꾼' && !x.closedAt);
  liveSession(w.sid, '깨우기 일꾼');
  const startWatch = () => {
    const out = [];
    const p = orch.main(['watch'], { CLAUDE_CODE_SESSION_ID: LEADER }, home, { out: (s) => out.push(s), err: (s) => out.push(s) });
    return { p, out };
  };
  const tick = () => new Promise((r) => setTimeout(r, 200));
  let a = startWatch();
  await tick();
  assert.strictEqual(orch.watchPid(LEADER, home), process.pid, 'pid 파일');
  assert.doesNotMatch((await run(['list'], LEADER)).out, /Watch: not running/, 'watch가 돌면 안내하지 않는다');
  const b = startWatch();
  assert.strictEqual(await b.p, 0);
  assert.match(b.out.join(''), /Already watching \(process \d+\)/, '대장마다 하나만');
  // 일꾼이 권한 질문에서 멈추면 watch가 끝난다
  const waiting = (on) => {
    for (const n of fs.readdirSync(sessDir)) {
      const f = path.join(sessDir, n);
      const x = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (x.sessionId === w.sid) fs.writeFileSync(f, JSON.stringify({ ...x, status: on ? 'waiting' : 'idle', waitingFor: on ? 'permission' : '' }));
    }
  };
  waiting(true);
  assert.strictEqual(await a.p, 0);
  assert.match(a.out.join(''), /Waiting: 깨우기 일꾼 is waiting for the user \(permission\)[\s\S]*start "wt-orch watch" again/);
  assert.strictEqual(orch.watchPid(LEADER, home), 0, '끝나면 pid 파일을 지운다');
  // 같은 기다림으로는 다시 깨우지 않는다. 기다림이 풀렸다가 다시 오면 깨운다
  a = startWatch();
  let done = false;
  a.p.then(() => { done = true; });
  await tick();
  assert.strictEqual(done, false, '이미 알린 기다림');
  waiting(false);
  await tick();
  assert.strictEqual(done, false);
  waiting(true);
  assert.strictEqual(await a.p, 0);
  assert.match(a.out.join(''), /Waiting: 깨우기 일꾼/);
  // 대장 명령으로 이미 본 기다림도 watch가 다시 알리지 않는다
  waiting(false);
  a = startWatch();
  done = false;
  a.p.then(() => { done = true; });
  await tick();
  waiting(true);
  assert.match((await run(['list'], LEADER)).out, /Waiting: 깨우기 일꾼/);
  await tick();
  assert.strictEqual(done, false, 'list로 본 것은 watch가 깨우지 않는다');
  waiting(false);
  await tick();
  waiting(true);
  assert.strictEqual(await a.p, 0);
  waiting(false);
  assert.match(orch.HELP, /wt-orch watch {2,}Run it with Bash run_in_background/);
  assert.strictEqual((await run(['close', '깨우기 일꾼', '--no-handoff'], LEADER)).code, 0);
});

test('hook-stop: 대장 깨우기 훅. 대장이 아니거나 열린 일꾼이 없으면 바로 0, 일꾼이 기다리면 2로 끝나며 stderr로 알린다', async () => {
  const HL = '12121212-1111-4222-8333-444444444444';
  const HW = '34343434-1111-4222-8333-444444444444';
  const hook = (sid) => {
    const err = [];
    const p = orch.main(['hook-stop'], { CLAUDE_CODE_SESSION_ID: sid }, home, { out: () => {}, err: (s) => err.push(s) });
    return { p, err };
  };
  assert.strictEqual(await hook(HL).p, 0, '장부가 없으면(대장이 아닌 세션) 바로 끝난다');
  orch.recordWorker(HL, home, { sid: HW, name: '훅 일꾼', title: '훅 일꾼', role: '', model: 'sonnet', cwd: project }, 'hookreq');
  liveSession(HL, '훅 대장');
  liveSession(HW, '훅 일꾼');
  const a = hook(HL);
  let done = false;
  a.p.then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(done, false, '알릴 것이 없으면 기다린다');
  assert.strictEqual(await hook(HL).p, 0, '이미 지켜보는 중이면 둘째는 바로 끝난다');
  setStatus(HW, 'waiting');
  for (const n of fs.readdirSync(sessDir)) {
    const f = path.join(sessDir, n);
    const x = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (x.sessionId === HW) fs.writeFileSync(f, JSON.stringify({ ...x, waitingFor: 'permission' }));
  }
  assert.strictEqual(await a.p, 2, '2로 끝나야 Claude Code가 대장을 깨운다');
  assert.match(a.err.join(''), /^Watchtower wake-up \(not an error in your work\):\nWaiting: 훅 일꾼 is waiting for the user \(permission\)[\s\S]*this hook starts it again when your turn ends/);
  assert.strictEqual(orch.watchPid(HL, home), 0, '끝나면 pid 파일을 지운다');
  // 일꾼이 모두 닫히면 지켜보던 훅도 조용히 끝난다
  setStatus(HW, 'idle');
  const b = hook(HL);
  await new Promise((r) => setTimeout(r, 150));
  orch.markClosed(HL, home, HW);
  assert.strictEqual(await b.p, 0);
  assert.strictEqual(await hook(HL).p, 0, '열린 일꾼이 없으면 바로 끝난다');
});

test('훅 없는 대장 폴더 알림: 스위치가 켜져 있으면 폴더마다 한 번만 묻고, 보드에는 넣을 때까지 경고와 단추를 둔다', async () => {
  const f = path.join(project, '.claude', 'settings.local.json');
  const asks = () => stub.calls.filter((c) => c[0] === 'info' && c[2].includes('훅 넣기')).length;
  const missing = async (id) => (await ext._test.boardPayload(id)).hooksMissing;
  const tick = () => new Promise((r) => setTimeout(r, 100));
  const n = asks();
  try {
    ext._test.setClaudeVersion('2.1.300');
    ext._test.askLeadHooks(); await tick();
    assert.strictEqual(asks(), n, '넣을 수 없는 옛 Claude Code에서는 묻지 않는다');
    assert.strictEqual(await missing('gtest'), '');
    ext._test.setClaudeVersion('2.1.347');
    ext._test.askLeadHooks(); await tick();
    assert.strictEqual(asks(), n + 1);
    ext._test.askLeadHooks(); await tick();
    assert.strictEqual(asks(), n + 1, '같은 폴더는 다시 묻지 않는다');
    ext._test.askLeadHooks('gtest'); await tick();
    assert.strictEqual(asks(), n + 2, '방금 스위치를 켠 그룹은 다시 묻는다');
    assert.ok(!fs.existsSync(f), '고르지 않았으면 설정 파일을 만들지 않는다');
    assert.strictEqual(await missing('gtest'), project, '보드 경고는 남는다');
    assert.strictEqual(await missing('gnolead'), '', '스위치가 꺼진 그룹에는 없다');
    // 예전 판이 깨우기 훅만 넣은 폴더도 빠진 것으로 본다
    await ext._test.setWakeHook(project, true);
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    fs.writeFileSync(f, JSON.stringify({ hooks: { Stop: d.hooks.Stop } }));
    assert.strictEqual(await missing('gtest'), project);
    // 보드의 단추
    await ext._test.addLeadHooks('gtest');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')), d);
    assert.strictEqual(await missing('gtest'), '', '셋을 다 넣으면 경고가 사라진다');
    // 사용자 설정에 넣어 둔 훅도 있는 것으로 본다
    const user = path.join(home, '.claude', 'settings.json');
    const old = fs.existsSync(user) ? fs.readFileSync(user) : null;
    fs.renameSync(f, user);
    try { assert.strictEqual(await missing('gtest'), ''); } finally { if (old) fs.writeFileSync(user, old); else fs.rmSync(user); }
  } finally {
    ext._test.setClaudeVersion(null);
    fs.rmSync(f, { force: true });
  }
});

test('깨우기 훅 넣기·빼기: 다른 설정은 두고 우리 Stop 훅만 넣고 뺀다. 훅이 있으면 "Watch: not running"을 말하지 않는다', async () => {
  const f = path.join(project, '.claude', 'settings.local.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const other = { permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo other' }] }] } };
  fs.writeFileSync(f, JSON.stringify(other));
  try {
    assert.strictEqual(orch.wakeHookFor(project, home), false);
    // asyncRewake를 모르는 옛 Claude Code(또는 판을 모를 때)에는 넣지 않는다
    for (const v of ['', '2.1.300', '2.0.999']) {
      ext._test.setClaudeVersion(v);
      assert.match((await ext._test.setWakeHook(project, true)).error, /Claude Code 2\.1\.327 이상/, v);
    }
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')), other, '거절하면 그대로');
    ext._test.setClaudeVersion('2.1.347');
    assert.strictEqual(await ext._test.setWakeHook(project, true), true, 'git 저장소가 아니면 무시 줄 없이 넣는다');
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.deepStrictEqual(d.permissions, other.permissions, '다른 설정은 그대로');
    assert.strictEqual(d.hooks.Stop.length, 2);
    assert.deepStrictEqual([d.hooks.SessionStart[0].matcher, d.hooks.PreToolUse[0].matcher], ['compact', 'Agent|Task']);
    assert.match(d.hooks.SessionStart[0].hooks[0].command, /wt-orch" hook-compact$/);
    assert.match(d.hooks.PreToolUse[0].hooks[0].command, /wt-orch" hook-agent$/);
    // 예전 판이 Stop 훅만 넣은 폴더: 나머지 둘만 더하고 Stop은 두 번 넣지 않는다
    fs.writeFileSync(f, JSON.stringify({ ...d, hooks: { Stop: d.hooks.Stop } }));
    assert.strictEqual(ext._test.hasLeadHooks(project), false);
    assert.strictEqual(await ext._test.setWakeHook(project, true), true);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')), d);
    assert.strictEqual(ext._test.hasLeadHooks(project), true);
    assert.deepStrictEqual(d.hooks.Stop[0], other.hooks.Stop[0], '남의 Stop 훅은 그대로');
    const h = d.hooks.Stop[1].hooks[0];
    assert.strictEqual(h.asyncRewake, true);
    assert.ok(h.timeout >= 3600);
    assert.match(h.command, /session-watchtower\/bin\/wt-orch" hook-stop$/);
    assert.ok(orch.WAKE_HOOK_RE.test(fs.readFileSync(f, 'utf8')), 'JSON으로 쓴 명령도 알아본다');
    assert.strictEqual(orch.wakeHookFor(path.join(project, 'sub', 'dir'), home), true, '하위 폴더에서도 위로 올라가 찾는다');
    assert.strictEqual(await ext._test.setWakeHook(project, true), false, '이미 있으면 바꾸지 않는다');
    // 훅이 있으면 대장 명령이 watch를 켜라고 하지 않는다
    const o = await run(['open', '--model', 'sonnet', '--title', '훅 있는 일꾼'], LEADER);
    assert.strictEqual(o.code, 0, o.err);
    assert.doesNotMatch(o.out, /Watch: not running/);
    assert.strictEqual((await run(['close', '훅 있는 일꾼', '--no-handoff'], LEADER)).code, 0);
    assert.strictEqual(await ext._test.setWakeHook(project, false), true);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')), other, '빼면 원래대로');
    fs.writeFileSync(f, '{ broken');
    assert.ok((await ext._test.setWakeHook(project, true)).error, '읽을 수 없는 파일은 건드리지 않는다');
    // git 저장소: 무시하지 않으면 .git/info/exclude에 한 줄 더하고, 이미 추적하는 파일이면 넣지 않는다
    const { execFileSync } = require('child_process');
    const repo = fs.mkdtempSync(path.join(home, 'wake-repo-'));
    const prev = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = path.join(home, 'no-global-gitconfig'); // 이 PC의 전역 무시 목록(~/.config/git/ignore)을 보지 않게
    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(home, 'no-xdg');
    const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
    execFileSync('git', ['init', '-q', repo]);
    const ex = path.join(repo, '.git', 'info', 'exclude');
    try {
      const r1 = await ext._test.setWakeHook(repo, true);
      assert.strictEqual(r1.excluded, ex);
      assert.ok(fs.readFileSync(ex, 'utf8').endsWith('\n**/.claude/settings.local.json\n'), '원래 내용 뒤에 줄을 더한다');
      assert.strictEqual(g('check-ignore', '.claude/settings.local.json').trim(), '.claude/settings.local.json');
      assert.strictEqual(await ext._test.setWakeHook(repo, false), true);
      assert.strictEqual(await ext._test.setWakeHook(repo, true), true, '이미 무시하면 줄을 또 더하지 않는다');
      assert.strictEqual(fs.readFileSync(ex, 'utf8').split('settings.local.json').length, 2);
      assert.strictEqual(await ext._test.setWakeHook(repo, false), true);
      fs.writeFileSync(ex, '');
      g('add', '-f', '.claude/settings.local.json');
      const before = fs.readFileSync(path.join(repo, '.claude', 'settings.local.json'), 'utf8');
      assert.match((await ext._test.setWakeHook(repo, true)).error, /git이 .*settings\.local\.json.*추적/);
      assert.strictEqual(fs.readFileSync(path.join(repo, '.claude', 'settings.local.json'), 'utf8'), before, '추적하는 파일은 건드리지 않는다');
    } finally {
      if (prev === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prev;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
    }
    assert.strictEqual(fs.readFileSync(f, 'utf8'), '{ broken');
    // Windows 훅 명령도 같은 식으로 알아본다
    assert.ok(orch.WAKE_HOOK_RE.test(JSON.stringify({ command: "& 'C:\\Users\\u\\.claude\\session-watchtower\\bin\\wt-orch.cmd' hook-stop; exit $LASTEXITCODE" })));
    assert.ok(!orch.WAKE_HOOK_RE.test('"/home/u/.claude/session-watchtower/bin/wt-orch" watch'));
  } finally {
    fs.rmSync(path.join(project, '.claude'), { recursive: true, force: true });
  }
});

test('open --worktree: git 저장소에서만, claude -w로 새 worktree에서 시작하고 장부에 적는다. 탭이 다른 폴더에서 뜨면 알린다', async () => {
  let r = await run(['open', '--model', 'sonnet', '--title', '트리 일꾼', '--worktree'], LEADER);
  assert.strictEqual(r.code, 1);
  assert.match(r.err + r.out, /is not the top of a git repository/);
  assert.ok(!orch.readLedger(LEADER, home).workers.some((w) => w.pending), '잡아 둔 자리를 비운다');
  // claude에 넘긴 인자를 적어 두는 가짜
  const argsFile = path.join(home, 'claude-args.txt');
  const wrap = path.join(home, 'fake-claude-args');
  fs.writeFileSync(wrap, `#!/bin/sh\necho "$@" > '${argsFile}'\nexec '${bin}' "$@"\n`);
  fs.chmodSync(wrap, 0o755);
  ext._test.setClaudeBin(wrap);
  fs.mkdirSync(path.join(project, '.git'));
  // worktree 일꾼은 Claude Code 목록에 없어, 막 떴을 때 세션 이름(SendMessage 주소)이 폴더 이름이고 잠시 뒤 제목으로 바뀐다
  const plainOpen = stub.state.onCommand;
  stub.state.onCommand = (id, sid) => {
    plainOpen(id, sid);
    if (id !== 'claude-vscode.editor.open' || !orch.UUID_RE.test(String(sid))) return;
    setLiveName(sid, 'demo-app-e7');
    setTimeout(() => setLiveName(sid, '트리 일꾼'), 1500);
  };
  try {
    try { r = await run(['open', '--model', 'sonnet', '--title', '트리 일꾼', '--worktree'], LEADER); } finally { stub.state.onCommand = plainOpen; }
    assert.strictEqual(r.code, 0, r.err);
    assert.match(r.out, /SendMessage to: 트리 일꾼 /, '주소는 바뀐 뒤의 이름(제목)이다');
    const args = fs.readFileSync(argsFile, 'utf8');
    const m = args.match(/ -w (orch-[0-9a-f]{8}) /);
    assert.ok(m, 'claude -w <이름>: ' + args);
    // Claude Code는 worktree를 기본으로 원격 기본 브랜치(origin/HEAD)에서 만든다. 일꾼은 대장 폴더의 지금 커밋(HEAD)에서 시작한다
    const st = args.match(/ --settings (\S+)/);
    assert.ok(st, 'claude --settings <파일>: ' + args);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(st[1], 'utf8')), { worktree: { baseRef: 'head' } });
    const wtPath = path.join(project, '.claude', 'worktrees', m[1]);
    assert.ok(r.out.includes(`Worktree: ${wtPath} (branch worktree-${m[1]})`), r.out);
    // 가짜 탭은 원래 폴더에서 뜬다: 일꾼에게 EnterWorktree를 시키라고 알린다
    assert.match(r.out, new RegExp(`Note: the tab started in .*not in its worktree\\. Tell the worker to use EnterWorktree with the name ${m[1]}`));
    const w = orch.readLedger(LEADER, home).workers.find((x) => x.title === '트리 일꾼' && !x.closedAt);
    assert.strictEqual(w.worktree, m[1]);
    assert.strictEqual(w.name, '트리 일꾼', '장부에도 바뀐 뒤의 이름을 적는다');
    // worktree 없이 같은 폴더에 열면 함께 쓰는 일꾼을 알린다(worktree 일꾼은 빼고)
    // 일꾼이 뜰 때 앞 탭이 일꾼 탭이 아니면(사용자가 다른 탭으로 옮김) 돌아가지 않는다
    stub.setTabs([[{ label: '시험대장', viewType: 'mainThreadWebview-claudeVSCodePanel' }, { label: 'README', active: true }]]);
    const n = backs();
    const o = await run(['open', '--model', 'sonnet', '--title', '같은폴더 일꾼'], LEADER);
    stub.setTabs([]);
    assert.strictEqual(o.code, 0, o.err);
    assert.doesNotMatch(fs.readFileSync(argsFile, 'utf8'), /--settings/, 'worktree 없는 일꾼에는 설정을 넘기지 않는다');
    assert.strictEqual(backs(), n, '사용자가 이미 다른 탭에 있으면 그대로 둔다');
    assert.doesNotMatch(o.out, /also works? in this folder/, 'worktree 일꾼은 함께 쓰는 일꾼이 아니다');
    // 파일을 보고 있었으면 그 파일로 돌아간다. 탭 이름이 일꾼 제목이 아니어도(worktree 일꾼은 Claude Code 목록에 없어 다른 이름이 붙는다)
    stub.setTabs([[{ label: 'README', active: true }]]);
    const onCommand = stub.state.onCommand;
    stub.state.onCommand = (id, sid) => { onCommand(id, sid); if (id === 'claude-vscode.editor.open') stub.setTabs([[{ label: 'README' }, { label: 'Claude Code', viewType: 'mainThreadWebview-claudeVSCodePanel', active: true }]]); };
    let o2;
    try { o2 = await run(['open', '--model', 'sonnet', '--title', '둘째 일꾼'], LEADER); } finally { stub.state.onCommand = onCommand; stub.setTabs([]); }
    assert.strictEqual(o2.code, 0, o2.err);
    assert.strictEqual(backs(), n + 1, '보던 파일 탭으로 돌아간다');
    assert.match(o2.out, /Note: 같은폴더 일꾼 also works in this folder without a worktree/);
    for (const t of ['트리 일꾼', '같은폴더 일꾼', '둘째 일꾼']) assert.strictEqual((await run(['close', t, '--no-handoff'], LEADER)).code, 0);
    assert.match(orch.HELP, /--worktree/);
  } finally {
    fs.rmSync(path.join(project, '.git'), { recursive: true, force: true });
    ext._test.setClaudeBin(bin);
  }
});

test('토큰 합계: 그룹 머리 합계에 닫혀서 그룹에서 빠진 일꾼(장부에 남음)도 넣고, 몇 개인지 알린다', async () => {
  // 닫힌 일꾼 하나에만 아주 큰 출력을 적어, 그 몫이 그룹 합계에 들어오는지 본다(다른 시험이 남긴 기록의 작은 몫은 섞여도 된다)
  const said = (sid, id) => JSON.stringify({ type: 'assistant', sessionId: sid, cwd: project, timestamp: new Date().toISOString(), message: { id, role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 9000000 } } }) + '\n';
  fs.appendFileSync(path.join(projDir, worker1 + '.jsonl'), said(worker1, 'msg_w1_big'));
  const g = groups().find((x) => x.id === 'gtest');
  assert.ok(!g.members[worker1], '닫힌 일꾼은 그룹에 없다');
  const closedN = orch.readLedger(LEADER, home).workers.filter((w) => !w.pending && w.closedAt && !g.members[w.sid]).length;
  assert.ok(closedN >= 1 && orch.readLedger(LEADER, home).workers.find((w) => w.sid === worker1).closedAt > 0, '앞 시험에서 닫힌 일꾼');
  const web = stub.openWebview('claudeSessionChanges.sessions');
  web.send({ type: 'ready' });
  const team = () => ((web.lastPayload() && web.lastPayload().teams) || []).find((t) => t.id === 'gtest');
  const end = Date.now() + 15000;
  while (!(team() && /출력 9(\.\d)?M/.test(team().tokTip || '')) && Date.now() < end) {
    await stub.commands.get('claudeSessionChanges.refresh')();
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.match(team().tokTip, /출력 9(\.\d)?M/, '닫힌 일꾼의 출력 900만이 합계에 들어온다');
  assert.match(team().tokTip, new RegExp('\\(닫힌 일꾼 ' + closedN + '개 포함\\)'));
  assert.match(team().desc, /토큰 9(\.\d)?M/);
});

test('help는 세션 밖에서도 보이고, 세션 ID가 없으면 다른 명령은 막는다', async () => {
  let r = await run(['help'], '');
  assert.strictEqual(r.code, 0);
  assert.match(r.out, /notify_when_idle/);
  // 모델 고르기: 시험 돌리기·읽고 정리·기록은 sonnet, 실패 원인·검토·실장비는 opus
  const [sonnet, opus] = /Pick the model by the work\.([\s\S]*?)\n {4}opus:([\s\S]*?)\n {2}- /.exec(r.out).slice(1);
  for (const x of [/running tests that already exist/, /summing it up/, /recording finished work/, /reports it and stops/]) assert.match(sonnet, x);
  for (const x of [/why something fails/, /every review/, /real equipment or a live server/]) assert.match(opus, x);
  r = await run(['list'], '');
  assert.strictEqual(r.code, 1);
});

test('일꾼 상한: 기본 3, 설정으로 4까지(5를 적어도 4), list는 그 대장의 상한을 보인다(0.62.7)', async () => {
  const L4 = 'dddddddd-1111-4222-8333-444444444444';
  assert.strictEqual(orch.DEFAULT_WORKERS, 3);
  assert.strictEqual(orch.MAX_WORKERS, 4);
  for (let i = 1; i <= 4; i++) assert.strictEqual(orch.reserveWorker(L4, home, 'max4-' + i, '일꾼' + i, 4, ''), '', i + '번째는 열린다');
  assert.match(orch.reserveWorker(L4, home, 'max4-5', '일꾼5', 5, ''), /already has 4 open workers/, '5를 적어도 4에서 막는다');
  assert.match(orch.checkOpen({ leader: L4, model: 'opus', title: '일꾼5' }, home, undefined), /already has 3 open workers/, '설정이 없으면 3');
  assert.strictEqual(orch.readLedger(L4, home).max, 4, '장부에 그 대장의 상한을 적는다');
  const r = await run(['list'], L4);
  assert.match(r.out, /Workers \(4\/4 open\)/);
});

test('wt-orch open: CLI 미리 검사도 장부에 적힌 그 대장의 상한(4)을 쓴다(0.62.8에서 3으로 막던 것)', async () => {
  // 살아 있는 세션이라야 확장이 요청에 답한다. 앞 시험의 일꾼이 섞이지 않게 새 세션을 쓴다
  const L5 = 'eeeeeeee-1111-4222-8333-555555555555';
  fx.claudeSession(home, project, L5, [{ type: 'user', sessionId: L5, cwd: project, message: { role: 'user', content: 'lead' } }]);
  liveSession(L5, '상한대장');
  for (let i = 1; i <= 3; i++) assert.strictEqual(orch.reserveWorker(L5, home, 'max5-' + i, '일꾼' + i, 4, ''), '');
  assert.strictEqual(orch.readLedger(L5, home).max, 4);
  stub.state.config['orchestration.maxWorkers'] = 4;
  try {
    const r = await run(['open', '--model', 'opus', '--title', '넷째'], L5);
    assert.doesNotMatch(r.err, /already has 3 open workers/, '설정 4에서 셋째 뒤 넷째를 CLI가 막으면 안 된다: ' + r.err);
    assert.match(r.err, /대장만|lead of a group/, 'CLI 검사를 지나 확장이 답했다(그룹 대장이 아니어서 다른 이유로 거절)');
  } finally { delete stub.state.config['orchestration.maxWorkers']; }
  assert.strictEqual(orch.reserveWorker(L5, home, 'max5-4', '일꾼4', 4, ''), '', '넷째 자리는 난다');
  assert.match(orch.checkOpen({ leader: L5, model: 'opus', title: '다섯째' }, home, orch.readLedger(L5, home).max), /already has 4 open workers/, '장부 상한 4는 넷째까지');
});

test.after(() => { ext.deactivate(); });

// ---------- 0.64.0: 대장 잊음 방지, 지시문 같이 넘기기, 자동 닫기 ----------
const hookRun = async (cmd, input, sid) => {
  const out = [];
  const code = await orch.main([cmd], { CLAUDE_CODE_SESSION_ID: sid }, home, { out: (s) => out.push(s), err: () => {}, stdin: typeof input === 'string' ? input : JSON.stringify(input) });
  const t = out.join('');
  return { code, h: t ? JSON.parse(t).hookSpecificOutput : null };
};

test('hook-agent: 오케스트레이션을 켠 그룹의 대장만 일반 하위 에이전트를 막고, 찾기용과 다른 세션은 그대로 둔다', async () => {
  ext._test.syncLeaders();
  const ask = (type, sid, extra) => hookRun('hook-agent', { session_id: sid, tool_name: 'Agent', tool_input: { prompt: 'x', ...(type ? { subagent_type: type } : {}) }, ...extra }, sid);
  for (const type of ['', 'general-purpose', 'fork', 'Plan']) {
    const r = await ask(type, LEADER);
    assert.strictEqual(r.code, 0);
    assert.strictEqual(r.h && r.h.permissionDecision, 'deny', type || '(종류 없음)');
    assert.match(r.h.permissionDecisionReason, /session-watchtower\/bin\/wt-orch open --model/, '전체 경로를 알려 준다');
  }
  assert.strictEqual((await ask('Explore', LEADER)).h, null);
  assert.strictEqual((await ask('', LEADER, { agent_id: 'a1' })).h, null, '하위 에이전트 안에서 부른 것은 보지 않는다');
  for (const sid of [MEMBER, LONER, NOLEAD]) assert.strictEqual((await ask('', sid)).h, null, '대장이 아니면 막지 않는다');
  for (const bad of ['', '{ broken', 'null']) assert.deepStrictEqual(await hookRun('hook-agent', bad, LEADER), { code: 0, h: null }, '훅이 잘못돼도 대장을 막지 않는다');
  // 스위치를 끄면 풀린다
  const gf = path.join(stub.context.globalStorageUri.fsPath, 'session-groups.json');
  const keep = fs.readFileSync(gf, 'utf8');
  const g = JSON.parse(keep);
  delete g.groups.find((x) => x.id === 'gtest').orch;
  fs.writeFileSync(gf, JSON.stringify(g)); fs.utimesSync(gf, 1, 1);
  ext._test.syncLeaders();
  assert.strictEqual((await ask('', LEADER)).h, null);
  fs.writeFileSync(gf, keep); fs.utimesSync(gf, 2, 2);
  ext._test.syncLeaders();
  assert.strictEqual((await ask('', LEADER)).h.permissionDecision, 'deny');
});

test('hook-agent: 일꾼 자리가 다 찼을 때만 하위 에이전트를 두고, 일을 다 끝낸 일꾼이 있으면 먼저 닫으라고 한다', async () => {
  const keep = orch.readLedger(LEADER, home);
  const ask = async () => (await hookRun('hook-agent', { session_id: LEADER, tool_name: 'Agent', tool_input: { prompt: 'x' } }, LEADER)).h;
  const seat = (i, o) => ({ sid: `dddddddd-1111-4222-8333-00000000000${i}`, name: '자리' + i, title: '자리' + i, openedAt: Date.now(), closedAt: 0, ...o });
  const task = (i, status) => ({ n: 900 + i, title: '일' + i, worker: seat(i).sid, status, checked: Date.now() });
  const set = (workers, tasks) => orch.updateLedger(LEADER, home, (d) => { d.workers = workers; d.tasks = tasks; });
  const doing = [1, 2, 3, 4].map((i) => task(i, 'doing'));
  try {
    stub.state.config['orchestration.maxWorkers'] = 4;
    ext._test.syncLeaders();
    set([1, 2, 3].map((i) => seat(i)), doing.slice(0, 3));
    assert.strictEqual((await ask()).permissionDecision, 'deny', '4자리 중 3자리만 찼다');
    set([1, 2, 3, 4].map((i) => seat(i)), doing);
    assert.strictEqual(await ask(), null, '다 찼고 모두 일하는 중');
    set([1, 2, 3].map((i) => seat(i)).concat(seat(4, { sid: 'pending:x', pending: true })), doing.slice(0, 3));
    assert.strictEqual(await ask(), null, '여는 중인 자리도 센다');
    set([1, 2, 3].map((i) => seat(i)).concat(seat(4, { sid: 'pending:x', pending: true, openedAt: Date.now() - 11 * 60 * 1000 })), doing.slice(0, 3));
    assert.strictEqual((await ask()).permissionDecision, 'deny', '10분 넘게 남은 자리는 버린 것이다');
    set([1, 2, 3, 4].map((i) => seat(i)), [...doing.slice(0, 3), task(4, 'done')]);
    const h = await ask();
    assert.strictEqual(h.permissionDecision, 'deny');
    assert.match(h.permissionDecisionReason, /자리4/, '끝난 일꾼 이름을 알려 준다');
    // 끝난 일꾼이라도 사용자와 이야기하는 중이면 닫을 수 없으니 찬 자리다
    liveSession(seat(4).sid, '자리4', { status: 'busy' });
    assert.strictEqual(await ask(), null);
    // 설정에서 상한을 줄이면 바로 따른다
    set([1, 2].map((i) => seat(i)), doing.slice(0, 2));
    stub.state.config['orchestration.maxWorkers'] = 2;
    ext._test.syncLeaders();
    assert.strictEqual(await ask(), null);
  } finally {
    delete stub.state.config['orchestration.maxWorkers'];
    orch.updateLedger(LEADER, home, (d) => { d.workers = keep.workers; d.tasks = keep.tasks; });
    ext._test.syncLeaders();
  }
});

test('hook-compact: 압축된 대장에게 규칙·명령 경로·열린 일꾼을 다시 주고, 안내문을 다시 읽게 한다', async () => {
  await run(['help'], LEADER);
  assert.doesNotMatch((await run(['list'], LEADER)).out, /leader guide has changed/);
  const r = await hookRun('hook-compact', { session_id: LEADER, source: 'compact' }, LEADER);
  assert.strictEqual(r.h.hookEventName, 'SessionStart');
  assert.match(r.h.additionalContext, /lead of the group "시험 그룹"/);
  assert.match(r.h.additionalContext, /Do not use the Agent tool/);
  assert.ok(r.h.additionalContext.includes(path.join(home, '.claude', 'session-watchtower', 'bin', 'wt-orch') + ' open'));
  assert.ok(r.h.additionalContext.length < 10000, 'Claude Code가 자르는 길이보다 짧다');
  assert.match((await run(['list'], LEADER)).out, /leader guide has changed|have not read it yet/);
  assert.strictEqual((await hookRun('hook-compact', { session_id: LONER, source: 'compact' }, LONER)).h, null);
});

test('안내문과 역할 안내가 하위 에이전트 대신 일꾼을 쓰라고 말한다', () => {
  assert.match(orch.HELP, /not to subagents/);
  assert.match(ext._test.roleBrief('gtest', LEADER), /하위 에이전트\(Agent 도구\)가 아니라 일꾼 세션/);
});

const FIN = {};
const freeWorkers = () => orch.updateLedger(LEADER, home, (d) => { for (const w of d.workers) if (!w.closedAt) w.closedAt = 1; });
test('open --message-file: 지시문이 새 세션의 첫 질문에 실리고, 대장이 쓴 글이라는 말과 끝 보고 방법이 붙는다', async () => {
  freeWorkers();
  const f = path.join(home, 'brief.md');
  fs.writeFileSync(f, '목표: 표 정리\n"따옴표"와 $HOME `그대로`\n');
  let r = await run(['open', '--model', 'sonnet', '--title', '지시 일꾼', '--task', '표 정리', '--message-file', f], LEADER);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /starts when you send one line with SendMessage to: 지시 일꾼/);
  const sent = fs.readFileSync(path.join(home, 'last-prompt.txt'), 'utf8');
  assert.ok(sent.startsWith('This conversation was started by Session Watchtower to set its model.'), '시작 크기·안 쓴 일꾼 계산에서 빠지는 머리말');
  assert.ok(sent.includes('목표: 표 정리\n"따옴표"와 $HOME `그대로`'), '글이 그대로 간다');
  assert.match(sent, /not by the user/);
  assert.match(sent, /wt-orch report done\|failed\|blocked/);
  FIN.sid = orch.readLedger(LEADER, home).workers.find((w) => w.title === '지시 일꾼' && !w.closedAt).sid;
  for (const [args, re] of [[['--message-file', path.join(home, 'none.md')], /could not read the instructions/], [['--message-file', path.join(home, 'empty.md')], /are empty/], [['--message-file', path.join(home, 'long.md')], /too long/]]) {
    fs.writeFileSync(path.join(home, 'empty.md'), ' \n'); fs.writeFileSync(path.join(home, 'long.md'), 'x'.repeat(20001));
    r = await run(['open', '--model', 'sonnet', '--title', '안 열림', ...args], LEADER);
    assert.strictEqual(r.code, 1); assert.match(r.err, re);
  }
  assert.ok(!orch.readLedger(LEADER, home).workers.some((w) => w.title === '안 열림'));
});

test('자동 닫기: 모두 끝(done)·인계 있음·10분 넘게 쉼일 때만 닫고, 보고 있는 탭·이름이 같은 세션은 두고, 스위치가 꺼지면 닫지 않는다', async () => {
  const P = 'mainThreadWebview-claudeVSCodePanel';
  const hf = path.join(home, '끝-인계.md'); fs.writeFileSync(hf, '# 끝\n');
  const closed = () => !!orch.readLedger(LEADER, home).workers.find((w) => w.sid === FIN.sid).closedAt;
  const age = (min, status) => {
    orch.updateLedger(LEADER, home, (d) => { for (const t of d.tasks) if (t.worker === FIN.sid) t.checked = Date.now() - min * 60000; });
    for (const n of fs.readdirSync(sessDir)) { const x = JSON.parse(fs.readFileSync(path.join(sessDir, n), 'utf8')); if (x.sessionId === FIN.sid) fs.writeFileSync(path.join(sessDir, n), JSON.stringify({ ...x, status: status || 'idle', statusUpdatedAt: Date.now() - min * 60000 })); }
  };
  const put = (activeWorker) => stub.setTabs([[{ label: '시험대장', viewType: P, active: !activeWorker }, { label: '지시 일꾼', viewType: P, active: !!activeWorker }]]);
  const labels = closingTabs();
  const tick = async () => { await ext._test.closeFinishedWorkers(); return closed(); };
  try {
    put(); age(30);
    assert.strictEqual(await tick(), false, '보고 전(하는 중)');
    await run(['report', 'blocked', '사용자 결정 필요', '--handoff', hf], FIN.sid); age(30);
    assert.strictEqual(await tick(), false, '막힘은 대장 답을 기다린다');
    orch.updateLedger(LEADER, home, (d) => { for (const t of d.tasks) if (t.worker === FIN.sid) { t.status = 'done'; delete t.handoff; } });
    assert.strictEqual(await tick(), false, '인계 파일 없음');
    await run(['report', 'done', '끝', '--task', String(orch.readLedger(LEADER, home).tasks.find((t) => t.worker === FIN.sid).n), '--handoff', hf], FIN.sid);
    age(5); assert.strictEqual(await tick(), false, '끝난 지 10분이 안 됨');
    age(30, 'busy'); assert.strictEqual(await tick(), false, '일하는 중');
    age(30, 'waiting'); assert.strictEqual(await tick(), false, '사용자를 기다림');
    age(30); put(true); assert.strictEqual(await tick(), false, '사용자가 보고 있는 탭');
    put(); liveSession(LONER, '지시 일꾼');
    assert.strictEqual(await tick(), false, '이름이 같은 다른 세션이 떠 있음');
    setLiveName(LONER, '혼자');
    stub.setTabs([]); assert.strictEqual(await tick(), false, '탭이 없는 창(다른 창의 일꾼)');
    put();
    await run(['assign', '지시 일꾼', '다음 일'], LEADER);
    assert.strictEqual(await tick(), false, '다음 일을 맡김');
    orch.updateLedger(LEADER, home, (d) => { d.tasks = d.tasks.filter((t) => t.title !== '다음 일'); });
    assert.deepStrictEqual(labels, []);
    assert.strictEqual(await tick(), true);
    assert.deepStrictEqual(labels, ['지시 일꾼']);
    assert.ok(!groups().find((g) => g.id === 'gtest').members[FIN.sid], '그룹에서도 빠진다');
  } finally { stub.setTabs([]); }
});

test('close: 일하던 일꾼이 차례를 마치면 기다렸다가 닫는다', async () => {
  freeWorkers();
  assert.strictEqual((await run(['open', '--model', 'sonnet', '--title', '마무리 일꾼'], LEADER)).code, 0);
  const sid = orch.readLedger(LEADER, home).workers.find((w) => w.title === '마무리 일꾼').sid;
  setStatus(sid, 'busy');
  setTimeout(() => setStatus(sid, 'idle'), 200);
  const r = await run(['close', '마무리 일꾼', '--no-handoff'], LEADER);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /Closed "마무리 일꾼"/);
});
