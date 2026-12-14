'use strict';
// "모델 골라 새 세션" 시험: claude -p --model … --session-id …로 첫 답을 받아 세션을 만들고, 그 세션의 SDK 표시만 터미널 세션 표시로
// 바꾸고(다른 세션 기록은 그대로), 이름 한 줄을 붙인 뒤 그 세션을 연다. 실패하면 이유를 보여 주고 열지 않는다.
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

const encode = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');
const projDir = path.join(home, '.claude', 'projects', encode(project));
// 이미 있는 다른 SDK 세션: 이 기능이 건드리면 안 된다
const OTHER = '11111111-2222-4333-8444-555555555555';
const otherFile = fx.claudeSession(home, project, OTHER, [{ type: 'user', entrypoint: 'sdk-cli', sessionId: OTHER, cwd: project, message: { role: 'user', content: 'x' } }]);
const otherBefore = fs.readFileSync(otherFile, 'utf8');
fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus' }));

const log = path.join(home, 'fake-claude.log');
// 가짜 claude: 받은 인자·입력·폴더를 적고, --session-id의 기록 파일을 SDK 표시로 쓴다(Claude Code의 -p와 같은 모양)
function fakeClaude(ok) {
  const bin = path.join(home, ok ? 'fake-claude-ok' : 'fake-claude-fail');
  fs.writeFileSync(bin, `#!/bin/sh
printf '%s\\n' "$PWD" "$@" > '${log}'
cat >> '${log}'
${ok ? '' : "echo 'API Error: model not found: nosuch' >&2; exit 1"}
sid=''; prev=''
for a in "$@"; do [ "$prev" = "--session-id" ] && sid="$a"; prev="$a"; done
d='${projDir}'
mkdir -p "$d"
printf '%s\\n' '{"type":"queue-operation","operation":"enqueue","sessionId":"'$sid'"}' '{"type":"user","entrypoint":"sdk-cli","sessionId":"'$sid'","cwd":"'$PWD'","message":{"role":"user","content":"hi"}}' '{"type":"assistant","entrypoint":"sdk-cli","sessionId":"'$sid'","message":{"model":"claude-sonnet-5-5","role":"assistant","content":[{"type":"text","text":"ready"}]}}' > "$d/$sid.jsonl"
chmod 600 "$d/$sid.jsonl"
echo ready
`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

ext.activate(stub.context);
const web = stub.openWebview('claudeSessionChanges.sessions');
web.send({ type: 'ready' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, ms = 8000) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (fn()) return; await sleep(30); }
  assert.fail('기다렸지만 안 됨: ' + what);
}
const opened = () => stub.calls.filter((c) => c[0] === 'claude-vscode.editor.open').map((c) => c[1]);
const newLogs = () => fs.readdirSync(projDir).filter((f) => f.endsWith('.jsonl') && !f.startsWith(OTHER));

test('Sonnet을 고르면 그 모델로 첫 답을 받아 세션을 만들고, 표시를 바꾸고 이름을 붙여 연다', async () => {
  ext._test.setClaudeBin(fakeClaude(true));
  stub.calls.length = 0;
  let items = null;
  stub.state.pick = (xs) => { items = xs; return xs.find((x) => x.label === 'Sonnet'); };
  stub.state.input = (o) => (o.prompt === 'Name for the new session' ? '리뷰 일꾼' : undefined);
  web.send({ type: 'newModel' });
  await waitFor(() => opened().length === 1, '세션 열기');
  assert.ok(items.find((x) => x.label === 'Opus').description.includes('your default'), '지금 기본 모델 표시');
  const [cwd, ...rest] = fs.readFileSync(log, 'utf8').split('\n');
  assert.strictEqual(cwd, project, '창 폴더에서 돌린다');
  const args = rest.join('\n');
  assert.match(args, /^-p\n--model\nsonnet\n--session-id\n[0-9a-f-]{36}\n--tools\n\n--strict-mcp-config\n--mcp-config\n\{"mcpServers":\{\}\}\n/, '모델·세션 ID·도구 없음');
  assert.match(args, /Reply with the single word: ready/, '첫 질문은 입력으로 넘긴다(인자 아님)');
  const sid = opened()[0];
  const file = path.join(projDir, sid + '.jsonl');
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(!text.includes('"entrypoint":"sdk-cli"') && text.includes('"entrypoint":"cli"'), 'SDK 표시를 바꾼다');
  const last = JSON.parse(text.trim().split('\n').pop());
  assert.deepStrictEqual(last, { type: 'custom-title', sessionId: sid, customTitle: '리뷰 일꾼' });
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600, '권한 그대로');
  assert.strictEqual(fs.readFileSync(otherFile, 'utf8'), otherBefore, '다른 SDK 세션 기록은 그대로');
  assert.strictEqual(newLogs().filter((f) => f.endsWith('.tmp')).length, 0);
});

test('모델 고르기나 이름 입력을 취소하면 아무것도 돌리지 않는다', async () => {
  const before = newLogs().length;
  fs.rmSync(log, { force: true });
  stub.state.pick = () => undefined;
  web.send({ type: 'newModel' });
  await sleep(300);
  stub.state.pick = (xs) => xs.find((x) => x.label === 'Haiku');
  stub.state.input = undefined;
  web.send({ type: 'newModel' });
  await sleep(300);
  assert.ok(!fs.existsSync(log), 'claude를 부르지 않는다');
  assert.strictEqual(newLogs().length, before);
});

test('다른 모델 ID는 글자를 검사하고, claude가 실패하면 이유를 보여 주고 열지 않는다', async () => {
  ext._test.setClaudeBin(fakeClaude(false));
  stub.calls.length = 0;
  let check = null;
  stub.state.pick = (xs) => xs.find((x) => x.v === '');
  stub.state.input = (o) => { if (o.validateInput && /Model ID/.test(o.prompt)) { check = o.validateInput; return 'nosuch'; } return 'x'; };
  web.send({ type: 'newModel' });
  await waitFor(() => stub.calls.some((c) => c[0] === 'warn'), '경고');
  assert.ok(check('bad model; rm -rf'), '빈칸·기호는 막는다');
  assert.strictEqual(check('claude-opus-5-5[1m]'), undefined);
  assert.match(stub.calls.find((c) => c[0] === 'warn')[1], /Could not start the session: API Error: model not found: nosuch/);
  assert.match(fs.readFileSync(log, 'utf8'), /--model\nnosuch\n/);
  assert.strictEqual(opened().length, 0, '열지 않는다');
});

test('명령으로도 부를 수 있다', () => {
  assert.ok(stub.commands.has('claudeSessionChanges.newSessionWithModel'));
});

test.after(() => { ext.deactivate(); });
