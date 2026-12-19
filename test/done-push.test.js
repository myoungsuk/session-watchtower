'use strict';
// 차례가 끝났을 때 오는 휴대폰 알림(0.63.1). Stop 훅이 남긴 'dialog:done' 표시로 생긴 대기는 "답 끝남"으로 알리고,
// 본문은 마지막 도구 이름이 아니라 마지막 대답의 첫 줄을 싣는다. 표시 뒤에 기록이 다시 쌓였으면(사용자가 이미 답함) 보내지 않는다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../scanner.js');
const B = require('../board/lib/board.js');
const T = require('../board/lib/transcript.js');
const { createBoardServer } = require('../board/lib/board-server.js');
const { createNotifier } = require('../board/lib/push.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-done-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// 12-19 집 PC: 명령 속 https://huggingface.co/… 를 경로로 보고 \\huggingface.co\… (네트워크 공유)를 stat 해서
// 한 번에 20 ~ 44초씩 멈췄다. 그동안 보드 읽기가 멈춰 알림이 3분 늦었다
test('명령 속 주소(https://호스트/…)와 네트워크 경로는 stat 하지 않는다', () => {
  const seen = [];
  const orig = fs.statSync;
  fs.statSync = function (p, ...a) { seen.push(String(p)); return orig.call(fs, p, ...a); };
  try {
    S.pathDirsIn('curl -L https://huggingface.co/k2-fsa/model/resolve/main/a.onnx -o x && git clone https://github.com/k2-fsa/sherpa-onnx //nas/share/x');
  } finally { fs.statSync = orig; }
  assert.deepStrictEqual(seen.filter((p) => /^(\\\\|\/\/)/.test(p)), [], '네트워크 경로를 묻지 않는다: ' + seen.join(', '));
});

test("Stop 훅 표시('dialog:done')로 생긴 대기는 끝남으로 표시된다", () => {
  const dir = path.join(tmp, 'markers');
  fs.mkdirSync(dir, { recursive: true });
  const sid = 'done-sid';
  const name = require('crypto').createHash('sha256').update(sid).digest('hex').slice(0, 12) + '.pending';
  fs.writeFileSync(path.join(dir, name), 'dialog:done');
  const m = S.attentionMarker(dir, sid);
  const st = S.applyMarker({ sid, alive: true, status: 'idle' }, m, m.mtimeMs - 1000);
  assert.strictEqual(st.status, 'waiting');
  assert.strictEqual(st.waitingDone, true);
  fs.writeFileSync(path.join(dir, name), 'AskUserQuestion');
  const q = S.applyMarker({ sid, alive: true, status: 'idle' }, S.attentionMarker(dir, sid), 0);
  assert.ok(!q.waitingDone, '실제 질문은 끝남이 아니다');
});

function transcript(file, lines) {
  fs.writeFileSync(file, lines.map((o) => JSON.stringify(o)).join('\n') + '\n');
}
const at = (s) => new Date(Date.UTC(2026, 11, 19, 5, 30, s)).toISOString();

test('마지막 말: 도구를 쓴 뒤 대답으로 끝난 차례는 대답의 첫 줄(마크다운 걷음)을 준다', () => {
  const f = path.join(tmp, 'words.jsonl');
  transcript(f, [
    { type: 'user', timestamp: at(0), message: { role: 'user', content: '폰 설정 해 줘' } },
    { type: 'assistant', timestamp: at(1), message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'mcp__agent-vscreen__vscreen_done', input: {} }] } },
    { type: 'user', timestamp: at(2), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    { type: 'assistant', timestamp: at(3), message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '### 할 일: 없음 — 보드 알림 **폰 설정**을 마쳤습니다\n\n**1. 설정**\n\n본문\n\n**다음:** 없음' }] } },
  ]);
  const w = T.lastWords(f);
  assert.strictEqual(w.firstLine, '할 일: 없음 — 보드 알림 폰 설정을 마쳤습니다');
});

const words = { question: '', tool: { name: 'mcp__agent-vscreen__vscreen_done', text: '' }, lastLine: '다음: 없음', firstLine: '할 일: 없음 — 폰 설정을 마쳤습니다', turn: null };
function session(over) {
  return { sid: 'lead', alive: true, status: 'waiting', waitingFor: 'input needed', waitingDone: true, statusSince: 1000, lastActivity: 900, title: '대장 세션', file: path.join(tmp, 'lead.jsonl'), changes: [], ...over };
}

test('대기 목록: 끝남 대기는 kind done, 글은 도구 이름이 아니라 대답 첫 줄. 실제 질문·승인은 그대로', () => {
  const ctx = { now: 2000, closedHours: 6, label: 'PC', lastWords: () => words };
  const st = B.buildState([session()], ctx);
  assert.deepStrictEqual([st.attention[0].kind, st.attention[0].text], ['done', '할 일: 없음 — 폰 설정을 마쳤습니다']);
  const q = B.buildState([session({ waitingDone: false })], ctx);
  assert.strictEqual(q.attention[0].kind, 'question');
  const p = B.buildState([session({ waitingDone: false, waitingFor: 'permission prompt' })], ctx);
  assert.strictEqual(p.attention[0].kind, 'permission');
});

test('알림 지연은 기다리기 시작한 때(표시 시각)부터 센다: 늦게 알아챘으면 지연을 다시 기다리지 않는다', () => {
  const n = createNotifier({ delayMs: 1000, gapMs: 0 });
  n.step(new Map(), 10000);
  // 표시는 9000에 생겼는데 10000에 처음 봄 → 이미 1초 지남
  assert.strictEqual(n.step(new Map([['a:9000', 9000]]), 10000), true);
  // 방금 생긴 표시는 지연만큼 기다린다
  assert.strictEqual(n.step(new Map([['b:10000', 10000]]), 10100), false);
  assert.strictEqual(n.step(new Map([['b:10000', 10000]]), 11000), true);
});

// 보드 서버: 읽기 결과를 넣고 보내는 알림을 받아 본다
function server(stateDir) {
  const sent = [];
  const push = { list: () => [{ id: 'dev' }], sendAll: (live, only, payload) => { sent.push(payload); return Promise.resolve({ results: [], removed: 0 }); } };
  let feed = null;
  const srv = createBoardServer({ stateDir, groupsFile: path.join(stateDir, 'g.json'), archiveFile: path.join(stateDir, 'a.json'), registryDir: path.join(stateDir, 'reg'), pushDelayS: 1, closedHours: 6, label: 'PC', peers: [] },
    { feed: (cb) => { feed = cb; }, push, scanner: S, log: { info() {}, error() {} }, remotes: { list: () => [], states: () => Promise.resolve([]) } });
  const give = async (sessions) => { feed({ sessions, at: Date.now() }); await new Promise((r) => setTimeout(r, 50)); };
  return { sent, give, srv };
}

test('끝남 알림: 표시 시각부터 1초 지났으면 처음 본 읽기에서 바로 보내고, 제목·본문·kind를 싣는다', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'b1-'));
  const file = path.join(dir, 'lead.jsonl');
  transcript(file, [{ type: 'assistant', timestamp: at(3), message: { id: 'm', role: 'assistant', content: [{ type: 'text', text: '### 할 일: 없음 — 끝냈습니다\n\n**다음:** 없음' }] } }]);
  const since = Date.now() - 2000;
  fs.utimesSync(file, new Date(since - 3000), new Date(since - 3000));
  const { sent, give } = server(dir);
  await give([]);
  await give([session({ file, statusSince: since, lastActivity: since - 3000 })]);
  assert.strictEqual(sent.length, 1, '두 번째 읽기를 기다리지 않는다');
  assert.deepStrictEqual([sent[0].akind, sent[0].done, sent[0].n, sent[0].text], ['done', 1, 1, '할 일: 없음 — 끝냈습니다']);
});

test('끝남 알림: 표시 뒤로 기록이 다시 쌓였으면(사용자가 이미 답함) 보내지 않는다', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'b2-'));
  const file = path.join(dir, 'lead.jsonl');
  transcript(file, [{ type: 'user', timestamp: at(9), message: { role: 'user', content: '다음 일' } }]);
  const since = Date.now() - 20000;
  const { sent, give } = server(dir);
  await give([]);
  // 읽기 결과는 아직 대기(읽기가 늦었음)지만, 기록 파일은 표시보다 20초 뒤에 바뀜
  await give([session({ file, statusSince: since, lastActivity: since - 3000 })]);
  await new Promise((r) => setTimeout(r, 1100));
  await give([session({ file, statusSince: since, lastActivity: since - 3000 })]);
  assert.strictEqual(sent.length, 0);
});

// 휴대폰 서비스 워커(sw.js)가 띄우는 글: 끝남은 "답 끝남", 승인·질문은 예전 글
test('휴대폰 알림 글: 끝남은 "답 끝남"·"답이 끝난 세션 n개", 질문은 "답을 기다리는 세션 n개" 그대로', () => {
  const vm = require('vm');
  const shown = [];
  const box = { self: { addEventListener() {}, registration: { showNotification: (title, o) => { shown.push([title, o.body]); return Promise.resolve(); } }, navigator: { language: 'ko' } } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'board', 'public', 'sw.js'), 'utf8'), box);
  const T = (ko, ...a) => ko.replace(/\{(\d)\}/g, (m, i) => String(a[i]));
  const base = { v: 1, kind: 'wait', label: 'PC', n: 1, sid: 's', title: '대장 세션', at: 1 };
  box.showPayload({ ...base, done: 1, akind: 'done', text: '할 일: 없음 — 끝냈습니다' }, { names: true }, T);
  box.showPayload({ ...base, done: 1, akind: 'done' }, { names: false }, T);
  box.showPayload({ ...base, done: 0, akind: 'question', text: '어느 쪽으로 할까요?' }, { names: true }, T);
  box.showPayload({ ...base, n: 2, done: 1, akind: 'done' }, { names: false }, T);
  assert.deepStrictEqual(shown, [
    ['대장 세션 · 답 끝남', '할 일: 없음 — 끝냈습니다'],
    ['세션 보드 · PC', '답이 끝난 세션 1개'],
    ['대장 세션', '어느 쪽으로 할까요?'],
    ['세션 보드 · PC', '답을 기다리는 세션 2개'],
  ]);
});
