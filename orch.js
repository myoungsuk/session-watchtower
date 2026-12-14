#!/usr/bin/env node
'use strict';
// 대장 오케스트레이션: 대장 Claude 세션이 일꾼 세션을 열고, 일을 적고, 닫는 명령(wt-orch)과 장부.
// 이 파일은 두 곳에서 쓴다.
//  1) 명령: 대장·일꾼 세션이 Bash로 부른다. 부른 세션은 CLAUDE_CODE_SESSION_ID로 안다.
//  2) 모듈: 확장(extension.js)이 요청을 받아 일꾼을 열고 장부에 적을 때 같은 함수를 쓴다.
// 일꾼을 여는 일(탭 열기)은 VS Code 안에서만 되므로, 명령은 요청 파일을 쓰고 확장의 답 파일을 기다린다.
// 대장과 일꾼 사이의 말(지시·끝 보고·깨우기)은 Claude Code의 SendMessage가 맡는다. 이 파일은 장부와 열기·닫기만 한다.
// 공유 폴더: ~/.claude/session-watchtower/orch/{requests,responses,ledgers}. 장부는 대장마다 파일 하나(ledgers/<대장 세션>.json).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_WORKERS = 3;
const REQUEST_MS = 2 * 60 * 1000; // 확장이 이보다 오래된 요청은 버린다
const WAIT_MS = 4 * 60 * 1000; // 명령이 확장의 답을 기다리는 시간(첫 답 받기 + 탭 열기)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[0-9a-z]+\])?$/;
const TITLE_MAX = 80;
const END_STATES = ['done', 'failed', 'blocked'];

const rootDir = (home) => path.join(home || os.homedir(), '.claude', 'session-watchtower', 'orch');
const dirOf = (name, home) => path.join(rootDir(home), name);
const ledgerFile = (leader, home) => path.join(dirOf('ledgers', home), leader + '.json');
const oneLine = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// 장부 잠금: 폴더 만들기로 잡는다(대장·일꾼 명령과 확장 창 여럿이 같은 장부를 고친다). 30초 넘은 잠금은 죽은 것으로 본다
function withLockSync(file, fn) {
  const lock = file + '.lock';
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const until = Date.now() + 10000;
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 30000) { fs.rmdirSync(lock); continue; } } catch { continue; }
      if (Date.now() > until) throw new Error('the task list is locked by another process; try again');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  try { return fn(); } finally { try { fs.rmdirSync(lock); } catch { /* 이미 없음 */ } }
}

function emptyLedger(leader) { return { v: 1, leader, leaderName: '', workers: [], tasks: [] }; }

function readLedger(leader, home) {
  try {
    const d = JSON.parse(fs.readFileSync(ledgerFile(leader, home), 'utf8'));
    if (!d || d.leader !== leader) return emptyLedger(leader);
    return { v: 1, leader, leaderName: String(d.leaderName || ''), workers: Array.isArray(d.workers) ? d.workers : [], tasks: Array.isArray(d.tasks) ? d.tasks : [] };
  } catch { return emptyLedger(leader); }
}

// 장부 고치기: 잠근 뒤 새로 읽고 fn이 고친 것을 쓴다. fn이 false를 돌려주면 쓰지 않는다
function updateLedger(leader, home, fn) {
  const file = ledgerFile(leader, home);
  return withLockSync(file, () => {
    const d = readLedger(leader, home);
    const res = fn(d);
    if (res === false) return d;
    writeJsonAtomic(file, d);
    return d;
  });
}

function listLedgers(home) {
  let names = [];
  try { names = fs.readdirSync(dirOf('ledgers', home)); } catch { return []; }
  return names.filter((n) => /\.json$/.test(n) && UUID_RE.test(n.slice(0, -5))).map((n) => readLedger(n.slice(0, -5), home));
}

const openWorkers = (d) => d.workers.filter((w) => !w.closedAt);

// 이 세션이 아직 열린 일꾼으로 적힌 장부(대장 장부). 일꾼은 일꾼을 열지 못한다
function ledgerOfWorker(sid, home) {
  return listLedgers(home).find((d) => d.workers.some((w) => w.sid === sid && !w.closedAt)) || null;
}

// Claude Code가 ~/.claude/sessions/<pid>.json에 적는 살아 있는 세션 정보(이름·상태)
function liveSessions(home) {
  const dir = path.join(home || os.homedir(), '.claude', 'sessions');
  const out = new Map();
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue; // .key 파일은 읽지 않는다
    let s;
    try { s = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { continue; }
    if (!s || !UUID_RE.test(String(s.sessionId || ''))) continue;
    let alive = false;
    try { process.kill(Number(s.pid), 0); alive = true; } catch (e) { alive = !!(e && e.code === 'EPERM'); }
    if (!alive) continue;
    out.set(s.sessionId, { name: String(s.name || ''), status: String(s.status || ''), waitingFor: String(s.waitingFor || ''), cwd: String(s.cwd || '') });
  }
  return out;
}

function stateText(live, w) {
  if (w.closedAt) return 'closed';
  if (w.pending) return 'opening';
  const s = live.get(w.sid);
  if (!s) return 'not running';
  return s.status === 'waiting' ? `waiting (${s.waitingFor || 'input'})` : s.status || 'running';
}

// 이름·제목·세션 ID 앞부분으로 일꾼 찾기
function findWorker(d, key) {
  const k = oneLine(key, 200);
  if (!k) return null;
  const open = d.workers.filter((w) => !w.closedAt && !w.pending);
  return open.find((w) => w.sid === k || w.name === k || w.title === k)
    || (k.length >= 6 ? open.find((w) => w.sid.startsWith(k)) : null)
    || null;
}

// ---------- 확장이 쓰는 함수 ----------
// 열기 요청 검사(확장이 일꾼을 만들기 전에 부른다). 문제가 있으면 사람이 읽을 이유를, 없으면 ''를 돌려준다
function checkOpen(req, home, maxWorkers) {
  if (!req || !UUID_RE.test(String(req.leader || ''))) return 'the request has no valid leader session';
  if (!MODEL_ID_RE.test(String(req.model || ''))) return 'invalid model name';
  if (!oneLine(req.title, TITLE_MAX)) return 'the worker needs a title';
  if (ledgerOfWorker(req.leader, home)) return 'a worker session cannot open workers of its own';
  const d = readLedger(req.leader, home);
  const max = Math.max(1, Math.min(MAX_WORKERS, Number(maxWorkers) || MAX_WORKERS));
  if (openWorkers(d).length >= max) return `this leader already has ${max} open workers; reuse one or close one first`;
  const t = oneLine(req.title, TITLE_MAX);
  if (openWorkers(d).some((w) => w.title === t)) return `a worker named "${t}" is already open; pick another title`;
  return '';
}

// 자리 잡기: 세지 않은 채 두 요청이 함께 들어와 한도를 넘지 않게, 잠근 장부에서 세고 바로 자리를 적는다. 막히면 이유를 돌려준다
function reserveWorker(leader, home, id, title, maxWorkers) {
  const max = Math.max(1, Math.min(MAX_WORKERS, Number(maxWorkers) || MAX_WORKERS));
  let why = '';
  updateLedger(leader, home, (d) => {
    // 10분 넘게 남은 자리(창이 꺼지는 등으로 끝을 못 본 것)는 버린다
    d.workers = d.workers.filter((w) => !(w.pending && Date.now() - w.openedAt > 10 * 60 * 1000));
    if (openWorkers(d).length >= max) { why = `this leader already has ${max} open workers; reuse one or close one first`; return false; }
    if (openWorkers(d).some((w) => w.title === title)) { why = `a worker named "${title}" is already open; pick another title`; return false; }
    d.workers.push({ sid: 'pending:' + id, name: title, title, model: '', cwd: '', openedAt: Date.now(), closedAt: 0, pending: true });
    return undefined;
  });
  return why;
}

function dropReservation(leader, home, id) {
  return updateLedger(leader, home, (d) => {
    const n = d.workers.length;
    d.workers = d.workers.filter((w) => w.sid !== 'pending:' + id);
    return d.workers.length === n ? false : undefined;
  });
}

// 자리를 실제 일꾼으로 바꾼다(자리가 없으면 새로 적는다)
function recordWorker(leader, home, w, id) {
  return updateLedger(leader, home, (d) => {
    if (w.leaderName) d.leaderName = w.leaderName;
    d.workers = d.workers.filter((x) => x.sid !== 'pending:' + id);
    d.workers.push({ sid: w.sid, name: w.name || w.title, title: w.title, model: w.model, cwd: w.cwd || '', openedAt: Date.now(), closedAt: 0 });
  });
}

function markClosed(leader, home, sid) {
  return updateLedger(leader, home, (d) => {
    const w = d.workers.find((x) => x.sid === sid && !x.closedAt);
    if (!w) return false;
    w.closedAt = Date.now();
  });
}

// 요청 파일 읽기(확장). 오래됐거나 깨진 요청은 지운다
function pendingRequests(home) {
  const dir = dirOf('requests', home);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    const f = path.join(dir, n);
    if (!/^[0-9a-f]{16}\.json$/.test(n)) {
      try { if (Date.now() - fs.statSync(f).mtimeMs > REQUEST_MS) fs.unlinkSync(f); } catch { /* 없음 */ }
      continue;
    }
    let r = null;
    try { r = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { r = null; }
    const at = Number(r && r.at);
    if (!r || !(Date.now() - at < REQUEST_MS) || at > Date.now() + 5000 || (r.op !== 'open' && r.op !== 'close')) {
      try { fs.unlinkSync(f); } catch { /* 다른 창이 지움 */ }
      continue;
    }
    out.push({ file: f, id: n.slice(0, -5), req: r });
  }
  return out;
}

// 요청 가져가기: 이름을 바꿔 한 창만 받게 한다
function claimRequest(item) {
  const mine = `${item.file}.${process.pid}.taken`;
  try { fs.renameSync(item.file, mine); } catch { return false; }
  try { fs.unlinkSync(mine); } catch { /* 없음 */ }
  return true;
}

function respond(id, home, body) {
  writeJsonAtomic(path.join(dirOf('responses', home), id + '.json'), { ...body, at: Date.now() });
}

// ---------- 명령 ----------
function parseArgs(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (k === 'force' || k === 'json') opt[k] = true;
      else opt[k] = argv[++i];
    } else pos.push(a);
  }
  return { pos, opt };
}

async function sendRequest(body, home) {
  const id = crypto.randomBytes(8).toString('hex');
  writeJsonAtomic(path.join(dirOf('requests', home), id + '.json'), { ...body, at: Date.now() });
  const resp = path.join(dirOf('responses', home), id + '.json');
  const until = Date.now() + WAIT_MS;
  while (Date.now() < until) {
    await sleep(500);
    let r = null;
    try { r = JSON.parse(fs.readFileSync(resp, 'utf8')); } catch { r = null; }
    if (r) { try { fs.unlinkSync(resp); } catch { /* 없음 */ } return r; }
  }
  try { fs.unlinkSync(path.join(dirOf('requests', home), id + '.json')); } catch { /* 이미 가져감 */ }
  return { ok: false, error: 'Session Watchtower did not answer. Check that VS Code is open on this folder and Session Watchtower 0.49 or later is installed.' };
}

const HELP = `wt-orch: open, track and close worker sessions from a leader Claude Code session (Session Watchtower).
The command is ~/.claude/session-watchtower/bin/wt-orch (not on PATH; call it by that path).

Only the lead of a group can open workers, and only while that group's Orchestration switch is on
(the user makes the group and the lead in the Sessions view; outside a group, work as a single session).

Leader commands (run in the leader session):
  wt-orch open --model <sonnet|opus|...> --title "<short name>"
      Opens a new Claude Code tab with that model in this VS Code window, adds it to your group as a worker,
      and prints its name. Then give it the work with SendMessage (to: that name, notify_when_idle: true).
      Opening takes up to 3 minutes: run it with a Bash timeout of 300000 ms.
  wt-orch assign "<worker>" "<task, one line>"     Write a task for a worker in the task list (status doing).
  wt-orch list                                     Workers (model, running/idle/waiting/closed) and tasks.
  wt-orch close "<worker>" [--force]               Close the worker's tab (refused while it is busy unless --force).
                                                   Its git worktree and branch are kept.
Worker command (run in a worker session):
  wt-orch report <done|failed|blocked> "<result, one line>" [--task <n>]
      Write the result of your task in the leader's task list, then tell the leader with SendMessage.

How a leader should work:
  - Split the work. Do small fixes yourself; give the rest to workers. At most ${MAX_WORKERS} open workers.
  - Reuse an open worker for follow-up work on the same topic (send it another message).
    Open a new one when the work needs another model or the worker's conversation is very long.
    Mechanical work (searching, listing, copying) -> sonnet. Review and implementation -> opus.
  - Close workers you no longer need.
  - When you send work, set notify_when_idle: true. If the idle notice comes without a report,
    the worker stopped without reporting: run "wt-orch list" and check it.
  - A worker that changes files should work in its own git worktree (tell it to use EnterWorktree).
  - A worker waiting for a permission prompt needs the user, not you: tell the user which tab.
  - Workers cannot open workers. Leader and workers should use the same permission mode,
    or messages between them may wait for approval.
First message to a new worker (add your task):
  "You are a worker of <leader name>. Task: ... When you finish, run:
   wt-orch report done|failed|blocked \\"<result>\\"  and then SendMessage the result to <leader name>.
   If you change files, use EnterWorktree first."`;

async function main(argv, env, home, io) {
  const { pos, opt } = parseArgs(argv);
  const cmd = pos[0] || 'help';
  const me = String(env.CLAUDE_CODE_SESSION_ID || '');
  const w = io || { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) };
  const out = (s) => w.out(s + '\n');
  const fail = (s) => { w.err('wt-orch: ' + s + '\n'); return 1; };
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') { out(HELP); return 0; }
  if (!UUID_RE.test(me)) return fail('run this from a Claude Code session (CLAUDE_CODE_SESSION_ID is not set).');

  if (cmd === 'open') {
    const model = String(opt.model || '');
    const title = oneLine(opt.title, TITLE_MAX);
    const why = checkOpen({ leader: me, model, title }, home);
    if (why) return fail(why);
    const r = await sendRequest({ v: 1, op: 'open', leader: me, model, title }, home);
    if (!r.ok) return fail(r.error || 'could not open the worker');
    out(`Opened worker "${r.title}" (model ${r.model}).`);
    out(`Send it work with SendMessage to: ${r.name}   (set notify_when_idle: true)`);
    return 0;
  }

  if (cmd === 'assign') {
    const d0 = readLedger(me, home);
    const w = findWorker(d0, pos[1]);
    const title = oneLine(pos[2], 200);
    if (!w) return fail(`no open worker "${pos[1] || ''}". Run "wt-orch list".`);
    if (!title) return fail('give the task in one line: wt-orch assign "<worker>" "<task>"');
    let n = 0;
    updateLedger(me, home, (d) => {
      n = d.tasks.reduce((m, t) => Math.max(m, Number(t.n) || 0), 0) + 1;
      const now = Date.now();
      d.tasks.push({ n, title, worker: w.sid, who: w.name, status: 'doing', since: now, checked: now, result: '' });
    });
    out(`Task ${n} -> ${w.name}: ${title}`);
    return 0;
  }

  if (cmd === 'report') {
    const status = String(pos[1] || '');
    const result = oneLine(pos[2], 300);
    if (!END_STATES.includes(status)) return fail('use: wt-orch report <done|failed|blocked> "<result>"');
    if (!result) return fail('add the result in one line');
    const d0 = ledgerOfWorker(me, home);
    if (!d0) return fail('this session is not an open worker of any leader.');
    let hit = null;
    updateLedger(d0.leader, home, (d) => {
      const mine = d.tasks.filter((t) => t.worker === me);
      hit = opt.task ? mine.find((t) => String(t.n) === String(opt.task)) : mine.filter((t) => !END_STATES.includes(t.status)).pop();
      if (!hit) {
        // 대장이 assign을 안 했어도 보고는 남긴다
        const n = d.tasks.reduce((m, t) => Math.max(m, Number(t.n) || 0), 0) + 1;
        const w = d.workers.find((x) => x.sid === me);
        hit = { n, title: '(not assigned)', worker: me, who: w ? w.name : me.slice(0, 8), status, since: Date.now(), checked: Date.now(), result };
        d.tasks.push(hit);
        return undefined;
      }
      hit.status = status;
      hit.result = result;
      hit.checked = Date.now();
      return undefined;
    });
    out(`Task ${hit.n} is now ${status}. Now tell the leader with SendMessage${d0.leaderName ? ` (to: ${d0.leaderName})` : ''}.`);
    return 0;
  }

  if (cmd === 'list') {
    const d = readLedger(me, home);
    const asWorker = ledgerOfWorker(me, home);
    if (!d.workers.length && asWorker) {
      out(`This session is a worker of ${asWorker.leaderName || asWorker.leader.slice(0, 8)}. Your tasks:`);
      for (const t of asWorker.tasks.filter((x) => x.worker === me)) out(`  ${t.n}. [${t.status}] ${t.title}${t.result ? ' — ' + t.result : ''}`);
      return 0;
    }
    if (opt.json) { out(JSON.stringify(d)); return 0; }
    const live = liveSessions(home);
    const open = openWorkers(d);
    out(`Workers (${open.length}/${MAX_WORKERS} open):`);
    if (!d.workers.length) out('  (none)');
    for (const w of d.workers.slice(-10)) out(`  ${w.name} · ${w.model} · ${stateText(live, w)}`);
    out('Tasks:');
    const tasks = d.tasks.slice(-15);
    if (!tasks.length) out('  (none)');
    for (const t of tasks) out(`  ${t.n}. [${t.status}] ${t.title} — ${t.who}${t.result ? ' — ' + t.result : ''}`);
    return 0;
  }

  if (cmd === 'close') {
    const d = readLedger(me, home);
    const w = findWorker(d, pos[1]);
    if (!w) return fail(`no open worker "${pos[1] || ''}". Run "wt-orch list".`);
    const s = liveSessions(home).get(w.sid);
    if (s && (s.status === 'busy' || s.status === 'waiting') && !opt.force) return fail(`"${w.name}" is ${s.status}. Wait for it, or use --force.`);
    const r = await sendRequest({ v: 1, op: 'close', leader: me, worker: w.sid }, home);
    if (!r.ok) return fail(r.error || 'could not close the worker');
    out(`Closed "${w.name}".${r.tabClosed ? '' : ' (Its tab was not found; it is marked closed in the task list.)'}`);
    return 0;
  }

  return fail(`unknown command "${cmd}". Run "wt-orch help".`);
}

module.exports = {
  MAX_WORKERS, UUID_RE, MODEL_ID_RE, TITLE_MAX, rootDir, dirOf, ledgerFile, readLedger, updateLedger, listLedgers, openWorkers,
  ledgerOfWorker, liveSessions, checkOpen, reserveWorker, dropReservation, recordWorker, markClosed, pendingRequests, claimRequest, respond, oneLine, main, HELP,
};

if (require.main === module) {
  // `wt-orch list | head`처럼 읽는 쪽이 먼저 닫혀도 오류 더미를 내지 않는다(일은 이미 끝났다)
  for (const s of [process.stdout, process.stderr]) s.on('error', (e) => { if (e && e.code === 'EPIPE') process.exit(process.exitCode || 0); throw e; });
  main(process.argv.slice(2), process.env).then((code) => { process.exitCode = code; }, (e) => { process.stderr.write('wt-orch: ' + ((e && e.message) || e) + '\n'); process.exitCode = 1; });
}
