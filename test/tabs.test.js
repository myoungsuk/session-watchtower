'use strict';
// 지금 탭에 띄워 둔 Claude 대화만 세션 창에서 다른 색으로 보여 주는지 시험한다(뒤에 깔린 탭은 칠하지 않는다).
// Claude Code 탭에는 세션 ID가 없고 이름만 있다(25자를 넘으면 앞 24자 + "…").
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const fx = require('./helpers/fixture');

const { home, project, markers } = fx.makeHome();
const { rec } = fx;
const stub = require('./helpers/vscode-stub').install({
  extDir: path.join(__dirname, '..'), language: 'en', workspace: project,
  config: { hideScratchpadFiles: false, attentionMarkerDir: markers, pollSeconds: 2, notifyStuckMinutes: 0 },
});
const ext = require('../extension.js');

const now = Date.now();
const MIN = 60000;
const other = path.join(home, 'work', 'other-app');
fs.mkdirSync(other, { recursive: true });
const LONG = 'Migrate every date helper to the new library';
const ids = {};
let n = 0;
function session(cwd, title, ago, reg) {
  const sid = `7ab0000${n}-1111-4111-8111-11111111111${n}`;
  n++;
  fx.claudeSession(home, cwd, sid, [rec.user(cwd, now - ago, 'Please ' + title), rec.aiTitle(sid, title)]);
  if (reg) fx.registerSession(home, reg, sid, { status: 'idle', cwd, name: 'n' + n, nameSource: 'derived', statusUpdatedAt: now - ago });
  return sid;
}
ids.watch = session(project, 'Watcher', 3 * MIN, process.pid);         // 실행 중
ids.long = session(project, LONG, 20 * MIN);                           // 꺼짐, 긴 이름(탭에는 줄인 이름)
ids.quiet = session(project, 'Quiet one', 30 * MIN, process.ppid);     // 실행 중
ids.sameOld = session(project, 'Same name', 90 * MIN);                 // 같은 이름 둘(둘 다 꺼짐): 최근 것만
ids.sameNew = session(project, 'Same name', 40 * MIN);
ids.elsewhere = session(other, 'Watcher', 5 * MIN, 1);                 // 다른 폴더의 같은 이름: 이 창 탭이 아니다
ids.textTab = session(project, 'README', 50 * MIN);                    // 같은 이름의 글 편집기 탭은 Claude 대화가 아니다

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
let web;
const rows = () => {
  const p = web.lastPayload();
  return [...p.mine, ...p.archived, ...p.groups.flatMap((g) => g.rows)];
};
const tabbed = () => rows().filter((r) => r.tab).map((r) => r.sid).sort();
const CLAUDE = 'mainThreadWebview-claudeVSCodePanel';

test.before(async () => {
  ext.activate(stub.context);
  web = stub.openWebview('claudeSessionChanges.sessions');
  web.send({ type: 'ready' });
  await waitFor(() => web.lastPayload() && web.lastPayload().mine && rows().length === 7, '세션 7개');
});
test.after(async () => { await ext.deactivate(); });

test('앞에 띄워 둔 대화 탭만 다르게 보이고, 뒤에 깔린 탭은 칠하지 않는다', async () => {
  assert.deepStrictEqual(tabbed(), [], '탭이 없으면 표시도 없다');
  const shortLong = LONG.substring(0, 24) + '…';
  const claude = (label, active) => ({ label, viewType: CLAUDE, active });

  // 사용자 화면과 같은 모양: Claude 탭 셋이 한 묶음에 있고 가운데 것만 앞에 보인다. 옆 묶음은 글 편집기
  let posts = web.posted.length;
  stub.setTabs([
    [claude('Watcher', false), claude('Quiet one', true), claude('Same name', false)],
    [{ label: 'README', active: true }],
  ]);
  await waitFor(() => web.posted.length > posts, '탭이 바뀌면 다시 그린다', 3000);
  assert.deepStrictEqual(tabbed(), [ids.quiet], '앞에 보이는 탭 하나만');
  const quiet = rows().find((r) => r.sid === ids.quiet);
  assert.match(quiet.tip, /^Shown in a tab right now\n/);
  assert.strictEqual(web.lastPayload().strings.lgTab, 'Shown in a tab right now', '색 설명에도 나온다');

  // 다른 탭을 누르면 표시가 옮겨 간다
  posts = web.posted.length;
  stub.setTabs([
    [claude('Watcher', true), claude('Quiet one', false), claude('Same name', false)],
    [{ label: 'README', active: true }],
  ]);
  await waitFor(() => web.posted.length > posts && tabbed().join() === ids.watch, '표시가 옮겨 감', 3000);

  // 탭 묶음 둘에 대화가 하나씩 보이면 둘 다. 줄인 이름도 맞춘다. 다른 폴더의 같은 이름은 아니다
  stub.setTabs([
    [claude('Watcher', true), claude('Same name', false)],
    [claude(shortLong, true), { label: 'notes.md', active: false }],
  ]);
  await waitFor(() => tabbed().length === 2, '묶음마다 앞에 보이는 대화', 3000);
  assert.deepStrictEqual(tabbed(), [ids.watch, ids.long].sort());

  // 같은 이름이 여럿(둘 다 꺼짐)이면 최근 것만. 이름 없는 새 대화·다른 확장 화면·글 편집기는 대화가 아니다
  stub.setTabs([
    [claude('Same name', true)],
    [claude('Claude Code', true)],
    [{ label: 'Quiet one', viewType: 'mainThreadWebview-markdown.preview', active: true }],
    [{ label: 'README', active: true }],
  ]);
  await waitFor(() => tabbed().join() === ids.sameNew, '같은 이름은 최근 것만', 3000);

  // 앞에 보이는 Claude 탭이 그대로면(뒤의 탭만 바뀌면) 다시 그리지 않는다
  const still = web.posted.length;
  stub.setTabs([
    [claude('Same name', true), claude('Watcher', false)],
    [claude('Claude Code', true)],
    [{ label: 'notes.md', active: true }],
  ]);
  await sleep(400);
  assert.strictEqual(web.posted.length, still, '뒤에 깔린 탭 변화로는 다시 그리지 않는다');

  stub.setTabs([[{ label: 'README', active: true }]]);
  await waitFor(() => tabbed().length === 0, '대화 탭을 모두 닫으면 표시가 사라진다', 3000);
});

test('세션 창 화면 코드에 탭 표시 모양이 들어 있다', () => {
  const html = web.view.webview.html;
  assert.match(html, /\.row\.tab, \.tabkey \{ background: var\(--vscode-list-inactiveSelectionBackground\)/);
  assert.match(html, /\(r\.tab \? ' tab' : ''\)/);
});

test('이름 바꾸기: 이 창에 열린 대화 탭이면 Claude Code 자기 이름 바꾸기에 맡긴다', async () => {
  const claude = (label, active) => ({ label, viewType: CLAUDE, active });
  const file = (sid) => fs.readdirSync(path.join(home, '.claude', 'projects')).map((d) => path.join(home, '.claude', 'projects', d, sid + '.jsonl')).find((f) => fs.existsSync(f));
  const rename = (sid) => stub.commands.get('claudeSessionChanges.renameSession')(sid);
  const fWatch = file(ids.watch);
  const size = fs.statSync(fWatch).size;
  stub.state.commandList = ['claude-vscode.renameSessionTab', 'claude-vscode.editor.open'];
  // 대화를 앞으로 가져오면(editor.open) 그 탭이 앞에 오는 것을 흉내 낸다
  stub.state.onCommand = (id, sid) => {
    if (id === 'claude-vscode.editor.open' && sid === ids.watch) stub.setTabs([[claude('Quiet one', false), claude('Watcher', true)]]);
  };
  stub.setTabs([[claude('Quiet one', true), claude('Watcher', false)]]);
  stub.state.input = () => { throw new Error('Watchtower 입력 칸을 띄우면 안 된다'); };
  stub.calls.length = 0;
  assert.strictEqual(await rename(ids.watch), true);
  const ids_ = stub.calls.map((c) => c[0]);
  assert.ok(ids_.indexOf('claude-vscode.editor.open') >= 0 && ids_.indexOf('claude-vscode.editor.open') < ids_.indexOf('claude-vscode.renameSessionTab'), '앞으로 가져온 뒤 Claude Code 명령을 부른다');
  assert.strictEqual(fs.statSync(fWatch).size, size, '기록은 Claude Code가 쓴다(Watchtower는 덧붙이지 않는다)');

  // 앞으로 가져와도 다른 탭이 앞에 있으면 Claude Code 명령을 부르지 않고 기록에 덧붙인다
  stub.state.onCommand = null;
  stub.setTabs([[claude('Quiet one', true), claude('Watcher', false)]]);
  stub.state.input = 'Watcher renamed';
  stub.calls.length = 0;
  assert.strictEqual(await rename(ids.watch), true);
  assert.ok(!stub.calls.some((c) => c[0] === 'claude-vscode.renameSessionTab'), '엉뚱한 탭 이름을 바꾸지 않는다');
  assert.match(fs.readFileSync(fWatch, 'utf8'), /"customTitle":"Watcher renamed"/);

  // 탭이 없거나(꺼진 대화) Claude Code에 그 명령이 없으면 예전처럼 기록에 덧붙인다
  const fLong = file(ids.long);
  stub.setTabs([[claude(LONG.substring(0, 24) + '…', true)]]);
  stub.state.input = 'Dates moved';
  stub.calls.length = 0;
  assert.strictEqual(await rename(ids.long), true);
  assert.ok(!stub.calls.some((c) => c[0] === 'claude-vscode.editor.open'), '꺼진 대화는 열지 않는다');
  assert.match(fs.readFileSync(fLong, 'utf8'), /"customTitle":"Dates moved"/);
  stub.state.commandList = [];
  stub.setTabs([[claude('Quiet one', true)]]);
  stub.state.input = 'Quiet two';
  stub.calls.length = 0;
  assert.strictEqual(await rename(ids.quiet), true);
  assert.ok(!stub.calls.some((c) => c[0] === 'claude-vscode.renameSessionTab'));
  assert.match(fs.readFileSync(file(ids.quiet), 'utf8'), /"customTitle":"Quiet two"/);
  // 다시 읽은 목록에도 새 이름이 보일 때까지 기다린다(읽는 도중에 끝내지 않게)
  await waitFor(() => ['Dates moved', 'Quiet two', 'Watcher renamed'].every((t) => rows().some((r) => r.title === t)), '세 이름이 목록에 보임');
  stub.state.input = undefined;
  stub.setTabs([[{ label: 'README', active: true }]]);
});
