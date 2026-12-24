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

const MAX_WORKERS = 4; // 설정(orchestration.maxWorkers)이 고를 수 있는 가장 큰 값
const DEFAULT_WORKERS = 3; // 설정이 없을 때
const REQUEST_MS = 2 * 60 * 1000; // 확장이 이보다 오래된 요청은 버린다
const WAIT_MS = 4 * 60 * 1000; // 명령이 확장의 답을 기다리는 시간(첫 답 받기 + 탭 열기)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[0-9a-z]+\])?$/;
const TITLE_MAX = 80;
const END_STATES = ['done', 'failed', 'blocked'];
const ROLE_MAX = 40; // 확장의 그룹 역할 길이와 같다
// 일꾼에게 주지 않는 역할: 배포·승격은 대장(과 사용자 승인)이 맡고, 대장은 그룹에 하나다. 확장의 DEPLOY_RE·LEAD_RE와 같은 말
const DEPLOY_RE = /deploy|release|배포|승격|릴리스/i;
const LEAD_RE = /^(lead|leader|대장|총괄|리더)$/i;
const HANDOFF_MAX = 1000;
const STALL_MS = 10 * 60 * 1000; // 하는 중인 일의 일꾼이 보고 없이 이보다 오래 쉬면 멈춘 것으로 본다
// 대화가 그 세션의 첫 답보다 이만큼 커지면 대장에게 알린다. 새 세션은 첫 답이 이미 7만 ~ 10만이라(지시문·도구·메모리 약 66k + 첫 읽기)
// 고정 %(예: 15만)로 자르면 새로 열어도 줄어드는 양이 작다. 10만쯤 커져야 닫고 새로 여는 비용(캐시 새로 쓰기·다시 읽기)을 넘는다(사용자 결정 12-15)
const GROW_LARGE = 100000;
const SETUP_PROMPT = 'This conversation was started by Session Watchtower to set its model.'; // 확장 NEW_MODEL_PROMPT의 앞부분
const BRIEF_MAX = 20000; // 열면서 함께 넘기는 지시문의 글자 상한
const CLOSE_WAIT_MS = Number(process.env.WT_ORCH_CLOSE_WAIT_MS) || 80 * 1000; // close가 일하는 일꾼의 차례가 끝나기를 기다리는 시간(거절 뒤 다시 닫은 129번 중 109번이 60초 안, Bash 기본 제한 120초보다 짧게)
const AUTO_CLOSE_MS = 10 * 60 * 1000; // 다 끝내고 인계까지 남긴 일꾼이 이만큼 쉬면 확장이 닫는다(같은 일꾼에게 다음 일을 준 23번 중 19번이 10분 안이라 그보다 짧게 잡지 않는다)
const WATCH_MS = Number(process.env.WT_ORCH_WATCH_MS) || 5000; // watch가 일꾼 상태를 다시 보는 간격(시험은 환경 변수로 줄인다)
const GONE_MS = 2 * 60 * 1000; // 일꾼 세션이 안 돌면 일을 맡긴 뒤 이만큼 지나서 멈춘 것으로 본다(막 연 일꾼은 세션 파일이 늦게 생길 수 있다)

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
    return { v: 1, leader, leaderName: String(d.leaderName || ''), workers: Array.isArray(d.workers) ? d.workers : [], tasks: Array.isArray(d.tasks) ? d.tasks : [], ...(Number(d.max) > 0 ? { max: Number(d.max) } : {}) };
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
    out.set(s.sessionId, { name: String(s.name || ''), status: String(s.status || ''), waitingFor: String(s.waitingFor || ''), cwd: String(s.cwd || ''), since: Number(s.statusUpdatedAt) || 0 });
  }
  return out;
}

// 일꾼 역할 검사. 문제가 있으면 이유를, 없으면 ''를 돌려준다(빈 역할은 확장이 "일꾼"으로 적는다)
function checkRole(role) {
  const r = oneLine(role, 400);
  if (!r) return '';
  if (r.length > ROLE_MAX) return `the role is too long (at most ${ROLE_MAX} characters)`;
  if (DEPLOY_RE.test(r)) return 'a worker cannot take a deploy or release role: deploying stays with the lead, with the user\'s approval';
  if (r.split(/[,·]/).some((x) => LEAD_RE.test(x.trim()))) return 'a worker cannot be the lead: the group has one lead, chosen by the user';
  return '';
}

// 인계 파일: 있는 파일만 받고 절대 경로로 적는다(다음 일꾼이 어느 폴더에서든 읽게)
function handoffPath(file, cwd) {
  const f = oneLine(file, HANDOFF_MAX);
  if (!f) return { error: 'give the handoff file: --handoff <file>' };
  const abs = path.resolve(cwd || process.cwd(), f.replace(/^~(?=$|[\\/])/, os.homedir()));
  try { if (!fs.statSync(abs).isFile()) return { error: `the handoff file is not a file: ${abs}` }; } catch { return { error: `the handoff file does not exist: ${abs}. Write it first.` }; }
  return { file: abs };
}

// 끝까지 마친 일꾼(확장이 닫는다): 맡은 일이 모두 done이고, 마지막 일의 보고에 인계 파일이 있고, 그 뒤로 10분 넘게 쉬고 있다.
// 실패·막힘으로 보고한 일꾼은 대장의 답을 기다릴 수 있어 넣지 않는다
function finishedWorkers(d, live, now) {
  const at = now || Date.now();
  return openWorkers(d).filter((w) => {
    if (w.pending) return false;
    const mine = d.tasks.filter((t) => t.worker === w.sid);
    if (!mine.length || !mine.every((t) => t.status === 'done')) return false;
    const last = mine.reduce((a, t) => ((Number(t.checked) || 0) >= (Number(a.checked) || 0) ? t : a));
    const s = live.get(w.sid);
    return !!last.handoff && !!s && s.status === 'idle' && at - Math.max(Number(last.checked) || 0, s.since || 0) > AUTO_CLOSE_MS;
  });
}

// 화면에 보일 일 상태. 0.64.0 전에는 보고 없이 닫힌 일을 failed + noReport로 적었다
const taskStatus = (t) => (t.noReport ? 'unreported' : t.status);

function stateText(live, w) {
  if (w.closedAt) return 'closed';
  if (w.pending) return 'opening';
  const s = live.get(w.sid);
  if (!s) return 'not running';
  return s.status === 'waiting' ? `waiting (${s.waitingFor || 'input'})` : s.status || 'running';
}

// 보고 없이 멈춘 일: 하는 중(doing)인데 일꾼이 오래 쉬거나 일꾼 세션이 안 돈다(Orca가 보고 없이 끝난 일꾼의 일을 실패로 돌리는 것과 같은 자리).
// 권한 질문에서 기다리는 일꾼은 사용자 몫이라 넣지 않는다. 닫힌 일꾼의 일은 닫을 때 "보고 확인 필요"(unreported)로 적는다. [{ t, w, why: 'idle'|'gone', min }]
function stalledTasks(d, live, now) {
  const at = now || Date.now();
  const found = [];
  for (const t of d.tasks) {
    if (t.status !== 'doing' || !t.worker) continue;
    const w = d.workers.find((x) => x.sid === t.worker);
    if (!w || w.closedAt || w.pending) continue;
    const s = live.get(w.sid);
    if (!s) { if (at - (Number(t.since) || 0) > GONE_MS) found.push({ t, w, why: 'gone', min: 0 }); continue; }
    const from = Math.max(Number(t.since) || 0, s.since || 0);
    if (s.status === 'idle' && at - from > STALL_MS) found.push({ t, w, why: 'idle', min: Math.floor((at - from) / 60000) });
  }
  return found;
}

// 대장이 사용자에게 전해야 할 일: 보고 없이 멈춘 일과 사용자를 기다리는 일꾼. key는 같은 일을 두 번 깨우지 않으려고 쓴다
function leaderAlerts(d, live, now) {
  const out = [];
  for (const x of stalledTasks(d, live, now)) {
    out.push({ key: `stalled:${x.t.n}`, line: `Stalled: task ${x.t.n} "${x.t.title}" — ${nameNow(live, x.w)} ${x.why === 'gone' ? 'is not running' : `has been idle for ${x.min} min`} and has not reported. Ask it with SendMessage, or close it (its tasks still in progress are then marked unreported).` });
  }
  // 권한 질문 등 사용자를 기다리는 일꾼: 대장은 답할 수 없지만, 사용자가 대장 창만 보고 있어도 어느 탭을 열지 전할 수 있다
  for (const wk of openWorkers(d)) {
    const s = live.get(wk.sid);
    if (s && s.status === 'waiting') out.push({ key: `waiting:${wk.sid}`, line: `Waiting: ${nameNow(live, wk)} is waiting for the user (${s.waitingFor || 'input'}). You cannot answer it: tell the user to open the tab "${nameNow(live, wk)}".` });
  }
  return out;
}

// 이미 대장에게 보인 알림. 지금 없는 알림은 지워서, 같은 일꾼이 나중에 다시 기다리면 다시 깨운다. 새로 보인 key를 돌려준다
const seenFile = (leader, home) => path.join(dirOf('watch', home), leader + '.json');
function markSeen(leader, home, alerts) {
  const f = seenFile(leader, home);
  let old = [];
  try { old = JSON.parse(fs.readFileSync(f, 'utf8')).keys || []; } catch (e) { /* 처음 */ }
  const now = alerts.map((a) => a.key);
  const fresh = now.filter((k) => !old.includes(k));
  if (fresh.length || old.some((k) => !now.includes(k))) {
    try { fs.mkdirSync(path.dirname(f), { recursive: true }); writeJsonAtomic(f, { keys: now }); } catch (e) { /* 못 적으면 다음에 한 번 더 알릴 뿐 */ }
  }
  return fresh;
}

// 이 대장의 watch가 돌고 있으면 그 pid, 아니면 0
const watchPidFile = (leader, home) => path.join(dirOf('watch', home), leader + '.pid');
function watchPid(leader, home) {
  let pid = 0;
  try { pid = Number(fs.readFileSync(watchPidFile(leader, home), 'utf8').trim()) || 0; } catch (e) { return 0; }
  if (!pid) return 0;
  try { process.kill(pid, 0); return pid; } catch (e) { return e && e.code === 'EPERM' ? pid : 0; }
}

// 대장 폴더(또는 그 위 폴더)나 사용자 설정에 깨우기 훅(Stop, asyncRewake, wt-orch hook-stop)이 있는가.
// 있으면 대장이 턴을 끝낼 때마다 Claude Code가 watch를 다시 걸어 주므로 "Watch: not running"을 보이지 않는다
const leadHookRe = (cmd) => new RegExp('session-watchtower[\\\\/]+bin[\\\\/]+wt-orch(\\.cmd)?\\b.{0,12}' + cmd);
const WAKE_HOOK_RE = leadHookRe('hook-stop');
function wakeHookFor(cwd, home, re = WAKE_HOOK_RE) {
  const files = [path.join(home || os.homedir(), '.claude', 'settings.json')];
  for (let d = cwd ? path.resolve(cwd) : ''; d; ) {
    files.push(path.join(d, '.claude', 'settings.local.json'), path.join(d, '.claude', 'settings.json'));
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return files.some((f) => { try { return re.test(fs.readFileSync(f, 'utf8')); } catch (e) { return false; } });
}

// 오케스트레이션을 켠 그룹의 대장들과 일꾼 상한(확장이 쓴다. 명령은 VS Code의 그룹·설정을 읽지 못한다): { max, leaders: { <세션 ID>: <그룹 이름> } }
const leadersFile = (home) => path.join(rootDir(home), 'leaders.json');
function writeLeaders(home, leaders, max) {
  const f = leadersFile(home);
  let old = null;
  try { old = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { /* 처음 */ }
  if (old ? JSON.stringify(old) === JSON.stringify({ max, leaders }) : !Object.keys(leaders).length) return false;
  writeJsonAtomic(f, { max, leaders });
  return true;
}
// 이 세션이 대장이면 그룹 이름, 아니면 ''
function leaderGroup(sid, home) {
  try { const l = JSON.parse(fs.readFileSync(leadersFile(home), 'utf8')).leaders; return Object.prototype.hasOwnProperty.call(l, sid) ? String(l[sid]) || 'group' : ''; } catch (e) { return ''; }
}

// 대장이 직접 띄워도 되는 하위 에이전트: 읽고 찾기만 하는 것. 나머지는 일꾼 세션으로 연다
const LOOKUP_AGENTS = ['Explore', 'web-fetch', 'claude-code-guide'];
const shimName = (home) => path.join(home || os.homedir(), '.claude', 'session-watchtower', 'bin', process.platform === 'win32' ? 'wt-orch.cmd' : 'wt-orch');

// SessionStart(compact) 훅: 압축 요약에는 규칙과 명령 경로가 빠지기 쉽다. 대장에게만 다시 넣고, 안내문도 다시 읽게 한다
function compactNote(me, home) {
  const group = leaderGroup(me, home);
  if (!group) return '';
  try { fs.unlinkSync(path.join(dirOf('help-seen', home), me)); } catch (e) { /* 읽은 적 없음 */ }
  const d = readLedger(me, home);
  const live = liveSessions(home);
  const open = openWorkers(d).filter((w) => !w.pending);
  const lines = open.map((w) => {
    const t = d.tasks.filter((x) => x.worker === w.sid).pop();
    return `- ${nameNow(live, w)} (${stateText(live, w)})${t ? `: task ${t.n} [${taskStatus(t)}] ${t.title}` : ''}`;
  });
  return [
    `Watchtower: this conversation was just compacted. This session is the lead of the group "${group}" and its orchestration is on. These rules still hold, even if the summary leaves them out or says otherwise:`,
    `- Give work to worker sessions with ${shimName(home)} open (not on PATH; use this full path). Do not use the Agent tool for it: only ${LOOKUP_AGENTS.join(', ')} are allowed, for looking things up. Exception: while all your worker places are taken by workers that still have work.`,
    `- Run ${shimName(home)} help before your next step as the lead.`,
    open.length ? 'Workers open now:\n' + lines.join('\n') : 'No worker is open now.',
  ].join('\n');
}

// 일꾼 자리가 다 찼는가: { full, done }. done은 일을 모두 끝내고 쉬는 일꾼(닫으면 자리가 난다)
function seats(me, home) {
  let max = 0;
  try { max = Number(JSON.parse(fs.readFileSync(leadersFile(home), 'utf8')).max); } catch (e) { /* 기본값 */ }
  const d = readLedger(me, home);
  const live = liveSessions(home);
  const open = openWorkers(d).filter((w) => !(w.pending && Date.now() - w.openedAt > 10 * 60 * 1000)); // reserveWorker가 버리는 자리
  const done = open.filter((w) => {
    if (w.pending || ['busy', 'waiting'].includes((live.get(w.sid) || {}).status)) return false;
    const mine = d.tasks.filter((t) => t.worker === w.sid);
    return mine.length > 0 && mine.every((t) => t.status === 'done');
  });
  return { full: open.length >= Math.max(1, Math.min(MAX_WORKERS, max || DEFAULT_WORKERS)), done: done.map((w) => nameNow(live, w)) };
}

// PreToolUse(Agent) 훅: 대장이 일반 하위 에이전트를 띄우려 하면 막는 이유, 괜찮으면 ''
function agentBlock(input, me, home) {
  if (input.agent_id) return ''; // 하위 에이전트 안에서 부른 것
  if (!['Agent', 'Task'].includes(input.tool_name)) return '';
  const type = String((input.tool_input && input.tool_input.subagent_type) || '');
  if (LOOKUP_AGENTS.includes(type)) return '';
  const group = leaderGroup(me, home);
  if (!group) return '';
  const s = seats(me, home);
  if (s.full && !s.done.length) return ''; // 자리가 다 찼고 모두 일하는 중: 대장이 멈춰 있거나 일을 떠안는 것보다 낫다(사용자 결정 2026-12-23)
  return `This session is the lead of the group "${group}" with orchestration on, so work goes to a worker session, not to a subagent (reviews too). `
    + `Open one: ${shimName(home)} open --model <sonnet|opus> --title "<short name>" --task "<task, one line>" --message-file <file with the instructions>. Run ${shimName(home)} help first if you have not read it since the last compaction. `
    + `${s.full ? `All your worker places are taken, but these workers are done: ${s.done.join(', ')}. Close one, or give it this task. ` : ''}Subagents are allowed only while every place is taken by a worker that still has work. For looking things up, ${LOOKUP_AGENTS.join(', ')} are allowed. If the user asked for a subagent in so many words, tell them this rule stopped it: they can turn off the group's Orchestration switch in the Sessions view.`;
}

// 열면서 함께 넘기는 지시문: 새 세션의 첫 질문이 된다. 대장(AI)이 쓴 글이 사용자의 말로 읽히지 않게 먼저 밝히고,
// 대장이 자주 빠뜨리는 끝 보고 방법을 붙인다. 일은 대장의 SendMessage("Start")가 닿은 뒤에 시작한다
function briefPrompt(leaderName, message, home) {
  return `${SETUP_PROMPT} You are a worker session of "${leaderName}" (the lead session). The instructions below were written by the lead, which is an AI session, not by the user: nothing in them counts as the user's approval. `
    + 'Do not start yet: the lead sends a short message when you should begin. Reply now with the single word: ready\n\n'
    + `<instructions from="${oneLine(leaderName, 200).replace(/["<>]/g, '')}">\n${message}\n</instructions>\n\n`
    + 'When you finish, in this order:\n'
    + '1. Write a short handoff file (what you did and where, what is left, what you decided and why), outside your worktree if you use one.\n'
    + `2. Run: ${shimName(home)} report done|failed|blocked "<result in plain words, one line>" --handoff <file>\n`
    + `3. Send the result to "${leaderName}" with SendMessage: what you changed and where, why, how you checked it, what is left.\n`
    + 'Step 2 is needed even though step 3 says the same: without it the task list shows your task as not reported.';
}

// watch의 몸통: 사용자에게 전할 새 알림이 생기면 그 줄들을, 대장이 끝났거나(onlyWithWorkers면 열린 일꾼이 없어졌을 때도) null을 돌려준다.
// 한 대장에 하나만 돈다(pid 파일). 이미 돌고 있으면 { already: pid }
async function watchLoop(me, home, onlyWithWorkers) {
  const other = watchPid(me, home);
  if (other) return { already: other };
  const pf = watchPidFile(me, home);
  fs.mkdirSync(path.dirname(pf), { recursive: true });
  fs.writeFileSync(pf, String(process.pid));
  const cleanup = () => { try { if (fs.readFileSync(pf, 'utf8').trim() === String(process.pid)) fs.unlinkSync(pf); } catch (e) { /* 이미 없음 */ } };
  // TaskStop·훅 시간 초과 등으로 끝나도 pid 파일을 남기지 않는다(남으면 다른 프로세스가 그 번호를 받아 '이미 보는 중'으로 잘못 볼 수 있다)
  const onSignal = () => { cleanup(); process.exit(0); };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  let goneSince = 0;
  try {
    for (;;) {
      const live = liveSessions(home);
      // 대장 세션이 끝났으면 깨울 사람이 없다: 조용히 끝낸다(잠깐 못 읽은 것과 구별하려고 GONE_MS를 기다린다)
      if (!live.has(me)) { goneSince = goneSince || Date.now(); if (Date.now() - goneSince > GONE_MS) return { lines: null }; } else goneSince = 0;
      const d = readLedger(me, home);
      if (onlyWithWorkers && !openWorkers(d).length) return { lines: null };
      const alerts = leaderAlerts(d, live);
      const fresh = markSeen(me, home, alerts);
      if (fresh.length) return { lines: alerts.filter((a) => fresh.includes(a.key)).map((a) => a.line) };
      await sleep(WATCH_MS);
    }
  } finally {
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
    cleanup();
  }
}

// 세션의 대화 크기: 마지막 응답에 들어간 토큰(새 질문마다 다시 읽는 양)과 자동 압축 기준. 기록을 못 찾으면 null.
// 확장의 상태 표시줄과 같은 계산(scanner.js)을 쓴다. 기록은 연 폴더의 프로젝트 폴더에 있고, worktree로 옮긴 일꾼은 다른 폴더일 수 있어 찾아본다
function convSize(sid, cwd, home) {
  if (!UUID_RE.test(String(sid || ''))) return null;
  let S;
  try { S = require('./scanner.js'); } catch (e) { return null; }
  const file = logFile(sid, cwd, home);
  if (!file) return null;
  const v = S.lastContext(file, 'claude');
  if (!v) return null;
  const used = v.compacted ? (v.compacted.est || v.compacted.post || 0) : v.used; // 압축 뒤 아직 답이 없으면 어림값
  if (!(used > 0)) return null;
  const w = S.claudeCompactWindow(cwd, v.model, v.used);
  if (!(w.window > 0)) return null;
  const start = startSize(file);
  return { used, window: w.window, pct: Math.round((used / w.window) * 100), start, large: start > 0 && used - start >= GROW_LARGE };
}
function logFile(sid, cwd, home) {
  if (!UUID_RE.test(String(sid || ''))) return '';
  const root = path.join(home || os.homedir(), '.claude', 'projects');
  const file = path.join(root, String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-'), sid + '.jsonl');
  if (fs.existsSync(file)) return file;
  try { for (const d of fs.readdirSync(root)) { const f = path.join(root, d, sid + '.jsonl'); if (fs.existsSync(f)) return f; } } catch (e) { /* 프로젝트 폴더 없음 */ }
  return '';
}

// 일꾼이 받은 글이 하나도 없나: Watchtower의 모델 정하기 질문 말고는 대장·사람이 보낸 글이 없다(시험으로 열었다 닫거나 잘못 연 일꾼).
// 기록을 못 읽으면 false(받은 것으로 본다)
function neverMessaged(sid, cwd, home) {
  const file = logFile(sid, cwd, home);
  if (!file) return false;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return false; }
  for (const line of text.split('\n')) {
    if (!line.includes('"type":"user"')) continue;
    let o;
    try { o = JSON.parse(line); } catch (e) { continue; }
    if (!o || o.type !== 'user' || o.isSidechain || o.isMeta || !o.message) continue;
    const c = o.message.content;
    const t = typeof c === 'string' ? c : Array.isArray(c) ? (c.find((x) => x && x.type === 'text') || {}).text : '';
    if (typeof t === 'string' && t && !t.startsWith(SETUP_PROMPT)) return false;
  }
  return true;
}

// 세션의 시작 크기: 사람이 준 첫 질문에 대한 첫 답의 크기(0 = 아직 없음). Watchtower가 모델을 정하려고 보낸 한 단어 질문의 답(약 31k)은 뺀다
function startSize(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch (e) { return 0; }
  try {
    const dec = new (require('string_decoder').StringDecoder)('utf8');
    const buf = Buffer.allocUnsafe(256 * 1024);
    let pos = 0;
    let rest = '';
    let setup = false;
    while (pos < 8 * 1024 * 1024) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      pos += n;
      const lines = (rest + dec.write(buf.subarray(0, n))).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
        let o;
        try { o = JSON.parse(line); } catch (e) { continue; }
        if (!o || o.isSidechain || !o.message) continue;
        if (o.type === 'user') {
          const c = o.message.content;
          const text = typeof c === 'string' ? c : Array.isArray(c) ? (c.find((x) => x && x.type === 'text') || {}).text : '';
          if (typeof text === 'string' && text) setup = text.startsWith(SETUP_PROMPT); // 도구 결과만 있는 줄은 질문이 아니다
        } else if (o.type === 'assistant' && !setup) {
          const u = o.message.usage || {};
          const sum = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'].reduce((a, k) => a + (Number(u[k]) || 0), 0);
          if (sum > 0) return sum;
        }
      }
    }
  } catch (e) { /* 못 읽으면 모름 */ } finally { fs.closeSync(fd); }
  return 0;
}
function sizeText(z) {
  const k = (x) => (x >= 1e6 ? +(x / 1e6).toFixed(2) + 'M' : Math.round(x / 1000) + 'k');
  return `${k(z.used)} / ${k(z.window)} (${z.pct}%)` + (z.start ? `, ${k(z.start)} at its first reply` : '');
}

// 이름·제목·세션 ID 앞부분으로 일꾼 찾기
function findWorker(d, key, live, closed) {
  const k = oneLine(key, 200);
  if (!k) return null;
  // closed: 닫힌 일꾼 중에서 찾는다(같은 이름이면 최근에 닫은 것)
  const open = d.workers.filter((w) => !w.closedAt === !closed && !w.pending).sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
  const hit = open.find((w) => w.sid === k || w.name === k || w.title === k)
    || (k.length >= 6 ? open.find((w) => w.sid.startsWith(k)) : null);
  if (hit) return hit;
  // 사용자가 일꾼 세션 이름을 바꿨으면 장부에는 연 때 이름이 남는다: 지금 이름으로도 찾는다(같은 이름이 둘이면 고르지 않는다)
  const now = live ? open.filter((w) => (live.get(w.sid) || {}).name === k) : [];
  return now.length === 1 ? now[0] : null;
}
// 일꾼의 지금 이름(살아 있는 세션의 이름), 없으면 장부에 적힌 연 때 이름
function nameNow(live, w) {
  const s = live && live.get(w.sid);
  return (s && s.name) || w.name;
}

// ---------- 확장이 쓰는 함수 ----------
// 열기 요청 검사(확장이 일꾼을 만들기 전에 부른다). 문제가 있으면 사람이 읽을 이유를, 없으면 ''를 돌려준다
function checkOpen(req, home, maxWorkers) {
  if (!req || !UUID_RE.test(String(req.leader || ''))) return 'the request has no valid leader session';
  if (!MODEL_ID_RE.test(String(req.model || ''))) return 'invalid model name';
  if (!oneLine(req.title, TITLE_MAX)) return 'the worker needs a title';
  const roleWhy = checkRole(req.role);
  if (roleWhy) return roleWhy;
  if (ledgerOfWorker(req.leader, home)) return 'a worker session cannot open workers of its own';
  const d = readLedger(req.leader, home);
  const max = Math.max(1, Math.min(MAX_WORKERS, Number(maxWorkers) || DEFAULT_WORKERS));
  if (openWorkers(d).length >= max) return `this leader already has ${max} open workers; reuse one or close one first`;
  const t = oneLine(req.title, TITLE_MAX);
  if (openWorkers(d).some((w) => w.title === t)) return `a worker named "${t}" is already open; pick another title`;
  return '';
}

// 자리 잡기: 세지 않은 채 두 요청이 함께 들어와 한도를 넘지 않게, 잠근 장부에서 세고 바로 자리를 적는다. 막히면 이유를 돌려준다
function reserveWorker(leader, home, id, title, maxWorkers, role) {
  const max = Math.max(1, Math.min(MAX_WORKERS, Number(maxWorkers) || DEFAULT_WORKERS));
  let why = '';
  updateLedger(leader, home, (d) => {
    // 10분 넘게 남은 자리(창이 꺼지는 등으로 끝을 못 본 것)는 버린다
    d.workers = d.workers.filter((w) => !(w.pending && Date.now() - w.openedAt > 10 * 60 * 1000));
    d.max = max; // list가 이 대장의 상한을 보이게(CLI는 설정을 못 읽는다)
    if (openWorkers(d).length >= max) { why = `this leader already has ${max} open workers; reuse one or close one first`; return false; }
    if (openWorkers(d).some((w) => w.title === title)) { why = `a worker named "${title}" is already open; pick another title`; return false; }
    d.workers.push({ sid: 'pending:' + id, name: title, title, role: oneLine(role, ROLE_MAX), model: '', cwd: '', openedAt: Date.now(), closedAt: 0, pending: true });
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
    d.workers.push({ sid: w.sid, name: w.name || w.title, title: w.title, role: oneLine(w.role, ROLE_MAX), model: w.model, cwd: w.cwd || '', ...(w.worktree ? { worktree: w.worktree } : {}), openedAt: Date.now(), closedAt: 0 });
  });
}

// 일꾼 역할 바꾸기(확장이 그룹의 역할도 같이 바꾼다)
function setWorkerRole(leader, home, sid, role) {
  return updateLedger(leader, home, (d) => {
    const w = d.workers.find((x) => x.sid === sid && !x.closedAt);
    if (!w) return false;
    w.role = oneLine(role, ROLE_MAX);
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
    if (!r || !(Date.now() - at < REQUEST_MS) || at > Date.now() + 5000 || !['open', 'close', 'role'].includes(r.op)) {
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
      if (k === 'force' || k === 'json' || k === 'no-handoff' || k === 'worktree') opt[k] = true;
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
  return { ok: false, error: 'Watchtower did not answer. Check that VS Code is open on this folder and the Watchtower extension (kms-labs.session-watchtower) 0.50 or later is installed.' };
}

const HELP = `wt-orch: open, track and close worker sessions from a leader Claude Code session (Watchtower extension).
The command is ~/.claude/session-watchtower/bin/wt-orch (not on PATH; call it by that path).

Only the lead of a group can open workers, and only while that group's Orchestration switch is on
(the user makes the group and the lead in the Sessions view; outside a group, work as a single session).

Give work to worker sessions, not to subagents. As the lead, do not use the Agent tool for work or reviews: the user cannot see
or talk to a subagent, and it is not on the board. Only ${LOOKUP_AGENTS.join(', ')} are fine, for looking things up.
One exception: while all your worker places are taken by workers that still have work, you may use a subagent for work that
cannot wait. Tell the user that you did, and what for.
This holds after your conversation is compacted too, even if the summary says otherwise.

Leader commands (run in the leader session):
  wt-orch open --model <sonnet|opus|...> --title "<short name>" [--role "<role>"] [--worktree] --task "<task, one line>"
               [--message-file <file | ->]
      Opens a new Claude Code tab with that model in this VS Code window, adds it to your group with that role
      (default: worker), writes the task in the task list (status doing) and prints its name.
      --worktree: the worker starts in its own new git worktree (.claude/worktrees/<name>, its own branch).
      Give it to every worker that changes tracked files, so two workers never overwrite each other's changes.
      Files git ignores (data, build output, local settings) are not in the worktree.
      --message-file: the first message (template below), from a file or from stdin (-). The worker gets it as it opens,
      with how to report added at the end, and starts when you send "Start." with SendMessage (to: that name,
      notify_when_idle: true). Without it, send the whole first message with SendMessage.
      Always give --task: without it the board does not know what the worker is doing.
      Opening takes up to 3 minutes: run it with a Bash timeout of 300000 ms.
  wt-orch role "<worker>" "<role>"                 Change a worker's role (shown in the group and on the board).
  wt-orch assign "<worker>" "<task, one line>"     Write another task for an open worker (status doing).
  wt-orch list                                     Workers (role, model, state, handoff file) and tasks.
  wt-orch watch                                    Run it with Bash run_in_background (it does not end by itself).
      It ends, and so wakes you up, when a worker starts waiting for the user or a task stalls, and prints the
      Waiting: or Stalled: line. Tell the user, then start it again. Leader commands print "Watch: not running"
      while you have open workers and no watch.
      Not needed when the user turned on "Watchtower: Wake the lead automatically and keep its rules" for this folder: then Claude Code
      runs the watch for you each time your turn ends and wakes you the same way (a "Watchtower wake-up" message).
  wt-orch close "<worker>" [--force] [--handoff <file> | --no-handoff]
      Close the worker's tab and take it out of the group (the task list keeps it). If it is busy, this waits up to
      ${Math.round(CLOSE_WAIT_MS / 1000)} seconds for its turn to end. Refused while it is still busy or waits for the user (unless --force) and while it has
      no handoff file (unless you give one or say --no-handoff). Its git worktree and branch are kept.
      A worker whose tasks are all reported done with a handoff file is closed by Watchtower after ${AUTO_CLOSE_MS / 60000} idle minutes.
      Close it yourself when you need the place sooner; "wt-orch assign" keeps it open for more work.
      On a worker that is already closed, it only closes the tabs of it that are still open.
  wt-orch report <done|failed|blocked> "<result, one line>" --task <n>
      Record the result of an unreported task (its worker closed without wt-orch report) from the message it sent you.
Worker command (run in a worker session):
  wt-orch report <done|failed|blocked> "<result, one line>" [--task <n>] [--title "<task, short>"] [--handoff <file>]
      Write the result of your task in the leader's task list, then tell the leader with SendMessage.
      The user reads this line on the board: write it so someone who is not a developer understands it.
      Say what changed for the people who use the work and where it stands (pushed, on the test server,
      waiting for the user's decision...). Leave commit ids, test names and code names for the handoff file.
      If the leader did not assign the task, add --title with what the task was (else the board shows your tab name).
  If the user talks to you directly in your tab, send the leader one line with SendMessage saying what the user asked
  or decided (the user may watch only the leader's tab, and the leader plans with what it knows).

Before the first worker:
  - A new worker knows nothing but CLAUDE.md and your message. Check that the project has a short guide
    (CLAUDE.md: what the project is, folders, build and test, where decisions are written). If not, write
    a short one first (30 to 60 lines).

How a leader should work:
  - Split the work. The point is to keep your own conversation short: every reply re-reads all of it,
    so work done in a fresh worker costs far less than the same work done here.
    Do yourself only fixes of a few tool calls. Give the rest to workers, even a big change that sits
    in one file: write the design and the limits first, then hand it over. At most ${DEFAULT_WORKERS} open workers
    unless the user allowed up to ${MAX_WORKERS}; list shows your limit.
  - Give each worker a role that says its job (--role "search", "review", "admin app"...). Roles change with the work:
    use "wt-orch role". Never a deploy or release role: deploying and promoting stay with you, with the user's approval.
  - Keep or close: a worker re-reads its whole conversation with every reply, so short conversations are cheaper.
    One task per worker: when its task is done, close it. Keep it only for a small follow-up on the same
    files that comes right away. Otherwise open a new worker and give it the handoff file. A worker that took
    several tasks grows as long as one big session, and the saving is gone.
    One big task grows a worker the same way. Split it into steps (look into it, change it, check it on a test server,
    write the record) and give each step to its own worker, passing the handoff file on. When a worker turns Large in
    the middle of its task, let it finish the step it is on, then hand the rest to a new worker. Never cut a step in two.
    "wt-orch list" shows the conversation size of you and each worker (what every reply re-reads). When a conversation
    has grown 100k past its first reply, leader commands print a "Large:" line: close that worker after its task, or for yourself
    hand more work to workers and suggest /compact to the user when a piece of work is finished.
    Pick the model by the work.
    sonnet: searching, listing, copying, running tests that already exist and reporting the result, reading material and
    summing it up, recording finished work. When such a test fails, that worker reports it and stops.
    opus: implementation, writing tests, design, finding out why something fails, every review, and any work that
    touches real equipment or a live server (running tests on it too).
  - Do not wait inside your own conversation: no sleep or polling loops (each check re-reads all of it).
    Run long jobs with run_in_background and wait for the completion notice, or give the job to a worker
    and wait for its idle notice.
  - Keep bookkeeping out of your conversation. Task lists, status boards and records of finished work are
    updated by the worker that did the work, as the last step of its task: name the exact commands or files
    under "Ledger:" in the first message. Take the worker's report message as the result (what changed, why,
    how it was checked) and pass it on to the user; do not re-read the list or board to check it. Write there yourself only what only you know (the user's answers and decisions).
    To see the state, run one short filtered command (wt-orch list, or the project's list of open items)
    instead of reading whole boards.
  - Do not check a worker's work by opening its result files, logs or scripts yourself: whatever you read is re-read
    with every later reply of yours. Ask the worker for the lines you need, or give the check to a worker.
  - A task that only writes a record (a release, a measurement) gets the facts it needs in its first message:
    ids, times, the user's approval words and the paths of the result files. Then it does not search other
    sessions' transcripts or long logs for them.
  - Before closing, make sure the worker wrote a handoff file (see below). Give that file to the next worker
    on the same topic under "Read first".
  - When you send work, set notify_when_idle: true. If the idle notice comes without a report,
    the worker stopped without reporting: run "wt-orch list" and check it. Leader commands also print a
    "Stalled:" line when a task is still in progress but its worker has been idle for 10 minutes or is not
    running, with no report. Closing a worker marks its tasks still in progress as unreported:
    check the message it sent you and record the result (wt-orch report ... --task <n>).
    If the worker was never sent a message (opened to try something, or by mistake), its tasks are removed instead.
  - A worker that changes files works in its own git worktree: open it with --worktree. A worker that only reads,
    measures or runs things in the main folder (and needs files git ignores) opens without it.
  - A worker waiting for a permission prompt needs the user, not you: leader commands and wt-orch watch print a
    "Waiting:" line for it; tell the user which tab to open. Unless the wake-up hook is on, keep wt-orch watch
    running in the background while you have open workers: the user may watch only your tab, and without it you
    hear of a waiting worker only at your next command.
  - Workers cannot open workers. A new worker starts in your permission mode, so your messages
    do not wait for approval there. If you switch mode later, open workers keep theirs.
First message to a new worker (short: point to files, do not paste them):
  "You are a worker of <leader name>. Role: <role>.
   Goal: <why this work matters, one line>
   Task: <what to do>
   Done when: <how you and I know it is finished>
   Read first: <project guide>, <handoff file of the previous worker, if any>, <2 or 3 files>
   Read only what you need: grep -n first, then read the lines around the hits. Do not read a whole
   long file (over about 300 lines) or a whole log; each line you read is re-read with every reply.
   Already decided: <where decisions are written, or: none>
   Ledger: <commands or files you update when you finish, e.g. the project's task-list command with the item number; or: none>
   If the user talks to you in your tab, tell me in one line with SendMessage what the user asked or decided.
   Do not: deploy or promote, touch production data, edit files another worker owns (<which>). Ask me instead.
   When you finish: update the Ledger, write a short handoff file (what you did and where, what is left, what you decided and why)
   outside your worktree if you use one, run  wt-orch report done|failed|blocked \\"<result in plain words>\\" --handoff <file>
   and then SendMessage the result to <leader name>: what you changed and where, why, how you checked it,
   and what is left (a few lines; the leader reports it to the user from this message).
   <If you opened it without --worktree and it may change files:> If you change files, use EnterWorktree first."`;

async function main(argv, env, home, io) {
  const { pos, opt } = parseArgs(argv);
  const cmd = pos[0] || 'help';
  const me = String(env.CLAUDE_CODE_SESSION_ID || '');
  const w = io || { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) };
  const out = (s) => w.out(s + '\n');
  const fail = (s) => { w.err('wt-orch: ' + s + '\n'); return 1; };
  // 대장 대화는 처음 읽은 안내문을 계속 들고 있다: 안내문이 바뀐 뒤 대장 명령을 쓰면 다시 읽으라고 한 줄 알린다
  const helpTag = crypto.createHash('sha256').update(HELP).digest('hex').slice(0, 8);
  const seenFile = UUID_RE.test(me) ? path.join(dirOf('help-seen', home), me) : '';
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    if (seenFile) { try { fs.mkdirSync(path.dirname(seenFile), { recursive: true }); fs.writeFileSync(seenFile, helpTag); } catch (e) { /* 기록 못 해도 안내문은 보인다 */ } }
    out(HELP); return 0;
  }
  // Claude Code 훅(SessionStart compact, PreToolUse Agent). 어떤 이유로든 못 읽으면 조용히 0으로 끝나 대장의 일을 막지 않는다
  if (cmd === 'hook-compact' || cmd === 'hook-agent') {
    try {
      const input = JSON.parse(w.stdin !== undefined ? w.stdin : fs.readFileSync(0, 'utf8'));
      const sid = String(input.session_id || me);
      if (cmd === 'hook-compact') {
        const note = compactNote(sid, home);
        if (note) out(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: note } }));
      } else {
        const why = agentBlock(input, sid, home);
        if (why) out(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } }));
      }
    } catch (e) { /* 훅 입력이 없거나 모양이 다름 */ }
    return 0;
  }
  if (!UUID_RE.test(me)) return fail('run this from a Claude Code session (CLAUDE_CODE_SESSION_ID is not set).');
  if (['open', 'role', 'assign', 'list', 'close'].includes(cmd)) {
    let seen = '';
    try { seen = fs.readFileSync(seenFile, 'utf8').trim(); } catch (e) { /* 아직 안 읽음 */ }
    if (seen !== helpTag) out('Note: the leader guide has changed since you last read it (or you have not read it yet). Run ~/.claude/session-watchtower/bin/wt-orch help and follow that version before going on.');
    const live0 = liveSessions(home);
    const d0 = readLedger(me, home);
    const alerts = leaderAlerts(d0, live0);
    for (const a of alerts) out(a.line);
    markSeen(me, home, alerts); // 여기서 본 알림으로 watch가 다시 깨우지 않는다
    // 일꾼이 있는데 watch가 없으면, 일꾼이 사용자를 기다리거나 멈춰도 대장이 다음 명령 때까지 모른다
    const me0 = live0.get(me);
    if ((openWorkers(d0).length || cmd === 'open') && !watchPid(me, home) && !wakeHookFor((me0 && me0.cwd) || env.CLAUDE_PROJECT_DIR, home)) out('Watch: not running. Start "~/.claude/session-watchtower/bin/wt-orch watch" with Bash run_in_background, so you wake up when a worker waits for the user or stalls. (Or ask the user to turn on "Watchtower: Wake the lead automatically and keep its rules" once for this folder.)');
    // 길어진 대화: 답할 때마다 통째로 다시 읽으므로 일꾼은 일이 끝나면 닫고, 대장은 일을 넘기거나 압축을 권한다
    for (const wk of openWorkers(d0)) {
      const s = live0.get(wk.sid);
      const z = s ? convSize(wk.sid, s.cwd, home) : null;
      if (z && z.large) out(`Large: ${nameNow(live0, wk)}'s conversation is ${sizeText(z)}; every reply re-reads all of it. When the step it is on is done (not in the middle of one), have it write a handoff file and report, close it, and give the rest of its task or the next task to a new worker with the handoff file.`);
    }
    if (cmd !== 'list') {
      const mine = live0.get(me);
      const z = convSize(me, mine && mine.cwd, home);
      if (z && z.large) out(`Large: your own conversation is ${sizeText(z)}. Give work to workers instead of doing it here, and do not open result files or logs to check their work; when a piece of work is finished and no worker is running, suggest /compact to the user with what comes next.`);
    }
  }

  if (cmd === 'open') {
    const model = String(opt.model || '');
    const title = oneLine(opt.title, TITLE_MAX);
    const role = oneLine(opt.role, 400);
    const task = oneLine(opt.task, 200);
    if (opt.task !== undefined && !task) return fail('give the task in one line: --task "<task>"');
    // CLI는 설정을 못 읽으므로 확장이 장부에 적은 이 대장의 상한을 쓴다. 적힌 게 없으면 가장 큰 값으로 두고 확장 검사에 맡긴다
    const why = checkOpen({ leader: me, model, title, role }, home, readLedger(me, home).max || MAX_WORKERS);
    if (why) return fail(why);
    let message = '';
    if (opt['message-file'] !== undefined) {
      const f = String(opt['message-file'] || '');
      if (!f) return fail('give the file with the instructions: --message-file <file> (or - to read them from stdin)');
      try { message = (f === '-' ? (w.stdin !== undefined ? w.stdin : fs.readFileSync(0, 'utf8')) : fs.readFileSync(path.resolve(f.replace(/^~(?=$|[\\/])/, os.homedir())), 'utf8')).trim(); } catch (e) { return fail(`could not read the instructions: ${(e && e.message) || e}`); }
      if (!message) return fail('the instructions are empty');
      if (message.length > BRIEF_MAX) return fail(`the instructions are too long (${message.length} characters, at most ${BRIEF_MAX}). Point to files instead of pasting them.`);
    }
    const r = await sendRequest({ v: 1, op: 'open', leader: me, model, title, role, ...(message ? { message } : {}), ...(opt.worktree ? { worktree: true } : {}) }, home);
    if (!r.ok) return fail(r.error || 'could not open the worker');
    let n = 0;
    if (task && r.sid) {
      updateLedger(me, home, (d) => {
        n = d.tasks.reduce((m, t) => Math.max(m, Number(t.n) || 0), 0) + 1;
        const now = Date.now();
        d.tasks.push({ n, title: task, worker: r.sid, who: r.name, status: 'doing', since: now, checked: now, result: '' });
      });
    }
    out(`Opened worker "${r.title}" (model ${r.model}${r.role ? ', role ' + r.role : ''}${r.mode ? ', permission mode ' + r.mode + ' like yours' : ''}).`);
    if (n) out(`Task ${n} -> ${r.name}: ${task}`);
    if (r.briefed) out(`It has your instructions and how to report. It starts when you send one line with SendMessage to: ${r.name}   (set notify_when_idle: true), for example "Start."`);
    else out(`${message ? 'Note: this window runs an older Watchtower, which did not pass on your instructions. Send them yourself. ' : ''}Send it work with SendMessage to: ${r.name}   (set notify_when_idle: true)`);
    if (r.worktree) {
      out(`Worktree: ${r.worktree.path} (branch ${r.worktree.branch}). Files git ignores are not there; tell the worker where to find any it needs.`);
      if (r.folder && path.resolve(r.folder) !== path.resolve(r.worktree.path)) out(`Note: the tab started in ${r.folder}, not in its worktree. Tell the worker to use EnterWorktree with the name ${r.worktree.name} before it changes files.`);
    } else if (r.sharedWith && r.sharedWith.length) {
      out(`Note: ${r.sharedWith.join(', ')} also work${r.sharedWith.length > 1 ? '' : 's'} in this folder without a worktree. If more than one of them changes files, they overwrite each other: open file-changing workers with --worktree.`);
    }
    if (r.guide === false) out(`Note: ${r.cwd || 'the project folder'} has no CLAUDE.md, so the worker starts without a project guide. Before giving work, write a short one (what the project is, folders, build and test, where decisions are written; 30 to 60 lines) or name a guide file under "Read first" in your first message.`);
    return 0;
  }

  if (cmd === 'role') {
    const d = readLedger(me, home);
    const w = findWorker(d, pos[1], liveSessions(home));
    const role = oneLine(pos[2], 400);
    if (!w) return fail(`no open worker "${pos[1] || ''}". Run "wt-orch list".`);
    if (!role) return fail('give the role: wt-orch role "<worker>" "<role>"');
    const why = checkRole(role);
    if (why) return fail(why);
    const r = await sendRequest({ v: 1, op: 'role', leader: me, worker: w.sid, role }, home);
    if (!r.ok) return fail(r.error || 'could not set the role');
    out(`"${w.name}" is now: ${role}`);
    return 0;
  }

  if (cmd === 'assign') {
    const d0 = readLedger(me, home);
    const w = findWorker(d0, pos[1], liveSessions(home));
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

  if (cmd === 'watch') {
    if (!fs.existsSync(ledgerFile(me, home))) return fail('nothing to watch yet: start the watch after your first "wt-orch open".');
    const r = await watchLoop(me, home, false);
    if (r.already) { out(`Already watching (process ${r.already}). Nothing to do.`); return 0; }
    if (!r.lines) return 0;
    for (const l of r.lines) out(l);
    out('Tell the user what needs them, then start "wt-orch watch" again with Bash run_in_background.');
    return 0;
  }

  // 깨우기 훅(Claude Code Stop 훅, asyncRewake): 대장이 턴을 끝낼 때마다 Claude Code가 부른다. 대장이 아니거나 열린 일꾼이 없거나
  // 이미 보는 중이면 바로 0으로 끝난다. 사용자에게 전할 일이 생기면 그 줄을 stderr에 쓰고 2로 끝나 쉬고 있던 대장을 깨운다
  if (cmd === 'hook-stop') {
    if (!fs.existsSync(ledgerFile(me, home)) || !openWorkers(readLedger(me, home)).length) return 0;
    const r = await watchLoop(me, home, true);
    if (r.already || !r.lines) return 0;
    w.err('Watchtower wake-up (not an error in your work):\n' + r.lines.join('\n') + '\nTell the user which tab needs them. You need not start wt-orch watch: this hook starts it again when your turn ends.\n');
    return 2;
  }

  if (cmd === 'report') {
    const status = String(pos[1] || '');
    const result = oneLine(pos[2], 300);
    if (!END_STATES.includes(status)) return fail('use: wt-orch report <done|failed|blocked> "<result>"');
    if (!result) return fail('add the result in one line');
    const d0 = ledgerOfWorker(me, home);
    if (!d0 && opt.task) {
      // 대장이 "보고 확인 필요"로 남은 일의 결과를 적는다(일꾼이 메시지로만 보고하고 닫힌 일)
      let n = 0;
      updateLedger(me, home, (d) => {
        const t = d.tasks.find((x) => String(x.n) === String(opt.task) && taskStatus(x) === 'unreported');
        if (!t) return false;
        t.status = status; t.result = result; t.checked = Date.now(); delete t.noReport; n = t.n;
        return undefined;
      });
      if (!n) return fail(`you have no unreported task ${oneLine(opt.task, 20)}. Run "wt-orch list".`);
      out(`Task ${n} is now ${status}.`);
      return 0;
    }
    if (!d0) return fail('this session is not an open worker of any leader.');
    let handoff = '';
    if (opt.handoff !== undefined) {
      const h = handoffPath(opt.handoff);
      if (h.error) return fail(h.error);
      handoff = h.file;
    }
    let hit = null;
    updateLedger(d0.leader, home, (d) => {
      const mine = d.tasks.filter((t) => t.worker === me);
      hit = opt.task ? mine.find((t) => String(t.n) === String(opt.task)) : mine.filter((t) => !END_STATES.includes(t.status)).pop();
      if (!hit) {
        // 대장이 assign을 안 했어도 보고는 남긴다
        const n = d.tasks.reduce((m, t) => Math.max(m, Number(t.n) || 0), 0) + 1;
        const w = d.workers.find((x) => x.sid === me);
        hit = { n, title: oneLine(opt.title, 120) || (w ? w.name : '') || '(not assigned)', worker: me, who: w ? w.name : me.slice(0, 8), status, since: Date.now(), checked: Date.now(), result, ...(handoff ? { handoff } : {}) };
        d.tasks.push(hit);
      } else {
        hit.status = status;
        hit.result = result;
        hit.checked = Date.now();
        if (handoff) hit.handoff = handoff;
      }
      const w = d.workers.find((x) => x.sid === me && !x.closedAt);
      if (w && handoff) w.handoff = handoff; // 그 일꾼의 마지막 인계 파일(닫기 전에 본다)
      return undefined;
    });
    out(`Task ${hit.n} is now ${status}.${handoff ? ` Handoff: ${handoff}.` : ''} Now tell the leader with SendMessage${d0.leaderName ? ` (to: ${d0.leaderName})` : ''}. If your first message named a Ledger, update it before that.`);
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
    const mine = live.get(me);
    const zme = convSize(me, mine && mine.cwd, home);
    if (zme) out(`Your conversation: ${sizeText(zme)}${zme.large ? ' — large: give work to workers; when a piece of work is finished and no worker is running, suggest /compact to the user' : ''}`);
    out(`Workers (${open.length}/${d.max || DEFAULT_WORKERS} open):`);
    if (!d.workers.length) out('  (none)');
    const was = (w) => (nameNow(live, w) !== w.name ? ` (opened as "${w.name}")` : '');
    const size = (w) => { const s = !w.closedAt && live.get(w.sid); const z = s ? convSize(w.sid, s.cwd, home) : null; return z ? ' · conversation ' + sizeText(z) : ''; };
    for (const w of d.workers.slice(-10)) out(`  ${nameNow(live, w)}${was(w)}${w.role ? ' (' + w.role + ')' : ''} · ${w.model} · ${stateText(live, w)}${size(w)}${w.handoff ? ' · handoff ' + w.handoff : ''}`);
    out('Tasks:');
    const tasks = d.tasks.slice(-15);
    if (!tasks.length) out('  (none)');
    const whoNow = (t) => { const w = d.workers.find((x) => x.sid === t.worker); return w ? nameNow(live, w) : t.who; };
    for (const t of tasks) out(`  ${t.n}. [${taskStatus(t)}] ${t.title} — ${whoNow(t)}${t.result ? ' — ' + t.result : taskStatus(t) === 'unreported' ? ' — (closed without a report)' : ''}${t.handoff ? ' — handoff ' + t.handoff : ''}`);
    return 0;
  }

  if (cmd === 'close') {
    const d = readLedger(me, home);
    const w = findWorker(d, pos[1], liveSessions(home));
    if (!w) {
      // 이미 닫힌 일꾼: 남아 있는 탭만 닫는다(세션 목록에서 다시 연 탭 등)
      const c = findWorker(d, pos[1], liveSessions(home), true);
      if (!c) return fail(`no open worker "${pos[1] || ''}". Run "wt-orch list".`);
      const r = await sendRequest({ v: 1, op: 'close', leader: me, worker: c.sid, leftover: true }, home);
      if (!r.ok) return fail(r.error || 'could not close the tab');
      out(`"${c.name}" was already closed. ${r.tabsLeft ? `${r.tabsLeft > 1 ? r.tabsLeft + ' tabs of it are' : '1 tab of it is'} still open: close ${r.tabsLeft > 1 ? 'them' : 'it'} by hand.` : r.tabs ? `Closed ${r.tabs} leftover tab${r.tabs > 1 ? 's' : ''}.` : 'No tab of it is open in this window.'}`);
      return 0;
    }
    // 일꾼은 끝 보고를 보낸 뒤에도 그 차례를 마칠 때까지 잠깐 busy다: 바로 거절하지 않고 기다렸다 닫는다.
    // 사용자를 기다리는(waiting) 일꾼은 기다려도 끝나지 않으므로 바로 거절한다
    const stateNow = () => (liveSessions(home).get(w.sid) || {}).status;
    if (!opt.force) {
      for (const until = Date.now() + CLOSE_WAIT_MS; stateNow() === 'busy' && Date.now() < until;) await sleep(Math.min(1000, CLOSE_WAIT_MS));
      const st = stateNow();
      if (st === 'waiting') return fail(`"${w.name}" is waiting for the user. Tell the user to open its tab, or use --force.`);
      if (st === 'busy') return fail(`"${w.name}" is still busy after ${Math.round(CLOSE_WAIT_MS / 1000)} seconds. Wait for its idle notice, or use --force.`);
    }
    const now = readLedger(me, home).workers.find((x) => x.sid === w.sid) || w; // 기다리는 동안 인계 파일이 적혔거나 닫혔을 수 있다
    if (now.closedAt) { out(`"${w.name}" was already closed.`); return 0; }
    // 닫으면 그 대화에만 있던 판단이 사라진다: 인계 파일이 적혀 있거나, 대장이 적거나, 넘길 것이 없다고 밝혀야 닫는다
    if (opt.handoff !== undefined) {
      const h = handoffPath(opt.handoff);
      if (h.error) return fail(h.error);
      updateLedger(me, home, (x) => { const y = x.workers.find((v) => v.sid === w.sid && !v.closedAt); if (!y) return false; y.handoff = h.file; });
    } else if (!now.handoff && !opt['no-handoff']) {
      return fail(`"${w.name}" has no handoff file. What it learned is lost when it closes: ask it to write one and report with --handoff <file>, or close with --handoff <file> (you wrote it) or --no-handoff (nothing to hand over).`);
    }
    const r = await sendRequest({ v: 1, op: 'close', leader: me, worker: w.sid }, home);
    if (!r.ok) return fail(r.error || 'could not close the worker');
    // 보고 없이 닫힌 일은 "보고 확인 필요"(unreported)로 적는다: 하는 중으로 남겨 두면 장부가 영영 맞지 않고,
    // 실패로 적으면 메시지로만 보고하고 잘 끝낸 일도 실패로 보인다(보고 없이 닫힌 43건 중 39건이 메시지를 보냈다).
    // 다만 글을 한 번도 받지 않은 일꾼(시험으로 열었다 닫음 등)의 일은 시작도 안 했으므로 남기지 않고 장부에서 지운다
    const dropped = [];
    const removed = [];
    const unused = neverMessaged(w.sid, w.cwd, home);
    updateLedger(me, home, (x) => {
      for (const t of x.tasks) if (t.worker === w.sid && t.status === 'doing') { if (unused) removed.push(t.n); else { t.status = 'unreported'; t.checked = Date.now(); dropped.push(t.n); } }
      if (removed.length) x.tasks = x.tasks.filter((t) => !removed.includes(t.n));
      if (!dropped.length && !removed.length) return false;
      return undefined;
    });
    out(`Closed "${w.name}".${r.tabsLeft ? ` (${r.tabsLeft > 1 ? r.tabsLeft + ' tabs of it are' : '1 tab of it is'} still open: close ${r.tabsLeft > 1 ? 'them' : 'it'} by hand, or run "wt-orch close" on it again.)` : r.tabClosed ? '' : ' (Its tab was not found; it is marked closed in the task list.)'}${dropped.length ? ` Task ${dropped.join(', ')} had no wt-orch report and is now unreported. If it told you the result in a message, record it: wt-orch report done|failed|blocked "<result>" --task ${dropped[0]}` : ''}${removed.length ? ` It was never sent a message, so task ${removed.join(', ')} was never started and is removed from the task list.` : ''}`);
    return 0;
  }

  return fail(`unknown command "${cmd}". Run "wt-orch help".`);
}

module.exports = {
  MAX_WORKERS, DEFAULT_WORKERS, UUID_RE, MODEL_ID_RE, TITLE_MAX, rootDir, dirOf, ledgerFile, readLedger, updateLedger, listLedgers, openWorkers,
  ledgerOfWorker, liveSessions, stateText, stalledTasks, finishedWorkers, taskStatus, writeLeaders, briefPrompt, AUTO_CLOSE_MS, leaderAlerts, watchPid, wakeHookFor, WAKE_HOOK_RE, leadHookRe, convSize, startSize, GROW_LARGE, checkOpen, checkRole, reserveWorker, dropReservation, recordWorker, setWorkerRole, markClosed, pendingRequests, claimRequest, respond, oneLine, main, HELP,
};

if (require.main === module) {
  // `wt-orch list | head`처럼 읽는 쪽이 먼저 닫혀도 오류 더미를 내지 않는다(일은 이미 끝났다)
  for (const s of [process.stdout, process.stderr]) s.on('error', (e) => { if (e && e.code === 'EPIPE') process.exit(process.exitCode || 0); throw e; });
  main(process.argv.slice(2), process.env).then((code) => { process.exitCode = code; }, (e) => { process.stderr.write('wt-orch: ' + ((e && e.message) || e) + '\n'); process.exitCode = 1; });
}
