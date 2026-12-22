'use strict';
// 대화 기록 읽기(scanner.js) 시험. 가짜 홈 폴더의 가짜 기록으로 돈다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const fx = require('./helpers/fixture');

const { home, project, markers } = fx.makeHome();
const S = require('../scanner.js'); // 홈 폴더를 정한 뒤에 불러야 한다
const { rec } = fx;

const now = Date.now();
const MIN = 60000;
const SID_A = '11111111-1111-4111-8111-111111111111';
const SID_B = '22222222-2222-4222-8222-222222222222';
const SID_BIG = '33333333-3333-4333-8333-333333333333';
const CODEX = '44444444-4444-4444-8444-444444444444';

const fileEdit = path.join(project, 'src', 'app.js');
const fileNew = path.join(project, 'src', 'new.js');
const fileSed = path.join(project, 'README.md');
const fileGuess = path.join(project, 'notes.txt');
fs.mkdirSync(path.join(project, 'src'), { recursive: true });
for (const f of [fileEdit, fileNew, fileSed, fileGuess]) fs.writeFileSync(f, 'x\n');

const bashCopy = rec.toolUse(project, now - 30 * MIN, 'toolu_sed', 'Bash', { command: `sed -i 's/a/b/' ${fileSed}`, description: 'Fix a typo' });

fx.claudeSession(home, project, SID_A, [
  rec.user(project, now - 40 * MIN, 'Please refactor the app'),
  rec.aiTitle(SID_A, 'Refactor the app'),
  rec.toolUse(project, now - 35 * MIN, 'toolu_edit', 'Edit', { file_path: fileEdit, old_string: 'a', new_string: 'b' }),
  rec.toolResult(now - 35 * MIN + 500, 'toolu_edit', rec.editResult(fileEdit, 'a\nrest\n', 'a', 'b')),
  rec.toolUse(project, now - 34 * MIN, 'toolu_write', 'Write', { file_path: fileNew, content: 'one\ntwo\n' }),
  rec.toolResult(now - 34 * MIN + 500, 'toolu_write', rec.writeResult(fileNew, 'one\ntwo\n')),
  bashCopy,
  rec.toolResult(now - 30 * MIN + 900, 'toolu_sed', rec.bashResult({ bashEditDiff: rec.bashDiff(fileSed, ['-a', '+b']) })),
  // 사본 줄: 끝난 sed 명령이 안에 다시 들어 있다(다시 세면 안 됨)
  rec.apiCopy(bashCopy.message),
  rec.toolUse(project, now - 20 * MIN, 'toolu_echo', 'Bash', { command: `cd ${project} && echo hi >> notes.txt`, description: 'Append a note' }),
  rec.toolResult(now - 20 * MIN + 300, 'toolu_echo', rec.bashResult({})),
  rec.toolUse(project, now - 1 * MIN, 'toolu_test', 'Bash', { command: 'npm test', description: 'Run the tests' }),
]);
fx.subagentSession(home, project, SID_A, 'agent-1', [
  rec.toolUse(project, now - 10 * MIN, 'toolu_sub', 'Write', { file_path: path.join(project, 'sub.txt'), content: 'a\n' }),
  rec.toolResult(now - 10 * MIN + 200, 'toolu_sub', rec.writeResult(path.join(project, 'sub.txt'), 'a\n')),
]);
fx.claudeSession(home, project, SID_B, [
  rec.user(project, now - 50 * MIN, 'Only chatting here'),
  rec.customTitle(SID_B, 'Quiet session'),
]);
fx.registerSession(home, process.pid, SID_A, { status: 'busy', cwd: project, name: 'demo-a1', nameSource: 'derived' });
fx.registerSession(home, process.ppid, SID_B, { status: 'idle', cwd: project, name: 'demo-b2', nameSource: 'derived' });

const base = () => ({ lookbackHours: 24, force: true, includeCodex: true, attentionDir: markers });
const find = (r, sid) => r.sessions.find((s) => s.sid === sid);
const kinds = (s, p) => s.changes.filter((c) => c.path === p).map((c) => c.kind).sort();

test('편집·새 파일·셸 기록·셸 추정을 세션별로 모은다', () => {
  const r = S.createModel().scan(base());
  const a = find(r, SID_A);
  assert.ok(a, '세션 A가 있어야 함');
  assert.strictEqual(a.title, 'Refactor the app');
  assert.strictEqual(a.cwd, project);
  assert.deepStrictEqual(kinds(a, fileEdit), ['edit']);
  assert.deepStrictEqual(kinds(a, fileNew), ['edit']);
  assert.deepStrictEqual(kinds(a, fileSed), ['bash']);
  assert.deepStrictEqual(kinds(a, fileGuess), ['shell']);
  const edit = a.changes.find((c) => c.path === fileEdit);
  assert.deepStrictEqual([edit.add, edit.del, edit.created], [2, 1, false]);
  const created = a.changes.find((c) => c.path === fileNew);
  assert.deepStrictEqual([created.add, created.created, created.tool], [2, true, 'Write']);
  assert.ok(a.changes.some((c) => c.sub && c.path.endsWith('sub.txt')), '하위 에이전트 변경도 부모 세션에');
});

test('API 요청 사본 줄은 도구 호출로 세지 않는다', () => {
  const st = S.scanOne(path.join(home, '.claude', 'projects', fx.encode(project), SID_A + '.jsonl'), 'claude');
  assert.strictEqual(st.changes.filter((c) => c.path === fileSed).length, 1, 'sed 변경은 한 번만');
  assert.ok(!st.pendingBash.has('toolu_sed'), '끝난 명령이 대기 목록에 다시 들어가면 안 됨');
  // 사본만 있고 진짜 호출이 뒤따르지 않는 기록: 마지막 도구가 사본 때문에 "진행 중"으로 돌아가면 안 된다
  const sid = '66666666-6666-4666-8666-666666666666';
  const call = rec.toolUse(project, now - 9 * MIN, 'toolu_ls', 'Bash', { command: 'ls', description: 'List files' });
  const file = fx.claudeSession(home, project, sid, [call, rec.toolResult(now - 9 * MIN + 300, 'toolu_ls', rec.bashResult({})), rec.apiCopy(call.message)]);
  const only = S.scanOne(file, 'claude');
  assert.strictEqual(only.lastTool.done, true, '끝난 도구는 끝난 채로');
  assert.strictEqual(only.pendingBash.size, 0);
});

test('지금 하는 일: 결과가 아직 없는 마지막 도구는 진행 중', () => {
  const a = find(S.createModel().scan(base()), SID_A);
  assert.strictEqual(a.activity.tool, 'Bash');
  assert.strictEqual(a.activity.arg, 'Run the tests');
  assert.strictEqual(a.activity.done, false);
});

test('실행 중 목록: 작업 중·쉬는 중, 표시 파일이 있으면 기다림', () => {
  let r = S.createModel().scan(base());
  assert.deepStrictEqual([find(r, SID_A).alive, find(r, SID_A).status], [true, 'busy']);
  assert.deepStrictEqual([find(r, SID_B).alive, find(r, SID_B).status, find(r, SID_B).title], [true, 'idle', 'Quiet session']);
  const marker = fx.writeMarker(markers, SID_A, 'Bash');
  r = S.createModel().scan(base());
  assert.deepStrictEqual([find(r, SID_A).status, find(r, SID_A).waitingFor], ['waiting', 'permission prompt']);
  const light = S.createModel().status(base()).sessions.find((s) => s.sid === SID_A);
  assert.strictEqual(light.status, 'waiting', '상태만 빠르게 읽어도 같아야 함');
  fs.unlinkSync(marker);
});

test('읽은 결과를 저장해 두면 다시 읽지 않는다', () => {
  const cacheFile = path.join(home, 'cache', 'scan.json');
  const m1 = S.createModel();
  const r1 = m1.scan({ ...base(), cacheFile });
  m1.save({ cacheFile });
  assert.ok(r1.stats.bytes > 0);
  const r2 = S.createModel().scan({ ...base(), cacheFile });
  assert.strictEqual(r2.stats.bytes, 0, '저장 파일이 있으면 새로 읽는 양은 0');
  assert.strictEqual(find(r2, SID_A).changes.length, find(r1, SID_A).changes.length);
  assert.strictEqual(find(r2, SID_A).title, 'Refactor the app');
});

test('읽는 도중 중간 결과를 보낸다', () => {
  const partials = [];
  S.createModel().scan({ ...base(), progressMs: -1, onProgress: (p) => partials.push(p.sessions.map((s) => s.sid)) });
  assert.ok(partials.length >= 1, '중간 결과가 한 번은 와야 함');
  assert.ok(partials[0].length >= 1 && partials[0].length <= 2);
});

test('큰 기록은 보는 기간이 시작되는 곳부터 읽고, 기간을 늘리면 다시 읽는다', () => {
  const oldFile = path.join(project, 'old.js');
  const recentFile = path.join(project, 'recent.js');
  const lines = [];
  const start = now - 5 * 24 * 60 * MIN;
  const filler = 'x'.repeat(400);
  for (let i = 0; i < 6000; i++) {
    lines.push(rec.user(project, start + i * 1000, `old message ${i} ${filler}`));
    if (i === 4000) lines.push(rec.aiTitle(SID_BIG, 'Long running session'));
    if (i === 100) {
      lines.push(rec.toolUse(project, start + i * 1000 + 100, 'toolu_old', 'Write', { file_path: oldFile, content: 'o\n' }));
      lines.push(rec.toolResult(start + i * 1000 + 200, 'toolu_old', rec.writeResult(oldFile, 'o\n')));
    }
  }
  lines.push(rec.toolUse(project, now - 60 * MIN, 'toolu_recent', 'Write', { file_path: recentFile, content: 'r\n' }));
  lines.push(rec.toolResult(now - 60 * MIN + 200, 'toolu_recent', rec.writeResult(recentFile, 'r\n')));
  const file = fx.claudeSession(home, project, SID_BIG, lines);
  const size = fs.statSync(file).size;
  assert.ok(size > 2.5 * 1024 * 1024, '시험 파일이 충분히 커야 함');

  const seekMinBytes = 100 * 1024;
  const st = S.scanOne(file, 'claude', now - 24 * 60 * MIN, seekMinBytes);
  assert.ok(st.scanFrom > size / 2, '뒤쪽에서부터 읽어야 함');
  assert.ok(st.changes.some((c) => c.path === recentFile), '기간 안의 변경은 있어야 함');
  assert.ok(!st.changes.some((c) => c.path === oldFile), '기간 밖의 옛 변경은 읽지 않음');
  assert.strictEqual(st.aiTitle, 'Long running session', '제목은 앞쪽에 있어도 찾아야 함');
  assert.ok(st.firstPrompt && st.firstPrompt.startsWith('old message 0'), '첫 질문은 파일 맨 앞에서');
  const full = S.scanOne(file, 'claude');
  assert.strictEqual(full.scanFrom, 0);
  assert.ok(full.changes.some((c) => c.path === oldFile));

  const model = S.createModel();
  const r24 = model.scan({ ...base(), seekMinBytes });
  assert.ok(!find(r24, SID_BIG).changes.some((c) => c.path === oldFile));
  const r200 = model.scan({ ...base(), lookbackHours: 200, seekMinBytes });
  assert.ok(find(r200, SID_BIG).changes.some((c) => c.path === oldFile), '기간을 늘리면 옛 변경이 나와야 함');
});

test('Codex 기록: apply_patch 로 고친 파일과 첫 질문', () => {
  const target = path.join(project, 'codex.txt');
  fx.codexSession(home, CODEX, [
    { timestamp: fx.iso(now - 5 * MIN), type: 'session_meta', payload: { id: CODEX, cwd: project, originator: 'codex_vscode' } },
    { timestamp: fx.iso(now - 5 * MIN), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Add a codex file' }] } },
    { timestamp: fx.iso(now - 4 * MIN), type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c1', input: `*** Begin Patch\n*** Add File: ${target}\n+hello\n+world\n*** Update File: src/app.js\n@@\n-a\n+b\n*** End Patch` } },
  ]);
  const r = S.createModel().scan(base());
  const c = find(r, 'codex:' + CODEX);
  assert.ok(c, 'Codex 세션이 있어야 함');
  assert.strictEqual(c.agent, 'codex');
  assert.strictEqual(c.title, 'Add a codex file');
  const added = c.changes.find((x) => x.path === target);
  assert.deepStrictEqual([added.kind, added.add, added.created], ['cxedit', 2, true]);
  assert.ok(c.changes.some((x) => x.path === fileEdit && x.del === 1), '상대 경로는 작업 폴더 기준으로');
  assert.ok(!find(S.createModel().scan({ ...base(), includeCodex: false }), 'codex:' + CODEX), '설정으로 끌 수 있어야 함');
});

test('Codex: 확장이 옛 대화에 설정 기록만 덧붙이면 "방금 작업"으로 보지 않는다(마지막 활동은 기록 시각)', () => {
  const OLD = 'c0de0000-1111-4111-8111-0000000000aa';
  const hours = (h) => fx.iso(now - h * 3600e3);
  fx.codexSession(home, OLD, [
    { timestamp: hours(30), type: 'session_meta', payload: { id: OLD, cwd: project, originator: 'codex_vscode' } },
    { timestamp: hours(30), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Old codex chat' }] } },
    { timestamp: hours(29), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } },
    // Codex 확장이 켜질 때 붙이는 기록(지금 시각) — 파일 시각도 지금으로 바뀐다
    { timestamp: fx.iso(now - 10 * 1000), type: 'event_msg', payload: { type: 'thread_settings_applied' } },
  ], now - 10 * 1000);
  const r = S.createModel().scan({ ...base(), lookbackHours: 48 });
  const c = find(r, 'codex:' + OLD);
  assert.ok(c, '세션은 목록에 있음');
  assert.ok(Math.abs(c.lastActivity - (now - 29 * 3600e3)) < 2000, '마지막 활동은 29시간 전 대화 시각');
  assert.deepStrictEqual([c.alive, c.status], [false, null], '작업 중으로 보지 않음');
});

test('출력 없는 커밋(-q)도 명령 실행 시간대로 찾는다', (t) => {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { t.skip('git 없음'); return; }
  const repo = path.join(home, 'work', 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git('add', '-A'); git('commit', '-q', '-m', 'first');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
  const t0 = Date.now();
  git('add', '-A'); git('commit', '-q', '-m', 'add b');
  const sid = '55555555-5555-4555-8555-555555555555';
  fx.claudeSession(home, repo, sid, [
    rec.user(repo, t0 - 5000, 'commit it'),
    rec.toolUse(repo, t0 - 1000, 'toolu_commit', 'Bash', { command: 'git add -A && git commit -q -m "add b"', description: 'Commit' }),
    rec.toolResult(Date.now() + 1000, 'toolu_commit', rec.bashResult({})),
  ]);
  const s = find(S.createModel().scan(base()), sid);
  const hit = s.changes.find((c) => c.kind === 'commit' && c.path === path.join(repo, 'b.txt'));
  assert.ok(hit, '커밋된 b.txt가 잡혀야 함');
  assert.strictEqual(hit.add, 1);
});

test('셸 명령에서 쓴 파일 추정', () => {
  const t = (cmd) => S.shellTargets(cmd, '/w').sort();
  assert.deepStrictEqual(t('echo a > out.txt'), ['/w/out.txt']);
  assert.deepStrictEqual(t('cd sub && echo a >> log.md 2>&1'), ['/w/sub/log.md']);
  assert.deepStrictEqual(t("sed -i 's/a/b/' one.txt two.txt"), ['/w/one.txt', '/w/two.txt']);
  assert.deepStrictEqual(t('cat x | tee -a /abs/t.log'), ['/abs/t.log']);
  assert.deepStrictEqual(t('ls 2>/dev/null; echo $X > "$OUT"'), [], '변수 경로와 /dev/null 은 뺀다');
  assert.deepStrictEqual(t("python3 - <<'EOF'\nif a > b: pass\nEOF"), [], '여기 문서 안의 > 는 무시');
});

test('apply_patch 글 해석과 임시 파일 판정', () => {
  const parts = S.parsePatch('*** Begin Patch\n*** Update File: a.txt\n@@\n-x\n+y\n+z\n*** Delete File: /abs/b.txt\n*** End Patch', '/w');
  assert.deepStrictEqual(parts.map((p) => [p.op, p.path, p.add, p.del]), [['Update', '/w/a.txt', 2, 1], ['Delete', '/abs/b.txt', 0, 0]]);
  assert.strictEqual(S.isScratch('/tmp/claude-0000/no-such-project/abc/scratchpad/out.txt'), true);
  assert.strictEqual(S.isScratch(path.join(home, 'work', 'file.txt')), path.join(home, 'x').startsWith('/tmp/claude-'));
});

test('마지막 활동은 마지막 대화 시각이다(파일이 바뀐 시각이 아님)', () => {
  const sid = '77777777-7777-4777-8777-777777777777';
  const last = now - 6 * 60 * MIN;
  fx.claudeSession(home, project, sid, [
    rec.user(project, last - MIN, 'earlier work'),
    rec.toolUse(project, last, 'toolu_l', 'Bash', { command: 'ls', description: 'List' }),
    rec.toolResult(last + 400, 'toolu_l', rec.bashResult({})),
    { type: 'last-prompt', lastPrompt: 'earlier work', sessionId: sid }, // 꺼질 때 붙는 정리 기록: 시각이 없다
    { type: 'cost-state', sessionId: sid },
  ]);
  const s = find(S.createModel().scan(base()), sid);
  assert.ok(Math.abs(s.lastActivity - (last + 400)) < 1500, '마지막 대화 시각이어야 함: ' + new Date(s.lastActivity).toISOString());
});

test('이 폴더의 오래된 세션은 설정한 날 수만큼 목록에만 보여 준다', () => {
  const sid = '88888888-8888-4888-8888-888888888888';
  const old = now - 5 * 24 * 60 * MIN;
  const oldFile = path.join(project, 'ancient.js');
  const file = fx.claudeSession(home, project, sid, [
    rec.user(project, old - MIN, 'a task from last week'),
    rec.aiTitle(sid, 'Last week task'),
    rec.toolUse(project, old, 'toolu_a', 'Write', { file_path: oldFile, content: 'x\n' }),
    rec.toolResult(old + 300, 'toolu_a', rec.writeResult(oldFile, 'x\n')),
  ]);
  fs.utimesSync(file, new Date(old + 1000), new Date(old + 1000));
  assert.ok(!find(S.createModel().scan(base()), sid), '기본(끔)에서는 보는 기간 밖 세션이 없어야 함');
  assert.ok(!find(S.createModel().scan({ ...base(), listDays: 14, workspaceDirs: ['/some/other/folder'] }), sid), '다른 폴더 창에서는 안 보임');
  assert.ok(!find(S.createModel().scan({ ...base(), listDays: 2, workspaceDirs: [project] }), sid), '날 수보다 오래되면 안 보임');
  const model = S.createModel();
  const s = find(model.scan({ ...base(), listDays: 14, workspaceDirs: [project] }), sid);
  assert.ok(s, '14일로 켜면 보여야 함');
  assert.deepStrictEqual([s.metaOnly, s.title, s.alive, s.changes.length], [true, 'Last week task', false, 0]);
  assert.ok(Math.abs(s.lastActivity - (old + 300)) < 1500);
  const wide = find(model.scan({ ...base(), lookbackHours: 200, listDays: 14, workspaceDirs: [project] }), sid);
  assert.strictEqual(wide.metaOnly, false, '보는 기간에 들어오면 제대로 읽는다');
  assert.ok(wide.changes.some((c) => c.path === oldFile));
});

test('프로그램이 돌린 세션(SDK)은 옛 세션 목록에 넣지 않는다(Claude Code 목록과 같게)', () => {
  const sid = '99999999-9999-4999-8999-999999999999';
  const old = now - 2 * 24 * 60 * MIN;
  const touched = path.join(project, 'by-script.js');
  const file = fx.claudeSession(home, project, sid, [
    { ...rec.user(project, old - MIN, 'run from a script'), entrypoint: 'sdk-cli' },
    rec.aiTitle(sid, 'Scripted run'),
    rec.toolUse(project, old, 'toolu_s', 'Write', { file_path: touched, content: 'x\n' }),
    rec.toolResult(old + 300, 'toolu_s', rec.writeResult(touched, 'x\n')),
  ]);
  fs.utimesSync(file, new Date(old + 1000), new Date(old + 1000));
  assert.ok(!find(S.createModel().scan({ ...base(), listDays: 14, workspaceDirs: [project] }), sid), '목록에는 없어야 함');
  const wide = find(S.createModel().scan({ ...base(), lookbackHours: 72, listDays: 14, workspaceDirs: [project] }), sid);
  assert.ok(wide && wide.changes.some((c) => c.path === touched), '보는 기간 안에 파일을 바꿨으면 그대로 보여 준다');
  assert.strictEqual(wide.programmatic, true, '기록을 처음부터 다 읽은 세션도 프로그램 표시가 있다');
});

test('작업 중인 세션이 고친 파일이 디스크에서 방금 바뀌면 알려 준다(스크립트로 고친 경우)', () => {
  const s0 = find(S.createModel().scan(base()), SID_A);
  const target = s0.changes.find((c) => c.kind === 'edit').path;
  const past = new Date(now - 10 * MIN);
  for (const p of new Set(s0.changes.map((c) => c.path).filter(Boolean))) { try { fs.utimesSync(p, past, past); } catch { /* 없는 파일 */ } }
  assert.deepStrictEqual(find(S.createModel().scan(base()), SID_A).liveFiles, [], '10분 전에 바뀐 파일은 해당 없음');
  fs.utimesSync(target, new Date(), new Date());
  assert.deepStrictEqual(find(S.createModel().scan(base()), SID_A).liveFiles, [target]);
  fx.registerSession(home, process.pid, SID_A, { status: 'idle', cwd: project, name: 'demo-a1', nameSource: 'derived' });
  assert.deepStrictEqual(find(S.createModel().scan(base()), SID_A).liveFiles, [], '쉬는 세션은 해당 없음');
  fx.registerSession(home, process.pid, SID_A, { status: 'busy', cwd: project, name: 'demo-a1', nameSource: 'derived' });
});

test('제목도 첫 질문도 없는 옛 세션은 목록에 넣지 않는다', () => {
  const sid = '10101010-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const old = now - 3 * 24 * 60 * MIN;
  const file = fx.claudeSession(home, project, sid, [{ ...rec.user(project, old, 'Another Claude session sent a message: hello'), isMeta: true }, { type: 'cost-state', sessionId: sid }]);
  fs.utimesSync(file, new Date(old + 1000), new Date(old + 1000));
  assert.ok(!find(S.createModel().scan({ ...base(), listDays: 14, workspaceDirs: [project] }), sid));
});

test('Codex 요즘 형식: exec 안의 tools.apply_patch·exec_command, 실패한 패치 제외, 하위 스레드는 뿌리 세션에 묶음', () => {
  const ROOT = 'c0de0000-1111-4111-8111-00000000aaaa';
  const SUB = 'c0de0000-2222-4222-8222-00000000bbbb';
  const added = path.join(project, 'cx-new.txt');
  const viaVar = path.join(project, 'cx-var.txt');
  const failed = path.join(project, 'cx-failed.txt');
  const shellOut = path.join(project, 'cx-shell.txt');
  const subFile = path.join(project, 'cx-sub.txt');
  const call = (ts, id, input) => ({ timestamp: fx.iso(ts), type: 'response_item', payload: { type: 'custom_tool_call', status: 'completed', call_id: id, name: 'exec', input } });
  const out = (ts, id, ok) => ({ timestamp: fx.iso(ts), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: id, output: [{ type: 'input_text', text: (ok ? 'Script completed' : 'Script failed') + '\nWall time 0.1 seconds\nOutput:\n' }, { type: 'input_text', text: ok ? '{}' : 'Script error:\napply_patch verification failed' }] } });
  const js = (s) => JSON.stringify(s); // 자바스크립트 문자열 글자 그대로
  const both = path.join(project, 'cx-both.txt');
  const shellOut2 = path.join(project, 'cx-shell2.txt');
  fs.writeFileSync(shellOut, 'made by a command\n');
  fs.writeFileSync(shellOut2, 'done\n');
  fx.codexSession(home, ROOT, [
    { timestamp: fx.iso(now - 9 * MIN), type: 'session_meta', payload: { id: ROOT, session_id: ROOT, cwd: project, originator: 'codex_vscode', source: 'vscode' } },
    { timestamp: fx.iso(now - 9 * MIN), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Work in code mode' }] } },
    call(now - 8 * MIN, 'call_1', `text(await tools.apply_patch(${js(`*** Begin Patch\n*** Add File: ${added}\n+one "quoted"\n+two\n*** End Patch`)}));\n`),
    out(now - 8 * MIN + 500, 'call_1', true),
    call(now - 7 * MIN, 'call_2', `const patch = ${js(`*** Begin Patch\n*** Update File: ${viaVar}\n@@\n-old\n+new\n+more\n*** End Patch`)};\ntext(await tools.apply_patch(patch));\n`),
    out(now - 7 * MIN + 500, 'call_2', true),
    call(now - 6 * MIN, 'call_3', `const patch = ${js(`*** Begin Patch\n*** Update File: ${failed}\n@@\n-x\n+y\n*** End Patch`)};\ntext(await tools.apply_patch(patch));\n`),
    out(now - 6 * MIN + 500, 'call_3', false),
    call(now - 5 * MIN, 'call_4', `const r = await Promise.allSettled([\n  tools.exec_command({cmd:${js(`echo hi > ${shellOut}`)},workdir:${js(project)},max_output_tokens:4000}),\n]);\ntext(r);`),
    out(now - 5 * MIN + 900, 'call_4', true),
    // 한 스크립트에 패치 둘과 명령 하나(Codex CLI가 실제로 쓴 모양). 둘째 패치는 두 줄을 통째로 갈아 끼우지만 실제로 바뀐 줄은 하나다
    call(now - 2 * MIN, 'call_6', `const r1 = await tools.apply_patch(${js(`*** Begin Patch\n*** Add File: ${both}\n+hello\n+world\n*** End Patch`)});\nconst r2 = await tools.apply_patch(${js(`*** Begin Patch\n*** Update File: ${both}\n@@\n-hello\n-world\n+hello\n+there\n*** End Patch`)});\nconst r3 = await tools.exec_command({"cmd":${js(`printf '%s\\n' done >> ${shellOut2}`)},"workdir":${js(project)},"yield_time_ms":10000});\ntext(JSON.stringify({r1,r2,r3}));`),
    out(now - 2 * MIN + 900, 'call_6', true),
    call(now - 1 * MIN, 'call_5', `text(await tools.exec_command({cmd:"npm test",workdir:${js(project)}}));`),
  ], now);
  fx.codexSession(home, SUB, [
    { timestamp: fx.iso(now - 4 * MIN), type: 'session_meta', payload: { id: SUB, session_id: ROOT, parent_thread_id: ROOT, cwd: project, originator: 'codex_vscode', source: { subagent: { other: 'guardian' } }, thread_source: 'guardian_review' } },
    { timestamp: fx.iso(now - 4 * MIN), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'The following is the Codex agent history' }] } },
    call(now - 3 * MIN, 'sub_1', `text(await tools.apply_patch(${js(`*** Begin Patch\n*** Add File: ${subFile}\n+s\n*** End Patch`)}));`),
    out(now - 3 * MIN + 500, 'sub_1', true),
  ], now);
  const r = S.createModel().scan(base());
  assert.ok(!find(r, 'codex:' + SUB), '하위 스레드는 따로 세션으로 나오지 않는다');
  const s = find(r, 'codex:' + ROOT);
  assert.strictEqual(s.title, 'Work in code mode');
  const of = (p) => s.changes.filter((c) => c.path === p);
  assert.deepStrictEqual(of(added).map((c) => [c.kind, c.add, c.created]), [['cxedit', 2, true]]);
  assert.deepStrictEqual(of(viaVar).map((c) => [c.kind, c.add, c.del]), [['cxedit', 2, 1]], '변수에 담아 넘긴 패치');
  assert.strictEqual(of(failed).length, 0, '실패한 패치는 변경이 아니다');
  assert.deepStrictEqual(of(shellOut).map((c) => c.kind), ['shell'], '명령으로 만든 파일(추정)');
  assert.deepStrictEqual(of(subFile).map((c) => [c.kind, c.sub]), [['cxedit', true]], '하위 스레드의 변경은 뿌리 세션 아래에');
  assert.deepStrictEqual(of(both).map((c) => [c.add, c.del, c.created]), [[2, 0, true], [1, 1, false]], '한 스크립트의 패치 둘: 줄 수는 실제로 바뀐 줄만');
  assert.deepStrictEqual(of(shellOut2).map((c) => c.kind), ['shell'], '패치와 같은 스크립트에 있는 명령도 본다');
  assert.deepStrictEqual([s.activity.tool, s.activity.arg, s.activity.done], ['exec', 'npm test', false], '지금 하는 일: 아직 결과가 없는 마지막 명령');
  assert.strictEqual(S.codexPatchText({ type: 'custom_tool_call', name: 'exec', input: 'const patch = "*** Begin Patch\\n*** Add File: a.txt\\n+\\u00e9\\n*** End Patch"; tools.apply_patch(patch)' }), '*** Begin Patch\n*** Add File: a.txt\n+é\n*** End Patch');
});

test('셸 명령이 도는 동안 다른 세션이 git으로 당겨 온(HEAD가 움직인) 파일은 그 명령의 변경으로 세지 않는다', (t) => {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { t.skip('git 없음'); return; }
  // 실제로 본 일(12-15): 마켓 공개를 3분 동안 기다리는 명령이 도는 사이 다른 세션이 main을 fast-forward했고,
  // Claude Code가 그때 바뀐 파일을 그 명령의 bashEditDiff로 적어 Watchtower가 이 세션의 변경으로 보였다
  const repo = path.join(home, 'work', 'headmove');
  fs.mkdirSync(repo, { recursive: true });
  const a = path.join(repo, 'a.txt');
  const b = path.join(repo, 'b.txt');
  fs.writeFileSync(a, 'one\n');
  fs.writeFileSync(b, 'one\n');
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-q', '-m', 'seed');
  git('checkout', '-q', '-b', 'other');
  fs.writeFileSync(a, 'one\nfrom other session\n');
  git('commit', '-q', '-am', 'other session');
  git('checkout', '-q', 'main');
  const T = Date.now();
  git('merge', '-q', '--ff-only', 'other'); // 다른 세션이 당겨 옴: a.txt가 바뀐다
  fs.writeFileSync(b, 'one\nmine\n'); // 이 명령이 실제로 바꾼 파일
  const SID = '5ead0000-1111-4111-8111-000000000001';
  const GITSID = '5ead0000-1111-4111-8111-000000000002';
  const two = { files: [
    { filePath: a, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [' one', '+from other session'] }] },
    { filePath: b, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [' one', '+mine'] }] },
  ], moreFiles: 0, changedFiles: [a, b] };
  fx.claudeSession(home, repo, SID, [
    rec.user(repo, T - 200000, 'Wait for the marketplace'),
    rec.toolUse(repo, T - 190000, 'toolu_wait', 'Bash', { command: `for i in 1 2 3; do npx vsce show x; sleep 60; done; echo mine >> ${b}`, description: 'Wait' }),
    rec.toolResult(T + 2000, 'toolu_wait', rec.bashResult({ bashEditDiff: two })),
  ]);
  // 그 세션 자신이 git으로 당겨 온 경우는 그 세션의 변경이다
  fx.claudeSession(home, repo, GITSID, [
    rec.user(repo, T - 200000, 'Pull main'),
    rec.toolUse(repo, T - 5000, 'toolu_pull', 'Bash', { command: `git -C ${repo} merge --ff-only other`, description: 'Pull' }),
    rec.toolResult(T + 2000, 'toolu_pull', rec.bashResult({ bashEditDiff: rec.bashDiff(a, [' one', '+from other session']) })),
  ]);
  const r = S.createModel().scan(base());
  const mine = find(r, SID);
  assert.deepStrictEqual(kinds(mine, b), ['bash'], '명령이 바꾼 파일은 그대로');
  assert.deepStrictEqual(kinds(mine, a), [], '그 사이 git이 바꾼 파일은 빼야 함');
  assert.ok(kinds(find(r, GITSID), a).includes('bash'), 'git 명령을 돈 세션이면 그 세션의 변경(merge가 가져온 커밋 줄도 따로 붙는다)');
});

test('셸 명령이 도는 동안 다른 세션이 Edit 도구로 고친 파일은 그 명령의 변경으로 세지 않는다', () => {
  // 실제로 본 일(12-15)의 짝: 긴 명령이 도는 사이 다른 세션이 Edit로 고친(커밋 전) 파일도 bashEditDiff에 함께 적힌다
  const dir = path.join(home, 'work', 'peeredit');
  fs.mkdirSync(dir, { recursive: true });
  const a = path.join(dir, 'peer.txt'); // 다른 세션이 Edit로 고친 파일
  const b = path.join(dir, 'own.txt'); // 이 명령이 고친 파일(명령에 이름이 있다)
  const c = path.join(dir, 'both.txt'); // 다른 세션도 고쳤지만 이 명령도 이름을 대고 고친 파일
  for (const f of [a, b, c]) fs.writeFileSync(f, 'v1\n');
  const T = Date.now();
  const SID = '5ead0000-2222-4222-8222-000000000001';
  const PEER = '5ead0000-2222-4222-8222-000000000002';
  const diff = (f) => ({ filePath: f, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [' v1', '+x'] }] });
  fx.claudeSession(home, dir, SID, [
    rec.user(dir, T - 200000, 'Wait for the marketplace'),
    rec.toolUse(dir, T - 190000, 'toolu_wait', 'Bash', { command: `for i in 1 2 3; do npx vsce show x; sleep 60; done; echo x >> ${b}; echo x >> ${c}`, description: 'Wait' }),
    rec.toolResult(T + 2000, 'toolu_wait', rec.bashResult({ bashEditDiff: { files: [diff(a), diff(b), diff(c)], moreFiles: 0, changedFiles: [a, b, c] } })),
  ]);
  fx.claudeSession(home, dir, PEER, [
    rec.user(dir, T - 200000, 'Fix the files'),
    rec.toolUse(dir, T - 60400, 'tu_pa', 'Edit', { file_path: a, old_string: 'v1', new_string: 'v2' }),
    rec.toolResult(T - 60000, 'tu_pa', rec.editResult(a, 'v1\n', 'v1', 'v2')),
    rec.toolUse(dir, T - 30400, 'tu_pc', 'Edit', { file_path: c, old_string: 'v1', new_string: 'v2' }),
    rec.toolResult(T - 30000, 'tu_pc', rec.editResult(c, 'v1\n', 'v1', 'v2')),
  ]);
  const r = S.createModel().scan(base());
  const mine = find(r, SID);
  assert.deepStrictEqual(kinds(mine, a), [], '그 사이 다른 세션이 Edit로 고친 파일은 빼야 함');
  assert.deepStrictEqual(kinds(mine, b), ['bash'], '명령이 바꾼 파일은 그대로');
  assert.deepStrictEqual(kinds(mine, c), ['bash'], '명령이 이름을 댄 파일은 다른 세션이 고쳤어도 그대로');
  assert.deepStrictEqual(kinds(find(r, PEER), a), ['edit'], '고친 세션에는 그대로');
});

test('토큰 집계: 세션 시작부터 쓴 토큰을 응답마다 한 번씩(같은 응답의 여러 줄은 한 번) 하위 에이전트까지 더한다', () => {
  const dir = path.join(home, 'work', 'tokens');
  fs.mkdirSync(dir, { recursive: true });
  const T = Date.now();
  const SID = '70ce0000-1111-4111-8111-000000000001';
  const ans = (ts, id, u, extra) => ({ type: 'assistant', isSidechain: false, cwd: dir, timestamp: fx.iso(ts), message: { id, role: 'assistant', model: 'claude-x', content: [{ type: 'text', text: 'ok' }], usage: u }, ...extra });
  const u = (i, cw, cr, o) => ({ input_tokens: i, cache_creation_input_tokens: cw, cache_read_input_tokens: cr, output_tokens: o });
  const main = fx.claudeSession(home, dir, SID, [
    rec.user(dir, T - 60000, 'Count my tokens'),
    // 한 응답이 여러 줄(생각·글·도구)로 나뉘어 같은 usage가 되풀이된다: 마지막 값만 센다
    ans(T - 59000, 'msg_a', u(10, 100, 1000, 1)),
    ans(T - 58900, 'msg_a', u(10, 100, 1000, 5)),
    ans(T - 50000, 'msg_b', u(20, 0, 2000, 7)),
    // 하위 에이전트 결과에 붙은 usage는 그 에이전트 기록에서 세므로 여기서 세지 않는다
    rec.toolResult(T - 40000, 'toolu_x', { totalTokens: 999999, usage: u(999, 999, 999, 999) }),
    // 오류 안내처럼 0으로 적힌 응답
    ans(T - 30000, 'msg_c', u(0, 0, 0, 0), { isApiErrorMessage: true }),
    rec.apiCopy({ type: 'assistant', message: { id: 'msg_z', usage: u(5000, 5000, 5000, 5000) } }),
  ]);
  fx.subagentSession(home, dir, SID, 'agent-1', [ans(T - 45000, 'msg_s', u(3, 30, 300, 4), { isSidechain: true })]);
  const opts = { ...base(), tallySids: [SID] };
  const m = S.createModel();
  let s = find(m.scan(opts), SID);
  assert.deepStrictEqual(s.tokens, { input: 33, cacheWrite: 130, cacheRead: 3300, output: 16, partial: false });
  // 기록이 늘면 늘어난 부분만 더한다
  fs.appendFileSync(main, JSON.stringify(ans(T - 1000, 'msg_d', u(1, 2, 3, 4))) + '\n');
  s = find(m.scan(opts), SID);
  assert.deepStrictEqual(s.tokens, { input: 34, cacheWrite: 132, cacheRead: 3303, output: 20, partial: false });
  // 대상이 아닌 세션(열려 있지 않고 지정도 안 됨)은 세지 않는다
  assert.strictEqual(find(S.createModel().scan(base()), SID).tokens, undefined);
  // 한 번에 읽을 양을 넘으면 나눠 읽고, 그동안은 partial로 표시한다
  const m2 = S.createModel();
  const small = { ...opts, tallyBudget: 300 };
  let t = find(m2.scan(small), SID).tokens;
  assert.strictEqual(t.partial, true, '아직 다 못 셈');
  for (let i = 0; i < 50 && t.partial; i++) t = find(m2.scan(small), SID).tokens;
  assert.deepStrictEqual(t, { input: 34, cacheWrite: 132, cacheRead: 3303, output: 20, partial: false });
});

test('Codex: 작업 폴더 밖 저장소의 파일을 파이썬으로 고친 명령도 찾고, 턴을 마친 대화는 90초를 기다리지 않고 바로 쉼', (t) => {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { t.skip('git 없음'); return; }
  // 실제로 본 모양(11-13): VS Code Codex 패널이 exec 안의 tools.exec_command로 파이썬을 돌려 다른 저장소의 파일을 고쳤다. workdir은 이 폴더
  const repo = path.join(home, 'work', 'pathtest');
  fs.mkdirSync(repo, { recursive: true });
  const note = path.join(repo, 'note.txt');
  fs.writeFileSync(note, 'one\ntwo\n');
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'seed');
  const T = Date.now();
  fs.writeFileSync(note, 'one\n수정됨\n');
  fs.utimesSync(note, new Date(T - 40000), new Date(T - 40000));
  const DONE = 'c0de0000-3333-4333-8333-00000000cccc';
  const BUSY = 'c0de0000-4444-4444-8444-00000000dddd';
  const js = (x) => JSON.stringify(x);
  const py = `python3 - <<'PY'\nfrom pathlib import Path\np = Path(${js(note).replace(/"/g, "'")})\nlines = p.read_bytes().split(b'\\n')\nlines[1] = '수정됨'.encode()\np.write_bytes(b'\\n'.join(lines))\nPY`;
  const ev = (ts, type, extra) => ({ timestamp: fx.iso(ts), type: 'event_msg', payload: { type, ...extra } });
  fx.codexSession(home, DONE, [
    { timestamp: fx.iso(T - 60000), type: 'session_meta', payload: { id: DONE, session_id: DONE, cwd: project, originator: 'codex_vscode', source: 'vscode' } },
    ev(T - 60000, 'task_started', {}),
    { timestamp: fx.iso(T - 60000), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Change the second line of note.txt' }] } },
    { timestamp: fx.iso(T - 45000), type: 'response_item', payload: { type: 'custom_tool_call', status: 'completed', call_id: 'c1', name: 'exec', input: `const r = await tools.exec_command({ cmd: ${js(py)}, workdir: ${js(project)}, sandbox_permissions: "require_escalated" });\ntext(r);` } },
    { timestamp: fx.iso(T - 38000), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'Script completed\nOutput:\n' }] } },
    ev(T - 30000, 'agent_message', { message: 'Done.' }),
    { timestamp: fx.iso(T - 30000), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] } },
    ev(T - 30000, 'token_count', {}),
    ev(T - 20000, 'task_complete', { root_turn_id: 'x' }),
  ], T - 20000);
  fx.codexSession(home, BUSY, [
    { timestamp: fx.iso(T - 50000), type: 'session_meta', payload: { id: BUSY, session_id: BUSY, cwd: project, originator: 'codex_vscode', source: 'vscode' } },
    ev(T - 50000, 'task_started', {}),
    { timestamp: fx.iso(T - 50000), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Still thinking' }] } },
    { timestamp: fx.iso(T - 20000), type: 'response_item', payload: { type: 'reasoning', summary: [] } },
  ], T - 20000);
  const r = S.createModel().scan(base());
  const done = find(r, 'codex:' + DONE);
  assert.deepStrictEqual(done.changes.filter((c) => c.path === note).map((c) => [c.kind, c.via]), [['shell', 'mtime']], '명령 속 절대 경로의 저장소에서 바뀐 파일을 찾는다');
  assert.deepStrictEqual([done.alive, done.status], [true, 'idle'], '턴을 마쳤으면 바로 쉼(20초 전에 끝났어도). Codex는 프로세스가 없으니 "꺼짐"이 아니라 쉼');
  const busy = find(r, 'codex:' + BUSY);
  assert.deepStrictEqual([busy.alive, busy.status], [true, 'busy'], '턴 중이고 최근에 기록했으면 작업 중');
  assert.deepStrictEqual(S.pathDirsIn(`cat ${note} https://example.invalid/a/b /`), [repo], '있는 경로의 폴더만, 주소와 뿌리는 뺀다');
});

test('Codex: 보는 기간보다 오래된 대화도 Claude처럼 목록용으로 찾는다(이 폴더는 목록 기간, 다른 폴더는 짧게), 검토 스레드는 따로 나오지 않는다', () => {
  // 11-16 사용자: 보는 기간을 30분으로 두니 1시간 전에 끝난 Codex 대화가 목록에도 보관함에도 없었다
  const H = 3600e3;
  const mk = (id, cwd, at, text, extra) => {
    const f = fx.codexSession(home, id, [
      { timestamp: fx.iso(at), type: 'session_meta', payload: { id, session_id: id, cwd, originator: 'codex_vscode', source: 'vscode', ...(extra || {}) } },
      { timestamp: fx.iso(at), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } },
      { timestamp: fx.iso(at + 1000), type: 'event_msg', payload: { type: 'task_complete' } },
    ], at);
    fs.utimesSync(f, new Date(at + 1000), new Date(at + 1000));
    return f;
  };
  const RECENT = 'c0de0000-5555-4555-8555-0000000000e1';
  const OLD = 'c0de0000-5555-4555-8555-0000000000e2';
  const ELSEWHERE = 'c0de0000-5555-4555-8555-0000000000e3';
  const REVIEW = 'c0de0000-5555-4555-8555-0000000000e4';
  const otherDir = path.join(home, 'work', 'elsewhere');
  fs.mkdirSync(otherDir, { recursive: true });
  mk(RECENT, project, now - 2 * H, 'Finished two hours ago');
  mk(OLD, project, now - 72 * H, 'Finished three days ago');
  mk(ELSEWHERE, otherDir, now - 72 * H, 'Other folder, three days ago');
  // 검토 스레드: 뿌리(OLD) 아래에 묶인다. 대화를 줄여 담은 줄뿐이라 따로 읽지 않는다
  const rv = fx.codexSession(home, REVIEW, [
    { timestamp: fx.iso(now - 72 * H), type: 'session_meta', payload: { id: REVIEW, session_id: OLD, parent_thread_id: OLD, cwd: project, originator: 'codex_vscode', source: { subagent: { other: 'guardian' } } } },
    { timestamp: fx.iso(now - 72 * H), type: 'response_item', payload: { type: 'compaction', summary: 'x'.repeat(5000) } },
  ], now - 72 * H);
  fs.utimesSync(rv, new Date(now - 72 * H), new Date(now - 72 * H));
  const r = S.createModel().scan({ ...base(), lookbackHours: 0.5, workspaceDirs: [project], listDays: 90, otherListDays: 1 });
  const recent = find(r, 'codex:' + RECENT);
  assert.ok(recent, '2시간 전에 끝난 이 폴더 대화가 목록에 있다');
  assert.deepStrictEqual([recent.metaOnly, recent.alive, recent.status, recent.title], [true, true, 'idle', 'Finished two hours ago']);
  const old = find(r, 'codex:' + OLD);
  assert.ok(old, '3일 전 이 폴더 대화도 목록용으로 있다(보관함으로 갈 수 있게)');
  assert.deepStrictEqual([old.alive, old.status], [false, null]);
  assert.ok(Math.abs(old.lastActivity - (now - 72 * H + 1000)) < 2000, '마지막 활동은 기록 시각');
  assert.ok(!find(r, 'codex:' + ELSEWHERE), '다른 폴더 대화는 짧은 기간(1일)만');
  assert.ok(!find(r, 'codex:' + REVIEW), '검토 스레드는 따로 나오지 않는다');
  const wide = S.createModel().scan({ ...base(), lookbackHours: 0.5, workspaceDirs: [project], listDays: 90, otherListDays: 14 });
  assert.ok(find(wide, 'codex:' + ELSEWHERE), '다른 폴더 기간을 늘리면 나온다');
});

test('Codex: 며칠 전에 시작해 지금도 쓰는 세션을 찾는다(기록은 시작한 날 폴더에 있다)', () => {
  const LONG = 'c0de0000-3333-4333-8333-00000000cccc';
  const f = path.join(project, 'cx-long.txt');
  fx.codexSession(home, LONG, [
    { timestamp: fx.iso(now - 10 * 24 * 60 * MIN), type: 'session_meta', payload: { id: LONG, session_id: LONG, cwd: project, originator: 'codex_vscode', source: 'vscode' } },
    { timestamp: fx.iso(now - 10 * 24 * 60 * MIN), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'A long running job' }] } },
    // 지금도 쓰는 중: 마지막 기록이 방금(30초 전). Codex는 파일 시각이 아니라 기록 시각으로 작업 중을 본다
    { timestamp: fx.iso(now - 30 * 1000), type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'long_1', name: 'exec', input: `text(await tools.apply_patch(${JSON.stringify(`*** Begin Patch\n*** Add File: ${f}\n+x\n*** End Patch`)}));` } },
    { timestamp: fx.iso(now - 30 * 1000 + 300), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'long_1', output: [{ type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }] } },
  ], now - 10 * 24 * 60 * MIN);
  const s = find(S.createModel().scan(base()), 'codex:' + LONG);
  assert.ok(s, '열흘 전 폴더에 있어도 오늘 바뀐 기록이면 찾아야 함');
  assert.deepStrictEqual([s.title, s.status, s.changes.filter((c) => c.path === f).length], ['A long running job', 'busy', 1]);
});

test('새 세션은 다음 확인 때 바로 보인다(30초 주기를 기다리지 않음)', () => {
  const model = S.createModel();
  model.scan({ ...base(), force: false });
  const NEWCX = 'c0de0000-4444-4444-8444-00000000dddd';
  fx.codexSession(home, NEWCX, [
    { timestamp: fx.iso(Date.now()), type: 'session_meta', payload: { id: NEWCX, session_id: NEWCX, cwd: project, originator: 'codex_exec', source: 'exec' } },
    { timestamp: fx.iso(Date.now()), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Brand new codex session' }] } },
  ], Date.now());
  const NEWCL = 'c1a0de00-5555-4555-8555-00000000eeee';
  fx.claudeSession(home, project, NEWCL, [rec.user(project, Date.now(), 'Brand new claude session')]);
  fx.registerSession(home, process.ppid, NEWCL, { status: 'busy', cwd: project, name: 'demo-new', nameSource: 'derived' });
  const r = model.scan({ ...base(), force: false });
  assert.ok(find(r, 'codex:' + NEWCX), '새 Codex 세션');
  assert.ok(find(r, NEWCL) && find(r, NEWCL).changes, '새 Claude 세션');
  fx.registerSession(home, process.ppid, SID_B, { status: 'idle', cwd: project, name: 'demo-b2', nameSource: 'derived' });
});

test('Claude Code가 만든 git worktree 세션은 저장소 이름으로 묶는다', () => {
  const sid = 'c1a0de00-6666-4666-8666-00000000ffff';
  const wt = path.join(project, '.claude', 'worktrees', 'fix-login-ab12cd');
  fs.mkdirSync(wt, { recursive: true });
  fx.claudeSession(home, wt, sid, [rec.user(wt, now - 3 * MIN, 'Work in a worktree'), rec.aiTitle(sid, 'Worktree job')]);
  const s = find(S.createModel().scan(base()), sid);
  assert.deepStrictEqual([s.project, s.worktree, s.cwd], [path.basename(project), 'fix-login-ab12cd', wt]);
});

test('스크립트로 고친 파일: 명령이 돈 시간대에 바뀐(커밋 안 된) 파일을 추정으로 넣는다', (t) => {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { t.skip('git 없음'); return; }
  const repo = path.join(home, 'work', 'script-repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
  const tracked = path.join(repo, 'src', 'patched.js');     // 스크립트가 고친 파일
  const fresh = path.join(repo, 'generated.txt');            // 스크립트가 새로 만든 파일
  const before = path.join(repo, 'src', 'earlier.js');       // 명령보다 먼저 바뀐 파일(이 명령 탓이 아님)
  const byEdit = path.join(repo, 'src', 'edited.js');        // 같은 때 다른 세션이 편집 도구로 고친 파일(이미 설명됨)
  const whileReading = path.join(repo, 'src', 'reading.js'); // 읽기만 하는 명령이 도는 동안 바뀐 파일
  const ignored = path.join(repo, 'out.log');                // .gitignore 에 걸린 파일
  for (const f of [tracked, before, byEdit, whileReading]) fs.writeFileSync(f, 'v1\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '*.log\n');
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'seed');

  const T = Date.now();
  const at = (f, ms) => { fs.writeFileSync(f, 'v2 ' + ms + '\n'); fs.utimesSync(f, new Date(ms), new Date(ms)); };
  at(before, T - 120000);
  at(tracked, T - 40000);
  at(byEdit, T - 39000);
  at(ignored, T - 38000);
  at(whileReading, T - 10000);
  fs.writeFileSync(fresh, 'new\n'); // 지금 만들어짐(둘째 스크립트 명령이 도는 시간대)
  const SID_S = '5c219700-aaaa-4aaa-8aaa-000000000001';
  const SID_E = '5c219700-bbbb-4bbb-8bbb-000000000002';
  fx.claudeSession(home, repo, SID_S, [
    rec.user(repo, T - 70000, 'Patch things with a script'),
    // 세션의 작업 폴더는 다른 곳이고 명령이 "cd <저장소> &&"로 들어가서 고친다
    rec.toolUse(project, T - 60000, 'tu_py', 'Bash', { command: `cd ${repo} && python3 - <<'PY'\nopen('src/patched.js','w').write('v2')\nPY`, description: 'Patch with python' }),
    rec.toolResult(T - 30000, 'tu_py', rec.bashResult({})),
    rec.toolUse(repo, T - 15000, 'tu_cat', 'Bash', { command: 'cat src/reading.js | head -3', description: 'Look at a file' }),
    rec.toolResult(T - 5000, 'tu_cat', rec.bashResult({})),
    rec.toolUse(repo, T - 2000, 'tu_gen', 'Bash', { command: 'node scripts/gen.js', description: 'Generate a file' }),
    rec.toolResult(Date.now() + 500, 'tu_gen', rec.bashResult({})),
  ]);
  fx.claudeSession(home, repo, SID_E, [
    rec.user(repo, T - 50000, 'Edit with the tool'),
    rec.toolUse(repo, T - 39500, 'tu_e', 'Edit', { file_path: byEdit, old_string: 'v1', new_string: 'v2' }),
    rec.toolResult(T - 39000, 'tu_e', rec.editResult(byEdit, 'v1\n', 'v1', 'v2')),
  ]);
  const r = S.createModel().scan(base());
  const s = find(r, SID_S);
  const got = (p) => s.changes.filter((c) => c.path === p).map((c) => [c.kind, c.via, c.created]);
  assert.deepStrictEqual(got(tracked), [['shell', 'mtime', false]], '스크립트가 고친 파일');
  assert.deepStrictEqual(got(fresh), [['shell', 'mtime', true]], '스크립트가 만든 파일은 새 파일로');
  assert.deepStrictEqual(got(before), [], '명령보다 먼저 바뀐 파일은 넣지 않는다');
  assert.deepStrictEqual(got(byEdit), [], '다른 세션의 편집 기록으로 설명되는 파일은 넣지 않는다');
  assert.deepStrictEqual(got(whileReading), [], '읽기만 하는 명령이 도는 동안 바뀐 파일은 넣지 않는다');
  assert.deepStrictEqual(got(ignored), [], 'gitignore 된 파일은 넣지 않는다');
  assert.ok(find(r, SID_E).changes.some((c) => c.path === byEdit && c.kind === 'edit'));
  assert.deepStrictEqual([S.looksReadOnly('git status --short; ls | head'), S.looksReadOnly('echo hi > a.txt'), S.looksReadOnly('npm test')], [true, false, false]);
});

test('불러온 세션: 보는 기간 밖이어도 그 세션의 마지막 작업 구간 변경을 읽는다', () => {
  const sid = '91aaed00-cccc-4ccc-8ccc-000000000003';
  const old = now - 3 * 24 * 60 * MIN;
  const f = path.join(project, 'long-ago.js');
  const file = fx.claudeSession(home, project, sid, [
    rec.user(project, old - 5 * MIN, 'Work from three days ago'),
    rec.aiTitle(sid, 'Three days ago'),
    rec.toolUse(project, old - 2 * MIN, 'tu_old', 'Write', { file_path: f, content: 'x\n' }),
    rec.toolResult(old - 2 * MIN + 400, 'tu_old', rec.writeResult(f, 'x\n')),
    rec.user(project, old, 'thanks'),
  ]);
  fs.utimesSync(file, new Date(old + 1000), new Date(old + 1000));
  const model = S.createModel();
  const opts = { ...base(), listDays: 14, workspaceDirs: [project] };
  const listed = find(model.scan(opts), sid);
  assert.deepStrictEqual([listed.metaOnly, listed.changes.length], [true, 0], '평소에는 목록에만 보인다');
  const loaded = find(model.scan({ ...opts, pinned: { [sid]: old - 60 * MIN } }), sid);
  assert.deepStrictEqual([loaded.metaOnly, loaded.pinned, loaded.changes.map((c) => c.path)], [false, true, [f]], '불러오면 변경이 나온다');
  assert.ok(!find(model.scan({ ...opts, pinned: { [sid]: old - 60 * MIN } }), SID_B).pinned, '다른 세션은 그대로');
});

test('겹침: 같은 파일을 두 세션이 고치면 알려 준다(상대가 열려 있거나 커밋 전일 때만)', (t) => {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { t.skip('git 없음'); return; }
  const repo = path.join(home, 'work', 'overlap-repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
  const dirtyFile = path.join(repo, 'dirty.js');   // 둘 다 고쳤고 아직 커밋 전
  const cleanFile = path.join(repo, 'clean.js');   // 둘 다 고쳤지만 커밋까지 끝남(순서대로 일한 것)
  const guessFile = path.join(repo, 'guess.js');   // 한쪽은 셸 추정뿐
  for (const f of [dirtyFile, cleanFile, guessFile]) fs.writeFileSync(f, 'v1\n');
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'seed');
  fs.writeFileSync(dirtyFile, 'v2\n');
  fs.writeFileSync(guessFile, 'v2\n');
  const S1 = '0e71a900-1111-4111-8111-000000000001';
  const S2 = '0e71a900-2222-4222-8222-000000000002';
  const edit = (id, f, ts) => [rec.toolUse(repo, ts - 400, id, 'Edit', { file_path: f, old_string: 'v1', new_string: 'v2' }), rec.toolResult(ts, id, rec.editResult(f, 'v1\n', 'v1', 'v2'))];
  fx.claudeSession(home, repo, S1, [rec.user(repo, now - 30 * MIN, 'first worker'), rec.aiTitle(S1, 'First worker'),
    ...edit('a1', dirtyFile, now - 20 * MIN), ...edit('a2', cleanFile, now - 19 * MIN), ...edit('a3', guessFile, now - 18 * MIN)]);
  fx.claudeSession(home, repo, S2, [rec.user(repo, now - 15 * MIN, 'second worker'), rec.aiTitle(S2, 'Second worker'),
    ...edit('b1', dirtyFile, now - 10 * MIN), ...edit('b2', cleanFile, now - 9 * MIN),
    rec.toolUse(repo, now - 8 * MIN, 'b3', 'Bash', { command: `echo x >> ${guessFile}`, description: 'append' }), rec.toolResult(now - 8 * MIN + 300, 'b3', rec.bashResult({}))]);
  const r = S.createModel().scan(base());
  const ov = (sid) => Object.fromEntries(find(r, sid).overlaps.map((o) => [path.basename(o.path), o.with.map((w) => w.title)]));
  assert.deepStrictEqual(ov(S1), { 'dirty.js': ['Second worker'] }, '커밋 전인 파일만 겹침(커밋된 파일·추정뿐인 파일은 아님)');
  assert.deepStrictEqual(ov(S2), { 'dirty.js': ['First worker'] });
});

test('하위 에이전트: 기록이 방금까지 자란 것만 작업 중으로 센다', () => {
  const sid = '5ab00000-1111-4111-8111-000000000001';
  fx.claudeSession(home, project, sid, [rec.user(project, now - 3 * MIN, 'use helpers'), rec.aiTitle(sid, 'With helpers')]);
  const live = fx.subagentSession(home, project, sid, 'agent-live', [rec.toolUse(project, now - 5000, 'sl', 'Bash', { command: 'ls', description: 'List' })]);
  const done = fx.subagentSession(home, project, sid, 'agent-done', [rec.toolUse(project, now - 5 * MIN, 'sd', 'Bash', { command: 'ls', description: 'List' })]);
  fs.utimesSync(done, new Date(now - 5 * MIN), new Date(now - 5 * MIN));
  assert.ok(live);
  assert.deepStrictEqual(find(S.createModel().scan(base()), sid).subagents, { total: 2, active: 1 });
});

test('대화 내용으로 찾기: 내가 쓴 말만 모아 두고, 기록이 자란 만큼만 더 읽는다', () => {
  const sid = '5ea4c000-1111-4111-8111-000000000001';
  const multi = (ts, text) => ({ parentUuid: null, isSidechain: false, type: 'user', message: { role: 'user', content: [{ type: 'text', text: '<browser_instruction>do not find me zebra</browser_instruction>' }, { type: 'text', text }] }, cwd: project, timestamp: fx.iso(ts) });
  const file = fx.claudeSession(home, project, sid, [
    rec.user(project, now - 50 * MIN, 'Please fix the pagination bug in the orders table'),
    rec.aiTitle(sid, 'Orders pagination'),
    multi(now - 40 * MIN, '주문 목록 정렬이 이상해 고쳐줘'),
    { ...rec.user(project, now - 39 * MIN, 'system inserted pagination note'), isMeta: true },
    rec.toolUse(project, now - 38 * MIN, 'tq', 'Bash', { command: 'echo pagination', description: 'pagination' }),
    rec.toolResult(now - 38 * MIN + 200, 'tq', rec.bashResult({ stdout: 'pagination' })),
  ]);
  const indexFile = path.join(home, 'prompt-index.json');
  const ix = S.createPromptIndex();
  const hit = ix.search('pagination orders', { indexFile });
  assert.deepStrictEqual(hit.results.filter((x) => x.sid === sid).map((x) => [x.title, x.snippet]), [['Orders pagination', 'Please fix the pagination bug in the orders table']], '내가 쓴 말만(도구 결과·시스템이 넣은 글 제외), 낱말은 모두 들어 있어야 함');
  assert.strictEqual(ix.search('정렬이 이상해', { indexFile }).results.filter((x) => x.sid === sid).length, 1, '둘째 글 조각에 있는 말도 찾는다');
  assert.strictEqual(ix.search('zebra', { indexFile }).total, 0, '도구가 끼워 넣은 안내문은 찾지 않는다');
  assert.strictEqual(ix.search('inserted pagination note', { indexFile }).total, 0, '시스템이 끼워 넣은 글(isMeta)은 찾지 않는다');
  assert.strictEqual(ix.search('pagination nothinglikethis', { indexFile }).total, 0);
  // 기록이 자라면 그만큼만 더 읽고, 저장해 둔 색인은 다음에 다시 쓴다
  fs.appendFileSync(file, JSON.stringify(rec.user(project, Date.now(), 'now add an export button')) + '\n');
  const more = ix.search('export button', { indexFile });
  assert.strictEqual(more.results.filter((x) => x.sid === sid).length, 1);
  assert.ok(more.stats.bytes > 0 && more.stats.bytes < 400, '덧붙은 줄만 읽어야 함: ' + more.stats.bytes);
  // 색인 파일은 2분에 한 번만 다시 쓴다: 방금 덧붙은 줄은 아직 파일에 없어서, 새로 띄운 색인은 그 줄만 다시 읽는다(처음부터 다 읽지 않는다)
  const again = S.createPromptIndex().search('export button', { indexFile });
  assert.deepStrictEqual([again.results.filter((x) => x.sid === sid).length, again.stats.bytes], [1, more.stats.bytes], '저장한 색인 + 덧붙은 줄만');
  // 저장 간격이 지나면 다시 쓰고, 그 뒤에 띄운 색인은 아무것도 다시 읽지 않는다
  const ix2 = S.createPromptIndex();
  ix2.search('export button', { indexFile, saveEveryMs: 0 });
  const third = S.createPromptIndex().search('export button', { indexFile });
  assert.deepStrictEqual([third.results.filter((x) => x.sid === sid).length, third.stats.bytes], [1, 0], '저장한 색인을 다시 쓴다');
});

test('대화 내용으로 찾기: 그 차례의 마지막 답도 2,000자까지 찾고, 답에서 찾으면 답과 내 말을 함께 준다', () => {
  const sid = '5ea4c000-1111-4111-8111-0000000000a2';
  const ans = (ts, text) => ({ parentUuid: null, isSidechain: false, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, cwd: project, timestamp: fx.iso(ts) });
  const long = 'x'.repeat(2100) + ' beyondlimit';
  fx.claudeSession(home, project, sid, [
    rec.user(project, now - 30 * MIN, 'how do I restart the worker'),
    ans(now - 29 * MIN, 'Checking first.'),
    ans(now - 28 * MIN, '## Fix\nRun `systemctl --user restart quokka-worker` then check the log.'),
    rec.user(project, now - 20 * MIN, 'and the long one'),
    ans(now - 19 * MIN, long),
  ]);
  const indexFile = path.join(home, 'prompt-index-ans.json');
  const ix = S.createPromptIndex();
  const r = ix.search('quokka-worker', { indexFile }).results.filter((x) => x.sid === sid);
  assert.strictEqual(r.length, 1, '마지막 답에 있는 낱말');
  assert.ok(r[0].inAnswer && /systemctl --user restart quokka-worker/.test(r[0].snippet) && r[0].said === 'how do I restart the worker');
  assert.strictEqual(ix.search('checking first', { indexFile }).results.filter((x) => x.sid === sid).length, 0, '중간 답은 남기지 않는다');
  const mixed = ix.search('restart quokka-worker', { indexFile }).results.filter((x) => x.sid === sid);
  assert.strictEqual(mixed.length, 1, '내 말과 답에 나뉘어 있어도 찾는다');
  assert.strictEqual(ix.search('beyondlimit', { indexFile }).results.filter((x) => x.sid === sid).length, 0, '2,000자 뒤는 남기지 않는다');
  const plain = ix.search('restart the worker', { indexFile }).results.filter((x) => x.sid === sid);
  assert.deepStrictEqual([plain.length, plain[0].inAnswer], [1, false], '내 말에 다 있으면 내 말을 보여 준다');
  // 세션마다 한 줄로 묶은 것: 가장 최근에 찾은 곳(답)과 찾은 곳 수
  const grouped = ix.search('the', { indexFile });
  const g = grouped.sessions.filter((x) => x.sid === sid);
  assert.deepStrictEqual([g.length, g[0].hits, g[0].snippet], [1, 2, 'and the long one'], '같은 세션의 두 물음은 한 줄, 가장 최근 것을 보여 준다');
  assert.ok(grouped.sessionTotal <= grouped.total && grouped.sessions.length === grouped.sessionTotal);
  const said = ix.recent([sid], { indexFile }).results.find((x) => x.text === 'how do I restart the worker');
  assert.strictEqual(said.reply, 'Fix', '보드의 답 첫 줄은 마지막 답에서 뽑는다(머리표 등은 뺀다)');
});

