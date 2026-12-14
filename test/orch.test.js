'use strict';
// 대장 오케스트레이션 시험: wt-orch 명령(orch.js)의 장부와, 확장이 열기·닫기 요청을 받아 일꾼을 여는 흐름.
// 실제 Claude는 부르지 않는다(가짜 claude). 살아 있는 세션은 ~/.claude/sessions/<pid>.json에 이 시험 프로세스 pid로 지어 넣는다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const fx = require('./helpers/fixture');

const { home, project, markers } = fx.makeHome();
const stub = require('./helpers/vscode-stub').install({
  extDir: path.join(__dirname, '..'), language: 'ko', workspace: project,
  config: { attentionMarkerDir: markers, pollSeconds: 2, notifyStuckMinutes: 0, notifyWaiting: false, 'orchestration.enabled': true },
});
const ext = require('../extension.js');
const orch = require('../orch.js');

const LEADER = 'aaaaaaaa-1111-4222-8333-444444444444';
const OTHER_LEADER = 'bbbbbbbb-1111-4222-8333-444444444444';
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
function setStatus(sid, status) {
  for (const n of fs.readdirSync(sessDir)) {
    const f = path.join(sessDir, n);
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (d.sessionId === sid) fs.writeFileSync(f, JSON.stringify({ ...d, status }));
  }
}
fx.claudeSession(home, project, LEADER, [{ type: 'user', sessionId: LEADER, cwd: project, message: { role: 'user', content: 'lead' } }, { type: 'custom-title', sessionId: LEADER, customTitle: '시험대장' }]);
liveSession(LEADER, '시험대장');

// 가짜 claude: --session-id의 기록 파일을 SDK 표시로 쓴다(Claude Code의 -p와 같은 모양)
const bin = path.join(home, 'fake-claude');
fs.writeFileSync(bin, `#!/bin/sh
cat > /dev/null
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

let worker1 = '';
test('대장이 open하면 그 모델로 세션을 만들어 탭으로 열고, 대장 그룹에 넣고, 장부에 적고, SendMessage 주소를 알려 준다', async () => {
  const r = await run(['open', '--model', 'sonnet', '--title', '조사 일꾼'], LEADER);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /Opened worker "조사 일꾼" \(model sonnet\)/);
  assert.match(r.out, /SendMessage to: 조사 일꾼/);
  const d = orch.readLedger(LEADER, home);
  assert.strictEqual(d.workers.length, 1);
  worker1 = d.workers[0].sid;
  assert.strictEqual(d.leaderName, '시험대장');
  assert.strictEqual(d.workers[0].model, 'sonnet');
  const g = groups().find((x) => x.members[LEADER]);
  assert.ok(g, '대장 그룹이 없으면 만든다');
  assert.strictEqual(g.lead, LEADER);
  assert.strictEqual(g.members[worker1].role, '일꾼');
  const text = fs.readFileSync(path.join(projDir, worker1 + '.jsonl'), 'utf8');
  assert.ok(text.includes('"entrypoint":"cli"') && !text.includes('sdk-cli'), '패널에서 열 수 있게 표시를 바꾼다');
  assert.ok(stub.calls.some((c) => c[0] === 'claude-vscode.editor.open' && c[1] === worker1), '탭으로 연다');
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
  const t = orch.readLedger(LEADER, home).tasks[0];
  assert.strictEqual(t.status, 'done');
  assert.strictEqual(t.result, '설정 12개 정리함');
  r = await run(['list'], LEADER);
  assert.match(r.out, /Workers \(1\/3 open\):\n {2}조사 일꾼 · sonnet · idle/);
  assert.match(r.out, /1\. \[done\] README에서 설정 목록 뽑기 — 조사 일꾼 — 설정 12개 정리함/);
  r = await run(['report', 'done', 'x'], LEADER);
  assert.strictEqual(r.code, 1, '일꾼이 아닌 세션은 보고할 장부가 없다');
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
  for (const t of ['검토 일꾼', '구현 일꾼']) assert.strictEqual((await run(['open', '--model', 'opus', '--title', t], LEADER)).code, 0);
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
  assert.match(r.err, /is busy/);
  setStatus(worker1, 'idle');
  stub.setTabs([[{ label: '조사 일꾼', viewType: 'mainThreadWebview-claudeVSCodePanel' }]]);
  const closed = [];
  stub.vscode.window.tabGroups.close = async (t) => { closed.push(t.label); return true; };
  r = await run(['close', '조사 일꾼'], LEADER);
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(closed, ['조사 일꾼']);
  const w = orch.readLedger(LEADER, home).workers.find((x) => x.sid === worker1);
  assert.ok(w.closedAt > 0);
  r = await run(['list'], LEADER);
  assert.match(r.out, /Workers \(2\/3 open\)/);
  assert.match(r.out, /조사 일꾼 · sonnet · closed/);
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

test('꺼진 창은 일꾼 열기 요청을 바로 거절하고(4분 기다리지 않음), 세션 창 맨 위 단추로 이 창만 켜고 끈다', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.strictEqual(pkg.contributes.configuration.properties['claudeSessionChanges.orchestration.enabled'].default, false, '마켓 기본값은 꺼짐');
  assert.ok(!pkg.contributes.menus['view/title'].some((m) => /orchO(n|ff)$/.test(m.command)), '제목줄 아이콘은 두지 않는다(켜짐·꺼짐이 티가 안 났다)');
  const web = stub.openWebview('claudeSessionChanges.sessions');
  web.send({ type: 'ready' });
  await new Promise((r) => setTimeout(r, 300));
  assert.match(web.view.webview.html, /id="btnOrch"/, '세션 창 맨 위에 오케스트레이션 스위치가 있다');
  const strs = () => web.lastPayload().strings;
  assert.strictEqual(strs().orch, '오케스트레이션');
  assert.strictEqual(web.lastPayload().orchOn, true, '설정이 켜져 있으면 스위치는 켜짐');

  // 설정이 꺼져 있으면(단추를 누른 적 없음) 이 창 폴더 대장의 열기 요청에 꺼져 있다고 답한다
  stub.state.config['orchestration.enabled'] = false;
  const r1 = await run(['open', '--model', 'sonnet', '--title', '꺼진창'], LEADER);
  assert.strictEqual(r1.code, 1);
  assert.match(r1.err, /꺼져 있습니다/);
  assert.ok(!orch.readLedger(LEADER, home).workers.some((w) => w.title === '꺼진창'), '장부에 적지 않는다');

  // 스위치를 누르면 이 창만 켠다: 설정은 그대로(settings.json을 쓰지 않음), 스위치가 켜짐으로 다시 그려진다
  stub.calls.length = 0;
  const before = web.posted.length;
  web.send({ type: 'orch' });
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(web.posted.length > before && web.lastPayload().orchOn === true, '눌러서 켜면 스위치가 켜짐으로 바뀐다');
  assert.strictEqual(stub.state.config['orchestration.enabled'], false, '설정은 바꾸지 않는다');
  assert.strictEqual(stub.context.workspaceState.get('claudeSessionChanges.orchOn'), true);
  assert.ok(stub.calls.some((c) => c[0] === 'setContext' && c[1] === 'claudeSessionChanges.orchOn' && c[2] === true));
  assert.ok(fs.existsSync(path.join(home, '.claude', 'session-watchtower', 'bin', 'wt-orch')), '켜면 명령 파일을 둔다');

  // 설정이 켜져 있어도 이 창에서 끄면 끈 것이 앞선다
  stub.state.config['orchestration.enabled'] = true;
  await stub.commands.get('claudeSessionChanges.orchOff')();
  const r2 = await run(['open', '--model', 'sonnet', '--title', '끈창'], LEADER);
  assert.strictEqual(r2.code, 1);
  assert.match(r2.err, /꺼져 있습니다/);
  assert.ok(stub.calls.some((c) => c[0] === 'setContext' && c[1] === 'claudeSessionChanges.orchOn' && c[2] === false));

  await stub.context.workspaceState.update('claudeSessionChanges.orchOn', undefined);
  stub.state.config['orchestration.enabled'] = true;
});

test('help는 세션 밖에서도 보이고, 세션 ID가 없으면 다른 명령은 막는다', async () => {
  let r = await run(['help'], '');
  assert.strictEqual(r.code, 0);
  assert.match(r.out, /notify_when_idle/);
  r = await run(['list'], '');
  assert.strictEqual(r.code, 1);
});

test.after(() => { ext.deactivate(); });
