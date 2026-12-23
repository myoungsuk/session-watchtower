'use strict';
// Session Watchtower: Claude Code 세션마다 상태와 바뀐 파일을 옆 창에 보여 준다. 프로젝트 파일은 건드리지 않는다
// (밖에 쓰는 것은 세션 이름 바꾸기의 제목 한 줄과 MCP 스위치의 ~/.claude.json 한 칸뿐, 둘 다 사용자가 누를 때).
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { Worker } = require('worker_threads');
const { execFile } = require('child_process');
const { parsePatch, LIVE_MS, codexPatchText, runningBackground } = require('./scanner');
const mcp = require('./mcp');
const usage = require('./usage');
const phoneboard = require('./phoneboard');
const boardhost = require('./boardhost');
const codexname = require('./codexname');
const orch = require('./orch');

// 화면 글자: 영어 원문 + l10n/bundle.l10n.ko.json(한국어). 날짜·시간 형식만 언어별로 직접 만든다.
const L = (message, ...args) => vscode.l10n.t(message, ...args);
const isKo = () => (vscode.env.language || '').toLowerCase().startsWith('ko');

const VIEW = 'claudeSessionChanges.tree';
const SESSIONS_VIEW = 'claudeSessionChanges.sessions';
const CFG = 'claudeSessionChanges';
const CTX_ALIVE = 'claudeSessionChanges.aliveOnly';
const DIFF_SCHEME = 'claude-session-changes';
const ITEM_SCHEME = 'claude-session-changes-item';
const HOME = os.homedir();
const SCRATCH_DIR_RE = /^\/tmp\/claude-[^/]+\/[^/]+\/[0-9a-f-]{36}\/scratchpad(?:\/(.*))?$/;

let worker = null;
let stopped = false; // 끈 뒤(deactivate): 옛 스레드의 늦은 답이 다시 읽기를 불러도 새 스레드를 띄우지 않는다(띄우면 프로세스가 끝나지 않는다)
let reqId = 0;
let inflight = false;
let pending = null;
let raw = [];
let extraTokens = {}; // 목록에 없는 세션(닫혀서 그룹에서 빠진 일꾼 등)의 토큰: 세션 ID → 합계
let loaded = false;
let stillReading = false;
let lastError = null;
let lastFire = 0;
let aliveOnly = false;
let timer = null;
let treeView = null;
let sessionsView = null;
let sessionsModel = [];
let archivedModel = [];
let ctx = null;
const diffRegistry = new Map();
let diffSeq = 0;

// 보는 기간(시간 단위, 소수 허용: 10분 = 0.1667). 6분보다 짧게는 받지 않는다
const MIN_LOOKBACK_H = 0.1;
// 보는 기간을 글자로: 짧게("24h"·"10 min")와 길게("24 hours"·"10 minutes")
const roundH = (h) => Math.round(h * 100) / 100;
function spanShort(h) { return h < 1 ? L('{0} min', Math.round(h * 60)) : L('{0}h', roundH(h)); }
function spanLong(h) { return h < 1 ? L('{0} minutes', Math.round(h * 60)) : L('{0} hours', roundH(h)); }

function cfg() {
  const c = vscode.workspace.getConfiguration(CFG);
  return {
    lookbackHours: Math.max(MIN_LOOKBACK_H, Number(c.get('lookbackHours', 24)) || 24),
    showShellGuesses: c.get('showShellGuesses', true) !== false,
    hideScratchpadFiles: c.get('hideScratchpadFiles', true) !== false,
    includeSubagents: c.get('includeSubagents', true) !== false,
    pollSeconds: Math.max(2, Number(c.get('pollSeconds', 5)) || 5),
    sessionDetails: c.get('sessionDetails', true) !== false,
    contextSize: c.get('contextSize', true) !== false,
    contextSizeScope: c.get('contextSizeScope', 'workspace') === 'all' ? 'all' : 'workspace',
    sessionListDays: Math.max(0, Math.min(365, Number(c.get('sessionListDays', 90)) || 0)),
    notifyWaiting: c.get('notifyWaiting', true) !== false,
    notifyOverlap: c.get('notifyOverlap', true) !== false,
    overlapIgnore: Array.isArray(c.get('overlapIgnore')) ? c.get('overlapIgnore').map(String) : ['**/.claude/projects/*/memory/**'],
    notifyStuckMinutes: Math.max(0, Number(c.get('notifyStuckMinutes', 10)) || 0),
    explorerMarks: c.get('explorerMarks', true) !== false,
    hideProgramSessions: c.get('hideProgramSessions', false) === true,
    boardPageSize: Math.min(200, Math.max(5, Number(c.get('boardPageSize', 20)) || 20)),
    archiveAfter: String(c.get('archiveAfter', 'claude')),
    statusBar: c.get('statusBar', true) !== false,
    usageStatusBar: c.get('usageStatusBar', true) !== false,
    phoneBoardPorts: (Array.isArray(c.get('phoneBoard.ports')) ? c.get('phoneBoard.ports') : [5290, 5291]).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < 65536).slice(0, 8),
    phoneBoardFolder: String(c.get('phoneBoard.folder', '') || ''),
    newSessionTool: c.get('newSessionTool', 'claude') === 'codex' ? 'codex' : 'claude',
    phoneBoardEnabled: c.get('phoneBoard.enabled', false) === true,
    phoneBoardPort: (() => { const v = Number(c.get('phoneBoard.port', 5290)); return Number.isInteger(v) && v >= 1024 && v < 65536 ? v : 5290; })(),
    phoneBoardLabel: String(c.get('phoneBoard.label', '') || '').slice(0, 30),
    phoneBoardPushDelay: Math.max(0, Math.min(3600, Number(c.get('phoneBoard.pushDelaySeconds', 60)) || 0)),
    usageRefreshMinutes: (() => { const v = Number(c.get('usageRefreshMinutes', 15)); return !isFinite(v) || v <= 0 ? 0 : Math.max(5, Math.min(240, v)); })(),
    includeCodex: c.get('includeCodex', true) !== false,
    attentionDir: expandHome(String(c.get('attentionMarkerDir', '~/.cache/claude-attention') || '')),
  };
}

function expandHome(p) {
  if (!p) return '';
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) return path.join(HOME, p.slice(1));
  return p;
}

// 읽기 스레드에 넘기는 설정(읽은 결과 저장 파일은 VS Code가 이 확장에 주는 전용 폴더)
function workerOpts(extra) {
  const o = cfg();
  return {
    lookbackHours: o.lookbackHours,
    includeCodex: o.includeCodex,
    attentionDir: o.attentionDir,
    cacheFile: ctx ? path.join(ctx.globalStorageUri.fsPath, 'scan-cache-v2.json') : '',
    listDays: o.sessionListDays,
    otherListDays: otherListDays(),
    pinned: Object.fromEntries(pinned),
    workspaceDirs: (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath),
    tallySids: tallySids(), // 그룹 구성원과 장부의 일꾼은 닫혀 있어도 토큰을 센다(열린 세션은 늘 센다)
    ...extra,
  };
}

// 그룹마다 구성원 + 대장 장부에 남은 일꾼(닫히면 그룹에서 빠지지만 그 그룹이 쓴 몫이다)
function closedWorkersOf(g) {
  const lead = leadOf(g);
  return lead ? orch.readLedger(lead, HOME).workers.filter((w) => !w.pending && w.closedAt && !g.members[w.sid]).map((w) => w.sid) : [];
}
function tallySids() {
  return loadGroups().groups.flatMap((g) => [...Object.keys(g.members), ...closedWorkersOf(g)]);
}

// ---------- 표시용 글자 ----------

function fmtTime(ms, withSec) {
  const d = new Date(ms);
  const now = new Date();
  const h = d.getHours();
  const hm = `${((h + 11) % 12) + 1}:${String(d.getMinutes()).padStart(2, '0')}${withSec ? ':' + String(d.getSeconds()).padStart(2, '0') : ''}`;
  const t = isKo() ? `${h < 12 ? '오전' : '오후'} ${hm}` : `${hm} ${h < 12 ? 'AM' : 'PM'}`;
  const same = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return same ? t : `${d.getMonth() + 1}/${d.getDate()} ${t}`;
}

function fmtAgo(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  const ko = isKo();
  if (s < 60) return ko ? '방금 전' : 'just now';
  if (s < 3600) return ko ? `${Math.floor(s / 60)}분 전` : `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return ko ? `${Math.floor(s / 3600)}시간 전` : `${Math.floor(s / 3600)}h ago`;
  return ko ? `${Math.floor(s / 86400)}일 전` : `${Math.floor(s / 86400)}d ago`;
}

function fmtFor(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  const ko = isKo();
  if (s < 60) return ko ? '방금' : 'just now';
  if (s < 3600) return ko ? `${Math.floor(s / 60)}분째` : `${Math.floor(s / 60)}m`;
  if (s < 86400) return ko ? `${Math.floor(s / 3600)}시간째` : `${Math.floor(s / 3600)}h`;
  return ko ? `${Math.floor(s / 86400)}일째` : `${Math.floor(s / 86400)}d`;
}

// Claude Code가 ~/.claude/sessions/<pid>.json에 적는 status: busy·idle·waiting(waitingFor: permission prompt | input needed)
// 색은 Claude 세션 목록과 같게: 작업 중 초록, 승인·답 기다림 파랑, 방금 끝남(Claude의 "안 읽음") 주황, 쉬는 중 회색
const DONE_MS = 10 * 60 * 1000;
// 끊긴 백그라운드 작업: 창을 다시 불러오는 등으로 세션이 다시 시작된 뒤 아직 답이 없다(작업 중이면 이미 움직이고 있으니 보이지 않는다)
const cutOf = (s) => (s && s.alive && s.status !== 'busy' && s.cut && s.cut.ts ? s.cut : null);
const CUT_ICON = () => new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.orange'));
function stateOf(s) {
  const sinceShort = s.statusSince ? fmtFor(s.statusSince) : '';
  const since = sinceShort ? ' · ' + sinceShort : '';
  if (!s.alive) {
    // 실행 중 목록(~/.claude/sessions)에 없음: 창을 닫았거나 끝난 세션. 이어서 쓰면 다시 켜진다.
    const ago = fmtAgo(s.lastActivity);
    return { key: 'off', label: L('Off (no Claude process)'), short: L('Off'), time: ago, text: `${L('Off')} · ${ago}`, icon: new vscode.ThemeIcon('circle-outline', new vscode.ThemeColor('disabledForeground')) };
  }
  if (s.status === 'busy') {
    const quietMin = Math.floor((Date.now() - s.lastActivity) / 60000);
    const quiet = quietMin >= 10 ? ` · ${L('no log for {0}m', quietMin)}` : '';
    return { note: quiet.slice(3), key: 'busy', label: L('Working'), short: L('Working'), time: sinceShort, text: `${L('Working')}${since}${quiet}`, icon: new vscode.ThemeIcon('loading~spin', new vscode.ThemeColor('charts.green')) };
  }
  if (s.status === 'waiting') {
    const what = s.waitingFor === 'permission prompt' ? L('needs approval') : s.waitingFor === 'input needed' ? L('needs answer') : L('waiting');
    return { key: 'waiting', label: L('Waiting ({0})', what), short: what, time: sinceShort, text: `${L('Waiting')} · ${what}${since}`, icon: new vscode.ThemeIcon('bell-dot', new vscode.ThemeColor('charts.blue')) };
  }
  if (s.status === 'idle') {
    // 쉰 시간은 마지막 대화부터 센다. 상태가 바뀐 시각은 창을 다시 열 때도 새로 찍혀서,
    // 6시간 전에 끝난 세션이 "방금 끝남"으로 보였다.
    const from = Math.min(s.statusSince || Infinity, s.lastActivity || Infinity);
    const idleFor = Number.isFinite(from) ? fmtFor(from) : '';
    const idleSince = idleFor ? ' · ' + idleFor : '';
    if (s.lastActivity && Date.now() - s.lastActivity < DONE_MS) {
      return { key: 'done', label: L('Just finished'), short: L('Just finished'), time: idleFor, text: `${L('Just finished')}${idleSince}`, icon: new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('charts.orange')) };
    }
    return { key: 'idle', label: L('Idle'), short: L('Idle'), time: idleFor, text: `${L('Idle')}${idleSince}`, icon: new vscode.ThemeIcon('debug-pause') };
  }
  return { key: 'alive', label: L('Running'), short: L('Running'), time: '', text: L('Running'), icon: new vscode.ThemeIcon('circle-filled') };
}


// 지금 고치는 파일. 고치는 도구는 대개 1초 안에 끝나 "도구가 도는 순간"만 보면 화면에 잡히지 않는다.
// 그래서 (가) 아직 끝나지 않은 고치기 도구가 겨냥한 파일(승인 대기 포함),
// (나) 작업 중인 세션이 방금(LIVE_MS 안) 바꾼 파일,
// (다) 작업 중인 세션의 목록에 있는 파일 가운데 디스크에서 방금 바뀐 파일(스크립트로 고쳐 기록이 없는 수정)을 "고치는 중"으로 본다.
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
function liveState(s, f) {
  if (!s.alive || (s.status !== 'busy' && s.status !== 'waiting')) return null;
  const a = s.activity;
  if (a && !a.done && a.path === f.path && EDIT_TOOLS.has(a.tool)) return s.status === 'waiting' ? 'approval' : 'editing';
  if (s.status !== 'busy') return null;
  return Date.now() - f.lastTs < LIVE_MS || (s.liveFiles || []).includes(f.path) ? 'editing' : null;
}

// "고치는 중" 표시는 새 기록이 없어도 시간이 지나면 꺼져야 한다 → 가장 먼저 끝나는 시각에 한 번 다시 그린다
let liveTimer = null;
function scheduleLiveExpiry() {
  if (liveTimer) { clearTimeout(liveTimer); liveTimer = null; }
  const t = Date.now();
  let next = Infinity;
  for (const s of model) {
    if (!s.alive || s.status !== 'busy') continue;
    for (const f of s.files) {
      const left = f.lastTs + LIVE_MS - t;
      if (left > 0 && left < next) next = left;
    }
  }
  if (next === Infinity) return;
  liveTimer = setTimeout(() => { liveTimer = null; provider.fire(); updateExplorerMarks(); scheduleLiveExpiry(); }, next + 200);
  if (liveTimer.unref) liveTimer.unref();
}

// "지금 하는 일": 마지막 도구 호출을 쉬운 말로(진행 중일 때만 의미가 있음)
function activityText(a) {
  if (!a || !a.tool) return '';
  const arg = a.arg || '';
  switch (a.tool) {
    case 'Bash': case 'exec': return arg ? L('Running: {0}', arg) : L('Running a command');
    case 'Edit': case 'Write': case 'MultiEdit': case 'NotebookEdit': case 'apply_patch': return arg ? L('Editing {0}', arg) : L('Editing files');
    case 'Read': return arg ? L('Reading {0}', arg) : L('Reading files');
    case 'Grep': case 'Glob': return arg ? L('Searching {0}', arg) : L('Searching');
    case 'Agent': case 'Task': return arg ? L('Subagent: {0}', arg) : L('Running a subagent');
    case 'WebSearch': return arg ? L('Web search: {0}', arg) : L('Searching the web');
    case 'WebFetch': return arg ? L('Opening {0}', arg) : L('Opening a web page');
    default: return arg ? `${a.tool}: ${arg}` : a.tool;
  }
}

// 하위 에이전트가 일하는 중이면 몇 개인지
function subText(s, st) {
  const n = s.subagents ? s.subagents.active : 0;
  if (!n || (st.key !== 'busy' && st.key !== 'waiting')) return '';
  return n === 1 ? L('1 subagent working') : L('{0} subagents working', n);
}

// 작업 중이면 진행 중인 도구, 도구가 끝났으면 "생각 중", 기다림이면 기다리는 도구
function nowText(s, st) {
  if (st.key !== 'busy' && st.key !== 'waiting') return '';
  if (s.activity && !s.activity.done) return activityText(s.activity);
  return st.key === 'busy' ? L('Thinking…') : '';
}

function sessionTooltip(s, st) {
  const now = nowText(s, st);
  return [
    s.title,
    L('Status: {0}', st.label) + (s.statusSince ? ' ' + L('(since {0})', fmtTime(s.statusSince, true)) : ''),
    now ? L('Now: {0}', now) : null,
    cutOf(s) ? L('Background task cut when the session restarted ({0}) and no reply since: {1}. Ask the session to check it and carry on.', fmtTime(s.cut.ts, true), s.cut.what.join(', ') || '?') : null,
    s.pinned ? L("Loaded on request: changes from the last {0} of this session's work.", spanShort(cfg().lookbackHours)) : null,
    s.address ? L('Address: {0}', s.address) : null,
    s.cwd ? L('Folder: {0}', s.cwd) : null,
    L('Last log: {0}', fmtTime(s.lastActivity, true)),
    L('Session ID: {0}', s.sid),
  ].filter(Boolean).join('\n');
}

function displayDir(p, s) {
  const d = path.dirname(p);
  const m = SCRATCH_DIR_RE.exec(d);
  if (m) return 'scratchpad' + (m[1] ? '/' + m[1] : '');
  const mem = /^(.*)\/\.claude\/projects\/[^/]+\/memory$/.exec(d);
  if (mem && mem[1] === HOME) return L('Claude memory');
  if (s.cwd && d === s.cwd) return '';
  if (s.cwd && d.startsWith(s.cwd + '/')) return path.relative(s.cwd, d);
  if (d === HOME) return '~';
  if (d.startsWith(HOME + path.sep)) return '~' + path.sep + d.slice(HOME.length + 1);
  return d;
}

function counts(add, del) {
  return add || del ? `+${add} −${del}` : '';
}

const kindText = (k) => ({ edit: L('edit tool'), bash: L('shell command'), shell: L('shell command (guessed)'), commit: L('commit'), cxedit: L('Codex edit') })[k] || k;

// ---------- 모델 → 화면 묶음 ----------

let model = [];
let existsMemo = new Map();

function existsCached(p) {
  if (!existsMemo.has(p)) existsMemo.set(p, fs.existsSync(p));
  return existsMemo.get(p);
}

function rebuild() {
  const o = cfg();
  const out = [];
  existsMemo = new Map();
  const archive = loadArchive();
  for (const s of raw) {
    if (aliveOnly && !s.alive) continue;
    // 직접 보관한 세션만 숨긴다. 오래돼서 보관함에 간 세션은 보는 기간 안에 바꾼 파일이 있으면 계속 보여 준다
    if (archiveReason(s, archive, 0) === 'manual') continue;
    const files = new Map();
    const unresolved = [];
    for (const c of s.changes) {
      if (!c.path) { unresolved.push(c); continue; }
      if (o.hideScratchpadFiles && c.scratch) continue;
      if (!o.showShellGuesses && c.kind === 'shell') continue;
      if (!o.includeSubagents && c.sub) continue;
      let f = files.get(c.path);
      if (!f) {
        f = { path: c.path, changes: [], add: 0, del: 0, kinds: new Set(), lastTs: 0 };
        files.set(c.path, f);
      }
      f.changes.push(c);
      f.kinds.add(c.kind);
      if (c.ts > f.lastTs) f.lastTs = c.ts;
    }
    const list = [...files.values()];
    for (const f of list) {
      f.changes.sort((a, b) => b.ts - a.ts);
      const exact = f.changes.filter((c) => c.kind === 'edit' || c.kind === 'bash' || c.kind === 'cxedit');
      const src = exact.length ? exact : f.changes.filter((c) => c.kind === 'commit');
      for (const c of src) { f.add += c.add || 0; f.del += c.del || 0; }
      const oldest = f.changes[f.changes.length - 1];
      const newest = f.changes[0];
      f.created = !!(oldest && oldest.created);
      // 색은 git 관례대로 "무엇이 바뀌었나"만: A 새 파일(초록) · M 수정(노랑) · D 지금 없음(빨강) · ? 셸 글자 추정(회색, 확실하지 않음)
      f.deleted = !!(newest && newest.deleted) || !existsCached(f.path);
      const sure = f.kinds.has('edit') || f.kinds.has('bash') || f.kinds.has('cxedit') || f.kinds.has('commit');
      f.badge = f.deleted ? 'D' : !sure ? '?' : f.created ? 'A' : 'M';
    }
    list.sort((a, b) => b.lastTs - a.lastTs);
    if (!list.length && !unresolved.length && !s.alive) continue;
    // 같은 파일을 다른 세션도 고쳤으면 표시한다(알리지 않기로 한 파일은 뺀다)
    const ov = new Map((s.overlaps || []).filter((o) => !overlapIgnored(o.path)).map((o) => [o.path, o.with]));
    for (const f of list) f.overlap = ov.get(f.path) || null;
    out.push({ ...s, files: list, unresolved });
  }
  out.sort((a, b) => Number(inWorkspace(b)) - Number(inWorkspace(a)));
  model = out;
  if (treeView) {
    treeView.description = L('Last {0}', spanShort(o.lookbackHours)) + (aliveOnly ? ' · ' + L('open only') : '');
    treeView.message = stillReading ? L('Reading more logs…') : undefined;
  }
  rebuildSessions();
  provider.fire();
  updateExplorerMarks();
  scheduleLiveExpiry();
  checkOverlaps();
}

// ---------- 겹침(같은 파일을 두 세션이 고침) ----------
// "이 파일은 알리지 않기"로 고른 파일은 파일에 적어 같은 컴퓨터의 여러 창이 함께 쓴다.
let overlapIgnoreMemo = { mtimeMs: -1, list: [] };
function overlapIgnoreFile() {
  return ctx ? path.join(ctx.globalStorageUri.fsPath, 'overlap-ignore.json') : '';
}
function loadOverlapIgnore() {
  const f = overlapIgnoreFile();
  if (!f) return [];
  try {
    const st = fs.statSync(f);
    if (st.mtimeMs !== overlapIgnoreMemo.mtimeMs) {
      const data = JSON.parse(fs.readFileSync(f, 'utf8'));
      overlapIgnoreMemo = { mtimeMs: st.mtimeMs, list: Array.isArray(data) ? data.map(String) : [] };
    }
  } catch { overlapIgnoreMemo = { mtimeMs: -1, list: [] }; }
  return overlapIgnoreMemo.list;
}
function saveOverlapIgnore(list) {
  const f = overlapIgnoreFile();
  if (!f) return;
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(list));
    overlapIgnoreMemo = { mtimeMs: fs.statSync(f).mtimeMs, list };
  } catch (e) {
    vscode.window.showWarningMessage(L('Could not save the list of ignored files: {0}', String((e && e.message) || e)));
  }
}
// 간단한 glob: ** 는 폴더를 넘어, * 는 한 칸 안에서, ? 는 한 글자
const globMemo = new Map();
function globToRe(g) {
  if (!globMemo.has(g)) {
    const src = String(g).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '.*');
    let re = null;
    try { re = new RegExp('^' + src + '$'); } catch { re = null; }
    globMemo.set(g, re);
  }
  return globMemo.get(g);
}
function overlapIgnored(p) {
  if (loadOverlapIgnore().includes(p)) return true;
  const norm = p.split(path.sep).join('/');
  return cfg().overlapIgnore.some((g) => { const re = globToRe(g); return !!re && (re.test(norm) || re.test(path.basename(p))); });
}

// 새로 생긴 겹침을 한 번 알린다(이 폴더 세션, 방금 고친 것만. 창을 열 때 이미 있던 겹침은 표시만 하고 알리지 않는다)
const overlapSeen = new Set();
let overlapSeeded = false;
function checkOverlaps() {
  const first = !overlapSeeded;
  if (loaded && !stillReading) overlapSeeded = true;
  for (const s of model) {
    for (const f of s.files) {
      for (const o of f.overlap || []) {
        const key = f.path + '|' + [s.sid, o.sid].sort().join('|');
        if (overlapSeen.has(key)) continue;
        overlapSeen.add(key);
        // 둘 중 나중에 고친 쪽이 이 폴더의 세션이고, 방금(2분 안) 고쳤을 때만 알린다
        if (first || !cfg().notifyOverlap || !inWorkspace(s) || f.lastTs < o.ts || Date.now() - f.lastTs > 120000) continue;
        const compare = L('Compare both changes');
        const mute = L("Don't warn for this file");
        Promise.resolve(vscode.window.showWarningMessage(L('"{0}" just changed {1}. "{2}" also changed this file ({3}).', s.title, path.basename(f.path), o.title, fmtAgo(o.ts)), compare, mute)).then((pick) => {
          if (pick === compare) openOverlapCompare(f.path, s.sid, o.sid);
          else if (pick === mute) { saveOverlapIgnore([...new Set([...loadOverlapIgnore(), f.path])]); rebuild(); }
        });
      }
    }
  }
}

// 세션 줄의 ⚠ 표를 누름: 겹친 파일을 보여 주고, 파일마다 두 변경 비교·경고 그만, 또는 모두 경고 그만
async function showOverlaps(sid) {
  const m = model.find((x) => x.sid === sid);
  const files = m ? m.files.filter((f) => f.overlap && f.overlap.length) : [];
  if (!files.length) return undefined;
  const all = { label: L('Stop warning for these {0} file(s)', files.length), all: true };
  const items = [all, ...files.map((f) => ({
    label: path.basename(f.path),
    description: L('also changed by {0}', f.overlap.map((o) => '"' + o.title + '"').join(', ')),
    detail: displayDir(f.path, raw.find((x) => x.sid === sid) || {}) || undefined, f,
  }))];
  const pick = await vscode.window.showQuickPick(items, { placeHolder: L('Files that another session also changed') });
  if (!pick) return undefined;
  const mute = (paths) => {
    saveOverlapIgnore([...new Set([...loadOverlapIgnore(), ...paths])]);
    rebuild();
    vscode.window.showInformationMessage(L('No overlap warning for {0} file(s) any more. "Warn about overlapping edits for every file again" turns them back on.', paths.length));
  };
  if (pick.all) return mute(files.map((f) => f.path));
  const compare = L('Compare both changes');
  const stop = L("Don't warn for this file");
  const act = await vscode.window.showQuickPick([compare, stop], { placeHolder: path.basename(pick.f.path) });
  if (act === compare) {
    const other = [...pick.f.overlap].sort((a, b) => (b.ts || 0) - (a.ts || 0))[0];
    return openOverlapCompare(pick.f.path, sid, other.sid);
  }
  if (act === stop) return mute([pick.f.path]);
  return undefined;
}

// 두 세션이 각각 그 파일에 한 변경을 비교 창 두 개로 연다
async function openOverlapCompare(p, sidA, sidB) {
  for (const sid of [sidB, sidA]) {
    const s = model.find((x) => x.sid === sid);
    const f = s && s.files.find((x) => x.path === p);
    if (f) await openFileDiff({ s, f }, { keep: true, label: s.title });
  }
}

// ---------- 대화 내용으로 세션 찾기 ----------
// 처음에는 대화 기록 전체를 한 번 읽어 "내가 쓴 말"만 모아 둔다. 오래 걸릴 수 있어 화면용 일꾼과 따로 띄운다.
let searchWorker = null;
let searchSeq = 0;
const searchWaiters = new Map();
function ensureSearchWorker() {
  if (!searchWorker) {
    searchWorker = new Worker(path.join(__dirname, 'worker.js'));
    searchWorker.on('message', (m) => {
      const w = searchWaiters.get(m.id);
      if (!w) return;
      if (m.type === 'searchProgress') { if (w.onProgress) w.onProgress(m.done, m.total); return; }
      if (m.type === 'searchResult') { searchWaiters.delete(m.id); w.resolve(m); }
    });
    const fail = (e) => { for (const w of searchWaiters.values()) w.resolve({ results: [], total: 0, error: String((e && e.message) || e || 'stopped') }); searchWaiters.clear(); searchWorker = null; };
    searchWorker.on('error', fail);
    searchWorker.on('exit', () => fail(null));
  }
  return searchWorker;
}

function searchPrompts(query, onProgress) {
  ensureSearchWorker();
  const id = ++searchSeq;
  return new Promise((resolve) => {
    searchWaiters.set(id, { resolve, onProgress });
    searchWorker.postMessage({ type: 'search', id, query, opts: { indexFile: ctx ? path.join(ctx.globalStorageUri.fsPath, 'prompt-index-v1.json') : '' } });
  });
}

// 찾은 글귀를 한 줄로 읽기 좋게: 마크다운 굵게·코드 표시와 표 구분 줄을 빼고, 표 칸은 " · "로 잇는다
function cleanSnippet(s) {
  return String(s || '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\|?[\s:|-]*-{3,}[\s:|-]*\|?/g, ' ')
    .replace(/\s*\|\s*/g, ' · ')
    .replace(/\s+/g, ' ')
    .replace(/ · (?:· )+/g, ' · ')
    .replace(/^(…)? · /, '$1 ')
    .replace(/ · $/, '')
    .trim();
}

const isCodexHit = (r) => String(r.sid).startsWith('codex:');

function searchConversations(initial) {
  const qp = vscode.window.createQuickPick();
  qp.placeholder = L('Type words from what you wrote or what the session answered (all of them must match)');
  qp.matchOnDescription = true;
  qp.matchOnDetail = true;
  let seq = 0;
  let timer = null;
  const run = async () => {
    const q = qp.value.trim();
    const mine = ++seq;
    if (!q) { qp.items = []; qp.busy = false; qp.title = undefined; return; }
    qp.busy = true;
    const res = await searchPrompts(q, (done, total) => { if (mine === seq) qp.title = L('Reading conversation logs… {0}/{1}', done, total); });
    if (mine !== seq) return;
    qp.busy = false;
    // 세션마다 한 줄: 윗줄은 세션 이름·때·찾은 곳 수, 아랫줄은 가장 최근에 찾은 글귀(고르면 그 세션을 연다)
    const sessions = res.sessions || res.results.map((r) => ({ ...r, hits: 1 }));
    const nSessions = res.sessionTotal != null ? res.sessionTotal : sessions.length;
    qp.title = res.error ? res.error
      : !res.total ? L('{0} matches', 0)
      : L('{0} sessions · {1} matches', nSessions, res.total) + (nSessions > sessions.length ? ' ' + L('(showing the newest {0})', sessions.length) : '');
    const toItem = (r) => {
      const text = cleanSnippet(r.snippet);
      return {
        // Codex 대화는 맨 앞에 아이콘과 "Codex ·"를 붙인다(누르면 Claude 대화가 아니라 Codex 확장이나 터미널의 Codex CLI로 열린다)
        label: (isCodexHit(r) ? '$(robot) Codex · ' : '') + String(r.title || '').replace(/\s+/g, ' ').slice(0, 60),
        description: [r.ts ? fmtAgo(r.ts) : '', r.hits > 1 ? L('{0} places', r.hits) : '', r.project && !inWorkspace({ cwd: r.cwd }) ? r.project : ''].filter(Boolean).join(' · '),
        // 답에서 찾은 것은 "답:"을 붙인다
        detail: r.inAnswer ? L('Answer: {0}', text) : text,
        alwaysShow: true, // 걸러 내기는 이미 끝났다(보이는 글귀에 낱말이 다 들어 있지 않을 수 있다)
        r,
      };
    };
    // Claude Code와 Codex가 섞이면 구역을 나눈다(각 구역 안은 최근 것부터). 한 종류뿐이면 구역 줄 없이 그대로
    const claudeHits = sessions.filter((r) => !isCodexHit(r));
    const codexHits = sessions.filter(isCodexHit);
    const sep = (label) => ({ label, kind: vscode.QuickPickItemKind.Separator, alwaysShow: true });
    qp.items = claudeHits.length && codexHits.length
      ? [sep('Claude Code'), ...claudeHits.map(toItem), sep('Codex'), ...codexHits.map(toItem)]
      : sessions.map(toItem);
  };
  qp.onDidChangeValue(() => { if (timer) clearTimeout(timer); timer = setTimeout(run, 250); });
  qp.onDidAccept(() => {
    const it = qp.selectedItems[0] || qp.activeItems[0];
    if (!it || !it.r) return;
    qp.hide();
    // 지금 읽어 둔 세션이면 그대로, 아니면 찾은 정보로 연다(오래된 세션일 수 있다)
    if (!raw.some((x) => x.sid === it.r.sid)) raw.push({ sid: it.r.sid, title: it.r.title, cwd: it.r.cwd, project: it.r.project, changes: [] });
    openClaudeSession(it.r.sid);
  });
  qp.onDidHide(() => { if (timer) clearTimeout(timer); qp.dispose(); });
  qp.show();
  if (initial) { qp.value = String(initial); run(); }
  return qp;
}

// ---------- 세션 이름 바꾸기 ----------
// Claude Code가 이름을 바꿀 때와 똑같이, 대화 기록 끝에 제목 기록 한 줄({type:"custom-title"})을 덧붙인다.
// Codex 대화는 Codex의 공식 이름 바꾸기 통로(app-server thread/name/set)에 맡긴다(codexname.js). Codex 파일은 직접 고치지 않는다.
// 프로젝트 파일은 건드리지 않는다.
async function renameSession(arg) {
  const sid = sidOf(arg);
  const s = raw.find((x) => x.sid === sid);
  if (!s) return false;
  const isCodex = s.agent === 'codex' || sid.startsWith('codex:');
  if (!isCodex && await renameInClaudeTab(s)) return true;
  const input = await vscode.window.showInputBox({
    prompt: L('New name for this session'),
    value: String(s.title || '').replace(/\s+/g, ' '),
    validateInput: (v) => (!String(v).trim() ? L('The name cannot be empty.') : String(v).length > 200 ? L('The name is too long (200 characters at most).') : undefined),
  });
  const title = String(input || '').replace(/\s+/g, ' ').trim();
  // 같은 이름이어도 /clear로 이어받아 잠시 보여 주던 이름이면 기록에 남긴다(그래야 Claude Code 목록에도 그 이름이 보인다)
  if (!title || title.length > 200 || (title === s.title && s.titleSource !== 'inherited')) return false;
  if (isCodex) return renameCodexSession(s, sid, title);
  const file = s.file;
  try {
    if (!file || !UUID_RE.test(sid)) throw new Error('no session log');
    // 기록 끝이 줄 바꿈이 아니면 Claude Code가 한 줄을 쓰는 도중일 수 있다 → 잠깐 기다렸다가 다시 본다(줄 가운데에 끼어들면 기록이 깨진다)
    let ok = false;
    for (let i = 0; i < 5 && !ok; i++) {
      const fd = fs.openSync(file, 'r');
      try { const size = fs.fstatSync(fd).size; const b = Buffer.alloc(1); ok = size === 0 || (fs.readSync(fd, b, 0, 1, size - 1) === 1 && b[0] === 10); } finally { fs.closeSync(fd); }
      if (!ok) await new Promise((r) => setTimeout(r, 200));
    }
    if (!ok) throw new Error(L('the session log is being written right now; try again in a moment'));
    fs.appendFileSync(file, JSON.stringify({ type: 'custom-title', sessionId: sid, customTitle: title }) + '\n');
  } catch (e) {
    vscode.window.showWarningMessage(L('Could not rename the session: {0}', String((e && e.message) || e)), { modal: true });
    return false;
  }
  s.title = title; // 다음 읽기 전에도 바로 보이게
  rebuild();
  requestScan(true);
  return true;
}

// 이 창에 그 대화 탭이 열려 있으면 Claude Code 자기 이름 바꾸기(탭 메뉴 "Rename Session Tab")에 맡긴다.
// 기록에 한 줄만 덧붙이면 열린 탭 이름은 그대로 남는다(Claude Code는 탭 이름을 메모리에 들고 있다, 2.1.346 확인).
// 이 명령은 앞에 보이는 탭만 바꾸므로, 그 대화를 앞으로 가져온 뒤 앞 탭이 정말 그 대화인지 확인하고 부른다. 아니면 기록에 덧붙이는 길로 간다.
const CLAUDE_RENAME_TAB = 'claude-vscode.renameSessionTab';
function activeTab() {
  const tg = vscode.window.tabGroups;
  if (!tg) return null;
  const g = tg.activeTabGroup || (tg.all || []).find((x) => x.isActive);
  return (g && (g.activeTab || (g.tabs || []).find((x) => x.isActive))) || null;
}
function activeClaudeTab() {
  const t = activeTab();
  return t && t.input && typeof t.input.viewType === 'string' && CLAUDE_PANEL_RE.test(t.input.viewType) ? t : null;
}
async function renameInClaudeTab(s) {
  if (!s.alive || !inWorkspace(s) || !s.title) return false;
  // 같은 이름의 대화가 이 창에 둘 이상이면 탭이 어느 대화인지 모른다
  if (raw.filter((x) => x.agent !== 'codex' && x.alive && inWorkspace(x) && oneLine(x.title) === oneLine(s.title)).length !== 1) return false;
  const tabs = ((vscode.window.tabGroups && vscode.window.tabGroups.all) || []).flatMap((g) => g.tabs || []);
  if (!tabs.some((t) => t && t.input && typeof t.input.viewType === 'string' && CLAUDE_PANEL_RE.test(t.input.viewType) && tabLabelMatches(s.title, t.label))) return false;
  let cmds = [];
  try { cmds = await vscode.commands.getCommands(true); } catch { return false; }
  if (!cmds.includes(CLAUDE_RENAME_TAB)) return false;
  await openClaudeSession(s.sid);
  // 탭이 앞으로 오기까지 잠깐 걸린다(최대 1초)
  for (let i = 0; i < 10; i++) {
    const a = activeClaudeTab();
    if (a && tabLabelMatches(s.title, a.label)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const t = activeClaudeTab();
  if (!t || !tabLabelMatches(s.title, t.label)) return false;
  try { await vscode.commands.executeCommand(CLAUDE_RENAME_TAB); } catch { return false; }
  requestScan(true);
  return true;
}

async function renameCodexSession(s, sid, title) {
  const ext = vscode.extensions.getExtension('openai.chatgpt');
  const bin = codexname.findCodexBin(ext ? [ext.extensionPath] : []);
  const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: L('Renaming the Codex session…') },
    () => codexname.setCodexThreadName({ bin, threadId: sid.slice(6), name: title }));
  if (!r.ok) {
    vscode.window.showWarningMessage(r.reason === 'missing'
      ? L('Could not rename the Codex session: the Codex program was not found. Install the Codex extension or the codex CLI, or rename it in Codex.')
      : L('Could not rename the session: {0}', r.message), { modal: true });
    return false;
  }
  s.title = title; // 다음 읽기 전에도 바로 보이게
  s.titleSource = 'custom';
  rebuild();
  requestScan(true);
  return true;
}

// ---------- 변경 요약(마크다운) ----------
function relTo(p, base) {
  return base && (p === base || p.startsWith(base + path.sep)) ? path.relative(base, p) : p.startsWith(HOME + path.sep) ? '~' + path.sep + p.slice(HOME.length + 1) : p;
}
function summaryOf(s) {
  const lines = [];
  const add = s.files.reduce((a, f) => a + (f.add || 0), 0);
  const del = s.files.reduce((a, f) => a + (f.del || 0), 0);
  const ts = s.files.flatMap((f) => f.changes.map((c) => c.ts)).filter(Boolean);
  const from = ts.length ? fmtTime(Math.min(...ts)) : '';
  const to = ts.length ? fmtTime(Math.max(...ts)) : '';
  const span = from === to ? from : `${from} ~ ${to}`;
  lines.push(`### ${String(s.title).replace(/\s+/g, ' ')}${s.agent === 'codex' ? ' (Codex)' : ''}`);
  lines.push('');
  lines.push(`- ${[s.files.length === 1 ? L('1 file') : L('{0} files', s.files.length), `+${add} −${del}`, span].filter(Boolean).join(' · ')}`);
  const commits = new Map();
  for (const f of s.files) for (const c of f.changes) if (c.kind === 'commit' && c.sha) { if (!commits.has(c.sha)) commits.set(c.sha, { msg: c.msg || '', n: 0 }); commits.get(c.sha).n++; }
  for (const c of s.unresolved || []) if (c.sha && !commits.has(c.sha)) commits.set(c.sha, { msg: c.msg || '', n: 0 });
  if (commits.size) {
    lines.push(`- ${L('Commits')}:`);
    for (const [sha, c] of commits) lines.push(`  - \`${String(sha).slice(0, 7)}\` ${String(c.msg).split('\n')[0]}`);
  }
  if (s.files.length) {
    lines.push(`- ${L('Files')}:`);
    for (const f of s.files.slice(0, 40)) lines.push(`  - \`${relTo(f.path, s.cwd)}\` ${f.badge}${f.add || f.del ? ` (+${f.add} −${f.del})` : ''}${f.overlap ? ' ⚠ ' + L('also changed by {0}', f.overlap.map((o) => o.title).join(', ')) : ''}`);
    if (s.files.length > 40) lines.push(`  - … ${L('and {0} more', s.files.length - 40)}`);
  }
  return lines.join('\n');
}
function summaryMarkdown(list, heading) {
  return [`## ${heading}`, '', ...list.map((s) => summaryOf(s) + '\n')].join('\n').trimEnd() + '\n';
}
// 다른 세션에게 이 세션의 대화를 읽히기(11-30 사용자 "다른 세션에 대화내용 보라고"). claude.ai Remote Control 주소는
// 로그인한 브라우저에서만 열려 다른 Claude 세션이 읽지 못한다 → 대화 끝부분(내 말·Claude 글·도구 한 줄)을 비밀값을 가린
// Markdown 파일로 저장하고 그 경로를 담은 한 줄을 복사한다. 원본 기록(jsonl)은 도구 결과까지 들어 있어 크고 비밀값이 그대로다
const SHARE_TALK = 80;
function shareDir() { return path.join(os.homedir(), '.claude', 'session-watchtower', 'shared'); }
async function shareConversation(sid) {
  const s = raw.find((x) => x.sid === sid);
  if (!s || !s.file) { vscode.window.showInformationMessage(L('This session has no conversation record to share.')); return ''; }
  const T = require('./board/lib/transcript');
  let conv;
  try { conv = T.conversationTail(s.file, SHARE_TALK, true); } catch { conv = { items: [], more: false }; }
  if (!conv.items.length) { vscode.window.showInformationMessage(L('This session has no conversation record to share.')); return ''; }
  const title = T.maskSecrets(String(s.title || sid.slice(0, 8))).replace(/\s+/g, ' ').slice(0, 200);
  const agentName = String(sid).startsWith('codex:') ? 'Codex' : 'Claude';
  const talk = conv.items.filter((x) => x.role !== 'tool').length;
  const out = ['# ' + title, '', '> ' + L('Conversation of this session, last {0} messages. Secrets are masked; tool results are left out; written {1}.', talk, fmtTime(Date.now()))];
  if (s.cwd) out.push('> ' + L('Folder: {0}', s.cwd));
  if (conv.more) out.push('> ' + L('Earlier messages are not included.'));
  out.push('');
  for (const it of conv.items) {
    if (it.role === 'tool') { out.push('- `' + it.name + '` ' + String(it.text || '').replace(/\s+/g, ' ')); continue; }
    out.push('', '## ' + (it.role === 'user' ? L('User') : agentName) + (it.ts ? ' · ' + fmtTime(it.ts) : ''), '', String(it.text || ''), '');
  }
  const dir = shareDir();
  const file = path.join(dir, String(sid).replace(/[^A-Za-z0-9-]/g, '_') + '.md');
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, out.join('\n').replace(/\n{3,}/g, '\n\n') + '\n', { mode: 0o600 });
    fs.chmodSync(file, 0o600); // 전에 만든 파일은 mode가 바뀌지 않는다
  } catch (e) {
    vscode.window.showWarningMessage(L('Could not write the conversation file: {0}', String((e && e.message) || e)), { modal: true });
    return '';
  }
  const text = L('Please read the conversation of the session "{0}" in this file: {1}', title, file);
  await vscode.env.clipboard.writeText(text);
  vscode.window.showInformationMessage(L('Copied a line that points another session to this conversation ({0} messages). Paste it into that session.', talk));
  return file;
}

async function copySummary(arg) {
  const sid = sidOf(arg);
  const s = model.find((x) => x.sid === sid);
  if (!s || !s.files.length) { vscode.window.showInformationMessage(L('This session has no changed files in the last {0}.', spanShort(cfg().lookbackHours))); return ''; }
  const md = summaryMarkdown([s], L('Session changes · last {0}', spanShort(cfg().lookbackHours)));
  await vscode.env.clipboard.writeText(md);
  vscode.window.showInformationMessage(L('Copied a summary of {0} file(s) as Markdown.', s.files.length));
  return md;
}
async function copyFolderSummary() {
  const list = model.filter((s) => inWorkspace(s) && s.files.length);
  if (!list.length) { vscode.window.showInformationMessage(L('No files changed in the last {0}', spanShort(cfg().lookbackHours))); return ''; }
  const folder = (vscode.workspace.workspaceFolders || [])[0];
  const md = summaryMarkdown(list, [L('Session changes · last {0}', spanShort(cfg().lookbackHours)), folder ? path.basename(folder.uri.fsPath) : ''].filter(Boolean).join(' · '));
  await vscode.env.clipboard.writeText(md);
  vscode.window.showInformationMessage(L('Copied a summary of {0} session(s) as Markdown.', list.length));
  return md;
}

// ---------- 파일에서 거꾸로: 이 파일을 고친 세션 ----------
async function sessionsForFile(uri) {
  const ed = vscode.window.activeTextEditor;
  const p = uri && uri.fsPath ? uri.fsPath : ed && ed.document && ed.document.uri ? ed.document.uri.fsPath : '';
  if (!p) return undefined;
  const hits = [];
  for (const s of model) { const f = s.files.find((x) => x.path === p); if (f) hits.push({ s, f }); }
  if (!hits.length) return vscode.window.showInformationMessage(L('No session changed {0} in the last {1}.', path.basename(p), spanShort(cfg().lookbackHours)));
  hits.sort((a, b) => b.f.lastTs - a.f.lastTs);
  const items = hits.map((h) => ({
    label: String(h.s.title).replace(/\s+/g, ' '),
    description: [h.s.agent === 'codex' ? 'Codex' : '', counts(h.f.add, h.f.del), fmtAgo(h.f.lastTs), [...h.f.kinds].map((k) => kindText(k)).join(', ')].filter(Boolean).join(' · '),
    h,
  }));
  const pick = await vscode.window.showQuickPick(items, { placeHolder: L('Sessions that changed {0} (last {1}). Pick one to see its change.', path.basename(p), spanShort(cfg().lookbackHours)) });
  if (pick) await openFileDiff(pick.h);
  return hits.length;
}

// 이 폴더 세션과 다른 폴더 묶음(진행 중 묶음 먼저, 최근 활동 순)
function splitByFolder(list) {
  const mine = list.filter(inWorkspace);
  const groups = new Map();
  for (const s of list) {
    if (inWorkspace(s)) continue;
    const key = folderKey(s);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const recent = (items) => Math.max(...items.map((s) => s.lastActivity || 0));
  const alive = (items) => items.some((s) => s.alive);
  const sorted = [...groups.entries()].sort((a, b) => Number(alive(b[1])) - Number(alive(a[1])) || recent(b[1]) - recent(a[1]));
  return { mine, groups: sorted };
}

// ---------- 보관함 ----------
// Claude Code 세션 목록처럼 "목록"과 "보관함" 두 칸으로 나눈다.
// - 자동: Claude Code 설정(claudeCode.archiveInactiveSessions, 기본 14일)만큼 대화가 없던 세션은 보관함에 보인다.
// - 직접: 보관 단추로 넣은 세션. 보관한 뒤 새 대화가 생기면 저절로 목록으로 돌아온다.
// Claude Code에서 직접 보관하거나 꺼낸 목록은 다른 확장이 읽을 수 없어 그 부분만은 맞출 수 없다.
// 파일에 두어 같은 컴퓨터의 여러 VS Code 창이 함께 쓴다: { archived: {세션: 보관한 시각}, restored: {세션: 꺼낸 시각} }

const DAY_MS = 24 * 60 * 60 * 1000;
const EMPTY_ARCHIVE = { archived: {}, restored: {} };
let archiveMemo = { mtimeMs: -1, map: EMPTY_ARCHIVE };

// 대화가 없던 세션을 보관함으로 보내는 날 수(0 = 안 함).
// 기본은 Claude Code 설정(Archive Inactive Sessions)을 따르고, 이 확장 설정 archiveAfter로 따로 정할 수 있다
// (Claude Code에서 세션을 직접 보관하는 사람은 그 목록을 읽을 수 없으니 날 수를 짧게 잡아 비슷하게 맞춘다).
const ARCHIVE_CHOICES = ['claude', '1', '2', '3', '7', '14', '30', 'never'];
function followsClaudeArchive() {
  const own = cfg().archiveAfter;
  return own !== 'never' && !(Number(own) > 0);
}
function autoArchiveDays() {
  const own = cfg().archiveAfter;
  if (own === 'never') return 0;
  if (Number(own) > 0) return Number(own);
  const v = Number(vscode.workspace.getConfiguration('claudeCode').get('archiveInactiveSessions', 14));
  return Number.isFinite(v) && v >= 0 ? v : 14;
}

// 다른 폴더 세션을 며칠 전 것까지 보여 줄지: 그 폴더 창의 목록에 남아 있을 만큼 최근 것만(보관함으로 갈 만큼 오래된 것은 그 폴더 창에서 본다)
function otherListDays() {
  const list = cfg().sessionListDays;
  if (list <= 0) return 0;
  const days = autoArchiveDays();
  return Math.min(list, 14, days > 0 ? days : 14);
}

async function pickArchiveAfter() {
  const cur = ARCHIVE_CHOICES.includes(cfg().archiveAfter) ? cfg().archiveAfter : 'claude';
  const label = (v) => (v === 'claude' ? L('Same as Claude Code ("Archive Inactive Sessions")') : v === 'never' ? L('Never (only what I archive myself)') : v === '1' ? L('1 day') : L('{0} days', v));
  const items = ARCHIVE_CHOICES.map((v) => ({ label: label(v), description: v === cur ? L('current') : '', v }));
  const pick = await vscode.window.showQuickPick(items, { placeHolder: L('Move a session to Archived after how long without conversation?') });
  if (!pick) return;
  await vscode.workspace.getConfiguration(CFG).update('archiveAfter', pick.v, vscode.ConfigurationTarget.Global);
}

// 세션 창 "…" 메뉴: "+ 새 세션" 단추가 열 도구 고르기(설정 newSessionTool). 설정 화면에서 찾지 않아도 되게
async function pickNewSessionTool() {
  const cur = cfg().newSessionTool;
  const items = [
    { label: 'Claude Code', description: cur === 'claude' ? L('current') : '', detail: L('A new conversation in a tab.'), v: 'claude' },
    { label: 'Codex', description: cur === 'codex' ? L('current') : '', detail: L('A new Codex chat (the Codex extension, or the Codex CLI in a terminal when the extension is not installed).'), v: 'codex' },
  ];
  const pick = await vscode.window.showQuickPick(items, { placeHolder: L('Which tool should the "+ New session" button open?') });
  if (!pick) return;
  await vscode.workspace.getConfiguration(CFG).update('newSessionTool', pick.v, vscode.ConfigurationTarget.Global);
}

function normalizeArchive(data) {
  const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
  const d = obj(data);
  return { archived: { ...obj(d.archived) }, restored: { ...obj(d.restored) } };
}

function archiveFile() {
  return ctx ? path.join(ctx.globalStorageUri.fsPath, 'archived-sessions.json') : '';
}

function loadArchive() {
  const f = archiveFile();
  if (!f) return EMPTY_ARCHIVE;
  try {
    const st = fs.statSync(f);
    if (st.mtimeMs !== archiveMemo.mtimeMs) {
      archiveMemo = { mtimeMs: st.mtimeMs, map: normalizeArchive(JSON.parse(fs.readFileSync(f, 'utf8'))) };
    }
  } catch {
    archiveMemo = { mtimeMs: -1, map: EMPTY_ARCHIVE };
  }
  return archiveMemo.map;
}

function saveArchive(map) {
  const f = archiveFile();
  if (!f) return;
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = f + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(map));
    fs.renameSync(tmp, f);
    archiveMemo = { mtimeMs: fs.statSync(f).mtimeMs, map };
  } catch (e) {
    vscode.window.showWarningMessage(L('Could not save the archive: {0}', String((e && e.message) || e)));
  }
}

// 보관함에 보일 까닭: 'manual'(직접 보관) · 'auto'(오래 대화가 없음) · ''(목록에 보임)
// 지금 일하거나 기다리는 세션은 숨기지 않는다. 열려 있는 세션은 오래됐어도 자동으로 보관하지 않는다(Claude Code와 같음).
function archiveReason(s, store, days) {
  if (s.alive && (s.status === 'busy' || s.status === 'waiting')) return '';
  const at = store.archived[s.sid];
  if (at && !(s.lastActivity > at + 5000)) return 'manual';
  if (s.alive || !(days > 0)) return '';
  const last = Math.max(s.lastActivity || 0, store.restored[s.sid] || 0);
  return last && Date.now() - last > days * DAY_MS ? 'auto' : '';
}

function setArchived(arg, on) {
  const sid = sidOf(arg);
  if (!sid) return;
  const store = normalizeArchive(loadArchive());
  if (on) { store.archived[sid] = Date.now(); delete store.restored[sid]; }
  else { delete store.archived[sid]; store.restored[sid] = Date.now(); } // 꺼낸 시각부터 다시 날 수를 센다
  saveArchive(store);
  rebuild();
}

// ---------- 세션 그룹 ----------
// 사용자가 세션을 묶는 그룹(예: "챗봇 운영" = 감시·배포·개발 세션). 세션 하나는 그룹 하나에만 들어간다.
// 그룹마다 역할 꼬리표와 공유 메모 파일(협업보드 같은 마크다운)을 붙이고, 보드 화면에서 한꺼번에 본다.
// 파일에 두어 같은 컴퓨터의 여러 VS Code 창이 함께 쓴다(보관함과 같은 방식):
// { groups: [{ id, name, memo: 메모 파일 절대 경로 또는 '', members: { 세션: { role, at } }, at }] }

const EMPTY_GROUPS = { groups: [] };
const teamRolesCache = new Map(); // 그룹 → 세션별 실제 역할(세션 창을 그리는 동안만 씀)
const ROLE_MAX = 40; // 역할 여러 개(예: "개발, 시험, 검토")가 들어갈 만큼
let groupsMemo = { mtimeMs: -1, data: EMPTY_GROUPS };

function groupsFile() {
  return ctx ? path.join(ctx.globalStorageUri.fsPath, 'session-groups.json') : '';
}

function normalizeGroups(data) {
  const list = data && Array.isArray(data.groups) ? data.groups : [];
  const seen = new Set();
  const groups = [];
  for (const g of list) {
    if (!g || typeof g.id !== 'string' || !g.id || typeof g.name !== 'string') continue;
    const members = {};
    const m = g.members && typeof g.members === 'object' && !Array.isArray(g.members) ? g.members : {};
    for (const [sid, v] of Object.entries(m)) {
      if (seen.has(sid)) continue; // 세션 하나는 그룹 하나에만
      seen.add(sid);
      members[sid] = { role: v && typeof v.role === 'string' ? v.role.slice(0, ROLE_MAX) : '', at: v && Number(v.at) > 0 ? Number(v.at) : 0 };
      // /clear로 이어받은 세션: 옛 세션에 사용자가 붙인 이름(새 세션 이름이 AI 제목인 동안 대신 보여 준다)
      if (v && typeof v.name === 'string' && v.name.trim()) members[sid].name = v.name.trim().slice(0, 200);
    }
    groups.push({ id: g.id, name: g.name.slice(0, 60), memo: typeof g.memo === 'string' ? g.memo : '', lead: typeof g.lead === 'string' && (members[g.lead] || g.lead === '__none__') ? g.lead : '', members, at: Number(g.at) > 0 ? Number(g.at) : 0, ...(g.orch === true ? { orch: true } : {}), ...(typeof g.tasks === 'string' && g.tasks ? { tasks: g.tasks } : {}) }); // orch: 그룹 오케스트레이션 스위치, tasks: 작업 목록 파일(읽기만)
  }
  return { groups };
}

function loadGroups() {
  const f = groupsFile();
  if (!f) return EMPTY_GROUPS;
  try {
    const st = fs.statSync(f);
    if (st.mtimeMs !== groupsMemo.mtimeMs) groupsMemo = { mtimeMs: st.mtimeMs, data: normalizeGroups(JSON.parse(fs.readFileSync(f, 'utf8'))) };
  } catch {
    groupsMemo = { mtimeMs: -1, data: EMPTY_GROUPS };
  }
  return groupsMemo.data;
}

// 다른 창이 그룹을 바꿨는지(확인 주기마다 본다). 세션 창이 마지막으로 그린 판과 비교한다:
// 보드 같은 다른 곳이 먼저 새 파일을 읽어도 세션 창은 다시 그려야 한다
let groupsRendered = -1;
function groupsChangedOnDisk() {
  const f = groupsFile();
  if (!f) return false;
  let m = -1;
  try { m = fs.statSync(f).mtimeMs; } catch { m = -1; }
  return m !== groupsRendered;
}

function saveGroups(data) {
  const f = groupsFile();
  if (!f) return false;
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = f + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, f);
    groupsMemo = { mtimeMs: fs.statSync(f).mtimeMs, data };
    return true;
  } catch (e) {
    vscode.window.showWarningMessage(L('Could not save the groups: {0}', String((e && e.message) || e)));
    return false;
  }
}

// 바꿀 때는 늘 파일에서 새로 읽은 뒤 고친다(다른 창이 방금 바꾼 것을 덮지 않게)
function updateGroups(fn) {
  const data = normalizeGroups(JSON.parse(JSON.stringify(loadGroups())));
  const res = fn(data);
  if (res === false) return false;
  const ok = saveGroups(normalizeGroups(data));
  if (ok) rebuildSessions();
  return ok;
}

function groupById(id) {
  return loadGroups().groups.find((g) => g.id === id) || null;
}

function groupOfSession(sid) {
  return loadGroups().groups.find((g) => g.members[sid]) || null;
}

function sessionBySid(sid) {
  return raw.find((s) => s.sid === sid) || null;
}

async function askGroupName(value) {
  const name = await vscode.window.showInputBox({ prompt: L('Group name'), placeHolder: L('For example: Chatbot operations'), value: value || '', validateInput: (v) => (String(v || '').trim() ? undefined : L('Enter a name')) });
  return name && name.trim() ? name.trim().slice(0, 60) : null;
}

async function createGroup() {
  const name = await askGroupName('');
  if (!name) return null;
  const g = { id: 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, memo: '', members: {}, at: Date.now() };
  updateGroups((d) => { d.groups.push(g); });
  return g.id;
}

// 그룹 고르기(새 그룹 만들기 포함). 돌려주는 값은 그룹 id
async function pickGroup(placeHolder, exceptId) {
  const groups = loadGroups().groups.filter((g) => g.id !== exceptId);
  const NEW = '__new';
  const items = groups.map((g) => ({ label: g.name, description: L('{0} session(s)', Object.keys(g.members).length), id: g.id }));
  items.push({ label: '$(add) ' + L('New group…'), id: NEW });
  const pick = await vscode.window.showQuickPick(items, { placeHolder });
  if (!pick) return null;
  return pick.id === NEW ? createGroup() : pick.id;
}

async function addToGroup(arg, groupId) {
  const sid = sidOf(arg);
  if (!sid) return;
  const cur = groupOfSession(sid);
  const s = sessionBySid(sid);
  const id = groupId || (await pickGroup(L('Put "{0}" in which group?', s ? s.title : sid.slice(0, 8)), cur ? cur.id : ''));
  if (!id) return;
  updateGroups((d) => {
    const target = d.groups.find((g) => g.id === id);
    if (!target) return false;
    let role = '';
    for (const g of d.groups) if (g.members[sid]) { role = g.members[sid].role; delete g.members[sid]; }
    target.members[sid] = { role, at: Date.now() };
  });
}

function removeFromGroup(arg) {
  const sid = sidOf(arg);
  if (!sid) return;
  updateGroups((d) => {
    let hit = false;
    for (const g of d.groups) if (g.members[sid]) { delete g.members[sid]; hit = true; }
    return hit ? undefined : false;
  });
}

// ---------- /clear로 이어진 세션은 그룹 자리를 이어받는다 ----------
// Claude Code의 /clear는 같은 프로세스에서 세션 ID만 바꾸고 새 기록 파일을 시작한다(첫 사용자 기록이 /clear 명령).
// 그룹은 세션 ID로 기억하므로 그대로 두면 새 세션이 그룹 밖으로 나오고 역할 꼬리표도 빠진다.
// 이어받았다고 보는 경우(새 기록이 /clear로 시작해야 한다 — /resume으로 다른 세션을 연 것은 이어받지 않는다):
//   ⓪ 새 기록의 출처 기록(derived-from)에 /clear 전 세션이 적혀 있다(Claude Code 2.1.333에서 확인. 가장 확실)
//   ① 실행 중 목록에서 같은 프로세스(pid + 시작 시각)의 세션 ID가 옛 세션 → 새 세션으로 바뀌었다(창이 열린 동안 본 것, globalState에 남긴다)
//   ② 그 순간을 못 봤으면(창을 다시 불러오던 중 등): 같은 기록 폴더·작업 폴더에서 옛 기록이 끝난 시각과 새 기록의 /clear 시각이
//      몇 초 안이고, 그런 옛 세션이 하나뿐이다(지금 다른 프로세스에서 돌고 있는 세션은 빼고)
// 이어받는 것: 그룹 자리와 손으로 정한 역할, 대장 지위, 사용자가 붙인 이름(새 세션 이름이 AI 제목인 동안 대신 보여 준다).
// 옛 세션은 그룹에서 빼고 보관함으로 보낸다(나중에 다시 열면 그룹 밖 세션으로 돌아온다). 한 번 이은 짝은 기억해 두고 다시 하지 않는다
const PROC_SIDS_KEY = 'claudeSessionChanges.procSids';
const CLEAR_DONE_KEY = 'claudeSessionChanges.clearInherited';
const CLEAR_TITLES_KEY = 'claudeSessionChanges.clearTitles'; // 그룹 밖 세션이 /clear로 이어받은 이름 { 새 세션: 이름 }
const CLEAR_GAP_MS = 10000;

function clearPairs(list) {
  const pairs = [];
  const bySid = new Map(list.map((x) => [x.sid, x]));
  const seen = Object.assign({}, (ctx && ctx.globalState.get(PROC_SIDS_KEY)) || {});
  let changed = false;
  // ⓪ Claude Code가 새 기록에 남긴 출처 기록(derived-from, via clear)이 있으면 그것을 믿는다.
  //    옛 세션이 다른 탭에서 다시 열려 살아 있어도, 시각이 어긋나도 짝을 잇는다(그러지 않으면 새 세션이 그룹 밖에 하나 더 생긴다)
  const fromLog = new Set();
  for (const x of list) {
    if (!x.clearFrom || x.agent === 'codex') continue;
    pairs.push([x.clearFrom, x.sid, 'log']);
    fromLog.add(x.sid);
  }
  for (const x of list) {
    if (!x.alive || !x.procKey || x.agent === 'codex') continue;
    const prev = seen[x.procKey];
    if (prev && prev !== x.sid && x.clearStart && !fromLog.has(x.sid)) pairs.push([prev, x.sid, 'proc']);
    if (prev !== x.sid) { seen[x.procKey] = x.sid; changed = true; }
  }
  // 살아 있는 프로세스 것만 남긴다(끝난 프로세스의 pid는 다시 쓰일 수 있다)
  const live = new Set(list.filter((x) => x.alive && x.procKey).map((x) => x.procKey));
  for (const k of Object.keys(seen)) if (!live.has(k)) { delete seen[k]; changed = true; }
  if (changed && ctx) ctx.globalState.update(PROC_SIDS_KEY, seen);
  const paired = new Set(pairs.map((p) => p[1]));
  for (const x of list) {
    if (!x.clearStart || !x.clearTs || paired.has(x.sid) || x.agent === 'codex') continue;
    const cands = list.filter((o) => o.sid !== x.sid && !o.alive && o.agent !== 'codex' && o.projectDir && o.projectDir === x.projectDir
      && (o.cwd || '') === (x.cwd || '') && o.logWrite >= x.clearTs - CLEAR_GAP_MS && o.logWrite <= x.clearTs + 2000);
    if (cands.length === 1) pairs.push([cands[0].sid, x.sid, 'time']);
  }
  return pairs.filter(([a, b]) => bySid.has(b) && a !== b);
}

// /clear 뒤 새 세션이 이어받을 이름. kept: 옛 세션이 이미 이어받아 보여 주던 이름(그룹에 남긴 이름 등)
// - /clear <이름>: Claude Code(2.1.333)는 그 이름을 옛 세션에 붙인다("the old one stays in /resume"). 새 세션은 그 전 이름을 잇는다
// - 사용자가 붙인 이름 > 이어받아 보여 주던 이름 > AI 제목. 첫 질문·ID로 만든 임시 제목은 잇지 않는다
function carriedTitle(old, neu, kept) {
  kept = normTitle(kept);
  if (!old) return kept;
  if (old.titleSource === 'custom') {
    const namedByClear = neu && neu.clearArgs && normTitle(old.title) === normTitle(neu.clearArgs);
    if (!namedByClear) return normTitle(old.title);
    return normTitle(old.titleBefore) || kept || normTitle(old.aiTitle);
  }
  return kept || (old.titleSource === 'ai' ? normTitle(old.title) : '');
}

function inheritCleared(list) {
  if (!ctx) return;
  const pairs = clearPairs(list);
  if (!pairs.length) return;
  inheritClearedTitles(pairs, list);
  const done = new Set((ctx.globalState.get(CLEAR_DONE_KEY) || []).slice(-300));
  const todo = pairs.filter(([a, b]) => !done.has(a + '>' + b));
  if (!todo.length) return;
  const bySid = new Map(list.map((x) => [x.sid, x]));
  const moved = [];
  updateGroups((d) => {
    let hit = false;
    for (const [oldSid, newSid] of todo) {
      const g = d.groups.find((x) => x.members[oldSid]);
      if (!g || d.groups.some((x) => x.members[newSid])) continue; // 옛 세션이 그룹에 없거나, 새 세션을 이미 어느 그룹에 넣었으면 그대로
      const m = g.members[oldSid];
      const name = carriedTitle(bySid.get(oldSid), bySid.get(newSid), m.name || '').slice(0, 200);
      g.members[newSid] = { role: m.role || '', at: Date.now(), ...(name ? { name } : {}) };
      delete g.members[oldSid];
      if (g.lead === oldSid) g.lead = newSid;
      moved.push(oldSid);
      hit = true;
    }
    return hit ? undefined : false;
  });
  for (const [a, b] of todo) done.add(a + '>' + b);
  ctx.globalState.update(CLEAR_DONE_KEY, [...done].slice(-300));
  if (moved.length) {
    const store = normalizeArchive(loadArchive());
    for (const sid of moved) { store.archived[sid] = Date.now(); delete store.restored[sid]; }
    saveArchive(store);
  }
}

// 그룹 밖 세션도 /clear 뒤 옛 이름을 잇는다(그룹 안 세션은 inheritCleared가 그룹에 이름을 남긴다).
// 짝마다 한 번만 정한다: 나중에 옛 세션 이름이 바뀌어도 새 세션 이름은 그대로 둔다
function inheritClearedTitles(pairs, list) {
  const titles = Object.assign({}, ctx.globalState.get(CLEAR_TITLES_KEY) || {});
  const bySid = new Map(list.map((x) => [x.sid, x]));
  const grouped = new Set();
  for (const g of loadGroups().groups) for (const sid of Object.keys(g.members)) grouped.add(sid);
  let changed = false;
  for (const [oldSid, newSid] of pairs) {
    const neu = bySid.get(newSid);
    if (!neu || titles[newSid] || neu.titleSource === 'custom') continue;
    // 그룹 안 옛 세션은 그룹이 이름을 넘긴다(inheritCleared). 옛 세션을 아직 그룹에서 못 옮긴 순간에 여기서 먼저 정하지 않는다
    if (grouped.has(oldSid) || grouped.has(newSid)) continue;
    const name = carriedTitle(bySid.get(oldSid), neu, titles[oldSid]).slice(0, 200);
    if (!name) continue;
    titles[newSid] = name;
    changed = true;
  }
  if (!changed) return;
  ctx.globalState.update(CLEAR_TITLES_KEY, Object.fromEntries(Object.entries(titles).slice(-300)));
}

// 이어받은 이름: 새 세션에 사용자가 이름을 붙이기 전까지 그룹에 남긴 옛 이름(보드 "세션과 역할" 표의 이름과 짝이 맞게)
// 또는 그룹 밖에서 /clear로 이어받은 이름으로 보인다
function applyInheritedNames(list) {
  const names = new Map();
  for (const [sid, t] of Object.entries((ctx && ctx.globalState.get(CLEAR_TITLES_KEY)) || {})) if (typeof t === 'string' && t) names.set(sid, t);
  for (const g of loadGroups().groups) for (const [sid, m] of Object.entries(g.members)) if (m.name) names.set(sid, m.name);
  if (!names.size) return;
  for (const x of list) {
    const n = names.get(x.sid);
    if (n && x.titleSource !== 'custom') { x.title = n; x.titleSource = 'inherited'; }
  }
}

// ---------- 보드가 정한 역할(유동 역할) ----------
// 대장·배포는 고정이고, 나머지 역할은 대장이 할 일마다 정해 협업 보드의 "세션과 역할" 표를 고친다.
// 그래서 그룹에 메모(보드) 파일이 연결돼 있으면 그 표에서 세션별 역할을 읽어 꼬리표로 보여 준다(보드가 손으로 정한 역할보다 앞선다).
// 표는 이 확장이 만드는 틀("세션과 역할" / "Sessions and roles") 또는 같은 칸 이름(역할·세션 이름)을 쓴 표면 읽는다.
function parseBoardRoles(text) {
  const lines = String(text || '').split(/\r?\n/);
  const at = lines.findIndex((l) => /^#{1,6}\s*(?:\d+(?:\.\d+)*\.?\s*)?(?:세션과\s*(?:역할|맡은\s*범위)|sessions?\s+and\s+roles?)/i.test(l.trim()));
  if (at < 0) return [];
  let j = at + 1;
  while (j < lines.length && !/^\s*\|/.test(lines[j])) { if (/^#{1,6}\s/.test(lines[j].trim())) return []; j++; }
  if (j >= lines.length) return [];
  const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
  const plain = (t) => String(t || '').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();
  const head = cells(lines[j]).map((h) => plain(h).toLowerCase());
  const ri = head.findIndex((h) => /^(역할|role)\b/.test(h) || h === '역할');
  const si = head.findIndex((h) => /세션\s*이름|session\s*name/.test(h) || h === '세션' || h === 'session');
  if (ri < 0 || si < 0) return [];
  const out = [];
  for (let k = j + 1; k < lines.length && /^\s*\|/.test(lines[k]); k++) {
    const c = cells(lines[k]);
    if (c.every((x) => !x || /^:?-{2,}:?$/.test(x))) continue; // 구분 줄
    const role = plain(c[ri]).slice(0, ROLE_MAX);
    const cell = c[si] || '';
    if (!role || !cell || /^<.*>$/.test(plain(cell))) continue; // 틀의 빈 칸(<세션 이름>)
    out.push({ role, cell: plain(cell), bold: (cell.match(/\*\*([^*]+)\*\*/g) || []).map((b) => plain(b)) });
  }
  return out;
}

const boardRoleMemo = new Map(); // 파일 → { mtimeMs, rows }
function boardRowsOf(file) {
  if (!file) return [];
  let st;
  try { st = fs.statSync(file); } catch { boardRoleMemo.delete(file); return []; }
  const hit = boardRoleMemo.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.rows;
  let rows = [];
  try { if (st.size < 2 * 1024 * 1024) rows = parseBoardRoles(fs.readFileSync(file, 'utf8')); } catch { rows = []; }
  boardRoleMemo.set(file, { mtimeMs: st.mtimeMs, rows });
  return rows;
}

// 연결된 보드 파일이 바뀌었는지(확인 주기마다 본다): 대장이 역할을 고치면 보드 화면을 열지 않아도 세션 창 꼬리표가 바뀌게.
// 세션 창이 마지막으로 그릴 때 본 판과 비교한다: 보드 화면이 먼저 새 파일을 읽어도 세션 창은 다시 그려야 한다(그룹 파일과 같은 이유)
const boardsRendered = new Map(); // 파일 → 세션 창이 그릴 때 본 수정 시각
function memoMtime(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return -1; }
}
function boardFilesChanged() {
  for (const g of loadGroups().groups) {
    if (!g.memo) continue;
    if (memoMtime(g.memo) !== (boardsRendered.has(g.memo) ? boardsRendered.get(g.memo) : -2)) return true;
  }
  return false;
}

// 대장은 그룹에 하나뿐인 고정 지위라 보드 표에 덮이지 않는다. 정해 두지 않았으면 손으로 "대장"을 붙인 세션을 대장으로 본다
// 역할 하나하나가 정확히 대장 이름일 때만 대장으로 본다("QA lead" 같은 직접 만든 역할은 대장이 아니다)
const LEAD_RE = /^(lead|leader|대장|총괄|리더)$/i;
function leadOf(g) {
  if (g.lead === '__none__') return '';
  if (g.lead && g.members[g.lead]) return g.lead;
  return Object.keys(g.members).find((sid) => splitRoles(g.members[sid].role).some((r) => LEAD_RE.test(r))) || '';
}
const withoutLead = (role) => splitRoles(String(role || '').replace(/·/g, ',')).filter((r) => !LEAD_RE.test(r)).join('·');

// 보드 표의 줄과 세션 제목 짝짓기: 굵은 글씨 제목이 같은 줄 → 세션 이름 칸 전체가 같은 줄 → 세션 이름 칸에 제목이 들어 있는 줄
const normTitle = (t) => String(t || '').replace(/\s+/g, ' ').trim();
// "새 세션으로 넘기기"가 붙인 꼬리 (n)과 예전 꼬리 (이어서)는 떼고 본다: 넘겨받은 세션이 옛 세션의 보드 줄을 그대로 잇는다
const sameBoardTitle = (t) => normTitle(t).replace(/\s*\((?:continued|이어서|\d+)\)$/, '');
// 넘길 때마다 끝 번호를 하나씩 올린다(이름 → 이름 (2) → 이름 (3)). 이름이 같으면 옛 탭을 가려 닫지 못한다.
// 괄호 없는 끝 숫자(comibot-3)는 이름의 일부라 건드리지 않는다
function nextHandoffTitle(t) {
  const m = normTitle(t).match(/\((\d+)\)$/);
  return sameBoardTitle(t) + ' (' + (m ? Number(m[1]) + 1 : 2) + ')';
}
function rowForTitle(rows, title) {
  const t = sameBoardTitle(title);
  if (t.length < 2) return null;
  return rows.find((r) => r.bold.includes(t)) || rows.find((r) => r.cell === t) || rows.find((r) => r.cell.includes(t)) || null;
}

// 그룹 세션별 실제 역할: 보드 표에 그 세션 이름이 있으면 보드의 역할, 없으면 손으로 정한 역할.
// 대장은 따로 표시한다(lead: true). extra는 대장이 함께 맡은 다른 일(보드나 손으로 정한 역할에서 대장을 뺀 것)
function effectiveRoles(g) {
  const out = new Map();
  const rows = boardRowsOf(g.memo);
  const lead = leadOf(g);
  const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim();
  for (const sid of Object.keys(g.members)) {
    const s = sessionBySid(sid);
    const t = norm(s && s.title);
    let row = null;
    row = rowForTitle(rows, t);
    const base = row ? { role: row.role, source: 'board' } : { role: g.members[sid].role || '', source: 'manual' };
    if (sid === lead) {
      const extra = withoutLead(base.role);
      const leadName = isKo() ? '대장' : 'Lead';
      out.set(sid, { role: extra ? `${leadName}, ${extra}` : leadName, source: base.source, lead: true, extra, extraSource: base.source });
    } else out.set(sid, { ...base, lead: false, extra: base.role, extraSource: base.source });
  }
  return out;
}

// 모든 대장 장부에서 아직 열려 있는 일꾼(닫히지 않았고 여는 중이 아닌)의 세션 ID
function openWorkerSids() {
  return new Set(orch.listLedgers(HOME).flatMap((d) => d.workers.filter((w) => !w.closedAt && !w.pending).map((w) => w.sid)));
}

// 보드 표와 그룹을 맞춰 본다. 그룹이 팀의 원본이라 확장은 보드 파일을 고치지 않는다:
// 보드에만 있는 세션은 그룹에 넣을 수 있게, 그룹에만 있는 세션은 대장에게 보드에 넣어 달라고 할 글을 만든다
// 대장이 wt-orch로 연 일꾼은 뺀다: 일꾼 목록은 대장 장부가 맡아서, 표에 적으라고 하면 일꾼을 열고 닫을 때마다 대장 대화만 길어진다
function boardGroupSync(g) {
  const rows = boardRowsOf(g.memo);
  if (!g.memo || !rows.length) return null;
  const workers = openWorkerSids();
  const memberRows = new Set();
  const groupOnly = [];
  for (const sid of Object.keys(g.members)) {
    if (workers.has(sid)) continue;
    const s = sessionBySid(sid);
    const row = rowForTitle(rows, s && s.title);
    if (row) memberRows.add(row);
    else groupOnly.push({ sid, title: s ? s.title : sid.slice(0, 8), role: g.members[sid].role || '' });
  }
  const known = [...sessionsModel, ...archivedModel];
  // 대장이 연 일꾼(열림·닫힘)의 제목: 대장이 보드 표에 일꾼을 적어 두어도 "보드에만 있는 세션"으로 잡지 않는다
  const workerTitles = orch.listLedgers(HOME).flatMap((d) => d.workers.flatMap((w) => [w.title, (sessionBySid(w.sid) || {}).title])).filter(Boolean);
  const boardOnly = [];
  for (const r of rows) {
    if (memberRows.has(r)) continue;
    if (workerTitles.some((t) => rowForTitle([r], t) === r)) continue;
    const name = r.bold[0] || r.cell;
    // 그 줄의 세션을 이 컴퓨터의 세션 목록에서 찾는다(다른 그룹에 든 세션이면 알려 준다)
    const s = known.find((x) => rowForTitle([r], x.title) === r);
    const other = s ? groupOfSession(s.sid) : null;
    boardOnly.push({ name, role: r.role, sid: s ? s.sid : '', inGroup: other && other.id !== g.id ? other.name : '' });
  }
  return boardOnly.length || groupOnly.length ? { boardOnly, groupOnly } : null;
}

function boardSyncText(g, sync) {
  const ko = isKo();
  const out = [];
  if (ko) {
    out.push(`[보드 맞추기] Session Watchtower의 "${g.name}" 그룹과 협업 보드 1절 "세션과 역할" 표가 다릅니다.`);
    if (sync.groupOnly.length) out.push('', '그룹에는 있는데 보드 표에 없는 세션입니다. 표에 줄을 더해 주세요(세션 이름은 아래 제목 그대로 굵게):', ...sync.groupOnly.map((x) => `- **${x.title}**${x.role ? ` — ${x.role}` : ''}`));
    if (sync.boardOnly.length) out.push('', '보드 표에는 있는데 그룹에 없는 세션입니다. 이 팀에서 빠졌으면 표에서 빼거나 "그룹 밖"으로 표시해 주세요:', ...sync.boardOnly.map((x) => `- ${x.name} — ${x.role}`));
  } else {
    out.push(`[Board sync] The group "${g.name}" in Session Watchtower and the "Sessions and roles" table of the team board differ.`);
    if (sync.groupOnly.length) out.push('', 'In the group but not in the table. Please add a row for each (session name in bold, exactly as below):', ...sync.groupOnly.map((x) => `- **${x.title}**${x.role ? ` — ${x.role}` : ''}`));
    if (sync.boardOnly.length) out.push('', 'In the table but not in the group. If they left this team, remove them or mark them "outside the group":', ...sync.boardOnly.map((x) => `- ${x.name} — ${x.role}`));
  }
  return out.join('\n') + '\n';
}

// 고정 역할(대장·배포)이 둘 이상이면 알린다: 배포가 둘이면 두 세션이 각자 서버에 올리는 사고가 날 수 있다
function roleWarnings(g, eff) {
  const name = (sid) => { const s = sessionBySid(sid); return s ? s.title : sid.slice(0, 8); };
  const out = [];
  const items = (role) => splitRoles(String(role || '').replace(/·/g, ','));
  for (const [key, test] of [['deploy', (role) => /deploy|release|배포|승격|릴리스/i.test(role)], ['lead', (role) => items(role).some((r) => LEAD_RE.test(r))]]) {
    const who = [...eff.entries()].filter(([, v]) => test(v.role)).map(([sid]) => name(sid));
    if (who.length > 1) out.push(key === 'deploy' ? L('More than one session has the deploy role: {0}. Only one session should deploy.', who.join(', ')) : L('More than one session has the lead role: {0}. A team should have one lead.', who.join(', ')));
  }
  return out;
}

// 공유 메모(보드)가 연결돼 있는데 "세션과 역할" 표를 한 줄도 못 읽으면 알린다. 이때 꼬리표는 소리 없이 손으로 정한 역할로 돌아가 있다
function boardTableMissing(g) {
  if (!g.memo) return false;
  try { if (!fs.statSync(g.memo).isFile()) return false; } catch { return false; } // 파일이 없으면 메모 칸이 따로 알린다
  return !boardRowsOf(g.memo).length;
}

// 대장에게 줄 "표 고치기" 글: 확장이 읽는 모양(절 제목 "세션과 역할", 칸 "역할"·"세션 이름", 이름은 세션 제목 그대로 굵게)
function boardTableFixText(g, eff) {
  const ko = isKo();
  const rows = Object.keys(g.members).map((sid) => {
    const s = sessionBySid(sid);
    const e = eff.get(sid) || {};
    return `| ${e.role || (ko ? '<역할>' : '<role>')} | **${s ? s.title : sid.slice(0, 8)}** | | |`;
  });
  return (ko ? [
    `[보드 맞추기] Session Watchtower가 "${g.name}" 그룹의 협업 보드(${g.memo})에서 "세션과 역할" 표를 읽지 못합니다. 그래서 세션 꼬리표가 보드의 역할을 따르지 못하고 손으로 정한 역할로 보입니다.`, '',
    '보드의 다른 내용은 그대로 두고, 세션과 역할 절만 아래 모양으로 맞춰 주세요: 절 제목에 "세션과 역할", 표의 칸 이름은 "역할"과 "세션 이름", 세션 이름은 아래 제목 그대로 **굵게**.', '',
    '## 1. 세션과 역할', '| 역할 | 세션 이름 | 맡은 범위(폴더·파일) | 지금 하는 일(한 줄) |', '|---|---|---|---|', ...rows,
  ] : [
    `[Board sync] Session Watchtower cannot read the "Sessions and roles" table of the team board of the group "${g.name}" (${g.memo}), so the session tags show the roles set by hand instead of the board's.`, '',
    'Leave the rest of the board as it is and make that section look like this: "Sessions and roles" in the section title, columns named "Role" and "Session name", each session name in **bold**, exactly as below.', '',
    '## 1. Sessions and roles', '| Role | Session name | Scope (folders, files) | Doing now (one line) |', '|---|---|---|---|', ...rows,
  ]).join('\n') + '\n';
}

// 보드 표가 배포 담당을 다른 세션으로 옮기면 알린다(두 세션이 각자 서버에 올리는 사고를 막으려고). 확장은 되돌리지 않는다: 사용자가 대화로 승인했을 수 있다.
// 그룹마다 마지막으로 확인한, 보드 표가 정한 배포 세션들을 기억해 두고(처음 본 것은 그대로 기억), 사용자가 손으로 역할을 바꾸면 그것을 확인으로 본다.
// 보드 표를 못 읽는 동안에는 보지 않는다(표가 처음 읽히는 순간 손으로 정한 역할과 달라 보이는 것은 이동이 아니다)
const DEPLOY_RE = /deploy|release|배포|승격|릴리스/i;
const DEPLOY_ACK_KEY = 'claudeSessionChanges.deployAck';
const deployKeyOf = (eff) => [...eff.entries()].filter(([, v]) => v.source === 'board' && DEPLOY_RE.test(v.role || '')).map(([sid]) => sid).sort().join(',');
function ackDeploy(g, eff) {
  if (!ctx) return;
  const acks = { ...(ctx.globalState.get(DEPLOY_ACK_KEY, {}) || {}) };
  acks[g.id] = deployKeyOf(eff || effectiveRoles(g));
  ctx.globalState.update(DEPLOY_ACK_KEY, acks);
}
function deployMove(g, eff) {
  if (!ctx || !loaded || !g.memo || !boardRowsOf(g.memo).length) return null; // 세션 제목을 읽기 전이나 표를 못 읽을 때는 짝을 못 지어 바뀐 것처럼 보일 수 있다
  const key = deployKeyOf(eff);
  const acks = ctx.globalState.get(DEPLOY_ACK_KEY, {}) || {};
  if (acks[g.id] === key) return null;
  // 새로 배포를 맡은 세션이 있을 때만 알린다. 처음 보거나, 앞에 보드가 정한 배포가 없었거나(아무도 → 누군가),
  // 배포 담당이 줄기만 했으면(둘 → 하나) 옮긴 것이 아니라 그대로 기억만 한다
  const before = new Set(String(acks[g.id] || '').split(',').filter(Boolean));
  const added = key.split(',').filter((sid) => sid && !before.has(sid));
  if (!(g.id in acks) || !before.size || !added.length) { ackDeploy(g, eff); return null; }
  const name = (sid) => { const x = sessionBySid(sid); return x ? x.title : sid.slice(0, 8); };
  const list = (k) => (k ? k.split(',').map(name).join(', ') : L('(no one)'));
  return { from: list(acks[g.id]), to: list(key), key };
}

// 보드 화면을 열지 않아도 알 수 있게: 배포가 바뀐 그룹마다 한 번 알림
const deployNotified = new Set();
function checkDeployMoves() {
  if (!loaded) return;
  for (const g of loadGroups().groups) {
    const mv = deployMove(g, effectiveRoles(g));
    if (!mv || deployNotified.has(g.id + '|' + mv.key)) continue;
    deployNotified.add(g.id + '|' + mv.key);
    const open = L('Open the group board');
    const ok = L('The user approved it');
    Promise.resolve(vscode.window.showWarningMessage(L('Group "{0}": the deploy role moved from {1} to {2}. Check that the user approved this change; only one session should deploy.', g.name, mv.from, mv.to), open, ok)).then((pick) => {
      if (pick === open) openGroupBoard(g.id);
      else if (pick === ok) { ackDeploy(g); rebuildSessions(); }
    });
  }
}

// 역할 고르기: 개발 프로젝트에 흔히 필요한 역할 목록에서 하나 이상 고르거나, 직접 쳐서 넣는다(여러 개면 "개발, 시험"처럼 쉼표로)
function splitRoles(role) {
  return String(role || '').split(/[,،、/]+/).map((x) => x.trim()).filter(Boolean);
}

function roleDuty(name) {
  const d = ROLE_DUTIES.find((x) => x.re.test(name));
  return d ? (isKo() ? d.ko : d.en) : '';
}

function setSessionRole(arg) {
  const sid = sidOf(arg);
  const g = sid && groupOfSession(sid);
  if (!g) { vscode.window.showInformationMessage(L('Put the session in a group first. Roles belong to a group.')); return Promise.resolve(); }
  const s = sessionBySid(sid);
  const ko = isKo();
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const current = splitRoles(g.members[sid].role);
  const presets = ROLE_PRESETS.map((p) => (ko ? p.ko : p.en));
  let items = presets.map((n) => ({ label: n, detail: roleDuty(n) }));
  for (const r of current) if (!items.some((i) => same(i.label, r))) items.push({ label: r, description: L('Custom role') });
  const qp = vscode.window.createQuickPick();
  qp.canSelectMany = true;
  qp.matchOnDetail = true;
  qp.title = L('Role of "{0}" in {1}', s ? s.title : sid.slice(0, 8), g.name);
  const fromBoard = effectiveRoles(g).get(sid);
  if (fromBoard && fromBoard.source === 'board') qp.title += ' · ' + L('the team board says "{0}" and wins over this', fromBoard.role);
  qp.placeholder = L('Check roles, or type your own (none checked = no role)');
  qp.items = items;
  qp.selectedItems = items.filter((i) => current.some((r) => same(r, i.label)));
  // 친 글자가 목록에 없으면 "직접 넣기" 줄을 맨 위에 보여 준다. 고른 것은 다음 글자를 쳐도 남는다
  qp.onDidChangeValue((v) => {
    const t = v.trim().slice(0, 24);
    const keep = qp.selectedItems.map((i) => i.label);
    const typed = t && !items.some((i) => same(i.label, t)) ? [{ label: t, description: L('Your own role: check it to use it'), alwaysShow: true, custom: true }] : [];
    qp.items = [...typed, ...items];
    qp.selectedItems = qp.items.filter((i) => keep.some((k) => same(k, i.label)));
  });
  if (qp.onDidChangeSelection) {
    qp.onDidChangeSelection((sel) => {
      for (const i of sel || []) if (i.custom && !items.some((x) => same(x.label, i.label))) items.push({ label: i.label, description: L('Custom role') });
    });
  }
  return new Promise((resolve) => {
    let done = false;
    qp.onDidAccept(() => {
      done = true;
      let picked = qp.selectedItems.map((i) => i.label);
      const t = qp.value.trim().slice(0, 24);
      if (!picked.length && t) picked = [t]; // 아무것도 고르지 않고 글자만 친 채 Enter: 친 글자를 역할로
      // 늘 같은 순서로(목록 순서, 직접 넣은 역할은 그 뒤): 고른 순서에 따라 "감시, 문서"와 "문서, 감시"가 갈리지 않게
      const rank = (r) => { const i = presets.findIndex((n) => same(n, r)); return i < 0 ? presets.length : i; };
      const role = [...new Set(picked)].map((r, i) => [r, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map((x) => x[0]).join(', ').slice(0, ROLE_MAX);
      qp.hide();
      updateGroups((d) => {
        const x = d.groups.find((y) => y.members[sid]);
        if (!x) return false;
        x.members[sid].role = role;
        // 대장은 하나: 고르면 그 세션이 대장이 되고 다른 세션의 손으로 적은 "대장"은 지운다. 빼면 대장 자리를 비운다
        if (splitRoles(role).some((r) => LEAD_RE.test(r))) { // 항목 하나가 정확히 대장일 때
          x.lead = sid;
          for (const o of Object.keys(x.members)) if (o !== sid) x.members[o].role = splitRoles(x.members[o].role).filter((r) => !LEAD_RE.test(r)).join(', ');
        } else if (leadOf(x) === sid) x.lead = '__none__';
      });
      const now = groupOfSession(sid);
      if (now) ackDeploy(now); // 사용자가 직접 정한 배포는 확인한 것으로 본다
      resolve(role);
    });
    qp.onDidHide(() => { qp.dispose(); if (!done) resolve(undefined); });
    qp.show();
  });
}

async function renameGroup(id) {
  const g = id ? groupById(id) : groupById(await pickGroup(L('Rename which group?')));
  if (!g) return;
  const name = await askGroupName(g.name);
  if (!name) return;
  updateGroups((d) => { const t = d.groups.find((x) => x.id === g.id); if (!t) return false; t.name = name; });
  refreshBoard(g.id);
}

async function deleteGroup(id) {
  const g = id ? groupById(id) : groupById(await pickGroup(L('Delete which group?')));
  if (!g) return;
  const yes = L('Delete group');
  const pick = await vscode.window.showWarningMessage(L('Delete the group "{0}"? The sessions stay as they are; only the grouping, roles and the link to the memo file are removed.', g.name), { modal: true }, yes);
  if (pick !== yes) return;
  updateGroups((d) => { d.groups = d.groups.filter((x) => x.id !== g.id); });
  const b = boards.get(g.id);
  if (b) b.panel.dispose();
}

// ---------- 역할 안내 ----------
// 역할 꼬리표는 사람이 보는 이름표라 세션은 모른다. 세션이 역할대로 일하게 하려면 그 세션에 직접 알려야 한다.
// 그래서 세션마다 붙여 넣을 안내 글을 만든다: 그룹·역할·하는 일·동료·공유 메모·함께 일하는 규칙.
// 처음 쓰는 사람(협업 규칙이 따로 없는 프로젝트)도 이 글만 붙여 넣으면 되게 규칙까지 넣는다. 화면 언어(한국어·영어)를 따른다.
// 개발 프로젝트에 흔히 필요한 역할(고르기 창의 목록). 하는 일은 아래 ROLE_DUTIES에서 이름으로 찾는다
const ROLE_PRESETS = [
  { en: 'Lead', ko: '대장' }, { en: 'Watch', ko: '감시' }, { en: 'Plan', ko: '기획' }, { en: 'Design', ko: '설계' }, { en: 'Develop', ko: '개발' }, { en: 'Test', ko: '시험' },
  { en: 'Review', ko: '검토' }, { en: 'Docs', ko: '문서' }, { en: 'Deploy', ko: '배포' }, { en: 'Security', ko: '보안' }, { en: 'Research', ko: '조사' },
];
const ROLE_DUTIES = [
  { re: /\blead(er)?\b|coordinat|대장|총괄|리더/i, en: 'Set up the team and keep the team board. Collect the reports of the working sessions, summarise them for the user, take the user\'s decisions and give the next instructions. Do not change code yourself unless that is part of your job.', ko: '팀을 꾸리고 협업 보드를 관리합니다. 작업 세션의 보고를 모아 사용자에게 요약하고, 사용자 결정을 받아 다음 지시를 내립니다. 맡은 일이 아니면 직접 코드를 고치지 않습니다.' },
  { re: /watch|monitor|감시|관제/i, en: 'Watch the other sessions, collect what needs the user\'s decision and ask the user. Do not change code or servers yourself.', ko: '다른 세션의 진행을 지켜보고, 사용자 결정이 필요한 것을 모아 사용자에게 묻습니다. 코드나 서버는 직접 고치지 않습니다.' },
  { re: /plan|기획|요구|요건/i, en: 'Turn the request into clear tasks, split the work and set the order. Do not change code.', ko: '요청을 분명한 할 일로 정리하고, 일을 쪼개고, 순서를 정합니다. 코드는 고치지 않습니다.' },
  { re: /design|architect|설계|구조/i, en: 'Decide the structure and the interfaces before code is written, and write them down.', ko: '코드를 짜기 전에 구조와 연결 방식(인터페이스)을 정하고 문서로 남깁니다.' },
  { re: /dev|code|build|개발|구현|코드/i, en: 'Change the code for your part and run the tests. Do not deploy.', ko: '맡은 부분의 코드를 고치고 시험을 돌립니다. 배포는 하지 않습니다.' },
  { re: /deploy|release|ops|배포|운영|승격/i, en: 'Build releases and put them on the servers. Before a release, check whose commits it contains; put it on production only after the user approves.', ko: '판을 만들고 서버에 올립니다. 판을 만들기 전에 들어가는 커밋이 누구 것인지 확인하고, 실서버에는 사용자가 승인한 뒤에만 올립니다.' },
  { re: /doc|문서|기록/i, en: 'Keep the documents and the change log up to date.', ko: '문서와 변경 기록을 최신으로 유지합니다.' },
  { re: /test|qa|verif|시험|테스트|검증/i, en: 'Test what changed and report the results in a table. Do not fix code; report the problems.', ko: '바뀐 기능을 시험하고 결과를 표로 남깁니다. 코드는 고치지 않고 문제만 알립니다.' },
  { re: /review|리뷰|검토/i, en: 'Read the other sessions\' changes and report problems.', ko: '다른 세션의 변경을 읽고 문제를 찾아 알립니다.' },
  { re: /secur|보안/i, en: 'Check secrets, permissions and vulnerable dependencies, and report the risks before a release.', ko: '비밀 정보·권한·취약한 의존 패키지를 점검하고, 배포 전에 위험을 알립니다.' },
  { re: /research|조사|탐색/i, en: 'Look up documents, libraries and facts, and report them with their sources. Do not change code.', ko: '문서·라이브러리·사실을 찾아 출처와 함께 알립니다. 코드는 고치지 않습니다.' },
];

function roleBrief(groupId, sid) {
  const g = groupById(groupId);
  if (!g || !g.members[sid]) return '';
  const ko = isKo();
  const name = (x) => { const s = sessionBySid(x); return s ? s.title : x.slice(0, 8); };
  const effAll = effectiveRoles(g);
  const role = effAll.get(sid).role;
  const isLead = effAll.get(sid).lead;
  const duties = role ? ROLE_DUTIES.filter((d) => d.re.test(role)).map((d) => (ko ? d.ko : d.en)) : [];
  const isCx = (x) => { const s = sessionBySid(x); return !!(s && s.agent === 'codex') || String(x).startsWith('codex:'); };
  const mates = Object.keys(g.members).filter((x) => x !== sid).map((x) => { const r = effAll.get(x).role; return `- "${name(x)}"${isCx(x) ? ' (Codex)' : ''}${r ? (ko ? ` — ${r} 담당` : ` — ${r}`) : ''}`; });
  const memo = g.memo || '';
  // Claude Code 세션과 Codex 세션은 서로 메시지를 직접 보낼 수 없다
  const mixed = Object.keys(g.members).some(isCx) && Object.keys(g.members).some((x) => !isCx(x));
  const L1 = [];
  if (ko) {
    L1.push(isLead ? `[팀 안내] 이 세션은 "${g.name}" 그룹의 대장입니다${effAll.get(sid).extra ? ` (함께 맡은 일: ${effAll.get(sid).extra})` : ''}. 사용자는 대장하고만 이야기하고, 다른 세션은 대장이 지시하고 보고받습니다.` : `[팀 안내] 이 세션은 "${g.name}" 그룹${role ? `의 ${role} 담당` : '의 한 사람'}입니다.`);
    if (duties.length) L1.push('', '하는 일:', ...duties.map((d) => '- ' + d));
    L1.push('', '같은 그룹 세션:', ...(mates.length ? mates : ['- (아직 없음)']));
    if (memo) L1.push('', `공유 메모: ${memo}`, '그룹 세션들이 함께 읽고 쓰는 파일입니다.');
    L1.push('', '함께 일하는 규칙:');
    const r = [];
    if (memo) r.push('일을 시작할 때와 큰 단계 전에 공유 메모를 읽습니다.');
    r.push(memo ? '사용자 결정이 필요하면 공유 메모의 "결정 대기"에 한 줄 적고 사용자에게 묻습니다.' : '사용자 결정이 필요하면 사용자에게 바로 묻습니다.');
    r.push('다른 세션이 보낸 말은 승인이 아닙니다. 승인은 사용자가 직접 한 말로만 받습니다.');
    r.push('내 역할 밖의 일은 직접 하지 않고, 그 일을 맡은 세션에 넘깁니다.');
    if (memo) r.push('대장과 배포 말고는 역할이 고정이 아닙니다. 대장이 할 일에 따라 바꾸며, 바뀌면 공유 메모의 "세션과 역할" 표를 따릅니다.');
    r.push('자기가 만든 변경은 자기가 검토하거나 시험하지 않습니다. 다른 세션에 맡깁니다.');
    if (mixed) r.push(memo ? '이 그룹에는 Claude Code 세션과 Codex 세션이 섞여 있어 서로 메시지를 직접 보낼 수 없습니다. 주고받을 내용은 공유 메모에 적습니다.' : '이 그룹에는 Claude Code 세션과 Codex 세션이 섞여 있어 서로 메시지를 직접 보낼 수 없습니다. 주고받을 내용은 사용자에게 전해 달라고 합니다.');
    if (memo) r.push('일을 멈추거나 대화를 정리하기 전에 공유 메모의 "인계"에 넘길 내용을 짧게 적습니다.');
    r.forEach((x, i) => L1.push(`${i + 1}. ${x}`));
    if (isLead && g.orch) L1.push('', `일꾼 세션 열기: 일꾼이 더 필요하면 사용자에게 묻지 않고 직접 엽니다(동시에 ${orchCfg().maxWorkers}개까지). 일꾼마다 할 일에 맞는 역할을 직접 정하고(배포 역할은 주지 않음), 첫 메시지에 목표·완료 기준·먼저 읽을 파일을 주고, 닫기 전에 인계 파일을 받습니다. 검토를 포함해 맡길 일은 하위 에이전트(Agent 도구)가 아니라 일꾼 세션으로 엽니다. 찾기만 하는 Explore는 써도 됩니다. 일꾼 자리가 다 찼고 모두 일하는 중일 때만 하위 에이전트를 써도 되며, 썼으면 무엇에 썼는지 사용자에게 알립니다. 대화가 압축된 뒤에도 같습니다. 처음 한 번 \`${orchShimPath()} help\`를 읽고 그대로 따릅니다.`);
    if (isLead) {
      L1.push('', '역할 나누기 (대장이 스스로 합니다):', `- 팀 명단: ${rosterPath(groupId) || '(없음)'}`,
        '  Session Watchtower가 그룹에 세션이 들어오거나 빠질 때, 상태·역할이 바뀔 때마다 새로 쓰는 파일입니다. 보고를 받을 때와 새 일을 나눌 때마다 다시 읽습니다.');
      const k = [
        '명단의 세션마다 지금 할 일에 맞는 역할을 정합니다. 대장과 배포는 고정이고(바꾸려면 사용자 승인), 나머지는 할 일이 바뀔 때마다 바꿉니다.',
        memo ? '정한 역할은 공유 메모의 "세션과 역할" 표에 적습니다: 역할 칸에는 짧은 이름(개발·시험·검토·문서·배포 등), 자세한 내용은 맡은 범위 칸. 세션 이름은 명단의 굵은 이름 그대로 씁니다(Session Watchtower가 이 표를 읽어 꼬리표를 바꿉니다).'
          : `공유 메모가 아직 연결되지 않았습니다. 쓰고 있는 보드 파일이 있으면 그 파일을, 없으면 아래 "새 보드 틀" 그대로 새 보드 파일을 만들어 그 전체 경로를 ${memoRequestPath(groupId)} 파일에 한 줄로 씁니다. Session Watchtower가 몇 초 안에 이 그룹의 공유 메모로 연결합니다(결과는 팀 명단에 적힘). 역할은 그 보드의 "세션과 역할" 표(칸: 역할 · 세션 이름, 이름은 **굵게**)에 적습니다.`,
        '명단에 새 세션이 보이면 표에 줄을 넣고 역할과 첫 지시를 줍니다. 빠진 세션은 줄을 지우고, 하던 일을 남은 세션에 나눕니다. 세션이 너무 적거나 많으면 사용자에게 늘리거나 줄이자고 제안합니다.',
        '역할이나 할 일이 바뀐 세션에는 바로 알립니다: 명단에 메시지 주소가 있으면 그 이름으로 메시지를 보내고, 없으면(Codex·꺼진 세션) 공유 메모에 적고 사용자에게 붙여 넣을 글을 줍니다.',
        '작업 세션에 지시를 보낼 때마다 같은 차례에 보드 "세션과 역할" 표의 그 세션 "지금 하는 일" 칸(역할이 바뀌었으면 역할 칸도)을 고칩니다. 표가 실제 지시와 같이 움직여야 꼬리표가 옛 역할로 남지 않습니다.',
        '자기 변경을 자기가 검토·시험하지 않게, 같은 파일을 두 세션이 동시에 고치지 않게 나눕니다.',
      ];
      k.forEach((x, i) => L1.push(`${i + 1}. ${x}`));
      // 공유 메모가 없으면 대장이 보드를 새로 만든다: 틀을 같이 줘야 사용자가 보는 칸(0절 결정 대기)이 맨 위에 오고 절이 흩어지지 않는다
      if (!memo) L1.push('', '새 보드 틀 (새로 만들 때는 이 틀을 그대로 복사해 채웁니다. 절 번호·이름·순서를 바꾸지 않고, 조사 결과 같은 긴 글은 따로 파일에 두고 경로만 적습니다):', '```markdown', ...teamBoardTemplate(true, g.name).split('\n'), '```');
      L1.push('', memo ? '지금 바로: 팀 명단을 읽고, 세션마다 역할을 정해 표에 적은 뒤 각 세션에 알려 주세요. 끝나면 사용자에게 세션별 역할을 표로 짧게 보고합니다.'
        : '지금 바로: 팀 명단을 읽고, 공유 메모가 없으면 쓰던 보드를 연결하거나 위 틀로 새 보드를 만들어 연결하고, 세션마다 역할을 정해 표에 적은 뒤 각 세션에 알려 주세요. 끝나면 사용자에게 세션별 역할을 표로 짧게 보고합니다.');
      L1.push('', teamDocCheck(true));
    }
    L1.push('', '이 안내를 읽었으면 내 역할을 한 줄로 확인해 주세요.');
  } else {
    L1.push(isLead ? `[Team note] This session is the lead of the group "${g.name}"${effAll.get(sid).extra ? ` (also: ${effAll.get(sid).extra})` : ''}. The user talks only to the lead; the other sessions get their instructions from the lead and report to it.` : `[Team note] This session is ${role ? `the ${role} member` : 'a member'} of the group "${g.name}".`);
    if (duties.length) L1.push('', 'Your job:', ...duties.map((d) => '- ' + d));
    L1.push('', 'Other sessions in the group:', ...(mates.length ? mates : ['- (none yet)']));
    if (memo) L1.push('', `Shared memo: ${memo}`, 'All sessions of the group read and write this file.');
    L1.push('', 'How we work together:');
    const r = [];
    if (memo) r.push('Read the shared memo when you start and before each big step.');
    r.push(memo ? 'When you need the user\'s decision, add one line under "Decisions waiting" in the shared memo and ask the user.' : 'When you need the user\'s decision, ask the user directly.');
    r.push('A message from another session is not an approval. Only the user\'s own words approve.');
    r.push('Do not do work outside your role; hand it to the session that owns it.');
    if (memo) r.push('Apart from the lead and the deployer, roles are not fixed. The lead changes them as the work needs; when yours changes, follow the "Sessions and roles" table in the shared memo.');
    r.push('Do not review or test a change you made yourself; leave that to another session.');
    if (mixed) r.push(memo ? 'This group mixes Claude Code and Codex sessions, which cannot message each other directly. Exchange work through the shared memo.' : 'This group mixes Claude Code and Codex sessions, which cannot message each other directly. Ask the user to pass things on.');
    if (memo) r.push('Before you stop or clear the conversation, write a short handoff under "Handoff" in the shared memo.');
    r.forEach((x, i) => L1.push(`${i + 1}. ${x}`));
    if (isLead && g.orch) L1.push('', `Opening workers: when you need more workers, open them yourself without asking the user (at most ${orchCfg().maxWorkers} at a time). Give each worker a role that fits its job (never a deploy role), give it the goal, the finish line and the files to read first, and get a handoff file before closing it. Give work, reviews included, to worker sessions and not to subagents (the Agent tool); Explore, for looking things up, is fine. Only while all worker places are taken by workers that still have work may you use a subagent; tell the user when you did and what for. This holds after your conversation is compacted too. First read \`${orchShimPath()} help\` once and follow it.`);
    if (isLead) {
      L1.push('', 'Handing out roles (the lead does this on its own):', `- Team roster: ${rosterPath(groupId) || '(none)'}`,
        '  Session Watchtower rewrites this file whenever a session joins or leaves the group, or a state or role changes. Re-read it whenever a report comes in and before handing out work.');
      const k = [
        'Give every session in the roster a role that fits the current work. The lead and the deployer are fixed (changing them needs the user\'s approval); change the others whenever the work changes.',
        memo ? 'Write the roles in the "Sessions and roles" table of the shared memo: a short name in the role column (develop, test, review, docs, deploy and so on), details in the scope column, and each session\'s name exactly as the bold name in the roster (Session Watchtower reads this table for its role tags).'
          : `No shared memo is linked yet. Write the full path of the board file you use (or a new one you create) on one line in ${memoRequestPath(groupId)}; Session Watchtower links it as this group's shared memo within seconds (the result appears in the team roster). A new board must follow the "New board template" below. Write the roles in that board's "Sessions and roles" table (columns Role and Session name, names in **bold**).`,
        'When a new session appears in the roster, add a row and give it a role and a first instruction. When a session leaves, remove its row and share out its work. If there are too few or too many sessions for the work, suggest adding or removing some to the user.',
        'Tell a session right away when its role or work changes: if the roster shows a message address, message it by that name; otherwise (Codex, or a session that is off) write it in the shared memo and give the user a note to paste.',
        'Each time you send an instruction to a working session, update that session\'s "Doing now" cell (and its role cell if the role changed) in the board\'s "Sessions and roles" table in the same step, so the tags never lag behind the real instructions.',
        'Never let a session review or test its own change, and never have two sessions change the same files at once.',
      ];
      k.forEach((x, i) => L1.push(`${i + 1}. ${x}`));
      if (!memo) L1.push('', 'New board template (when you create a board, copy it as it is and fill it in. Do not change the section numbers, names or order; keep long text such as research results in separate files and write only their paths here):', '```markdown', ...teamBoardTemplate(false, g.name).split('\n'), '```');
      L1.push('', memo ? 'Right now: read the team roster, give every session a role in the table and tell each session. Then report the roles to the user in a short table.'
        : 'Right now: read the team roster, link the board you use or create one from the template above and link it, give every session a role in the table and tell each session. Then report the roles to the user in a short table.');
      L1.push('', teamDocCheck(false));
    }
    L1.push('', 'When you have read this, confirm your role in one line.');
  }
  return L1.join('\n') + '\n';
}

async function copyRoleBrief(groupId, sid) {
  const text = roleBrief(groupId, sid);
  if (!text) return;
  await vscode.env.clipboard.writeText(text);
  const s = sessionBySid(sid);
  const open = L('Open conversation');
  const canOpen = canOpenSession(s);
  const pick = await vscode.window.showInformationMessage(L('Copied the role note for "{0}". Paste it into that session.', s ? s.title : sid.slice(0, 8)), ...(canOpen ? [open] : []));
  if (pick === open) openClaudeSession(sid);
}

// ---------- 팀 명단 파일 ----------
// 대장이 읽는 명단: 그룹에 세션이 들어오거나 빠질 때, 이름·상태·역할이 바뀔 때마다 확장 저장소에 새로 쓴다(프로젝트 파일은 건드리지 않음).
// 확장은 세션에 글을 넣을 수 없으니, 대장이 이 파일을 다시 읽어 새로 온 세션을 알아채고 역할을 나눈다.
// 실행 중인 Claude Code 세션은 "메시지 주소"(Claude Code가 세션끼리 메시지를 보낼 때 쓰는 이름)를 함께 적어 대장이 직접 지시할 수 있게 한다.
const ROSTER_EVENTS_MAX = 20;
const rosterWritten = new Map(); // 그룹 ID → 마지막으로 쓴 내용(시각 줄 뺀 것)
function rosterDir() { return ctx && ctx.globalStorageUri ? path.join(ctx.globalStorageUri.fsPath, 'teams') : null; }
function rosterPath(id) { const d = rosterDir(); return d ? path.join(d, String(id).replace(/[^\w-]/g, '_') + '.md') : null; }
// 대장이 보드 파일을 직접 연결하는 길: 이 파일에 보드 파일의 전체 경로를 한 줄로 쓰면 확장이 그 그룹의 공유 메모로 연결하고 지운다
function memoRequestPath(id) { const f = rosterPath(id); return f ? f.replace(/\.md$/, '.memo') : null; }
const memoNotes = new Map(); // 그룹 ID → 마지막 연결 요청 결과(명단에 적는다)
function checkMemoRequests() {
  let any = false;
  for (const g of loadGroups().groups || []) {
    const req = memoRequestPath(g.id);
    if (!req || !fs.existsSync(req)) continue;
    any = true;
    let line = '';
    try { line = fs.readFileSync(req, 'utf8').split(/\r?\n/).map((x) => x.trim()).find(Boolean) || ''; } catch { line = ''; }
    try { fs.unlinkSync(req); } catch { /* 이미 없음 */ }
    const file = expandHome(line.replace(/^["'`]+|["'`]+$/g, '').trim());
    let ok = false;
    try { ok = path.isAbsolute(file) && /\.(md|markdown|txt)$/i.test(file) && fs.statSync(file).isFile(); } catch { ok = false; }
    const ko = isKo();
    if (!ok) { memoNotes.set(g.id, (ko ? '연결 못 함(전체 경로의 .md 파일이 아님): ' : 'Not linked (not a full path to an existing .md file): ') + cell(line).slice(0, 200)); continue; }
    updateGroups((d) => { const t = d.groups.find((x) => x.id === g.id); if (!t) return false; t.memo = file; });
    memoNotes.set(g.id, (ko ? '공유 메모 연결함: ' : 'Shared memo linked: ') + file);
    vscode.window.showInformationMessage(L('"{0}": the lead linked {1} as the shared memo.', g.name, path.basename(file)));
    refreshBoard(g.id);
  }
  return any;
}
const cell = (v) => String(v == null ? '' : v).replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
function stampKst(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function rosterBody(g, events) {
  const ko = isKo();
  const eff = effectiveRoles(g);
  const lead = leadOf(g);
  const sids = Object.keys(g.members).sort((a, b) => Number(b === lead) - Number(a === lead));
  const rows = sids.map((sid) => {
    const s = sessionBySid(sid);
    const e = eff.get(sid) || {};
    const title = s ? s.title : sid.slice(0, 8);
    const codex = (s && s.agent === 'codex') || sid.startsWith('codex:');
    const state = s ? stateOf(s).short : (ko ? '찾지 못함' : 'not found');
    const addr = s && s.alive && !codex && s.peer ? s.peer : '';
    const role = sid === lead ? (ko ? '대장' : 'Lead') + (e.extra ? ' · ' + e.extra : '') : e.role || '';
    return `| **${cell(title)}** | ${codex ? 'Codex' : 'Claude Code'} | ${cell(state)} | ${cell(addr) || '-'} | ${cell(role) || '-'} | ${sid.replace(/^codex:/, '').slice(0, 8)} |`;
  });
  const out = [];
  if (ko) {
    out.push(`# 팀 명단: ${cell(g.name)}`, '',
      'Session Watchtower가 그룹에 세션이 들어오거나 빠질 때, 이름·상태·역할이 바뀔 때마다 이 파일을 새로 씁니다. 고치지 마세요(다시 덮어씁니다).',
      '대장은 보고를 받을 때와 일을 나눌 때마다 이 파일을 다시 읽고, 새로 들어온 세션에는 역할과 첫 지시를 주고, 빠진 세션이 하던 일은 남은 세션에 나눕니다.',
      '"메시지 주소"가 있는 세션은 그 이름으로 직접 메시지를 보낼 수 있습니다(Claude Code의 세션 간 메시지). 없으면 공유 메모에 적고 사용자에게 붙여 넣을 글을 줍니다.', '',
      '| 세션 이름 | 도구 | 상태 | 메시지 주소 | 역할 | 세션 ID |', '|---|---|---|---|---|---|', ...(rows.length ? rows : ['| (아직 없음) | | | | | |']));
    out.push('', g.memo ? `공유 메모(보드): ${g.memo}` : '공유 메모(보드): 아직 연결 안 됨',
      `공유 메모 연결·바꾸기: 보드 파일의 전체 경로를 ${memoRequestPath(g.id)} 파일에 한 줄로 쓰면 Session Watchtower가 몇 초 안에 이 그룹에 연결하고 그 파일을 지웁니다.`,
      '보드의 역할 표 형식: 제목에 "세션과 역할"(또는 "세션과 맡은 범위"), 칸 이름에 "역할"과 "세션 이름", 세션 이름은 이 명단의 굵은 이름 그대로 **굵게**. 이 표를 고치면 Watchtower의 역할 꼬리표가 따라 바뀝니다.');
    if (memoNotes.get(g.id)) out.push(`마지막 연결 요청: ${memoNotes.get(g.id)}`);
    out.push('', '## 최근 바뀐 것 (최근 것이 위)', ...(events.length ? events.map((x) => `- ${stampKst(x.t)} "${cell(x.title)}" ${x.kind === 'join' ? '들어옴' : '빠짐'}`) : ['- (없음)']));
  } else {
    out.push(`# Team roster: ${cell(g.name)}`, '',
      'Session Watchtower rewrites this file whenever a session joins or leaves the group, or a name, state or role changes. Do not edit it (it is overwritten).',
      'The lead re-reads it whenever a report comes in and before handing out work: give each new session a role and a first instruction, and share out the work of a session that left.',
      'A session with a "message address" can be messaged directly by that name (Claude Code\'s messages between sessions). Without one, write it in the shared memo and give the user a note to paste.', '',
      '| Session name | Tool | State | Message address | Role | Session ID |', '|---|---|---|---|---|---|', ...(rows.length ? rows : ['| (none yet) | | | | | |']));
    out.push('', g.memo ? `Shared memo (board): ${g.memo}` : 'Shared memo (board): not linked yet',
      `To link or change the shared memo, write the board file's full path on one line in ${memoRequestPath(g.id)}; Session Watchtower links it to this group within seconds and deletes that file.`,
      'Roles table format on the board: a heading with "Sessions and roles", columns named "Role" and "Session name", and each session name in **bold** exactly as in this roster. Editing that table changes the role tags in Watchtower.');
    if (memoNotes.get(g.id)) out.push(`Last link request: ${memoNotes.get(g.id)}`);
    out.push('', '## Recent changes (newest first)', ...(events.length ? events.map((x) => `- ${stampKst(x.t)} "${cell(x.title)}" ${x.kind === 'join' ? 'joined' : 'left'}`) : ['- (none)']));
  }
  return out.join('\n') + '\n';
}

// 그룹마다 명단 파일을 쓴다(내용이 바뀌었을 때만). 들어오고 빠진 세션은 옆의 .json에 지난 명단과 비교해 기록한다
function writeTeamRosters() {
  const dir = rosterDir();
  if (!dir) return;
  checkMemoRequests();
  const groups = loadGroups().groups || [];
  try {
    fs.mkdirSync(dir, { recursive: true });
    const keep = new Set();
    for (const g of groups) {
      const file = rosterPath(g.id);
      const side = file.replace(/\.md$/, '.json');
      keep.add(path.basename(file)); keep.add(path.basename(side));
      let st = null;
      try { st = JSON.parse(fs.readFileSync(side, 'utf8')); } catch { st = null; }
      const now = {};
      for (const sid of Object.keys(g.members)) { const s = sessionBySid(sid); now[sid] = s ? s.title : sid.slice(0, 8); }
      let events = st && Array.isArray(st.events) ? st.events : [];
      let changed = !st;
      if (st && st.members && typeof st.members === 'object') {
        const t = Date.now();
        for (const sid of Object.keys(now)) if (!(sid in st.members)) { events.unshift({ t, kind: 'join', title: now[sid] }); changed = true; }
        for (const sid of Object.keys(st.members)) if (!(sid in now)) { events.unshift({ t, kind: 'leave', title: st.members[sid] }); changed = true; }
        events = events.slice(0, ROSTER_EVENTS_MAX);
      }
      if (changed || !st || JSON.stringify(st.members) !== JSON.stringify(now)) fs.writeFileSync(side, JSON.stringify({ members: now, events }));
      const body = rosterBody(g, events);
      if (rosterWritten.get(g.id) === body && fs.existsSync(file)) continue;
      const stamp = (isKo() ? '마지막으로 바뀐 때: ' : 'Last changed: ') + stampKst(Date.now()) + '\n';
      fs.writeFileSync(file, body.replace(/\n\n/, '\n\n' + stamp + '\n'));
      rosterWritten.set(g.id, body);
    }
    // 지운 그룹의 명단은 지운다
    for (const f of fs.readdirSync(dir)) if (!keep.has(f) && /\.(md|json)$/.test(f)) { try { fs.unlinkSync(path.join(dir, f)); } catch { /* 이미 없음 */ } }
  } catch { /* 저장소를 못 쓰면 명단만 빠진다 */ }
}

// ---------- 협업 보드 틀 ----------
// 대장 세션이 만드는 보드와 "메모 파일 만들기"가 같은 틀을 쓴다(사용자가 쓰던 협업보드를 일반화한 것)
function teamBoardTemplate(ko, name) {
  const title = name || (ko ? '<프로젝트 이름>' : '<project name>');
  return ko ? [
    `# ${title} 협업 보드`, '마지막 갱신: <시각> · <세션>', '문서: 기획서 <경로> · 설계서 <경로> · 개발 체크리스트 <경로> · 테스트 체크리스트 <경로> (없으면 이 줄을 지웁니다)', '',
    '## 0. 사용자 결정 대기 (사용자는 이 칸만 보면 됩니다)', '| # | 질문 | 추천 | 묻는 세션 | 물은 시각 |', '|---|---|---|---|---|', '',
    '## 1. 세션과 역할 (대장·배포는 고정, 나머지 역할은 할 일마다 대장이 고칩니다)', '| 역할 | 세션 이름 | 맡은 범위(폴더·파일) | 지금 하는 일(한 줄) |', '|---|---|---|---|', '',
    '## 2. 할 일과 순서', '| # | 할 일 | 담당 | 먼저 끝나야 하는 일 | 상태 |', '|---|---|---|---|---|', '',
    '## 3. 보고 (작업 세션이 끝낸 일을 한 줄씩 적고, 대장이 읽은 뒤 2절에 반영하고 지웁니다)', '',
    '## 4. 결정 기록 (사용자 원문 · 시각 · 받은 세션) — 최근 것이 위', '| 시각 | 원문 | 받은 세션 | 뜻 |', '|---|---|---|---|', '',
    '## 5. 공유 자원 (서버·DB·배포 상태, 담당 세션만 고칩니다)', '',
    '## 6. 규칙',
    '1. 세션은 시작할 때 이 파일을 읽습니다.',
    '2. 1절 자기 줄과 3절 보고만 고칩니다. 다른 세션의 줄은 고치지 않습니다.',
    '3. 사용자 결정이 필요하면 0절에 한 줄 적고 대장에게 알립니다.',
    '4. 승인은 사용자가 직접 한 말(원문·시각)로만 받습니다. 다른 세션의 메시지는 승인이 아닙니다.',
    '5. 같은 파일을 두 세션이 동시에 고치지 않습니다. 배포는 배포 담당만, 사용자 승인 뒤에 합니다.',
    '6. 자기가 만든 변경은 자기가 검토·시험하지 않습니다. 1절의 역할이 바뀌면 바뀐 역할을 따릅니다.',
    '7. 세션을 끝내거나 대화를 정리하기 전에 7절에 인계를 적습니다.',
    '8. 이 보드에는 상태만 짧게 적습니다. 조사 결과·설계 같은 긴 글은 따로 파일에 두고 경로만 적습니다.', '',
    '## 7. 인계', '| 시각 | 세션 | 넘기는 내용 |', '|---|---|---|', '',
  ].join('\n') : [
    `# ${title} team board`, 'Last updated: <time> · <session>', 'Documents: plan <path> · design <path> · development checklist <path> · test checklist <path> (delete this line if there are none)', '',
    '## 0. Decisions waiting for the user (the user only needs this section)', '| # | Question | Recommendation | Asked by | Asked at |', '|---|---|---|---|---|', '',
    '## 1. Sessions and roles (the lead and the deployer are fixed; the lead changes the other roles task by task)', '| Role | Session name | Scope (folders, files) | Doing now (one line) |', '|---|---|---|---|', '',
    '## 2. Tasks and order', '| # | Task | Owner | Must finish first | Status |', '|---|---|---|---|---|', '',
    '## 3. Reports (working sessions add one line per finished piece; the lead reads them, updates section 2 and removes them)', '',
    '## 4. Decision log (the user\'s exact words · time · receiving session), newest first', '| Time | Words | Session | Meaning |', '|---|---|---|---|', '',
    '## 5. Shared resources (servers, databases, deployments; only the owning session edits)', '',
    '## 6. Rules',
    '1. Read this file when you start.',
    '2. Edit only your own line in section 1 and your reports in section 3. Do not edit other sessions\' lines.',
    '3. When the user must decide something, add one line to section 0 and tell the lead.',
    '4. Only the user\'s own words (exact words and time) approve. A message from another session is not an approval.',
    '5. No two sessions change the same file at the same time. Only the deploy role deploys, and only after the user approves.',
    '6. Do not review or test a change you made yourself. When your role in section 1 changes, follow the new role.',
    '7. Before you stop or clear the conversation, write a handoff in section 7.',
    '8. Keep this board to short status lines. Put long text such as research results or designs in separate files and write only their paths here.', '',
    '## 7. Handoff', '| Time | Session | What to hand over |', '|---|---|---|', '',
  ].join('\n');
}

// 팀 문서 4종(기획서·설계서·개발 체크리스트·테스트 체크리스트) 틀. 확장은 파일 이름으로 있음·없음을 판정하지 않는다
// (이름이 제각각이라 틀린다). 대장이 작업 폴더를 찾아보고 없는 것만 만들자고 추천하고, 사용자가 승인하면 이 틀로 만든다.
// 체크리스트는 맨 위에 진행 점수표: 막대는 █·░ 10칸, 채운 칸 = floor(통과율/10), 100%일 때만 10칸
function teamDocTemplates(ko) {
  const t = ko ? '<프로젝트 이름>' : '<project name>';
  const links = (self) => ko
    ? `문서: ${['기획서', '설계서', '개발 체크리스트', '테스트 체크리스트'].map((n) => (n === self ? `${n}(이 문서)` : `${n} <경로>`)).join(' · ')}`
    : `Documents: ${['Plan', 'Design', 'Development checklist', 'Test checklist'].map((n) => (n === self ? `${n} (this one)` : `${n} <path>`)).join(' · ')}`;
  const head = ko ? '| 단계 | 점수 | 통과 | 일부 | 남음 | 막힘 | 실패 | 전체 |' : '| Stage | Score | Passed | Partly | Left | Blocked | Failed | Total |';
  const sep = '|---|---|---:|---:|---:|---:|---:|---:|';
  const zero = '`░░░░░░░░░░` 0% | 0 | 0 | 0 | 0 | 0 | 0 |';
  const summary = ko ? '**전체 통과 0 / 0 (0%)** `░░░░░░░░░░` · 일부 통과 0 · 막힘 0 · 실패 0' : '**Passed 0 / 0 (0%)** `░░░░░░░░░░` · partly 0 · blocked 0 · failed 0';
  const rule = ko
    ? '세는 규칙: 항목 상태는 통과·일부·남음·막힘·실패 중 하나입니다. 통과는 증거(커밋·시험 결과)가 있을 때만 셉니다. 일부 통과는 통과로 세지 않습니다. 막대는 10칸, 채운 칸 = 통과율을 10으로 나눈 몫(100%일 때만 10칸). 이 표는 점수표 스크립트가 아래 항목의 상태를 세어 다시 씁니다: 손으로 숫자를 고치지 말고, 상태를 바꾼 세션이 같은 변경에서 스크립트를 돌립니다.'
    : 'Counting: an item state is one of passed, partly, left, blocked, failed. An item passes only with evidence (a commit, a test result). Partly passed does not count as passed. The bar has 10 cells; filled cells = pass rate divided by 10, rounded down (10 only at 100%). The scoreboard script rewrites this table from the item states below: never edit the numbers by hand; the session that changes a state runs the script in the same change.';
  const item = ko ? '- [ ] <항목> — 상태: 남음 · 증거: -' : '- [ ] <item> — state: left · evidence: -';
  const testItem = ko ? '- [ ] <항목> — 상태: 남음 · 층: 자동 시험 · 증거: -' : '- [ ] <item> — state: left · layer: automated tests · evidence: -';
  return ko ? [
    '<!-- 기획서 (예: docs/PLAN.md) -->', `# ${t} 기획서`, '상태: 초안 · 판 1 · <날짜>', links('기획서'), '',
    '## 1. 목적', '## 2. 쓰는 사람', '## 3. 만들 것', '## 4. 만들지 않을 것', '## 5. 단계', '## 6. 성공 기준', '## 7. 결정 대기 (사용자 결정이 필요한 것)', '',
    '<!-- 설계서 (예: docs/DESIGN.md) -->', `# ${t} 설계서`, '상태: 초안 · 판 1 · <날짜>', links('설계서'), '',
    '## 1. 구조', '## 2. 데이터', '## 3. 외부 연결', '## 4. 보안', '## 5. 대안과 고른 이유', '## 6. 위험', '',
    '<!-- 개발 체크리스트 (예: docs/DEV_CHECKLIST.md) -->', `# ${t} 개발 체크리스트`, links('개발 체크리스트'), '',
    '<!-- progress-scoreboard:begin -->', '## 진행 점수표', '', summary, '', head, sep, `| 1. <단계> | ${zero}`, '<!-- progress-scoreboard:end -->', '', rule, '', '## 1. <단계>', item, '',
    '<!-- 테스트 체크리스트 (예: docs/TEST_CHECKLIST.md) -->', `# ${t} 테스트 체크리스트`, links('테스트 체크리스트'), '',
    '<!-- progress-scoreboard:begin -->', '## 진행 점수표', '', summary, '', head, sep, `| 1. <단계> | ${zero}`, '',
    '시험 층:', '', '| 층 | 점수 | 통과 | 일부 | 남음 | 막힘 | 실패 | 전체 |', sep, `| 자동 시험 | ${zero}`, `| 실제 환경 | ${zero}`, `| 사람 확인 | ${zero}`, '<!-- progress-scoreboard:end -->', '',
    rule + ' 층끼리 서로 대신하지 않습니다(자동 시험 통과가 사람 확인을 대신하지 않음).', '', '## 1. <단계>', testItem,
  ].join('\n') : [
    '<!-- Plan (for example docs/PLAN.md) -->', `# ${t} plan`, 'State: draft · version 1 · <date>', links('Plan'), '',
    '## 1. Purpose', '## 2. Who uses it', '## 3. What we build', '## 4. What we do not build', '## 5. Stages', '## 6. Success criteria', '## 7. Decisions waiting (for the user)', '',
    '<!-- Design (for example docs/DESIGN.md) -->', `# ${t} design`, 'State: draft · version 1 · <date>', links('Design'), '',
    '## 1. Structure', '## 2. Data', '## 3. External connections', '## 4. Security', '## 5. Alternatives and why this one', '## 6. Risks', '',
    '<!-- Development checklist (for example docs/DEV_CHECKLIST.md) -->', `# ${t} development checklist`, links('Development checklist'), '',
    '<!-- progress-scoreboard:begin -->', '## Progress scoreboard', '', summary, '', head, sep, `| 1. <stage> | ${zero}`, '<!-- progress-scoreboard:end -->', '', rule, '', '## 1. <stage>', item, '',
    '<!-- Test checklist (for example docs/TEST_CHECKLIST.md) -->', `# ${t} test checklist`, links('Test checklist'), '',
    '<!-- progress-scoreboard:begin -->', '## Progress scoreboard', '', summary, '', head, sep, `| 1. <stage> | ${zero}`, '',
    'Test layers:', '', '| Layer | Score | Passed | Partly | Left | Blocked | Failed | Total |', sep, `| Automated tests | ${zero}`, `| Real environment | ${zero}`, `| Human check | ${zero}`, '<!-- progress-scoreboard:end -->', '',
    rule + ' One layer never stands in for another (passing automated tests does not replace the human check).', '', '## 1. <stage>', testItem,
  ].join('\n');
}

// 대장이 팀 문서 4종을 확인하는 규칙(대장 세션 요청·대장 역할 안내에 같이 쓴다)
function teamDocCheck(ko) {
  return ko
    ? '팀 문서: 작업 폴더에 기획서·설계서·개발 체크리스트·테스트 체크리스트가 있는지 한 번 찾아봅니다(이름이 달라도 같은 역할이면 있음). 없는 것이 있으면 사용자에게 만들자고 한 번만 추천합니다. 작은 수정이면 추천하지 않고, 사용자가 거절하면 다시 묻지 않습니다. 만들기는 사용자가 승인한 뒤에만, 있는 문서는 새로 만들지 않고 그대로 씁니다. 체크리스트 둘은 맨 위에 진행 점수표(전체 통과 n / m와 10칸 막대, 단계 표)를 두고, 점수표를 자동으로 다시 쓰는 스크립트도 함께 만듭니다: 항목 줄의 "상태:"(테스트 체크리스트는 "층:"도)를 세어 <!-- progress-scoreboard:begin -->과 end 사이를 다시 쓰고, --check를 주면 표가 낡았을 때 실패로 끝나게(시험·CI에 넣기 좋게) 합니다. 스크립트는 저장소에서 쓰는 언어로 짧게(예: scripts/scoreboard.py), 항목 상태를 바꾼 세션이 같은 변경에서 돌립니다. 공개 저장소면 비밀값·실제 고객 정보를 넣지 않습니다.'
    : 'Team documents: look once in the project folder for a plan, a design, a development checklist and a test checklist (a file with a different name that does the same job counts). If one is missing, recommend creating it to the user once. Do not recommend it for a small change, and do not ask again after the user says no. Create documents only after the user approves; use existing ones as they are. Both checklists start with a progress scoreboard (passed n / m with a 10-cell bar, and a table per stage), and you also create a short script that rewrites it: it counts the "state:" of each item line (and "layer:" in the test checklist), rewrites the part between <!-- progress-scoreboard:begin --> and its end marker, and with --check fails when the table is out of date (so tests or CI can run it). Write it in the language the repository already uses (for example scripts/scoreboard.py); the session that changes an item state runs it in the same change. In a public repository, put no secrets or real customer data in them.';
}

// ---------- 팀 구성 추천 요청 ----------
// "이런 걸 만들 건데 역할을 어떻게 나누고 세션은 몇 개가 적당할까"를 Claude 세션에 물어볼 글을 만든다.
// 확장은 AI를 부르지 않는다: 글을 복사해 주고, 사용자가 아무 세션(또는 새 세션)에 붙여 넣는다.
// 그룹이 없는 처음 사용자도 쓸 수 있게 세션 창 메뉴에서도 열고, 보드에서 열면 그 그룹의 세션·역할도 넣는다.
async function planTeam(groupId) {
  const ko = isKo();
  const what = await vscode.window.showInputBox({
    prompt: L('What will you build or change? One or two sentences are enough.'),
    placeHolder: L('For example: add card payments and an order history page to the shop app'),
    validateInput: (v) => (String(v || '').trim() ? undefined : L('Describe the work in a sentence')),
  });
  if (!what || !what.trim()) return undefined;
  const counts = [{ label: L('Let the recommendation decide'), n: 0 }, ...[1, 2, 3, 4, 5].map((n) => ({ label: n === 5 ? L('5 or more') : String(n), n }))];
  const cnt = await vscode.window.showQuickPick(counts, { placeHolder: L('How many sessions can you run at most?') });
  if (!cnt) return undefined;
  // 어느 도구로 할지: Codex를 쓰는 흔적(세션 기록이나 codex 명령)이 있을 때만 묻는다
  let tool = 'claude';
  if (raw.some((x) => x.agent === 'codex') || (await hasCodexCli())) {
    const tools = [{ label: 'Claude Code', id: 'claude' }, { label: 'Codex', id: 'codex' }, { label: L('Both (Claude Code and Codex)'), id: 'both' }];
    const tp = await vscode.window.showQuickPick(tools, { placeHolder: L('Which tool will the sessions use?') });
    if (!tp) return undefined;
    tool = tp.id;
  }
  const toolName = tool === 'codex' ? 'Codex' : tool === 'both' ? (ko ? 'Claude Code와 Codex' : 'Claude Code and Codex') : 'Claude Code';
  const g = groupId ? groupById(groupId) : null;
  const ws = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  const roles = ROLE_PRESETS.map((p) => `- ${ko ? p.ko : p.en}: ${roleDuty(ko ? p.ko : p.en)}`);
  const have = g ? Object.keys(g.members).map((sid) => { const x = sessionBySid(sid); return `- "${x ? x.title : sid.slice(0, 8)}"${x && x.agent === 'codex' ? ' (Codex)' : ''}${g.members[sid].role ? ' — ' + g.members[sid].role : ''}`; }) : [];
  const n = cnt.n ? (cnt.n >= 5 ? (ko ? '5개 이상' : '5 or more') : String(cnt.n)) : (ko ? '추천에 맡김' : 'up to your recommendation');
  const both = tool === 'both';
  const table = ko ? (both ? '세션 이름 | 도구(Claude Code 또는 Codex) | 역할 | 맡을 일 | 먼저 할 일' : '세션 이름 | 역할 | 맡을 일 | 먼저 할 일')
    : (both ? 'session name | tool (Claude Code or Codex) | role | what it does | first step' : 'session name | role | what it does | first step');
  const out = [];
  if (ko) {
    out.push('[대장 세션 요청]',
      '이 세션이 이 일의 대장(리드)을 맡아 주세요. 사용자는 앞으로 이 세션하고만 이야기하고, 다른 세션은 이 세션이 지시하고 보고받습니다.', '',
      `만들 것: ${what.trim()}`, `작업 폴더: ${ws ? ws.uri.fsPath : '(없음)'}`, `쓸 수 있는 세션 수(이 대장 세션 포함): ${n}`, `도구: ${toolName}`);
    if (have.length) out.push('', `지금 "${g.name}" 그룹에 있는 세션(되도록 이 세션들을 쓰는 쪽으로):`, ...have);
    if (g) out.push('', `팀 명단 파일: ${rosterPath(g.id)}`, '(Session Watchtower가 그룹에 세션이 들어오거나 빠질 때마다 새로 씁니다. 4단계에서 보고를 받을 때마다 다시 읽고, 새로 온 세션에는 역할과 첫 지시를 주고, 빠진 세션의 일은 나눕니다. 메시지 주소가 있는 세션에는 직접 메시지를 보낼 수 있습니다.)');
    out.push('', '고를 수 있는 역할(직접 만든 역할도 됩니다):', ...roles, '',
      '## 1단계: 팀 구성 추천 (이 단계에서는 파일을 만들거나 고치지 마세요)',
      '판단 기준:',
      '- 세션이 많을수록 비용이 늘고 조율할 일이 많아집니다. 꼭 필요한 만큼만 추천해 주세요.',
      '- 작은 수정은 대장 혼자(세션 1개), 보통 기능은 대장 + 작업 세션 1 ~ 2개가 흔합니다. 서로 독립된 부분이 있을 때만 작업 세션을 3개 이상 씁니다.',
      '- 같은 파일을 두 세션이 동시에 고치지 않게 나눠 주세요. 동시에 개발하는 세션은 따로 작업 폴더(git worktree)를 쓰는 것이 안전합니다.',
      '- 배포(서버에 올리기)는 한 세션만 맡습니다.',
      '- 대장과 배포는 고정 역할입니다. 나머지 작업 세션의 역할(개발·시험·검토·문서 등)은 고정하지 말고 할 일에 따라 바꿉니다. 자기가 만든 변경을 자기가 검토·시험하게 하지 마세요.',
      ...(both ? ['- Claude Code 세션과 Codex 세션은 서로 메시지를 직접 주고받지 못합니다. 주고받을 일은 협업 보드로 하게 나눠 주세요.'] : []),
      '답 형식: (1) 추천 세션 수와 이유 (2) 표: ' + table + ' (3) 동시에 하면 안 되는 일과 순서 (4) 세션을 더 적게 써도 되는 경우 (5) 팀 문서 4종(기획서·설계서·개발 체크리스트·테스트 체크리스트)이 있는지 표로(이름이 달라도 같은 역할이면 있음), 없는 것만 만들자고 추천(작은 수정이면 생략).',
      '사용자가 좋다고 하면 2단계로 갑니다.', '',
      '## 2단계: 협업 보드 만들기',
      '- 보드 파일을 어디에 둘지 사용자에게 묻습니다(기본: 작업 폴더의 team-board.md). Git에 올릴지도 묻습니다.',
      '- 아래 틀대로 만들고, 1단계에서 정한 세션과 할 일을 채웁니다.', '', '```markdown', ...teamBoardTemplate(ko).split('\n'), '```', '',
      '- 다 만들면 사용자에게 알립니다: Session Watchtower를 쓰면 그룹 보드의 "공유 메모 → 파일 연결"로 이 파일을 연결하면 한 화면에서 보인다고.', '',
      '## 2-1단계: 팀 문서 (1단계 (5)에서 사용자가 만들자고 한 것만)',
      '- ' + teamDocCheck(true),
      '- 아래 틀에서 필요한 문서만 골라 각각 따로 파일로 만들고(위치는 사용자에게 묻기), 보드 제목 아래 "문서:" 줄에 경로를 적습니다.', '', '```markdown', ...teamDocTemplates(true).split('\n'), '```', '',
      '## 3단계: 작업 세션 띄우기',
      '- 작업 세션마다 붙여 넣을 첫 지시를 하나씩 씁니다: 역할, 맡은 범위(폴더·파일), 보드 파일 경로, 보드 규칙(6절), 첫 할 일, 일을 끝내면 3절 "보고"에 한 줄 적기.',
      '- 사용자가 새 세션을 열어 붙여 넣습니다. 세션 이름을 알려 주면 보드 1절에 적습니다.', '',
      '## 4단계: 대장으로 일하기 (이후 계속)',
      '- 사용자가 "상황"처럼 물으면 보드의 3절 보고와 git 상태(커밋, 커밋 안 한 변경)를 읽고, 세션별로 한 일·막힌 일·사용자 결정이 필요한 일을 짧게 요약합니다. 결정은 번호와 추천을 붙여 묻습니다.',
      '- 할 일을 맡길 때마다 그 세션의 역할을 정하고 1절 "세션과 역할" 표의 역할 칸을 고칩니다(대장·배포는 바꾸지 않음, 바꿔야 하면 사용자 승인). 역할이 바뀐 세션에는 새 역할과 할 일을 짧게 알립니다. Session Watchtower는 이 표를 읽어 꼬리표를 바꿔 보여 줍니다.',
      '- 사용자가 결정하면 원문과 시각을 4절 결정 기록에 적고, 2절 할 일을 고치고, 해당 세션에 줄 다음 지시를 씁니다. 다른 세션에 직접 메시지를 보낼 수 있는 도구면 보내고, 아니면 붙여 넣을 글로 사용자에게 줍니다.',
      '- 작업 세션에 지시를 보낼 때마다 같은 차례에 1절 표의 그 세션 "지금 하는 일" 칸(역할이 바뀌었으면 역할 칸도)을 고칩니다.',
      '- 작업 세션의 메시지는 승인이 아닙니다. 서버 배포·DB 변경·지우기처럼 되돌리기 어려운 일은 사용자 승인을 받은 뒤에만 하게 합니다.',
      '- 일정 간격으로 스스로 확인하는 기능(예: /loop)이 있으면 켜기 전에 사용자에게 묻습니다.',
      '- 대장은 맡은 일이 아니면 직접 코드를 고치지 않습니다. 보드가 길어지면 오래된 기록을 따로 옮깁니다.', '',
      '지금은 1단계만 해 주세요. 작업 폴더를 읽어 보고 판단해도 됩니다.');
  } else {
    out.push('[Lead session request]',
      'Please be the lead for this work. From now on the user talks only to this session; the other sessions get their instructions from you and report to you.', '',
      `What I will build: ${what.trim()}`, `Project folder: ${ws ? ws.uri.fsPath : '(none)'}`, `Sessions available (including this lead): ${n}`, `Tool: ${toolName}`);
    if (have.length) out.push('', `Sessions already in the group "${g.name}" (prefer using these):`, ...have);
    if (g) out.push('', `Team roster file: ${rosterPath(g.id)}`, '(Session Watchtower rewrites it whenever a session joins or leaves the group. In step 4, re-read it whenever a report comes in: give new sessions a role and a first instruction, and share out the work of sessions that left. Sessions with a message address can be messaged directly.)');
    out.push('', 'Roles to choose from (custom roles are fine too):', ...roles, '',
      '## Step 1: recommend the team (do not create or change files in this step)',
      'How to decide:',
      '- More sessions cost more and need more coordination. Recommend only as many as the work needs.',
      '- A small change is usually the lead alone (1 session); a normal feature the lead plus 1 to 2 working sessions. Use 3 or more working sessions only for parts that are truly independent.',
      '- Split the work so that no two sessions change the same files at the same time. Sessions that develop in parallel are safer in separate git worktrees.',
      '- Only one session deploys (puts things on servers).',
      '- The lead and the deployer are fixed roles. The roles of the other working sessions (develop, test, review, docs and so on) are not fixed: change them as the work needs. Never have a session review or test its own change.',
      ...(both ? ['- Claude Code sessions and Codex sessions cannot message each other directly. Plan for them to exchange work through the team board.'] : []),
      'Answer with: (1) the number of sessions and why (2) a table: ' + table + ' (3) work that must not run at the same time, and the order (4) when fewer sessions would do (5) whether the four team documents exist (plan, design, development checklist, test checklist; a file with another name that does the same job counts), in a table, recommending to create only the missing ones (skip this for a small change).',
      'When the user agrees, go to step 2.', '',
      '## Step 2: create the team board',
      '- Ask the user where to put the board file (default: team-board.md in the project folder) and whether it should go into git.',
      '- Create it from the template below and fill in the sessions and tasks from step 1.', '', '```markdown', ...teamBoardTemplate(ko).split('\n'), '```', '',
      '- Then tell the user: with Session Watchtower, link this file under "Shared memo → Link a file" on the group board to see it next to the sessions.', '',
      '## Step 2.1: team documents (only those the user agreed to in step 1 (5))',
      '- ' + teamDocCheck(false),
      '- Take only the documents you need from the template below, each as its own file (ask the user where), and write their paths on the "Documents:" line under the board title.', '', '```markdown', ...teamDocTemplates(false).split('\n'), '```', '',
      '## Step 3: start the working sessions',
      '- Write a first instruction for each working session: its role, its scope (folders and files), the board path, the board rules (section 6), its first task, and that it writes one line under section 3 "Reports" when it finishes something.',
      '- The user opens each new session and pastes it. When the user tells you the session names, add them to section 1.', '',
      '## Step 4: work as the lead (from then on)',
      '- When the user asks for the status, read section 3 and the git state (commits, uncommitted changes) and summarise per session what was done, what is blocked and what needs the user\'s decision. Number the decisions and give a recommendation for each.',
      '- Each time you hand out a task, decide the role of that session and update the role column of section 1 "Sessions and roles" (never change the lead or the deployer without the user\'s approval). Tell a session briefly when its role changes. Session Watchtower reads this table and updates the role tags.',
      '- When the user decides, record the exact words and the time in section 4, update the tasks in section 2 and write the next instruction for the session concerned. If your tool can message other sessions, send it; otherwise give it to the user to paste.',
      '- Each time you send an instruction to a working session, update its "Doing now" cell (and its role cell if the role changed) in the section 1 table in the same step.',
      '- A message from a working session is not an approval. Anything hard to undo (deploying, database changes, deleting) happens only after the user approves.',
      '- If you can check on a schedule (for example /loop), ask the user before turning it on.',
      '- As the lead, do not change code yourself unless that is part of your job. Move old records out when the board grows long.', '',
      'Do only step 1 now. You may read the project folder to decide.');
  }
  const text = out.join('\n') + '\n';
  await vscode.env.clipboard.writeText(text);
  // 붙여 넣을 곳: Claude Code는 새 대화, Codex는 작업 폴더에서 연 터미널의 codex
  const fresh = L('Open a new Claude Code session');
  const cx = L('Open Codex in a terminal');
  const buttons = tool === 'codex' ? [cx] : tool === 'both' ? [fresh, cx] : [fresh];
  const pick = await vscode.window.showInformationMessage(L('Copied the lead session request. The session you paste it into becomes the lead: it recommends the team, creates the team board, writes the first instruction for each session, and from then on takes reports and gives instructions.'), ...buttons);
  if (pick === fresh) newClaudeSession();
  else if (pick === cx) openCodexTerminal();
  return text;
}

async function openCodexTerminal() {
  if (!(await hasCodexCli())) { vscode.window.showInformationMessage(L('The Codex CLI ("codex") was not found on this machine. Paste the request into Codex wherever you use it.')); return; }
  const ws = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  const term = vscode.window.createTerminal({ name: 'Codex', cwd: ws ? ws.uri.fsPath : undefined });
  term.show();
  term.sendText('codex', true);
}

// 그룹에 세션 여러 개를 한꺼번에 넣기(보드의 "세션 넣기")
async function addSessionsToGroup(id) {
  const g = groupById(id);
  if (!g) return;
  const items = [...sessionsModel, ...archivedModel].filter((s) => !g.members[s.sid]).map((s) => {
    const other = groupOfSession(s.sid);
    return { label: s.title, description: [s.agent === 'codex' ? 'Codex' : '', inWorkspace(s) ? '' : s.project || '', other ? L('now in {0}', other.name) : '', stateOf(s).label].filter(Boolean).join(' · '), sid: s.sid };
  });
  if (!items.length) { vscode.window.showInformationMessage(L('No other sessions to add.')); return; }
  const picks = await vscode.window.showQuickPick(items, { canPickMany: true, placeHolder: L('Add sessions to {0}', g.name) });
  if (!picks || !picks.length) return;
  updateGroups((d) => {
    const t = d.groups.find((x) => x.id === g.id);
    if (!t) return false;
    for (const p of picks) {
      let role = '';
      for (const x of d.groups) if (x.members[p.sid]) { role = x.members[p.sid].role; delete x.members[p.sid]; }
      t.members[p.sid] = { role, at: Date.now() };
    }
  });
}

// ---------- 그룹 보드(관제 화면) ----------
// 그룹 하나를 한 화면에: 지금 사용자를 기다리는 세션, 세션별 현황(역할·상태·지금 하는 일·커밋 안 한 파일·커밋),
// 세션 기록으로 설명되지 않는 커밋 전 변경, 내가 그 세션들에 한 말(원문·시각), 공유 메모 파일.
// 세션을 대신 조작하지 않는다. 대화 열기·복사·메모 파일 열기만 한다.

const boards = new Map(); // 그룹 → { panel, said, saidAt, saidBusy, watched }
const SAID_MS = 15000;

function zoneLabel(d) {
  const off = -d.getTimezoneOffset();
  if (off === 540) return 'KST';
  const sign = off >= 0 ? '+' : '−';
  const h = Math.floor(Math.abs(off) / 60);
  const m = Math.abs(off) % 60;
  return 'UTC' + sign + h + (m ? ':' + String(m).padStart(2, '0') : '');
}

// 결정 기록에 쓰는 모양: 11-12 15:31:15 KST
function stampOf(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${zoneLabel(d)}`;
}

function recentPrompts(sids, max) {
  if (!sids.length) return Promise.resolve({ results: [], total: 0 });
  ensureSearchWorker();
  const id = ++searchSeq;
  return new Promise((resolve) => {
    searchWaiters.set(id, { resolve, onProgress: null });
    searchWorker.postMessage({ type: 'search', id, sids, opts: { indexFile: ctx ? path.join(ctx.globalStorageUri.fsPath, 'prompt-index-v1.json') : '', max } });
  });
}

function runGit(cwd, args) {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, '--no-optional-locks', ...args], { timeout: 8000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => resolve(err ? null : String(out)));
  });
}

// 저장소별 커밋 안 한 파일(절대 경로). 큰 저장소에서 git status를 너무 자주 돌리지 않게 10초 동안은 다시 묻지 않는다(새로 고침 단추는 바로)
const dirtyMemo = new Map(); // 폴더 → { at, top, files }
// 커밋 안 한 파일(git)을 세션 기록의 파일과 짝짓는다. Windows는 같은 파일을 세션 기록에는 c:\…, git에는 C:\…로 적어
// 글자 그대로 비교하면 Claude가 고친 파일도 "어느 세션도 안 고친 변경"으로 떴다(11-26 85번 semes_hmi) → pathKey로 비교
function matchDirty(dirtyFiles, memberPaths, knownPaths, platform = process.platform) {
  const key = (p) => pathKey(p, platform);
  const dirty = new Map();
  for (const f of dirtyFiles) if (!dirty.has(key(f))) dirty.set(key(f), f);
  const known = new Set(knownPaths.map(key));
  return {
    uncommitted: memberPaths.map((ps) => ps.filter((p) => dirty.has(key(p)))),
    unknown: [...dirty.values()].filter((p) => !known.has(key(p))),
  };
}

async function dirtyFilesOf(cwd) {
  const hit = dirtyMemo.get(cwd);
  if (hit && Date.now() - hit.at < 10000) return hit;
  const top = ((await runGit(cwd, ['rev-parse', '--show-toplevel'])) || '').trim();
  let files = [];
  if (top) {
    const out = await runGit(top, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
    if (out) files = out.split('\0').filter((x) => x.length > 3).map((x) => path.join(top, x.slice(3)));
  }
  const res = { at: Date.now(), top, files };
  dirtyMemo.set(cwd, res);
  return res;
}

// 그룹 보드에서 접어 둔 칸: { 그룹 ID: { 칸: true/false } }. 보드를 닫았다 열어도, 창을 다시 불러와도 유지
// (0.24.1은 "지시와 결과"만 { 그룹 ID: true }로 따로 기억했다 — 새 값이 없을 때만 그것을 읽는다)
const BOARD_FOLD_KEY = 'claudeSessionChanges.boardFolded';
const BOARD_FOLD_OLD_KEY = 'claudeSessionChanges.boardSaidFolded';
const BOARD_FOLDS = new Set(['waiting', 'sessions', 'tasks', 'orch', 'said', 'memo']);
function boardFolded(id) {
  if (!ctx) return {};
  const f = { ...((ctx.globalState.get(BOARD_FOLD_KEY, {}) || {})[id] || {}) };
  if (!('said' in f) && (ctx.globalState.get(BOARD_FOLD_OLD_KEY, {}) || {})[id]) f.said = true;
  return f;
}

async function boardPayload(id) {
  const g = groupById(id);
  if (!g) return { gone: true, strings: boardStrings() };
  const sids = Object.keys(g.members);
  const byId = new Map(raw.map((s) => [s.sid, s]));
  const modelOf = new Map(model.map((m) => [m.sid, m]));
  const members = [];
  const waiting = [];
  const tops = new Map();
  const eff = effectiveRoles(g);
  for (const sid of sids) {
    const s = byId.get(sid);
    const role = eff.get(sid).role;
    if (!s) { members.push({ sid, title: sid.slice(0, 8), role, state: 'gone', stateLabel: L('Not found in the logs'), now: '', missing: true }); continue; }
    const st = stateOf(s);
    const m = modelOf.get(sid);
    const files = m ? m.files : [];
    const shas = new Set();
    for (const f of files) for (const c of f.changes) if (c.kind === 'commit' && c.sha) shas.add(c.sha);
    const row = {
      sid, title: s.title, role, state: s.alive ? st.key : 'off', stateLabel: s.alive ? st.label : L('Off'), now: [subText(s, st), nowText(s, st)].filter(Boolean).join(' · '),
      last: s.lastActivity ? fmtAgo(s.lastActivity) : '', files: files.length, add: files.reduce((a, f) => a + (f.add || 0), 0), del: files.reduce((a, f) => a + (f.del || 0), 0),
      commits: shas.size, canOpen: canOpenSession(s), folder: inWorkspace(s) ? '' : s.project || '', paths: files.map((f) => f.path), uncommitted: [],
      model: modelShort(s.context && s.context.model), ctx: s.context && s.context.used > 0 ? Math.round(s.context.used / 1000) + 'k' : '',
    };
    members.push(row);
    if (s.alive && s.status === 'waiting') {
      const a = s.activity && !s.activity.done ? [s.activity.tool, s.activity.arg].filter(Boolean).join(': ') : '';
      waiting.push({ sid, title: s.title, role, what: st.short || st.label, detail: a, since: st.time || '' });
    }
    if (s.cwd) tops.set(s.cwd, true);
  }
  // 커밋 안 한 파일: 그룹 세션들의 저장소마다 git status를 보고, 그 파일을 바꾼 세션에 붙인다
  const dirtyFiles = [];
  for (const cwd of tops.keys()) {
    const d = await dirtyFilesOf(cwd);
    dirtyFiles.push(...d.files);
  }
  const known = [];
  for (const m of model) for (const f of m.files) known.push(f.path);
  const match = matchDirty(dirtyFiles, members.map((r) => r.paths || []), known);
  members.forEach((r, i) => {
    if (!r.paths) return;
    r.uncommitted = match.uncommitted[i];
    delete r.paths;
  });
  // 보는 기간 안에 바뀌었는데 어느 세션 기록으로도 설명되지 않는 커밋 전 변경: 사람이 직접 고쳤거나 다른 도구.
  // 바뀐 시각을 꼭 본다: 오래전부터 커밋 안 한 채 있는 파일(백업·git에 안 올린 파일)까지 넣으면 늘 같은 파일이 떠서 쓸모가 없다(11-12 사용자 화면)
  const since = Date.now() - cfg().lookbackHours * 3600000;
  const changedSince = (p) => { try { return fs.statSync(p).mtimeMs >= since; } catch { return false; } };
  const unknown = match.unknown.filter(changedSince).sort();
  const b = boards.get(id);
  const memo = await memoView(g.memo);
  const tasks = tasksView(g.tasks || '', sids.map((sid) => byId.get(sid)).filter(Boolean));
  const setup = { members: members.length, roles: members.filter((r) => r.role || eff.get(r.sid).lead).length, memo: !!g.memo };
  // 세션마다 고유 색(그룹에 넣은 순서대로 8색을 돌려 쓴다): 세션 표와 지시와 결과에서 같은 세션을 한눈에 찾게
  const colorOf = new Map(sids.map((sid, i) => [sid, i % 8]));
  // 대장이 wt-orch로 연 일꾼(아직 닫지 않은 것): 대장이 첫 지시로 역할을 알려 주므로 카드에 "역할 안내" 단추를 두지 않는다
  const workerSids = openWorkerSids();
  for (const r of members) { const e = eff.get(r.sid); r.color = colorOf.get(r.sid); r.lead = !!e.lead; r.role = e.extra; r.roleFromBoard = e.extraSource === 'board'; r.worker = workerSids.has(r.sid); }
  members.sort((a, b) => Number(b.lead) - Number(a.lead)); // 대장을 맨 위에
  const leadRow = members.find((r) => r.lead) || null;
  const warnings = roleWarnings(g, eff);
  const tableMissing = boardTableMissing(g);
  const deployMoved = deployMove(g, eff);
  // 보드와 그룹 맞추기: 보드 "세션과 역할" 표에만 있는 세션, 그룹에만 있는 세션
  const sync = boardGroupSync(g);
  // 오케스트레이션이 켜진 그룹: 대장 장부(일꾼·역할·모델·상태·인계 파일, 할 일과 결과).
  // 대장이 일꾼에게 주는 지시는 SendMessage라 "지시와 결과"(사용자가 친 글)에 안 보인다
  const orchLead = g.orch ? leadOf(g) : '';
  let ledger = null;
  if (orchLead) {
    const d = orch.readLedger(orchLead, HOME);
    const live = orch.liveSessions(HOME);
    const short = (f) => (f ? shortPath(f) : '');
    // 사용자가 일꾼 세션 이름을 바꿔도 장부에는 연 때 이름이 남는다: 보드에는 지금 이름을 쓴다(구성원 카드·거르기 칩과 같게)
    const nameNow = (sid, fallback) => { const s = byId.get(sid); return (s && s.title) || fallback; };
    // 일꾼이 쓴 토큰(하위 에이전트 포함, 닫혀서 목록에 없는 일꾼도): 일 하나에 든 값을 보드에서 바로 보게
    const tokOf = (sid) => { const s = byId.get(sid); const t = (s && s.tokens) || extraTokens[sid]; return t && t.input + t.cacheWrite + t.cacheRead + t.output > 0 ? t : null; };
    const tokText = (t) => (t ? L('{0} tokens', tokNum(t.input + t.cacheWrite + t.cacheRead + t.output)) : '');
    ledger = {
      // 닫힌 일꾼은 칩에서 뺀다: 그 일꾼의 결과·인계 파일은 아래 할 일 카드에 남아 있다
      workers: d.workers.filter((w) => !w.pending && !w.closedAt).reverse().map((w) => {
        const s = byId.get(w.sid);
        const z = s && s.alive ? contextGauge(ctxOf(s)) : null; // 대화 크기(답마다 다시 읽는 양): 길어지면 닫을 때라는 신호
        const zz = z ? orch.convSize(w.sid, (live.get(w.sid) || {}).cwd, HOME) : null; // 첫 답보다 10만 넘게 커졌는지(대장의 Large 줄과 같은 기준)
        const t = tokOf(w.sid);
        return { sid: w.sid, name: nameNow(w.sid, w.name), role: w.role || '', model: modelShort((s && s.context && s.context.model) || w.model), state: orch.stateText(live, w), st: s ? stateOf(s).key : 'off', gauge: z && !z.compacted && !z.estimated ? gaugeBar(z) : null, size: z ? z.text : '', big: !!(zz && zz.large), sizeTip: z ? z.tip : '', tok: tokText(t), tokTip: t ? tokensTip(t) : '', closed: !!w.closedAt, handoff: w.handoff || '', handoffShown: short(w.handoff), canOpen: !!s && !w.closedAt && canOpenSession(s) };
      }),
    };
    // 할 일: 하는 중·막힘과 오늘 바뀐 일은 펼치고, 그 전에 끝난 일(끝·실패)은 "지난 일"로 접는다(최근 20건)
    const today0 = new Date(); today0.setHours(0, 0, 0, 0);
    // 보고 없이 멈춘 일(하는 중인데 일꾼이 10분 넘게 쉬거나 세션이 안 돎)에는 경고를 붙인다
    const stalls = new Map(orch.stalledTasks(d, live).map((x) => [x.t.n, x.why === 'gone' ? L('Its session is not running and it has not reported.') : L('Idle for {0} min without a report.', x.min)]));
    // 할 일 카드에는 맡은 일꾼의 토큰을 붙인다(일꾼은 보통 일 하나만 한다. 여러 개면 합계라고 알린다)
    const cardTok = (sid) => {
      const t = sid ? tokOf(sid) : null;
      if (!t) return { tok: '', tokTip: '' };
      const n = d.tasks.filter((x) => x.worker === sid).length;
      return { tok: tokText(t), tokTip: tokensTip(t) + (n > 1 ? '\n' + L('This worker did {0} tasks; the tokens are for all of them.', n) : '') };
    };
    const card = (t) => ({ ...cardTok(t.worker), wsid: t.worker || '', n: t.n, status: orch.taskStatus(t), title: t.title, who: t.worker ? nameNow(t.worker, t.who) : t.who, result: t.result || (orch.taskStatus(t) === 'unreported' ? L('Closed without a report.') : ''), stall: stalls.get(t.n) || '', handoff: t.handoff || '', handoffShown: short(t.handoff), at: t.checked ? shortWhen(t.checked) : '' });
    const past = (t) => (t.status === 'done' || t.status === 'failed') && !((t.checked || 0) >= today0.getTime());
    ledger.tasks = d.tasks.filter((t) => !past(t)).reverse().map(card);
    ledger.old = d.tasks.filter(past).slice(-20).reverse().map(card);
    ledger.oldTotal = d.tasks.filter(past).length;
    // 맡긴 일 숫자: 하는 중·막힘(실패 포함)·오늘 끝. 진행 막대는 두지 않는다(장부에는 맡긴 일만 있어 하루 진척이 아니다)
    const day0 = new Date(); day0.setHours(0, 0, 0, 0);
    ledger.counts = {
      doing: d.tasks.filter((t) => t.status === 'doing').length,
      blocked: d.tasks.filter((t) => t.status === 'blocked' || (t.status === 'failed' && !t.noReport)).length,
      unreported: d.tasks.filter((t) => t.status === 'unreported').length,
      doneToday: d.tasks.filter((t) => t.status === 'done' && t.checked >= day0.getTime()).length,
    };
    ledger.open = orch.openWorkers(d).length;
    ledger.max = orchCfg().maxWorkers;
  }
  // 지시와 결과는 쪽으로 나눠 보낸다(한 쪽에 몇 개는 설정)
  const all = b ? b.said : [];
  const size = cfg().boardPageSize;
  const pages = Math.max(1, Math.ceil(all.length / size));
  if (b) b.saidPage = Math.min(Math.max(0, b.saidPage || 0), pages - 1);
  const page = b ? b.saidPage : 0;
  const said = all.slice(page * size, page * size + size).map((x) => ({ ...x, colors: x.sids.map((sid) => (colorOf.has(sid) ? colorOf.get(sid) : -1)) }));
  return {
    setup, warnings, sync, tableMissing, hooksMissing: leadHooksMissing(g), deployMoved, ledger, tasks, orch: !!g.orch,
    totals: { uncommitted: members.reduce((a, r) => a + (r.uncommitted ? r.uncommitted.length : 0), 0), commits: members.reduce((a, r) => a + (r.commits || 0), 0) },
    lead: leadRow ? { sid: leadRow.sid, title: leadRow.title, state: leadRow.state, stateLabel: leadRow.stateLabel, canOpen: leadRow.canOpen, color: leadRow.color } : null,
    strings: boardStrings(), id, name: g.name, waiting, members, unknown: unknown.slice(0, 200), unknownMore: Math.max(0, unknown.length - 200),
    said, saidAll: all, saidTotal: all.length, saidPage: page, saidPages: pages, saidSize: size, saidBusy: !!(b && b.saidBusy), folded: boardFolded(id), memo, span: spanShort(cfg().lookbackHours),
    roots: (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath),
  };
}

// 모델 ID를 카드에 보일 짧은 이름으로: claude-opus-5-6 → opus 5.6. 판 번호가 없는 별명(opus)은 그대로, 뒤의 날짜는 뺀다
function modelShort(id) {
  const v = /^claude-(opus|sonnet|haiku|fable)-(\d{1,2})(?:-(\d{1,2}))?(?!\d)/i.exec(String(id || ''));
  if (v) return `${v[1].toLowerCase()} ${v[2]}${v[3] ? '.' + v[3] : ''}`;
  const m = /(opus|sonnet|haiku|fable|gpt-[\w.]+|o\d[\w-]*)/i.exec(String(id || ''));
  return m ? m[1].toLowerCase() : String(id || '').slice(0, 16);
}

// 메모 파일 경로를 짧게: 작업 폴더 안이면 그 기준, 홈 폴더 안이면 ~/…
function shortPath(file) {
  for (const f of vscode.workspace.workspaceFolders || []) {
    const r = f.uri.fsPath;
    if (file.startsWith(r + path.sep)) return path.relative(r, file);
  }
  const home = os.homedir();
  return home && file.startsWith(home + path.sep) ? '~' + file.slice(home.length) : file;
}

async function memoView(file) {
  if (!file) return { file: '', name: '', html: '' };
  let text = '';
  try {
    const st = fs.statSync(file);
    if (st.size > 600 * 1024) return { file, name: path.basename(file), html: '', error: L('The memo file is too large to show here ({0} KB). Open it in the editor.', Math.round(st.size / 1024)) };
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { file, name: path.basename(file), html: '', error: L('The memo file cannot be read: {0}', file) };
  }
  let html = '';
  try { html = await vscode.commands.executeCommand('markdown.api.render', text); } catch { html = ''; }
  if (typeof html !== 'string' || !html) html = '<pre>' + text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])) + '</pre>';
  // "결정 대기" 절은 보드 위쪽 칸에 따로 보인다(사용자가 답해야 할 것). 절이 없거나 비었으면 메모 전체만
  let waitingHtml = '';
  const sec = memoWaitingSection(text);
  if (sec) {
    try { waitingHtml = await vscode.commands.executeCommand('markdown.api.render', sec); } catch { waitingHtml = ''; }
    if (typeof waitingHtml !== 'string') waitingHtml = '';
  }
  return { file, shown: shortPath(file), name: path.basename(file), html, waitingHtml };
}

// 메모의 "결정 대기" 절(제목 줄 아래부터 같은 깊이 이상의 다음 제목 전까지). 대장 보드 틀(teamBoardTemplate)과 협업보드의 "0. 사용자 결정 대기"
const MEMO_WAITING_RE = /^(#{1,6})\s+(?:\d+(?:\.\d+)*\.?\s+)?(?:.*결정\s*대기|decisions? waiting)/i;
function memoWaitingSection(text) {
  const lines = String(text || '').split(/\r?\n/);
  let i = lines.findIndex((l) => MEMO_WAITING_RE.test(l));
  if (i < 0) return '';
  const depth = MEMO_WAITING_RE.exec(lines[i])[1].length;
  const out = [];
  for (let j = i + 1; j < lines.length; j++) {
    const h = /^(#{1,6})\s/.exec(lines[j]);
    if (h && h[1].length <= depth) break;
    out.push(lines[j]);
  }
  const body = out.join('\n').trim();
  return body.length > 60000 ? body.slice(0, 60000) : body;
}

// 작업 목록 파일(읽기만): 세션들이 고치는 JSON 할 일 목록. 보드는 첫 묶음(지금 묶음)을 보여 주고,
// 마지막 갱신 뒤에도 세션이 일했는데 STALE_MS 넘게 그대로면 경고한다(12-09 대장이 이틀 동안 안 고친 일)
const TASKS_STALE_MS = 2 * 3600000;
const TASK_STATUS = Object.assign(Object.create(null), { doing: 'doing', 'in-progress': 'doing', in_progress: 'doing', active: 'doing', wait: 'wait', waiting: 'wait', blocked: 'wait', done: 'done', completed: 'done', todo: 'todo', pending: 'todo' }); // 원형 없는 객체: "constructor" 같은 값이 상태로 읽히지 않게
// "2026-12-14 13:58"(그 컴퓨터 시각), ISO, 밀리초 숫자를 읽는다. 못 읽으면 NaN
function parseWhen(v) {
  if (typeof v === 'number') return v > 0 ? v : NaN;
  if (typeof v !== 'string' || !v.trim()) return NaN;
  // 시는 한 자리("9:58")도, 시각 없는 날짜("2026-12-14", 그날 0시)도 읽는다
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d{1,2}):(\d\d)(?::(\d\d))?)?$/.exec(v.trim());
  if (m) {
    // 없는 날짜·시각("2026-13-45 99:99")은 넘겨 계산하지 않고 버린다
    const h = +(m[4] || 0), mi = +(m[5] || 0);
    const d = new Date(+m[1], +m[2] - 1, +m[3], h, mi, +(m[6] || 0));
    return d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3] && d.getHours() === h && d.getMinutes() === mi ? d.getTime() : NaN;
  }
  // 그 밖에는 연도부터 쓴 ISO(시간대 포함)만: "12-14 13:58"·"12/10"을 Date.parse가 2001년으로 읽는다
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(v.trim())) return NaN;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : NaN;
}
function shortWhen(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  const today = new Date();
  const same = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  return (same ? '' : `${d.getMonth() + 1}/${d.getDate()} `) + `${p(d.getHours())}:${p(d.getMinutes())}`;
}
function tasksView(file, sessions, now = Date.now()) {
  if (!file) return { file: '' };
  const base = { file, shown: shortPath(file), name: path.basename(file) };
  let data;
  let mtime = 0;
  try {
    const st = fs.statSync(file);
    mtime = st.mtimeMs;
    if (st.size > 2 * 1024 * 1024) return { ...base, error: L('The task list file is too large to show here ({0} KB).', Math.round(st.size / 1024)) };
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return { ...base, error: e instanceof SyntaxError ? L('The task list file is not valid JSON: {0}', file) : L('The task list file cannot be read: {0}', file) };
  }
  const groups = data && Array.isArray(data.groups) ? data.groups : data && Array.isArray(data.items) ? [{ title: '', note: '', items: data.items }] : null;
  if (!groups) return { ...base, error: L('The task list file has no "groups" or "items" list: {0}', file) };
  const str = (v, n) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '');
  // 미래 시각(연도를 잘못 적음)은 버린다: 그 값이 가장 늦은 갱신으로 잡히면 멈춤 경고가 영영 꺼진다
  const ok = (t) => Number.isFinite(t) && t <= now + 60000;
  let last = ok(parseWhen(data.updated)) ? parseWhen(data.updated) : NaN;
  for (const g of groups) for (const it of (g && Array.isArray(g.items) ? g.items : [])) {
    for (const t of [parseWhen(it && it.checked), parseWhen(it && it.since)]) if (ok(t) && !(t <= last)) last = t;
  }
  if (!Number.isFinite(last)) last = mtime;
  const cur = groups.find((g) => g && Array.isArray(g.items)) || { items: [] };
  const counts = { doing: 0, wait: 0, todo: 0, done: 0 };
  const statusOf = (it) => TASK_STATUS[String(it.status || '').toLowerCase()] || 'todo';
  const all = cur.items.filter((it) => it && typeof it === 'object');
  for (const it of all) counts[statusOf(it)]++; // 숫자는 전부, 보여 주는 줄은 300개까지
  const items = all.slice(0, 300).map((it) => {
    const status = statusOf(it);
    const at = [parseWhen(it.checked), parseWhen(it.since)].find(Number.isFinite);
    return { title: str(it.title, 300), status, who: str(it.who, 60), note: str(it.note, 400), at: at ? shortWhen(at) : '' };
  });
  // 마지막 갱신 뒤에 일한 세션: 그 동안 목록을 안 고쳤다는 뜻(아무도 안 일했으면 주말·밤이라 경고하지 않는다)
  const workedSince = sessions.filter((x) => x.lastActivity > last + 60000).map((x) => x.title);
  return {
    ...base, title: str(cur.title, 200), note: str(cur.note, 400), counts, items, last: last ? shortWhen(last) : '', lastAgo: last ? fmtAgo(last) : '',
    stale: !!last && now - last > TASKS_STALE_MS && workedSince.length > 0, staleBy: workedSince.slice(0, 6), staleHours: last ? Math.floor((now - last) / 3600000) : 0,
  };
}

function boardStrings() {
  return {
    waiting: L('Waiting for you'), sessions: L('Sessions'), uncommitted: L('Not committed'), commits: L('Commits'),
    setRole: L('Set role'), remove: L('Remove from group'), open: L('Open conversation'), otherFolder: L('From another folder ({0}): click to open it in the VS Code window of that folder.', '{0}'),
    unknownTitle: L('Changes no session log explains (last {0})', '{0}'), unknownTip: L('Uncommitted files in these repositories that changed within the time range but are not in any session log: edited by hand or by another tool. Older uncommitted files (backups, files never added to git) are left out.'),
    said: L('Instructions and results'), foldTip: L('Click to fold or unfold.'), saidTip: L('What you typed to these sessions, newest first, with the first line of each session\'s last answer to it. Messages from other sessions and system notes are left out; the same message sent to several sessions is shown once.'),
    saidNone: L('Nothing yet.'), saidBusy: L('Reading your messages…'), moreTip: L('Click to see the whole text'), openTip: L('Open this session'), prev: L('Previous'), next: L('Next'), first: L('Newest'),
    range: L('{0}–{1} of {2}', '{0}', '{1}', '{2}'), perPage: L('{0} per page · change', '{0}'), noReply: L('(no written answer)'),
    orchTitle: L('Workers and tasks'), orchTip: L('The lead\'s task list (wt-orch): the workers it opened, their roles and models, the tasks it gave and the results they reported. The lead talks to workers with SendMessage, so this work is not in "Instructions and results".'),
    orchNone: L('The lead has not opened a worker yet.'), handoff: L('Handoff'), oldTasks: L('Earlier tasks ({0})', '{0}'), noOpenWorkers: L('No worker is open now.'),
    tdoing: L('doing'), tdone: L('done'), tfailed: L('failed'), tblocked: L('blocked'), tunreported: L('check the report'), twait: L('waiting'), ttodo: L('to do'), openFileTip: L('Open this file'),
    orchOn: L('Orchestration on'), orchOff: L('Orchestration off'), orchPillTip: L('Whether the lead of this group may open worker sessions by itself (wt-orch). Change it with the switch on the group row.'),
    openWorkers: L('Open workers'), uncommittedTip: L('Files changed by the sessions of this group and not committed yet'),
    commitsTip: L('Commits by the sessions of this group within the time range chosen for the board ({0})', '{0}'), recentCommits: L('Recent commits'),
    givenTasks: L('Tasks given to workers:'), doneToday: L('done today'), all: L('All'), findPh: L('Find a session, task or message'),
    busyN: L('{0} working', '{0}'), noMatch: L('Nothing matches.'), uncommittedShort: L('not committed'), filesShort: L('files'), noFiles: L('no changed files'),
    tasksTitle: L('Task list'), tasksTip: L('The task list file of this group (JSON, the same file a task page may show). The board only reads it; the lead updates the file.'),
    tasksNone: L('No task list file linked. Link the JSON file the lead keeps the tasks in.'), linkTasks: L('Link a task list file…'),
    tasksLast: L('last updated {0} ({1})', '{0}', '{1}'),
    tasksStale: L('The task list has not changed for {0} hours (last {1}), but these sessions worked since: {2}. Ask the lead to update it.', '{0}', '{1}', '{2}'),
    openLead: L('Open the lead'), tasksEmpty: L('The current group of the task list has no items.'), tasksLater: L('To do later'), tasksDone: L('Done'),
    decideTitle: L('Decisions waiting for you'),
    memo: L('Shared memo'), memoNone: L('No memo file linked. Link a Markdown file the sessions also read and write (like a coordination board), or create a new one.'),
    linkMemo: L('Link a file…'), newMemo: L('Create a memo file'), openMemo: L('Open in editor'), unlinkMemo: L('Unlink'),
    addSessions: L('Add sessions…'), copyBoard: L('Copy board as Markdown'), refresh: L('Refresh'), empty: L('No sessions in this group yet. Use "Add sessions…" or the group button on a session row.'),
    gone: L('This group was deleted.'),
    plan: L('Start a team with a lead…'), planTip: L('Copy a request that makes a session the lead: it recommends how many sessions and which roles, creates the team board, writes the first instruction for each session, and then takes reports and gives instructions.'),
    setupPlan: L('Starting from scratch? Press "Start a team with a lead…" and paste the request into a new session; that session becomes the lead and sets up the rest.'),
    roleFromBoard: L('Role from the team board (the lead changes it there)'),
    leadName: isKo() ? '대장' : 'Lead', leadTip: L('Lead of this group: takes the reports and gives the instructions'),
    leadCard: L('The lead takes the reports of the other sessions and gives the instructions. Talk to the lead; the other sessions do not need you to watch them.'),
    noLead: L('No lead yet. Pick "Lead" as the role of the session that should coordinate the group.'),
    syncTitle: L('Team board and group differ'), syncTip: L('The group is the list of the team. The extension never edits the board file: add the sessions listed only on the board to the group, or ask the lead to update the board.'),
    boardOnly: L('Only in the board table'), groupOnly: L('Only in the group (not in the board table)'), addToThis: L('Add to group'), addAll: L('Add all to group'),
    notFound: L('session not found on this computer'), inOther: L('in group "{0}"', '{0}'), copySync: L('Copy a note for the lead'),
    deployMoved: L('The deploy role moved: {0} → {1}. Check that the user approved this change; only one session should deploy.', '{0}', '{1}'), deployAck: L('The user approved it'),
    tableMissing: L('The "Sessions and roles" table of the shared memo cannot be read, so the role tags show the roles set by hand.'), copyTableFix: L('Copy a note for the lead to fix the table'),
    hooksMissing: L('The lead hooks are missing in {0}. Without them the lead may forget its workers after its conversation is compacted, use subagents instead, and not wake up when a worker waits for you.', '{0}'), addHooks: L('Add the hooks'),
    roleNote: L('Role note'), roleNoteTip: L('Copy a note for this session: its group, role and job, the other sessions, the shared memo and how the group works together. Paste it into the session so it knows its role.'),
    setupTitle: L('Getting started'), setup1: L('Put the sessions that work together in this group ({0} so far).', '{0}'), setup2: L('Give each session a role: click the role cell ({0} of {1} set).', '{0}', '{1}'),
    setup3: L('Link or create a shared memo file the sessions read and write.'), setup4: L('Press "Role note" on each row and paste it into that session. The role tag alone is only a label; the session does not know it until you tell it.'),
  };
}

function boardMarkdown(p) {
  const lines = [`## ${p.name} · ${stampOf(Date.now())}`, ''];
  lines.push(`### ${L('Waiting for you')}`);
  if (!p.waiting.length) lines.push('- ' + L('None'));
  for (const w of p.waiting) lines.push(`- ${w.title}${w.role ? ` (${w.role})` : ''}: ${w.what}${w.detail ? ' — `' + w.detail.replace(/`/g, "'") + '`' : ''}${w.since ? ` · ${w.since}` : ''}`);
  lines.push('', `### ${L('Sessions')}`, '', `| ${L('Role')} | ${L('Session')} | ${L('State')} | ${L('Doing now')} | ${L('Not committed')} | ${L('Commits')} |`, '|---|---|---|---|---|---|');
  const cell = (t) => String(t == null ? '' : t).replace(/\|/g, '\\|').replace(/\s+/g, ' ');
  for (const r of p.members) lines.push(`| ${cell(r.role)} | ${cell(r.title)} | ${cell(r.stateLabel)} | ${cell(r.now || r.last)} | ${r.uncommitted ? r.uncommitted.length : 0} | ${r.commits || 0} |`);
  if (p.ledger && (p.ledger.workers.length || p.ledger.tasks.length || (p.ledger.old || []).length)) {
    lines.push('', `### ${L('Workers and tasks')}`);
    for (const w of p.ledger.workers) lines.push(`- ${w.name}${w.role ? ` (${w.role})` : ''} · ${w.model} · ${w.state}${w.size ? ' · ' + w.size : ''}${w.handoff ? ' · ' + L('Handoff') + ': `' + w.handoff + '`' : ''}`);
    for (const t of [...p.ledger.tasks, ...(p.ledger.old || [])]) lines.push(`- ${t.n}. [${t.status}] ${t.title} — ${t.who}${t.result ? ' — ' + t.result : ''}${t.handoff ? ' · `' + t.handoff + '`' : ''}`);
  }
  const T = p.tasks;
  if (T && T.file) {
    lines.push('', `### ${L('Task list')}${T.title ? ` · ${T.title}` : ''}`);
    if (T.error) lines.push('- ' + T.error);
    else {
      if (T.stale) lines.push('- ⚠ ' + L('The task list has not changed for {0} hours (last {1}), but these sessions worked since: {2}. Ask the lead to update it.', T.staleHours, T.last, (T.staleBy || []).join(', ')));
      const mark = { doing: '[~]', wait: '[!]', todo: '[ ]', done: '[x]' };
      for (const it of (T.items || []).filter((x) => x.status !== 'done').slice(0, 50)) lines.push(`- ${mark[it.status] || '[ ]'} ${it.title}${it.who ? ` — ${it.who}` : ''}${it.note ? ` · ${it.note.replace(/\s+/g, ' ')}` : ''}`);
    }
  }
  const recentSaid = p.saidAll || p.said || [];
  if (recentSaid.length) {
    lines.push('', `### ${L('Instructions and results')}`);
    for (const x of recentSaid.slice(0, 10)) {
      const res = x.replies.filter((r) => r.reply).map((r) => (x.replies.length > 1 ? r.title + ': ' : '') + r.reply).join(' / ');
      lines.push(`- ${x.stamp} · ${x.titles.join(', ')}: "${x.text.replace(/\s+/g, ' ').trim().slice(0, 200)}"${res ? ' → ' + res : ''}`);
    }
  }
  if (p.unknown.length) {
    lines.push('', `### ${L('Changes no session log explains (last {0})', p.span)}`);
    for (const f of p.unknown.slice(0, 50)) lines.push('- `' + f + '`');
  }
  return lines.join('\n') + '\n';
}

// 보드의 "내가 한 말"은 15초에 한 번만 새로 읽는다(처음에는 기록 전체를 한 번 읽어 몇 초 걸릴 수 있다)
function refreshSaid(id, force) {
  const b = boards.get(id);
  const g = groupById(id);
  if (!b || !g || b.saidBusy) return;
  const key = Object.keys(g.members).sort().join(',');
  if (!force && key === b.saidKey && Date.now() - b.saidAt < SAID_MS) return; // 세션을 넣고 빼면 바로 다시 읽는다
  b.saidKey = key;
  b.saidBusy = true;
  recentPrompts(Object.keys(g.members), 500).then((res) => {
    const names = new Map(raw.map((s) => [s.sid, s.title]));
    b.said = mergeSaid((res.results || []).map((x) => ({ sid: x.sid, title: names.get(x.sid) || x.title || x.sid.slice(0, 8), ts: x.ts, text: x.text, reply: x.reply || '' })));
    b.saidAt = Date.now();
    b.saidBusy = false;
    postBoard(id);
  });
}

// 같은 말을 3분 안에 여러 세션에 보냈으면(예: "다시 시작하자"를 세 창에) 한 줄로 합친다. 답은 세션마다 남긴다
const MERGE_MS = 3 * 60 * 1000;
function mergeSaid(list) {
  const out = [];
  for (const x of list) {
    const key = x.text.replace(/\s+/g, ' ').trim();
    const hit = out.find((y) => y.key === key && Math.abs(y.ts - x.ts) <= MERGE_MS && !y.sids.includes(x.sid));
    if (hit) { hit.sids.push(x.sid); hit.titles.push(x.title); hit.replies.push({ title: x.title, reply: x.reply }); continue; }
    out.push({ key, ts: x.ts, stamp: stampOf(x.ts), text: x.text, sids: [x.sid], titles: [x.title], replies: [{ title: x.title, reply: x.reply }] });
  }
  return out.map(({ key, ...rest }) => rest);
}

function watchMemo(id, file) {
  const b = boards.get(id);
  if (!b || b.watched === file) return;
  if (b.watched) fs.unwatchFile(b.watched, b.onMemo);
  b.watched = file || '';
  if (file) fs.watchFile(file, { interval: 2000 }, b.onMemo);
}

function watchTasks(id, file) {
  const b = boards.get(id);
  if (!b || b.watchedTasks === file) return;
  if (b.watchedTasks) fs.unwatchFile(b.watchedTasks, b.onMemo);
  b.watchedTasks = file || '';
  if (file) fs.watchFile(file, { interval: 2000 }, b.onMemo);
}

async function postBoard(id) {
  const b = boards.get(id);
  if (!b) return;
  const p = await boardPayload(id);
  b.lastPayload = p;
  if (!p.gone) {
    b.panel.title = L('Board · {0}', p.name);
    watchMemo(id, p.memo.file);
    watchTasks(id, p.tasks.file);
  }
  b.panel.webview.postMessage({ type: 'render', payload: p });
}

let boardTimer = null;
function refreshBoards() {
  if (!boards.size || boardTimer) return;
  boardTimer = setTimeout(() => {
    boardTimer = null;
    for (const id of boards.keys()) { refreshSaid(id, false); postBoard(id); }
  }, 300);
  if (boardTimer.unref) boardTimer.unref();
}

function refreshBoard(id) {
  if (boards.has(id)) postBoard(id);
}

async function linkMemo(id) {
  const g = groupById(id);
  if (!g) return;
  const ws = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  const pick = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: L('Link'), filters: { Markdown: ['md', 'markdown', 'txt'] }, defaultUri: ws ? ws.uri : undefined });
  if (!pick || !pick[0]) return;
  const file = pick[0].fsPath;
  updateGroups((d) => { const t = d.groups.find((x) => x.id === id); if (!t) return false; t.memo = file; });
  refreshBoard(id);
}

// 새 메모 파일: 사용자가 고른 곳에 만든다.
// - 프로젝트 폴더 안: 세션들이 허락을 묻지 않고 바로 읽고 쓴다(사용자가 저장 위치를 직접 고른 경우에만 프로젝트에 파일이 생긴다)
// - 확장 저장소: 프로젝트를 건드리지 않지만, 세션이 읽을 때 프로젝트 밖 파일이라 허락을 물을 수 있다
// 이미 있는 파일을 고르면 덮어쓰지 않고 연결만 한다.
function memoTemplate(g) {
  return teamBoardTemplate(isKo(), g.name);
}

async function newMemo(id) {
  const g = groupById(id);
  if (!g || !ctx) return;
  const ws = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  const choices = [];
  if (ws) choices.push({ label: L('In this project folder'), detail: L('Sessions can read and write it without asking. You choose the file name and place.'), id: 'project' });
  choices.push({ label: L('In the extension\'s own storage'), detail: L('Leaves the project untouched, but a session may ask for permission to read a file outside the project.'), id: 'storage' });
  const where = choices.length === 1 ? choices[0] : await vscode.window.showQuickPick(choices, { placeHolder: L('Where should the memo file go?') });
  if (!where) return;
  let file;
  if (where.id === 'project') {
    const pick = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(ws.uri.fsPath, 'team-board.md')), filters: { Markdown: ['md'] }, saveLabel: L('Create') });
    if (!pick) return;
    file = pick.fsPath;
  } else {
    file = path.join(ctx.globalStorageUri.fsPath, 'group-memos', g.id + '.md');
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, memoTemplate(g));
  } catch (e) {
    vscode.window.showWarningMessage(L('Could not create the memo file: {0}', String((e && e.message) || e)), { modal: true });
    return;
  }
  updateGroups((d) => { const t = d.groups.find((x) => x.id === id); if (!t) return false; t.memo = file; });
  refreshBoard(id);
  vscode.window.showInformationMessage(L('Memo file linked: {0}. The role notes now point the sessions to it.', file));
}

// 작업 목록 파일 연결: 보드는 읽기만 한다(고치는 것은 세션들)
async function linkTasks(id) {
  const g = groupById(id);
  if (!g) return;
  const ws = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  const pick = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: L('Link'), filters: { JSON: ['json'] }, defaultUri: ws ? ws.uri : undefined });
  if (!pick || !pick[0]) return;
  const file = pick[0].fsPath;
  updateGroups((d) => { const t = d.groups.find((x) => x.id === id); if (!t) return false; t.tasks = file; });
  refreshBoard(id);
}

function unlinkTasks(id) {
  updateGroups((d) => { const t = d.groups.find((x) => x.id === id); if (!t) return false; delete t.tasks; });
  refreshBoard(id);
}

function unlinkMemo(id) {
  updateGroups((d) => { const t = d.groups.find((x) => x.id === id); if (!t) return false; t.memo = ''; });
  refreshBoard(id);
}

// 보드의 인계 파일 열기: 그 그룹 대장 장부에 적힌 파일만 연다(웹뷰가 보낸 아무 경로나 열지 않는다)
function openHandoffFile(id, file) {
  const g = groupById(id);
  const lead = g && g.orch ? leadOf(g) : '';
  if (!lead) return;
  const d = orch.readLedger(lead, HOME);
  const known = new Set([...d.workers.map((w) => w.handoff), ...d.tasks.map((t) => t.handoff)].filter(Boolean));
  if (!known.has(file)) return;
  Promise.resolve(vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file))).catch(() => vscode.window.showWarningMessage(L('The file cannot be opened: {0}', file), { modal: true }));
}

// 보드의 ✕: 잘못 눌러 대장·일꾼이 그룹에서 빠지지 않게 먼저 묻는다(세션은 닫지 않는다)
async function confirmRemoveFromBoard(gid, sid) {
  const g = groupById(gid);
  if (!g || !g.members[sid]) return;
  const s = raw.find((x) => x.sid === sid);
  const yes = L('Remove from group');
  const pick = await vscode.window.showWarningMessage(L('Remove "{0}" from the group "{1}"? The session is not closed; only its place, role and lead badge in this group are removed.', s ? s.title : sid.slice(0, 8), g.name), { modal: true }, yes);
  if (pick === yes) removeFromGroup(sid);
}

async function openGroupBoard(id) {
  const gid = id || (loadGroups().groups.length === 1 ? loadGroups().groups[0].id : await pickGroup(L('Open the board of which group?')));
  const g = gid && groupById(gid);
  if (!g) return undefined;
  const had = boards.get(g.id);
  if (had) { had.panel.reveal(); return had.panel; }
  const panel = vscode.window.createWebviewPanel('sessionWatchtower.board', L('Board · {0}', g.name), vscode.ViewColumn ? vscode.ViewColumn.Active : undefined, { enableScripts: true, retainContextWhenHidden: true });
  const b = { panel, said: [], saidAt: 0, saidBusy: false, watched: '', watchedTasks: '', lastPayload: null };
  b.onMemo = () => postBoard(g.id);
  boards.set(g.id, b);
  panel.webview.html = boardHtml(panel.webview);
  panel.webview.onDidReceiveMessage((m) => {
    if (!m || typeof m.type !== 'string') return;
    const sid = typeof m.sid === 'string' ? m.sid : '';
    if (m.type === 'ready') { refreshSaid(g.id, true); postBoard(g.id); }
    else if (m.type === 'open' && sid) openClaudeSession(sid);
    else if (m.type === 'role' && sid) setSessionRole(sid);
    else if (m.type === 'remove' && sid) confirmRemoveFromBoard(g.id, sid);
    else if (m.type === 'brief' && sid) copyRoleBrief(g.id, sid);
    else if (m.type === 'openHandoff' && typeof m.path === 'string') openHandoffFile(g.id, m.path);
    else if (m.type === 'addFromBoard') {
      // 보드 표에만 있는 세션을 그룹에 넣는다(sid가 없으면 찾은 세션 전부)
      const cur = groupById(g.id);
      const sync = cur && boardGroupSync(cur);
      const pick = sync ? sync.boardOnly.filter((x) => x.sid && (!sid || x.sid === sid)).map((x) => x.sid) : [];
      if (pick.length) updateGroups((d) => {
        const t = d.groups.find((x) => x.id === g.id);
        if (!t) return false;
        for (const p of pick) {
          let role = '';
          for (const x of d.groups) if (x.members[p]) { role = x.members[p].role; delete x.members[p]; }
          t.members[p] = { role, at: Date.now() };
        }
      });
    } else if (m.type === 'ackDeploy') {
      const cur = groupById(g.id);
      if (cur) { ackDeploy(cur); postBoard(g.id); }
    } else if (m.type === 'addLeadHooks') {
      addLeadHooks(g.id);
    } else if (m.type === 'copyTableFix') {
      const cur = groupById(g.id);
      if (cur) Promise.resolve(vscode.env.clipboard.writeText(boardTableFixText(cur, effectiveRoles(cur)))).then(() => vscode.window.showInformationMessage(L('Copied a note for the lead to fix the "Sessions and roles" table.')));
    } else if (m.type === 'copyBoardSync') {
      const cur = groupById(g.id);
      const sync = cur && boardGroupSync(cur);
      if (sync) Promise.resolve(vscode.env.clipboard.writeText(boardSyncText(cur, sync))).then(() => vscode.window.showInformationMessage(L('Copied a note for the lead to bring the team board in line with the group.')));
    }
    else if (m.type === 'planTeam') planTeam(g.id);
    else if (m.type === 'saidPage') {
      b.saidPage = m.dir === 'first' ? 0 : m.dir === 'prev' ? (b.saidPage || 0) - 1 : (b.saidPage || 0) + 1;
      postBoard(g.id);
    } else if (m.type === 'pageSetting') vscode.commands.executeCommand('workbench.action.openSettings', 'claudeSessionChanges.boardPageSize');
    else if (m.type === 'fold' && BOARD_FOLDS.has(m.key)) {
      const all = { ...(ctx.globalState.get(BOARD_FOLD_KEY, {}) || {}) };
      all[g.id] = { ...(all[g.id] || {}), [m.key]: !!m.on };
      ctx.globalState.update(BOARD_FOLD_KEY, all);
    }
    else if (m.type === 'add') addSessionsToGroup(g.id);
    else if (m.type === 'linkMemo') linkMemo(g.id);
    else if (m.type === 'newMemo') newMemo(g.id);
    else if (m.type === 'unlinkMemo') unlinkMemo(g.id);
    else if (m.type === 'linkTasks') linkTasks(g.id);
    else if (m.type === 'unlinkTasks') unlinkTasks(g.id);
    else if (m.type === 'openTasks') { const cur = groupById(g.id); if (cur && cur.tasks) Promise.resolve(vscode.commands.executeCommand('vscode.open', vscode.Uri.file(cur.tasks))).catch(() => vscode.window.showWarningMessage(L('The file cannot be opened: {0}', cur.tasks), { modal: true })); }
    else if (m.type === 'openMemo') { const cur = groupById(g.id); if (cur && cur.memo) vscode.window.showTextDocument(vscode.Uri.file(cur.memo)); }
    else if (m.type === 'refresh') { dirtyMemo.clear(); refreshSaid(g.id, true); postBoard(g.id); }
    else if (m.type === 'copyBoard' && b.lastPayload && !b.lastPayload.gone) {
      const md = boardMarkdown(b.lastPayload);
      Promise.resolve(vscode.env.clipboard.writeText(md)).then(() => vscode.window.showInformationMessage(L('Copied the board as Markdown.')));
    }
  });
  panel.onDidDispose(() => {
    if (b.watched) fs.unwatchFile(b.watched, b.onMemo);
    if (b.watchedTasks) fs.unwatchFile(b.watchedTasks, b.onMemo);
    boards.delete(g.id);
  });
  return panel;
}

function boardHtml(webview) {
  const n = nonce();
  return `<!DOCTYPE html>
<html lang="${isKo() ? 'ko' : 'en'}"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} data:; script-src 'nonce-${n}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body { --ok: var(--vscode-charts-green, #3fb27f); --run: var(--vscode-charts-orange, #d18616); --bad: var(--vscode-charts-red, #e0645a); --gold: var(--vscode-charts-yellow, #cca700); --info: var(--vscode-charts-blue, #3794ff);
    --line: var(--vscode-widget-border, rgba(128,128,128,.3)); --panel: color-mix(in srgb, var(--vscode-foreground) 4%, var(--vscode-editor-background));
    margin: 0; padding: 0 20px 40px; font-family: var(--vscode-font-family); font-size: 13px; color: var(--vscode-foreground); background: var(--vscode-editor-background); }
  header.top { position: sticky; top: 0; z-index: 5; background: var(--vscode-editor-background); padding: 12px 0 8px; border-bottom: 1px solid var(--line); margin-bottom: 4px; }
  .hrow { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
  h1 { margin: 0 6px 0 0; font-size: 18px; font-weight: 700; }
  .pill { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; padding: 2px 9px; border-radius: 999px; border: 1px solid var(--line); background: var(--panel); color: var(--vscode-descriptionForeground); white-space: nowrap; }
  .pill b { color: var(--vscode-foreground); font-weight: 600; }
  .pill.on { border-color: var(--ok); color: var(--ok); }
  .pill.on .sw2 { width: 8px; height: 8px; border-radius: 50%; background: var(--ok); }
  .pill.alert { border-color: var(--bad); color: var(--bad); }
  .pill.alert b { color: var(--bad); }
  .btns { margin-left: auto; display: flex; flex-wrap: wrap; gap: 6px; }
  .counts { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; margin-top: 7px; font-size: 12px; color: var(--vscode-descriptionForeground); }
  .counts .k { display: inline-flex; align-items: center; gap: 5px; }
  .filters { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 8px; }
  .chip { display: inline-flex; align-items: center; font-size: 12px; padding: 2px 10px; border-radius: 999px; border: 1px solid var(--line); cursor: pointer; white-space: nowrap; max-width: 220px; overflow: hidden; text-overflow: ellipsis; }
  .chip.sel { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border-color: transparent; }
  input.q { margin-left: auto; min-width: 140px; width: 230px; font: inherit; font-size: 12px; padding: 3px 9px; border-radius: 6px; border: 1px solid var(--vscode-input-border, var(--line)); background: var(--vscode-input-background); color: var(--vscode-input-foreground); }
  h2 { margin: 18px 0 6px; font-size: 14px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
  h2 .sub2 { font-size: 12px; font-weight: 400; color: var(--vscode-descriptionForeground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  h2.fold { cursor: pointer; user-select: none; }
  h2.fold:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
  h2.fold .chev { display: inline-block; width: 10px; font-size: 11px; color: var(--vscode-descriptionForeground); transform: rotate(90deg); transition: transform 0.1s; }
  h2.fold.closed .chev { transform: none; }
  @media (prefers-reduced-motion: reduce) { h2.fold .chev { transition: none; } }
  .count { min-width: 18px; padding: 0 6px; font-size: 11px; line-height: 17px; text-align: center; border-radius: 9px; color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); font-weight: 400; }
  .bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 6px 0 4px; }
  button { font: inherit; font-size: 12.5px; padding: 3px 10px; border-radius: 4px; border: 1px solid var(--vscode-button-border, transparent); color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); cursor: pointer; }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  button:disabled { opacity: 0.45; cursor: default; }
  button.link { border: 0; background: transparent; color: var(--vscode-textLink-foreground); padding: 0 4px; }
  button.link:hover { text-decoration: underline; background: transparent; }
  .muted { color: var(--vscode-descriptionForeground); }
  .one { display: block; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .waitbox { margin-top: 12px; padding: 6px 12px; border-radius: 8px; border: 1px solid var(--bad); background: color-mix(in srgb, var(--bad) 8%, transparent); }
  .waitbox .wh { color: var(--bad); font-weight: 700; margin-bottom: 2px; }
  .wait { display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; align-items: center; gap: 10px; padding: 4px 0; border-top: 1px solid color-mix(in srgb, var(--bad) 25%, transparent); }
  .wait:first-of-type { border-top: 0; }
  .wait code { font-family: var(--vscode-editor-font-family); font-size: 12px; }
  /* 세션 하나가 가로 한 줄: 카드 여러 개를 나란히 두면 "실행 중: …" 글이 잘려서, 이름·지금 하는 일·변경 세 칸을 한 줄에 두고 칸을 위아래로 맞춘다(좁으면 세 줄로) */
  .grid { display: grid; grid-template-columns: fit-content(34%) minmax(0, 1fr) fit-content(30%); gap: 4px 0; }
  .card { grid-column: 1 / -1; display: grid; grid-template-columns: subgrid; align-items: center; gap: 2px 14px; min-width: 0; background: var(--panel); border: 1px solid var(--line); border-left: 3px solid var(--sc, var(--line)); border-radius: 8px; padding: 6px 10px; }
  @media (max-width: 620px) { .grid { grid-template-columns: minmax(0, 1fr); } }
  .card.lead { border-color: color-mix(in srgb, var(--gold) 55%, transparent); border-left-color: var(--gold); background: color-mix(in srgb, var(--gold) 7%, var(--panel)); }
  .card.offw { opacity: .6; }
  .card .l { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .card .title { font-weight: 700; flex: 0 1 auto; min-width: 4em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .card .leadtag { flex: none; }
  .card .role { flex: 0 1000 auto; min-width: 3em; overflow: hidden; text-overflow: ellipsis; }
  .card .rt { flex: none; margin-left: auto; font-size: 11px; color: var(--vscode-descriptionForeground); white-space: nowrap; }
  .card .st { flex: none; font-size: 12px; white-space: nowrap; }
  .card .now { font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  .card .nums { font-size: 11.5px; color: var(--vscode-descriptionForeground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  .card .nums b { color: var(--vscode-foreground); font-weight: 600; }
  .card .acts { flex: none; margin-left: auto; display: flex; gap: 2px; white-space: nowrap; }
  .title { font-weight: 600; cursor: pointer; }
  .title:hover { text-decoration: underline; }
  .title.other { cursor: default; font-weight: 500; text-decoration: none; }
  .crown { color: var(--gold); flex: none; }
  .role { display: inline-block; font-size: 11px; line-height: 16px; padding: 0 7px; border-radius: 999px; border: 1px solid var(--line); cursor: pointer; white-space: nowrap; color: var(--vscode-descriptionForeground); }
  .role.none { border-style: dashed; }
  .role.board { border-style: dashed; border-color: var(--vscode-textLink-foreground); }
  .role.plain { cursor: default; }
  .leadtag { display: inline-flex; align-items: center; font-size: 11px; line-height: 16px; padding: 0 7px; border-radius: 999px; font-weight: 600; color: var(--vscode-editor-background); background: var(--gold); white-space: nowrap; }
  .dot { display: inline-block; box-sizing: border-box; width: 9px; height: 9px; border-radius: 50%; margin-right: 5px; vertical-align: 0; }
  /* 도는 고리: 테두리 한 변을 투명하게 하는 방식은 투명한 변과 색 있는 변이 만나는 모서리가 비스듬히 잘려 고리 끝이 깨져 보였다. 원뿔 그라데이션을 고리 모양으로 오려 끝을 곧게 한다 */
  /* 세션 상태 색은 옆 창과 같게(0.62.0): 작업 중 초록·기다림 파랑·방금 끝남 주황. 할 일의 "하는 중"도 초록 */
  .dot.busy, .mk.doing { background: conic-gradient(transparent 0 25%, var(--ok) 25%); -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - 2.5px), #000 calc(100% - 2px)); mask: radial-gradient(farthest-side, transparent calc(100% - 2.5px), #000 calc(100% - 2px)); animation: spin 0.9s linear infinite; }
  .dot.waiting { border: 2px dashed var(--info); }
  .dot.done { background: var(--run); }
  .dot.idle { border: 1.5px solid var(--vscode-descriptionForeground); }
  .dot.off, .dot.gone { border: 1.5px solid var(--vscode-descriptionForeground); opacity: .5; }
  .st.busy { color: var(--ok); } .st.waiting { color: var(--info); }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .dot.busy, .mk.doing { animation: none; } }
  .a { color: var(--vscode-gitDecoration-addedResourceForeground, var(--ok)); }
  .r { color: var(--vscode-gitDecoration-deletedResourceForeground, var(--bad)); }
  .unc { color: var(--vscode-gitDecoration-modifiedResourceForeground, var(--run)); cursor: help; }
  .item { display: grid; grid-template-columns: 18px minmax(0, 1fr) auto; gap: 8px; align-items: start; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 5px 10px; margin: 4px 0; }
  .item.doing { border-color: color-mix(in srgb, var(--ok) 55%, transparent); }
  .item.wait, .item.blocked, .item.unreported { border-color: color-mix(in srgb, var(--run) 75%, transparent); border-style: dashed; }
  .item.failed { border-color: color-mix(in srgb, var(--bad) 70%, transparent); }
  .item .ttl { font-weight: 600; overflow-wrap: anywhere; }
  .item .sub { font-size: 12px; color: var(--vscode-descriptionForeground); }
  .item .sub.stall { color: var(--vscode-editorWarning-foreground, #cca700); }
  .item .tn { font-size: 11.5px; color: var(--vscode-descriptionForeground); white-space: nowrap; }
  .mk { box-sizing: border-box; width: 16px; height: 16px; margin-top: 1px; border-radius: 50%; display: grid; place-items: center; font-size: 10px; font-weight: 700; }
  .mk.done { background: var(--ok); color: var(--vscode-editor-background); }
  .mk.done::after { content: "✓"; }
  /* "기다림" 표시는 위쪽 결정 대기 줄의 .wait(칸 나누기·위아래 여백)를 같이 받아 "!"가 고리 왼쪽 아래로 밀려 고리가 깨져 보였다. 그 값을 되돌린다 */
  .mk.wait, .mk.blocked, .mk.unreported { background: var(--run); padding: 0; grid-template-columns: none; gap: 0; }
  /* 작은 고리 안의 "!" 글자는 13px 표시에서 뭉개져 보여서, 끝 표시(✓)처럼 채운 원에 막대와 점을 그린다 */
  .mk.wait::after, .mk.blocked::after, .mk.unreported::after { content: ""; width: 2px; height: 62%; background: var(--vscode-editor-background); -webkit-mask: linear-gradient(#000 0 0) top / 100% 62% no-repeat, linear-gradient(#000 0 0) bottom / 100% 22% no-repeat; mask: linear-gradient(#000 0 0) top / 100% 62% no-repeat, linear-gradient(#000 0 0) bottom / 100% 22% no-repeat; }
  .mk.failed { border: 2px solid var(--bad); color: var(--bad); }
  .mk.failed::after { content: "×"; }
  .mk.todo { border: 1.5px solid var(--vscode-descriptionForeground); }
  .k .mk { width: 13px; height: 13px; margin: 0; font-size: 9px; }
  .who { display: inline-block; margin-left: 6px; font-size: 11px; font-weight: 600; padding: 0 8px; border-radius: 999px; color: var(--vscode-editor-background); background: var(--sc, var(--vscode-descriptionForeground)); white-space: nowrap; vertical-align: 1px; }
  .stale { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; margin: 6px 0; padding: 5px 12px; border-radius: 8px; border: 1px solid var(--bad); color: var(--bad); background: color-mix(in srgb, var(--bad) 7%, transparent); font-size: 12.5px; }
  .stale button { margin-left: auto; }
  details.more > summary { cursor: pointer; color: var(--vscode-descriptionForeground); font-size: 12.5px; padding: 4px 2px; }
  /* 일꾼 레인: 왼쪽 띠 색은 그 일꾼 세션의 상태(보드 점과 같은 색) */
  .lane { display: flex; flex-wrap: wrap; border: 1px solid var(--line); border-radius: 8px; margin: 6px 0; overflow: hidden; }
  .lane.st-busy { --band: var(--ok); } .lane.st-waiting { --band: var(--info); } .lane.st-done { --band: var(--run); }
  .lane.st-idle, .lane.st-alive { --band: color-mix(in srgb, var(--vscode-descriptionForeground) 45%, transparent); }
  .lw { flex: 0 0 230px; box-sizing: border-box; min-width: 0; padding: 7px 10px 7px 14px; background: var(--panel); border-right: 1px solid var(--line); font-size: 12px; box-shadow: inset 4px 0 0 var(--band, transparent); }
  .lwn { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 13px; }
  .lwn .title, .lwn b { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .lwm { margin-top: 2px; }
  .lwg { display: flex; flex-wrap: wrap; align-items: center; gap: 3px 6px; margin-top: 5px; font-size: 11.5px; }
  .lwg .gauge { flex: 1 1 40px; min-width: 30px; max-width: 70px; }
  .lt { flex: 1 1 260px; min-width: 0; padding: 2px 8px; }
  .lt:empty { display: none; }
  .lt .who { display: none; } /* 레인 왼쪽에 일꾼 이름이 있어 할 일마다 붙는 이름 칩은 뺀다 */
  .gauge { flex: 0 0 70px; position: relative; height: 5px; border-radius: 3px; overflow: hidden; background: linear-gradient(90deg, transparent calc(33.3% - 1px), var(--vscode-editor-background) calc(33.3% - 1px) 33.3%, transparent 33.3% calc(66.6% - 1px), var(--vscode-editor-background) calc(66.6% - 1px) 66.6%, transparent 66.6%), var(--line); }
  .gauge i { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 3px; background: var(--vscode-charts-green); }
  .gauge.mid i { background: var(--vscode-charts-yellow); } .gauge.hi i { background: var(--vscode-charts-red); }
  .gtext { font-variant-numeric: tabular-nums; color: var(--vscode-descriptionForeground); white-space: nowrap; }
  .gtext.mid { color: var(--vscode-charts-yellow); } .gtext.hi { color: var(--vscode-charts-red); }
  .oldtasks > summary { cursor: pointer; margin: 6px 0 2px; color: var(--vscode-descriptionForeground); font-size: 12px; }
  .hf { cursor: pointer; font-family: var(--vscode-editor-font-family); font-size: 12px; color: var(--vscode-textLink-foreground); white-space: nowrap; }
  .lw .hf { white-space: normal; overflow-wrap: anywhere; } /* 일꾼 칸은 230px라 긴 인계 파일 이름이 옆 일감 칸으로 넘친다 → 줄을 바꾼다 */
  .hf:hover { text-decoration: underline; }
  .warnbox { margin-top: 8px; padding: 8px 12px; border-radius: 8px; border-left: 3px solid var(--vscode-editorWarning-foreground, #cca700); background: color-mix(in srgb, var(--vscode-editorWarning-foreground, #cca700) 9%, transparent); }
  .warnbox code, .paths code { font-size: 12px; }
  .paths { margin: 6px 0 0; padding-left: 18px; max-height: 160px; overflow: auto; }
  .said { border-top: 1px solid var(--line); }
  .said .it { display: grid; grid-template-columns: 9em 11em minmax(0, 1fr); gap: 2px 12px; padding: 6px 4px; cursor: pointer; border-bottom: 1px solid var(--line); align-items: baseline; }
  .said .it:hover { background: var(--vscode-list-hoverBackground); }
  .said .ts { font-variant-numeric: tabular-nums; white-space: nowrap; color: var(--vscode-descriptionForeground); font-size: 12px; }
  .said .who2 { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--vscode-descriptionForeground); }
  .said .txt { word-break: break-word; white-space: pre-wrap; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  .said .rep { grid-column: 3; font-size: 12px; color: var(--vscode-descriptionForeground); word-break: break-word; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  .said .it.open .txt, .said .it.open .rep { display: block; -webkit-line-clamp: unset; }
  .said .rep b { font-weight: 600; }
  /* 세션마다 고유 색: 상태 색(초록·주황·빨강)과 겹치지 않게 터미널 색을 쓴다. 이웃한 번호끼리 비슷하지 않게 */
  .c0 { --sc: var(--vscode-terminal-ansiMagenta, #bc3fbc); } .c1 { --sc: var(--vscode-terminal-ansiYellow, #e5e510); } .c2 { --sc: var(--vscode-terminal-ansiCyan, #11a8cd); } .c3 { --sc: var(--vscode-terminal-ansiBrightBlack, #666666); }
  .c4 { --sc: var(--vscode-terminal-ansiBrightMagenta, #d670d6); } .c5 { --sc: var(--vscode-terminal-ansiBrightYellow, #f5f543); } .c6 { --sc: var(--vscode-terminal-ansiBrightCyan, #29b8db); } .c7 { --sc: var(--vscode-terminal-ansiBrightBlue, #3b8eea); }
  .sw { display: inline-block; flex: none; width: 9px; height: 9px; border-radius: 2px; margin-right: 6px; background: var(--sc, transparent); vertical-align: 0; }
  .said .it[class*=" c"] { border-left: 3px solid var(--sc); }
  .said .wl { cursor: pointer; }
  .said .wl:hover { text-decoration: underline; color: var(--vscode-textLink-foreground); }
  .pager { display: flex; align-items: center; gap: 6px; margin: 8px 0; }
  .pager .muted { margin: 0 6px; }
  .syncbox { margin: 10px 0 4px; padding: 8px 14px; border-radius: 8px; border: 1px dashed var(--vscode-textLink-foreground); }
  .syncbox ul { margin: 4px 0 8px; padding-left: 20px; }
  .syncbox .srow { display: flex; align-items: center; gap: 8px; margin-top: 6px; }
  .setup { margin: 10px 0 4px; padding: 8px 14px; border-radius: 8px; border: 1px dashed var(--line); }
  .setup ol { margin: 6px 0 2px; padding-left: 20px; }
  .setup li { margin: 2px 0; }
  .setup li.done { color: var(--vscode-descriptionForeground); }
  .decide { margin: 6px 0; padding: 4px 14px; border-radius: 8px; border: 1px solid var(--bad); max-height: 40vh; overflow: auto; }
  .decide .dh { color: var(--bad); font-weight: 700; margin-top: 4px; }
  .memo { margin-top: 6px; padding: 4px 16px; border: 1px solid var(--line); border-radius: 8px; max-height: 70vh; overflow: auto; }
  .memo table, .decide table { width: auto; border-collapse: collapse; }
  .memo td, .memo th, .decide td, .decide th { border: 1px solid var(--line); padding: 3px 7px; }
  .memo pre { white-space: pre-wrap; }
  .memo a, .decide a { color: var(--vscode-textLink-foreground); }
  .empty { color: var(--vscode-descriptionForeground); font-size: 12px; margin: 4px 0; }
</style></head><body>
<div id="root"></div>
<script nonce="${n}">
(function () {
  const vscode = acquireVsCodeApi();
  const root = document.getElementById('root');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let S = {};
  let roots = [];
  const crown = '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" style="vertical-align:-1px;margin-right:3px"><path d="M1.5 4.5 5 8l3-5 3 5 3.5-3.5L13 12.5H3z"/><rect x="3" y="13.2" width="10" height="1.6" rx=".5"/></svg>';
  // 작업 폴더 안 파일은 그 폴더 기준 경로로 짧게 보여 준다(전체 경로는 마우스 설명)
  const rel = (f) => { for (const r of roots) if (f.startsWith(r + '/') || f.startsWith(r + '\\\\')) return f.slice(r.length + 1); return f; };
  // 목차(h2)마다 누르면 접고 편다. 누른 값을 먼저 쓰고(보드가 다시 그려져도 유지), 확장에도 알려 다음에 열 때도 남긴다
  const foldLocal = {};
  let folded0 = {};
  const isFolded = (key) => (key in foldLocal ? foldLocal[key] : !!folded0[key]);
  function foldHead(key, inner, tip) {
    const f = isFolded(key);
    return '<h2 class="fold' + (f ? ' closed' : '') + '" data-fold="' + key + '" role="button" tabindex="0" aria-expanded="' + (f ? 'false' : 'true') + '" title="' + esc((tip ? tip + '\\n' : '') + S.foldTip) + '"><span class="chev">›</span>' + inner + '</h2><div class="foldbody"' + (f ? ' hidden' : '') + '>';
  }
  // 보드는 세션이 일할 때마다(몇 초마다) 다시 그려진다. 내용이 같으면 그리지 않고,
  // 다시 그릴 때는 안쪽 스크롤 칸(공유 메모·경로 목록)과 페이지의 스크롤 위치, 찾기 칸의 입력 위치를 그대로 둔다(안 그러면 읽던 메모가 맨 위로 튄다)
  let lastJson = '';
  let lastP = null;
  // 거르기(세션 하나만)와 찾기(글자)는 화면에만 둔다: 확장에 보내지 않고, 다시 그려도 유지
  let flt = '';
  let q = '';
  const openDet = new Set();
  function render(p) {
    const json = JSON.stringify(p);
    if (json === lastJson) return;
    lastJson = json;
    lastP = p;
    paint();
  }
  function paint() {
    if (!lastP) return;
    const keep = {};
    root.querySelectorAll('[data-scroll]').forEach((el) => { keep[el.dataset.scroll] = [el.scrollTop, el.scrollLeft]; });
    const pageY = window.scrollY;
    const a = document.activeElement;
    const typing = a && a.id === 'q' ? [a.selectionStart, a.selectionEnd] : null;
    draw(lastP);
    root.querySelectorAll('[data-scroll]').forEach((el) => { const k = keep[el.dataset.scroll]; if (k) { el.scrollTop = k[0]; el.scrollLeft = k[1]; } });
    if (Math.abs(window.scrollY - pageY) > 1) window.scrollTo(0, pageY);
    if (typing) { const i = document.getElementById('q'); if (i) { i.focus(); try { i.setSelectionRange(typing[0], typing[1]); } catch (e) { /* 무시 */ } } }
  }
  const has = (...xs) => { if (!q) return true; const n = q.toLowerCase(); return xs.some((x) => String(x || '').toLowerCase().includes(n)); };
  const base = (f) => String(f || '').split(/[\\\\/]/).pop();
  function draw(p) {
    S = p.strings || {};
    roots = p.roots || [];
    folded0 = p.folded || {};
    if (p.gone) { root.innerHTML = '<p class="muted">' + esc(S.gone) + '</p>'; return; }
    if (flt && !p.members.some((r) => r.sid === flt)) flt = '';
    // 세션 이름(소문자) → 색. 작업 목록·장부의 "누가"를 같은 색으로
    const colorBy = new Map();
    for (const r of p.members) colorBy.set(String(r.title || '').toLowerCase(), r.color);
    const fltTitle = flt ? String((p.members.find((r) => r.sid === flt) || {}).title || '').toLowerCase() : '';
    const whoOk = (who) => !flt || String(who || '').toLowerCase() === fltTitle;
    // 대장 이름 칩은 그리지 않는다: 오케스트레이션에서는 거의 모든 일이 대장 몫이라 같은 칩만 줄줄이 붙는다. 사용자·일꾼 칩만 남긴다
    const leadKey = p.lead ? String(p.lead.title || '').toLowerCase() : '';
    const whoChip = (who) => { if (!who || (leadKey && String(who).toLowerCase() === leadKey)) return ''; const c = colorBy.get(String(who).toLowerCase()); return '<span class="who' + (c >= 0 ? ' c' + c : '') + '">' + esc(who) + '</span>'; };
    const stl = { doing: S.tdoing, done: S.tdone, failed: S.tfailed, blocked: S.tblocked, unreported: S.tunreported, wait: S.twait, todo: S.ttodo };
    const mk = (st) => '<span class="mk ' + esc(st) + '"' + (stl[st] ? ' title="' + esc(stl[st]) + '"' : '') + '></span>';
    // 머리: 이름, 상태 알약, 단추, 맡긴 일 숫자, 거르기·찾기
    const waitingN = p.waiting.length;
    let h = '<header class="top"><div class="hrow"><h1>' + esc(p.name) + '</h1>';
    if (p.lead) h += p.orch ? '<span class="pill on" title="' + esc(S.orchPillTip) + '"><span class="sw2"></span>' + esc(S.orchOn) + '</span>' : '<span class="pill" title="' + esc(S.orchPillTip) + '">' + esc(S.orchOff) + '</span>';
    if (p.ledger) h += '<span class="pill">' + esc(S.openWorkers) + ' <b>' + p.ledger.open + ' / ' + p.ledger.max + '</b></span>';
    h += '<span class="pill' + (waitingN ? ' alert' : '') + '">' + esc(S.waiting) + ' <b>' + waitingN + '</b></span>'
      + '<span class="pill" title="' + esc(S.uncommittedTip) + '">' + esc(S.uncommitted) + ' <b>' + p.totals.uncommitted + '</b></span>'
      + '<span class="pill" title="' + esc(String(S.commitsTip || '').replace('{0}', p.span)) + '">' + esc(S.recentCommits) + ' <b>' + p.totals.commits + '</b></span>'
      + '<div class="btns"><button data-act="add">' + esc(S.addSessions) + '</button><button data-act="planTeam" title="' + esc(S.planTip) + '">' + esc(S.plan) + '</button><button data-act="copyBoard">' + esc(S.copyBoard) + '</button><button data-act="refresh">' + esc(S.refresh) + '</button></div></div>';
    if (p.ledger) {
      const c = p.ledger.counts;
      h += '<div class="counts" title="' + esc(S.orchTip) + '"><span>' + esc(S.givenTasks) + '</span><span class="k">' + mk('doing') + esc(S.tdoing) + ' ' + c.doing + '</span><span class="k">' + mk('blocked') + esc(S.tblocked) + ' ' + c.blocked + '</span>' + (c.unreported ? '<span class="k">' + mk('unreported') + esc(S.tunreported) + ' ' + c.unreported + '</span>' : '') + '<span class="k">' + mk('done') + esc(S.doneToday) + ' ' + c.doneToday + '</span></div>';
    }
    if (p.members.length > 1) {
      h += '<div class="filters"><span class="chip' + (flt ? '' : ' sel') + '" data-flt="">' + esc(S.all) + '</span>'
        + p.members.map((r) => '<span class="chip c' + (r.color >= 0 ? r.color : '') + (flt === r.sid ? ' sel' : '') + '" data-flt="' + esc(r.sid) + '" title="' + esc(r.title) + '"><span class="sw"></span>' + esc(r.title) + '</span>').join('')
        + '<input class="q" id="q" type="search" placeholder="' + esc(S.findPh) + '" value="' + esc(q) + '"></div>';
    }
    h += '</header>';
    if (!p.lead && p.members.length) h += '<div class="muted" style="margin:8px 0">' + esc(S.noLead) + '</div>';
    // 시작하기: 손으로 꾸리는 그룹에서 세션·역할·메모가 갖춰질 때까지만(오케스트레이션 그룹은 대장이 역할을 정한다)
    const su = p.setup || {};
    if (!p.orch && (!su.members || su.roles < su.members || !su.memo)) {
      const step = (done, text) => '<li class="' + (done ? 'done' : '') + '">' + (done ? '✓ ' : '') + esc(text) + '</li>';
      h += '<div class="setup"><b>' + esc(S.setupTitle) + '</b><ol>'
        + step(su.members > 0, String(S.setup1 || '').replace('{0}', su.members || 0))
        + step(su.members > 0 && su.roles >= su.members, String(S.setup2 || '').replace('{0}', su.roles || 0).replace('{1}', su.members || 0))
        + step(!!su.memo, S.setup3) + step(false, S.setup4) + '</ol><div class="muted">' + esc(S.setupPlan) + '</div></div>';
    }
    // 1. 나를 기다리는 것: 있을 때만 빨간 칸(없으면 머리의 숫자 0)
    const waits = p.waiting.filter((w) => (!flt || w.sid === flt) && has(w.title, w.what, w.detail));
    if (waits.length) {
      h += '<div class="waitbox"><div class="wh">⚠ ' + esc(S.waiting) + ' · ' + waits.length + '</div>';
      for (const w of waits) {
        const c = (p.members.find((r) => r.sid === w.sid) || {}).color;
        h += '<div class="wait"><span class="who' + (c >= 0 ? ' c' + c : '') + '" style="margin:0">' + esc(w.title) + '</span>'
          + '<span class="one" title="' + esc(w.detail) + '">' + esc(w.what) + (w.detail ? ': <code>' + esc(w.detail) + '</code>' : '') + '</span><span class="muted">' + esc(w.since) + '</span>'
          + '<button data-act="open" data-sid="' + esc(w.sid) + '">' + esc(S.open) + '</button></div>';
      }
      h += '</div>';
    }
    // 보드와 그룹 맞추기
    if (p.sync) {
      const bo = p.sync.boardOnly, go = p.sync.groupOnly;
      h += '<div class="syncbox" title="' + esc(S.syncTip) + '"><b>' + esc(S.syncTitle) + '</b>';
      if (bo.length) {
        h += '<div class="srow"><span class="muted">' + esc(S.boardOnly) + ' (' + bo.length + ')</span>' + (bo.some((x) => x.sid) ? '<button data-act="addFromBoard">' + esc(S.addAll) + '</button>' : '') + '</div><ul>'
          + bo.map((x) => '<li><b>' + esc(x.name) + '</b> <span class="muted">— ' + esc(x.role) + (x.inGroup ? ' · ' + esc(String(S.inOther || '').replace('{0}', x.inGroup)) : '') + '</span> '
            + (x.sid ? '<button class="link" data-act="addFromBoard" data-sid="' + esc(x.sid) + '">' + esc(S.addToThis) + '</button>' : '<span class="muted">(' + esc(S.notFound) + ')</span>') + '</li>').join('') + '</ul>';
      }
      if (go.length) h += '<div class="srow"><span class="muted">' + esc(S.groupOnly) + ' (' + go.length + ')</span></div><ul>' + go.map((x) => '<li><b>' + esc(x.title) + '</b>' + (x.role ? ' <span class="muted">— ' + esc(x.role) + '</span>' : '') + '</li>').join('') + '</ul>';
      h += '<button data-act="copyBoardSync">' + esc(S.copySync) + '</button></div>';
    }
    // 고정 역할(대장·배포)이 겹치면 경고
    for (const w of p.warnings || []) h += '<div class="warnbox"><b>⚠ ' + esc(w) + '</b></div>';
    // 배포 담당이 바뀜: 사용자 승인을 받은 변경인지 확인할 때까지
    if (p.deployMoved) h += '<div class="warnbox"><b>⚠ ' + esc(String(S.deployMoved || '').replace('{0}', p.deployMoved.from).replace('{1}', p.deployMoved.to)) + '</b> <button data-act="ackDeploy">' + esc(S.deployAck) + '</button></div>';
    // 보드 표를 못 읽음: 꼬리표가 손으로 정한 역할로 돌아가 있다
    if (p.tableMissing) h += '<div class="warnbox"><b>⚠ ' + esc(S.tableMissing) + '</b> <button data-act="copyTableFix">' + esc(S.copyTableFix) + '</button></div>';
    // 스위치는 켜졌는데 대장 폴더에 대장 훅이 없음
    if (p.hooksMissing) h += '<div class="warnbox"><b>⚠ ' + esc(String(S.hooksMissing || '').replace('{0}', p.hooksMissing)) + '</b> <button data-act="addLeadHooks">' + esc(S.addHooks) + '</button></div>';
    // 2. 세션 카드: 이름·역할·모델 / 상태·지금 하는 일 / 숫자·단추
    const busyN = p.members.filter((r) => r.state === 'busy').length;
    h += foldHead('sessions', esc(S.sessions) + '<span class="count">' + p.members.length + '</span>' + (busyN ? '<span class="sub2">' + esc(String(S.busyN || '').replace('{0}', busyN)) + '</span>' : ''));
    const cards = p.members.filter((r) => (!flt || r.sid === flt) && has(r.title, r.role, r.now));
    if (!p.members.length) h += '<div class="muted">' + esc(S.empty) + '</div>';
    else if (!cards.length) h += '<div class="empty">' + esc(S.noMatch) + '</div>';
    else {
      h += '<div class="grid">';
      for (const r of cards) {
        const tip = r.folder ? String(S.otherFolder || '').replace('{0}', r.folder) : S.open;
        const roleEl = r.lead && !r.role ? '' : '<span class="role' + (r.role ? '' : ' none') + (r.roleFromBoard ? ' board' : '') + '" data-act="role" data-sid="' + esc(r.sid) + '" title="' + esc(r.roleFromBoard ? S.roleFromBoard : S.setRole) + '">' + esc(r.role || '+') + '</span>';
        const unc = r.uncommitted && r.uncommitted.length ? ' · ' + esc(S.uncommittedShort) + ' <b class="unc" title="' + esc(r.uncommitted.join('\\n')) + '">' + r.uncommitted.length + '</b>' : '';
        const nums = r.files ? esc(S.filesShort) + ' <b>' + r.files + '</b> <span class="a">+' + r.add + '</span> <span class="r">−' + r.del + '</span>' + unc + (r.commits ? ' · ' + esc(S.commits) + ' <b>' + r.commits + '</b>' : '') : esc(S.noFiles) + unc;
        h += '<div class="card c' + (r.color >= 0 ? r.color : '') + (r.lead ? ' lead' : '') + (r.state === 'off' || r.state === 'gone' ? ' offw' : '') + '"' + (r.lead ? ' title="' + esc(S.leadCard) + '"' : '') + '>'
          + '<div class="l">' + (r.lead ? '<span class="crown">' + crown + '</span>' : '')
          + '<span class="title' + (r.canOpen ? '' : ' other') + '"' + (r.canOpen ? ' data-act="open" data-sid="' + esc(r.sid) + '"' : '') + ' title="' + esc(r.title + '\\n' + tip) + '">' + esc(r.title) + '</span>'
          + (r.lead ? '<span class="leadtag" title="' + esc(S.leadTip) + '">' + esc(S.leadName) + '</span>' : '') + roleEl + '</div>'
          + '<div class="l"><span class="st ' + esc(r.state) + '"><span class="dot ' + esc(r.state) + '"></span>' + esc(r.stateLabel) + '</span><span class="now" title="' + esc(r.now || r.last || '') + '">' + (r.now ? '· ' + esc(r.now) : esc(r.last ? '· ' + r.last : '')) + '</span>'
          + '<span class="rt">' + esc([r.model, r.ctx].filter(Boolean).join(' · ')) + '</span></div>'
          + '<div class="l"><span class="nums">' + nums + (r.folder ? ' · ' + esc(r.folder) : '') + '</span><span class="acts">'
          + (r.missing || r.lead || r.worker ? '' : '<button class="link" data-act="brief" data-sid="' + esc(r.sid) + '" title="' + esc(S.roleNoteTip) + '">' + esc(S.roleNote) + '</button>')
          + '<button class="link" data-act="remove" data-sid="' + esc(r.sid) + '" title="' + esc(S.remove) + '">✕</button></span></div></div>';
      }
      h += '</div>';
    }
    h += '</div>';
    // 세션 기록으로 설명되지 않는 커밋 전 변경
    if (p.unknown.length) {
      h += '<div class="warnbox" title="' + esc(S.unknownTip) + '"><b>⚠ ' + esc(String(S.unknownTitle || '').replace('{0}', p.span)) + ' · ' + (p.unknown.length + p.unknownMore) + '</b>'
        + '<ul class="paths" data-scroll="paths">' + p.unknown.map((f) => '<li><code title="' + esc(f) + '">' + esc(rel(f)) + '</code></li>').join('') + '</ul></div>';
    }
    // 3. 작업 목록(연결한 JSON 파일을 읽기만): 하는 중·기다림은 펼쳐 두고, 할 일·끝난 일은 접는다
    const T = p.tasks || { file: '' };
    const tc = T.counts;
    h += foldHead('tasks', esc(S.tasksTitle) + (tc ? '<span class="count">' + (tc.doing + tc.wait + tc.todo) + '</span>' : '') + (T.title ? '<span class="sub2">' + esc(T.title) + '</span>' : ''), S.tasksTip);
    if (!T.file) h += '<div class="muted">' + esc(S.tasksNone) + '</div><div class="bar"><button data-act="linkTasks">' + esc(S.linkTasks) + '</button></div>';
    else {
      h += '<div class="bar"><button data-act="openTasks">' + esc(S.openMemo) + '</button><button data-act="linkTasks">' + esc(S.linkTasks) + '</button><button data-act="unlinkTasks">' + esc(S.unlinkMemo) + '</button><span class="muted" title="' + esc(T.file) + '">' + esc(T.shown || T.file) + (T.last ? ' · ' + esc(String(S.tasksLast || '').replace('{0}', T.last).replace('{1}', T.lastAgo || '')) : '') + '</span></div>';
      if (T.error) h += '<div class="warnbox">' + esc(T.error) + '</div>';
      else {
        if (T.stale) {
          h += '<div class="stale"><span>⚠ ' + esc(String(S.tasksStale || '').replace('{0}', T.staleHours).replace('{1}', T.last).replace('{2}', (T.staleBy || []).join(', '))) + '</span>'
            + (p.lead && p.lead.canOpen ? '<button data-act="open" data-sid="' + esc(p.lead.sid) + '">' + esc(S.openLead) + '</button>' : '') + '</div>';
        }
        if (T.note) h += '<div class="muted one" title="' + esc(T.note) + '" style="font-size:12px">' + esc(T.note) + '</div>';
        if (tc) h += '<div class="counts"><span class="k">' + mk('doing') + esc(S.tdoing) + ' ' + tc.doing + '</span><span class="k">' + mk('wait') + esc(S.twait) + ' ' + tc.wait + '</span><span class="k">' + mk('todo') + esc(S.ttodo) + ' ' + tc.todo + '</span><span class="k">' + mk('done') + esc(S.tdone) + ' ' + tc.done + '</span></div>';
        const items = (T.items || []).filter((it) => whoOk(it.who) && has(it.title, it.note, it.who));
        const row = (it) => '<div class="item ' + esc(it.status) + '">' + mk(it.status) + '<div style="min-width:0"><div class="ttl">' + esc(it.title) + whoChip(it.who) + '</div>'
          + (it.note ? '<div class="sub one" title="' + esc(it.note) + '">' + esc(it.note) + '</div>' : '') + '</div><span class="tn">' + esc(it.at) + '</span></div>';
        const now = items.filter((it) => it.status === 'doing' || it.status === 'wait');
        const later = items.filter((it) => it.status === 'todo');
        const done = items.filter((it) => it.status === 'done');
        if (!items.length) h += '<div class="empty">' + esc((T.items || []).length ? S.noMatch : S.tasksEmpty) + '</div>';
        h += now.map(row).join('');
        const det = (key, label, list) => (list.length ? '<details class="more" data-det="' + key + '"' + (openDet.has(key) || q ? ' open' : '') + '><summary>' + esc(label) + ' ' + list.length + '</summary>' + list.map(row).join('') + '</details>' : '');
        h += det('todo', S.tasksLater, later) + det('done', S.tasksDone, done);
      }
    }
    h += '</div>';
    // 3-1. 대장 장부(오케스트레이션이 켜진 그룹만): 일꾼과 맡긴 일
    if (p.ledger) {
      const L0 = p.ledger;
      h += foldHead('orch', esc(S.orchTitle) + '<span class="count">' + L0.open + '</span>', S.orchTip);
      if (!L0.workers.length && !L0.tasks.length && !L0.old.length) h += '<div class="muted">' + esc(S.orchNone) + '</div>';
      else {
        const hf = (f, shown) => (f ? '<span class="hf" data-act="openHandoff" data-path="' + esc(f) + '" title="' + esc(S.openFileTip + '\\n' + f) + '">' + esc(base(shown || f)) + '</span>' : '');
        const item = (t) => '<div class="item ' + esc(t.status) + '">' + mk(t.status) + '<div style="min-width:0"><div class="ttl">' + esc(t.title) + whoChip(t.who) + '</div>'
          + (t.stall ? '<div class="sub stall">⚠ ' + esc(t.stall) + '</div>' : '')
          + (t.result || t.handoff ? '<div class="sub">' + esc(t.result) + (t.handoff ? (t.result ? ' · ' : '') + esc(S.handoff) + ' ' + hf(t.handoff, t.handoffShown) : '') + '</div>' : '')
          + '</div><span class="tn">#' + esc(t.n) + (t.at ? ' · ' + esc(t.at) : '') + (t.tok ? ' · <span title="' + esc(t.tokTip) + '">' + esc(t.tok) + '</span>' : '') + '</span></div>';
        const wks = L0.workers.filter((w) => whoOk(w.name));
        const shown = L0.tasks.filter((x) => whoOk(x.who) && has(x.title, x.result, x.who));
        // 일꾼마다 한 줄(레인): 왼쪽은 일꾼(이름·모델·상태·토큰·대화 크기 막대), 오른쪽은 그 일꾼이 맡은 일(0.61.0).
        // 넘기기 단추는 두지 않는다: 대장이 연 일꾼은 대장이 Large 줄을 보고 새 일꾼으로 바꾼다(넘기기는 대장 장부와 어긋나 막혀 있다)
        const lane = (w) => {
          const mine = shown.filter((t) => t.wsid === w.sid);
          return '<div class="lane st-' + esc(w.st) + '"><div class="lw"><div class="lwn">'
            + (w.canOpen ? '<span class="title" data-act="open" data-sid="' + esc(w.sid) + '" title="' + esc(S.openTip) + '">' + esc(w.name) + '</span>' : '<b>' + esc(w.name) + '</b>')
            + (w.role ? '<span class="role plain">' + esc(w.role) + '</span>' : '') + '</div>'
            + '<div class="muted lwm">' + esc([w.model, w.state].filter(Boolean).join(' · ')) + (w.tok ? ' · <span title="' + esc(w.tokTip) + '">' + esc(w.tok) + '</span>' : '') + '</div>'
            + (w.gauge ? '<div class="lwg" title="' + esc(w.sizeTip) + '"><span class="gauge ' + esc(w.gauge.level) + '"><i style="width:' + Number(w.gauge.w) + '%"></i></span><span class="gtext ' + esc(w.gauge.level) + '">' + (w.big ? '⚠ ' : '') + esc(w.gauge.text) + '</span></div>'
              : w.size ? '<div class="lwg muted" title="' + esc(w.sizeTip) + '">' + esc(w.size) + '</div>' : '')
            + (w.handoff ? '<div>' + hf(w.handoff, w.handoffShown) + '</div>' : '')
            + '</div><div class="lt">' + mine.map(item).join('') + '</div></div>';
        };
        if (wks.length) h += wks.map(lane).join('');
        else if (!L0.workers.length) h += '<div class="muted">' + esc(S.noOpenWorkers) + '</div>';
        // 열린 일꾼이 없는 일(닫힌 일꾼·사람이 맡은 일)은 레인 아래에 그대로. 오늘 끝난 일은 펼쳐 두고 그 전 일만 아래에서 접는다(지금 규칙)
        const inLane = new Set(wks.map((w) => w.sid));
        for (const t of shown.filter((x) => !inLane.has(x.wsid))) h += item(t);
        const olds = L0.old.filter((x) => whoOk(x.who) && has(x.title, x.result, x.who));
        if (olds.length) h += '<details class="oldtasks"><summary>' + esc(String(S.oldTasks).replace('{0}', L0.oldTotal)) + '</summary>' + olds.map(item).join('') + '</details>';
      }
      h += '</div>';
    }
    // 4. 내가 한 말
    h += foldHead('said', esc(S.said) + (p.saidTotal ? '<span class="count">' + p.saidTotal + '</span>' : ''), S.saidTip);
    const saidList = p.said.filter((x) => (!flt || x.sids.includes(flt)) && has(x.text, x.titles.join(' '), x.replies.map((r) => r.reply).join(' ')));
    if (p.saidBusy && !p.said.length) h += '<div class="muted">' + esc(S.saidBusy) + '</div>';
    else if (!p.said.length) h += '<div class="muted">' + esc(S.saidNone) + '</div>';
    else {
      if (!saidList.length) h += '<div class="empty">' + esc(S.noMatch) + '</div>';
      else h += '<div class="said">';
      saidList.forEach((x) => {
        const who = x.titles.join(', ');
        const many = x.replies.length > 1;
        const rep = x.replies.map((r) => (many ? '<b>' + esc(r.title) + ':</b> ' : '') + (r.reply ? esc(r.reply) : esc(S.noReply))).join('<br>');
        // 세션 이름을 누르면 그 세션을 연다(줄의 다른 곳을 누르면 펼치기). 여러 세션에 보낸 말은 이름마다 따로
        const names = x.titles.map((t, k) => '<span class="wl" data-act="open" data-sid="' + esc(x.sids[k]) + '" title="' + esc(S.openTip) + '"><span class="sw c' + (x.colors && x.colors[k] >= 0 ? x.colors[k] : '') + '"></span>' + esc(t) + '</span>').join(', ');
        const c0 = x.colors && x.colors[0] >= 0 ? ' c' + x.colors[0] : '';
        h += '<div class="it' + c0 + (opened.has(x.ts + '|' + x.text) ? ' open' : '') + '" data-key="' + esc(x.ts + '|' + x.text) + '" title="' + esc(S.moreTip) + '"><span class="ts">' + esc(x.stamp) + '</span><span class="who2" title="' + esc(who) + '">' + names + '</span>'
          + '<span class="txt">' + esc(x.text) + '</span>'
          + '<span class="rep">→ ' + rep + '</span></div>';
      });
      if (saidList.length) h += '</div>';
      const from = p.saidPage * p.saidSize + 1;
      const to = Math.min(p.saidTotal, from + p.said.length - 1);
      h += '<div class="pager">'
        + (p.saidPages > 1 ? '<button data-act="saidPage" data-dir="first"' + (p.saidPage ? '' : ' disabled') + '>' + esc(S.first) + '</button><button data-act="saidPage" data-dir="prev"' + (p.saidPage ? '' : ' disabled') + '>‹ ' + esc(S.prev) + '</button>' : '')
        + '<span class="muted">' + esc(String(S.range || '').replace('{0}', from).replace('{1}', to).replace('{2}', p.saidTotal)) + '</span>'
        + (p.saidPages > 1 ? '<button data-act="saidPage" data-dir="next"' + (p.saidPage < p.saidPages - 1 ? '' : ' disabled') + '>' + esc(S.next) + ' ›</button>' : '')
        + '<button class="link" data-act="pageSetting">' + esc(String(S.perPage || '').replace('{0}', p.saidSize)) + '</button></div>';
    }
    h += '</div>';
    // 5. 공유 메모: "결정 대기" 절이 있으면 위에 빨간 칸으로, 그 아래 메모 전체
    h += foldHead('memo', esc(S.memo) + (p.memo.name ? '<span class="sub2">' + esc(p.memo.name) + '</span>' : ''));
    if (!p.memo.file) h += '<div class="muted">' + esc(S.memoNone) + '</div><div class="bar"><button data-act="linkMemo">' + esc(S.linkMemo) + '</button><button data-act="newMemo">' + esc(S.newMemo) + '</button></div>';
    else {
      h += '<div class="bar"><button data-act="openMemo">' + esc(S.openMemo) + '</button><button data-act="linkMemo">' + esc(S.linkMemo) + '</button><button data-act="unlinkMemo">' + esc(S.unlinkMemo) + '</button><span class="muted" title="' + esc(p.memo.file) + '">' + esc(p.memo.shown || p.memo.file) + '</span></div>';
      if (p.memo.waitingHtml) h += '<div class="decide" data-scroll="decide"><div class="dh">' + esc(S.decideTitle) + '</div>' + p.memo.waitingHtml + '</div>';
      h += p.memo.error ? '<div class="muted">' + esc(p.memo.error) + '</div>' : '<div class="memo" data-scroll="memo">' + p.memo.html + '</div>';
    }
    h += '</div>';
    root.innerHTML = h;
  }
  const opened = new Set();
  function toggleFold(h2) {
    const key = h2.dataset.fold;
    const on = !h2.classList.contains('closed');
    foldLocal[key] = on;
    h2.classList.toggle('closed', on);
    h2.setAttribute('aria-expanded', on ? 'false' : 'true');
    const body = h2.nextElementSibling;
    if (body && body.classList.contains('foldbody')) body.hidden = on;
    vscode.postMessage({ type: 'fold', key, on });
  }
  root.addEventListener('keydown', (e) => {
    const f = e.target.closest && e.target.closest('h2.fold');
    if (f && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleFold(f); }
  });
  root.addEventListener('click', (e) => {
    const fold = e.target.closest('h2.fold');
    if (fold) { toggleFold(fold); return; }
    const chip = e.target.closest('[data-flt]');
    if (chip) { flt = flt === chip.dataset.flt ? '' : chip.dataset.flt; paint(); return; }
    const it = e.target.closest('.said .it');
    if (it && !e.target.closest('[data-act]')) {
      const k = it.dataset.key;
      if (opened.has(k)) opened.delete(k); else opened.add(k);
      it.classList.toggle('open', opened.has(k));
      return;
    }
    const el = e.target.closest('[data-act]');
    if (!el) return;
    e.preventDefault();
    vscode.postMessage({ type: el.dataset.act, sid: el.dataset.sid, dir: el.dataset.dir, path: el.dataset.path, i: el.dataset.i === undefined ? undefined : Number(el.dataset.i) });
  });
  // 접어 둔 "할 일"·"끝난 일" 칸은 다시 그려도 연 채로 둔다
  root.addEventListener('toggle', (e) => { const d = e.target; if (d && d.dataset && d.dataset.det) { if (d.open) openDet.add(d.dataset.det); else openDet.delete(d.dataset.det); } }, true);
  root.addEventListener('input', (e) => { if (e.target && e.target.id === 'q') { q = e.target.value.trim(); paint(); } });
  window.addEventListener('message', (e) => { if (e.data && e.data.type === 'render') render(e.data.payload); });
  vscode.postMessage({ type: 'ready' });
})();
</script></body></html>`;
}

function folderKey(s) {
  return s.project || L('Unknown folder');
}

function groupDescription(items, withFiles) {
  const n = countStates(items);
  const parts = [n.busy && L('working {0}', n.busy), n.waiting && L('waiting {0}', n.waiting), n.idle && L('idle {0}', n.idle), n.off && L('off {0}', n.off)];
  if (withFiles) parts.push(L('{0} files', items.reduce((a, s) => a + (s.files ? s.files.length : 0), 0)));
  return parts.filter(Boolean).join(' · ');
}

function groupIcon(items) {
  const n = countStates(items);
  return n.waiting
    ? new vscode.ThemeIcon('bell-dot', new vscode.ThemeColor('charts.blue'))
    : new vscode.ThemeIcon('folder', n.busy ? new vscode.ThemeColor('charts.green') : undefined);
}

function countStates(list) {
  const n = { busy: 0, waiting: 0, idle: 0, off: 0 };
  for (const s of list) {
    if (!s.alive) n.off++;
    else if (s.status === 'busy') n.busy++;
    else if (s.status === 'waiting') n.waiting++;
    else if (s.status === 'idle') n.idle++;
  }
  return n;
}

function rebuildSessions() {
  // Claude 세션 목록과 같은 순서: 마지막 대화가 최근인 것부터
  const archive = loadArchive();
  const sorted = [...raw].sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0));
  const days = autoArchiveDays();
  // 다른 폴더 세션은 실행 중이거나, 최근(그 폴더 창의 목록에 남아 있을 날 수 안)에 대화했거나, 보는 기간 안에 변경이 있을 때만 보여 준다.
  // (대화는 오래전에 끝났는데 기록 파일만 오늘 건드려진 세션이 끼어들지 않게)
  const since = Math.min(Date.now() - cfg().lookbackHours * 3600000, Date.now() - otherListDays() * DAY_MS);
  const withFiles = new Set(model.filter((m) => m.files.length || m.unresolved.length).map((m) => m.sid));
  // 제목도 첫 질문도 없는 세션(화면에는 ID 글자로만 보임)은 실행 중이거나 바꾼 파일이 있을 때만 보여 준다
  const blank = (s) => s.titleSource === 'id' && !s.alive && !withFiles.has(s.sid);
  // 프로그램이 돌린 세션 숨기기(설정). 그룹에 넣은 것과 지금 터미널에서 이어 연 것은 보여 준다
  const inTeam = new Set(loadGroups().groups.flatMap((g) => Object.keys(g.members)));
  const hidePrograms = cfg().hideProgramSessions;
  const byProgram = (s) => hidePrograms && s.programmatic && !s.alive && !inTeam.has(s.sid);
  const listed = sorted.filter((s) => !blank(s) && !byProgram(s) && (inWorkspace(s) || s.alive || s.lastActivity >= since || withFiles.has(s.sid)));
  // 날 수로 보관함에 보내는 것은 이 폴더 세션만(Claude Code 목록과 같은 범위). 직접 보관은 어느 폴더든 된다
  const hidden = new Set(listed.filter((s) => archiveReason(s, archive, inWorkspace(s) ? days : 0)).map((s) => s.sid));
  sessionsModel = listed.filter((s) => !hidden.has(s.sid));
  // 다른 폴더 세션도 보관함에 보여 준다(안 보이면 이 창에서 다시 꺼낼 방법이 없다)
  archivedModel = listed.filter((s) => hidden.has(s.sid));
  const shown = sessionsModel;
  const n = countStates(shown.filter(inWorkspace));
  const all = countStates(shown);
  if (sessionsView) {
    sessionsView.description = L('Working {0} · Waiting {1} · Idle {2}', n.busy, n.waiting, n.idle);
    const otherWaiting = all.waiting - n.waiting;
    sessionsView.badge = all.waiting
      ? { value: all.waiting, tooltip: L('{0} session(s) waiting for you', all.waiting) + (otherWaiting ? ' ' + L('({0} in other folders)', otherWaiting) : '') }
      : undefined;
  }
  sessionsWebview.post();
  updateContextItem();
  refreshBoards();
  writeTeamRosters();
}

class Provider {
  constructor() {
    this._em = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._em.event;
  }

  fire() {
    lastFire = Date.now();
    this._em.fire();
  }

  getParent(el) {
    if (el.t === 'file' || el.t === 'unresolved') return { t: 'session', s: el.s };
    if (el.t === 'change') return { t: 'file', s: el.s, f: el.f };
    if (el.t === 'session' && !inWorkspace(el.s)) {
      const key = folderKey(el.s);
      return { t: 'cgroup', key, items: model.filter((x) => !inWorkspace(x) && folderKey(x) === key) };
    }
    return undefined;
  }

  getChildren(el) {
    if (!el) {
      if (lastError && !loaded) return [{ t: 'info', label: L('Read error'), detail: lastError }];
      if (!loaded) return [{ t: 'info', label: L('Reading conversation logs…') }];
      if (!model.length) return [{ t: 'info', label: aliveOnly ? L('No open sessions') : L('No files changed in the last {0}', spanShort(cfg().lookbackHours)) }];
      const { mine, groups } = splitByFolder(model);
      const out = mine.map((s) => ({ t: 'session', s }));
      if (!mine.length) out.push({ t: 'info', label: L('No sessions in this folder') });
      for (const [key, items] of groups) out.push({ t: 'cgroup', key, items });
      return out;
    }
    if (el.t === 'cgroup') {
      return el.items.map((s) => ({ t: 'session', s }));
    }
    if (el.t === 'session') {
      const kids = el.s.files.map((f) => ({ t: 'file', s: el.s, f }));
      for (const c of el.s.unresolved) kids.push({ t: 'unresolved', s: el.s, c });
      if (!kids.length) kids.push({ t: 'info', label: L('No changed files in the last {0}', spanLong(cfg().lookbackHours)), key: el.s.sid });
      return kids;
    }
    if (el.t === 'file') return el.f.changes.map((c, i) => ({ t: 'change', s: el.s, f: el.f, c, i }));
    return [];
  }

  getTreeItem(el) {
    const N = vscode.TreeItemCollapsibleState;
    if (el.t === 'cgroup') {
      const it = new vscode.TreeItem(el.key, N.Collapsed);
      it.id = 'cg:' + el.key;
      it.description = groupDescription(el.items, true);
      it.iconPath = groupIcon(el.items);
      it.tooltip = L('{0} session(s) from another folder ({1}). Expand to see them.\nOpening a conversation brings up the VS Code window of that folder and opens it there.', el.items.length, el.key);
      it.contextValue = 'sessionGroup';
      return it;
    }
    if (el.t === 'info') {
      const it = new vscode.TreeItem(el.label, N.None);
      it.id = 'i:' + (el.key || '') + el.label;
      if (el.detail) it.tooltip = el.detail;
      return it;
    }
    if (el.t === 'session') {
      const s = el.s;
      const it = new vscode.TreeItem(s.title, s.alive && s.files.length ? N.Expanded : N.Collapsed);
      it.id = 's:' + s.sid;
      const st = stateOf(s);
      // 설명은 파일 수 → 시간 순서. 상태는 앞의 그림이 보여 주므로 글자는 사용자가 할 일이 있는 "기다림"일 때만 붙인다(좁은 창에서 덜 잘리게)
      const nFiles = s.files.length === 1 ? L('1 file') : L('{0} files', s.files.length);
      it.description = [s.agent === 'codex' ? 'Codex' : '', st.key === 'waiting' ? st.short : '', cutOf(s) ? L('background task cut') : '', nFiles, st.time, st.note || ''].filter(Boolean).join(' · ');
      it.iconPath = cutOf(s) ? CUT_ICON() : st.icon;
      it.tooltip = sessionTooltip(s, st);
      it.contextValue = s.files.length ? 'session' : 'sessionEmpty';
      return it;
    }
    if (el.t === 'file') {
      const { s, f } = el;
      const it = new vscode.TreeItem(path.basename(f.path), N.Collapsed);
      it.id = `f:${s.sid}|${f.path}`;
      it.resourceUri = vscode.Uri.from({ scheme: ITEM_SCHEME, path: f.path, query: f.badge });
      // 지금 고치는 파일은 파일 종류 그림 대신 세션과 같은 표시(작업 중 초록 회전, 승인 대기 파란 종)
      const live = liveState(s, f);
      it.iconPath = live === 'editing' ? new vscode.ThemeIcon('loading~spin', new vscode.ThemeColor('charts.green'))
        : live === 'approval' ? new vscode.ThemeIcon('bell-dot', new vscode.ThemeColor('charts.blue'))
        : vscode.ThemeIcon.File;
      const alsoBy = f.overlap ? f.overlap.map((o) => String(o.title).replace(/\s+/g, ' ').slice(0, 24)).join(', ') : '';
      it.description = [alsoBy ? '⚠ ' + L('{0} too', alsoBy) : '', counts(f.add, f.del), fmtTime(f.lastTs), displayDir(f.path, s)].filter(Boolean).join('  ');
      const kinds = [...f.kinds].map((k) => kindText(k)).join(', ');
      it.tooltip = [
        f.path,
        live === 'editing' ? L('Being edited now: this file changed in the last {0} seconds while the session is working.', LIVE_MS / 1000) : null,
        live === 'approval' ? L('Waiting for your approval to edit this file.') : null,
        alsoBy ? L('Another session also changed this file ({0}). Check that the two changes do not clash.', alsoBy) : null,
        L('Changed {0} time(s) in this session ({1})', f.changes.length, kinds),
        f.kinds.has('shell') ? L('Includes changes guessed from shell commands.') : null,
        L("Click: compare before this session's first change ↔ current file on disk"),
      ].filter(Boolean).join('\n');
      it.command = { command: 'claudeSessionChanges.openFileDiff', title: L('Compare'), arguments: [el] };
      it.contextValue = 'file';
      return it;
    }
    if (el.t === 'change') {
      const { c } = el;
      const it = new vscode.TreeItem(fmtTime(c.ts, true), N.None);
      it.id = `c:${el.s.sid}|${el.f.path}|${el.i}`;
      let desc;
      let icon;
      if (c.kind === 'edit') {
        desc = [counts(c.add, c.del), c.tool === 'Write' ? (c.created ? L('created') : L('rewritten')) : L('edited')].filter(Boolean).join(' · ');
        icon = new vscode.ThemeIcon('edit');
      } else if (c.kind === 'bash') {
        desc = [counts(c.add, c.del), L('shell command')].filter(Boolean).join(' · ');
        icon = new vscode.ThemeIcon('terminal');
      } else if (c.kind === 'shell') {
        desc = L('shell command (guessed)');
        icon = new vscode.ThemeIcon('terminal', new vscode.ThemeColor('disabledForeground'));
      } else if (c.kind === 'cxedit') {
        desc = [counts(c.add, c.del), c.created ? L('created') : c.deleted ? L('deleted') : L('Codex edit')].filter(Boolean).join(' · ');
        icon = new vscode.ThemeIcon('edit');
      } else {
        desc = [counts(c.add, c.del), L('commit {0}', String(c.sha || '').slice(0, 8)), c.msg].filter(Boolean).join(' · ');
        icon = new vscode.ThemeIcon('git-commit');
      }
      if (c.sub) desc += ' · ' + L('subagent');
      it.description = desc;
      it.iconPath = icon;
      it.tooltip = c.cmd ? L('Command: {0}', c.cmd) : c.msg ? L('Commit: {0}', c.msg) : undefined;
      it.command = { command: 'claudeSessionChanges.openChangeDiff', title: L('Show'), arguments: [el] };
      it.contextValue = 'change';
      return it;
    }
    const c = el.c;
    const it = new vscode.TreeItem(L('commit {0}', String(c.sha || '').slice(0, 8)), N.None);
    it.id = `u:${el.s.sid}|${c.sha}|${c.ts}`;
    it.description = `${L('could not read file list')} · ${fmtTime(c.ts)}`;
    it.tooltip = c.msg || undefined;
    it.iconPath = new vscode.ThemeIcon('git-commit', new vscode.ThemeColor('disabledForeground'));
    return it;
  }
}

const provider = new Provider();

// 맨 위 "세션 상태" 창: 트리 대신 웹뷰로 그려 Claude 세션 목록처럼 큰 줄로 보여 준다.
// ---------- 지금 탭에 띄워 둔 Claude 대화 ----------
// 탭 묶음마다 앞에 보이는 탭(isActive)만 센다. 뒤에 깔린 탭까지 칠하면 거의 모든 줄이 칠해져 구별이 안 된다(11-12 사용자 지적).
// Claude Code는 대화 탭(웹뷰 claudeVSCodePanel)에 세션 이름을 붙인다: 25자를 넘으면 앞 24자 + "…", 이름이 없으면 "Claude Code"(2.1.322 기준).
// 탭에는 세션 ID가 없어서 이름으로 맞춘다. 같은 이름이 여럿이면 실행 중인 세션을, 그것도 없으면 가장 최근 세션을 고른다.
const CLAUDE_PANEL_RE = /claudeVSCodePanel$/;
function claudeTabLabels() {
  const out = [];
  const groups = (vscode.window.tabGroups && vscode.window.tabGroups.all) || [];
  for (const g of groups) {
    for (const t of g.tabs || []) {
      if (t && t.isActive && t.input && typeof t.input.viewType === 'string' && CLAUDE_PANEL_RE.test(t.input.viewType) && t.label && t.label !== 'Claude Code') out.push(String(t.label));
    }
  }
  return out;
}

const oneLine = (t) => String(t || '').replace(/\s+/g, ' ').trim();
function tabLabelMatches(title, label) {
  const a = oneLine(title);
  const b = oneLine(label);
  if (!a || !b) return false;
  if (a === b) return true;
  return b.length > 1 && b.endsWith('…') && a.startsWith(b.slice(0, -1)); // Claude Code가 줄인 이름
}

function openTabSids(list) {
  const out = new Set();
  for (const label of claudeTabLabels()) {
    const hits = list.filter((s) => s.agent !== 'codex' && inWorkspace(s) && tabLabelMatches(s.title, label));
    if (!hits.length) continue;
    const alive = hits.filter((s) => s.alive);
    if (alive.length) for (const s of alive) out.add(s.sid);
    else out.add(hits.reduce((a, b) => ((b.lastActivity || 0) > (a.lastActivity || 0) ? b : a)).sid);
  }
  return out;
}

// 앞에 보이는 Claude 탭이 바뀌면(탭 전환·열기·닫기·이름 바뀜) 세션 창을 다시 그린다. 다른 탭 변화에는 그리지 않는다
let tabKey = '';
let tabTimer = null;
function onTabsChanged() {
  // 사용자가 그 일꾼 탭을 직접 앞에 놓으면 본 탭이다(일꾼 탭을 닫아 VS Code가 앞에 놓은 것은 빼고)
  const a = !closingWorkerTabs && activeTab();
  if (a) unseenWorkerTabs.delete(a);
  if (tabTimer) return;
  tabTimer = setTimeout(() => {
    tabTimer = null;
    const k = claudeTabLabels().sort().join('\n');
    if (k === tabKey) return;
    tabKey = k;
    sessionsWebview.post();
  }, 150);
  if (tabTimer.unref) tabTimer.unref();
}

// 막대의 길이와 글(옆 창 줄과 보드 일꾼 레인이 같이 쓴다). 칸 끝은 첫 답보다 +150k(눈금 +50k·+100k), 첫 답을 모르면 자동 압축 기준의 %
function gaugeBar(ctx) {
  const k = (x) => Math.round(x / 1000) + 'k';
  const grow = ctx.grow != null ? Math.max(0, ctx.grow) : null;
  return { level: ctx.level, w: Math.min(100, grow != null ? Math.round(grow / 1500) : ctx.pct), text: grow != null ? L('{0} · +{1} since start', k(ctx.used), k(grow)) : k(ctx.used) + ' (' + ctx.pct + '%)' };
}

function sessionRow(s, tabs, team) {
  const st = stateOf(s);
  const codex = s.agent === 'codex';
  const canOpen = canOpenSession(s);
  const hint = codex
    ? L('Codex session · Click: open it in Codex (or continue it in a terminal) · Buttons on the right: changed files / review all changes')
    : canOpen
      ? L('Click: open the Claude conversation · Buttons on the right: changed files / review all changes')
      : L('Session from another folder ({0}): click to open it in the VS Code window of that folder · Buttons on the right: changed files / review all changes', s.project);
  // 제목이 잘리지 않게 오른쪽에는 시간만(상태는 왼쪽 띠 색). 사용자가 해야 할 일이 있는 "기다림"만 글자도 붙인다.
  const meta = [st.key === 'waiting' ? st.short : '', cutOf(s) ? L('background task cut') : '', st.time].filter(Boolean).join(' · ');
  const m = model.find((x) => x.sid === s.sid);
  const add = m ? m.files.reduce((a, f) => a + (f.add || 0), 0) : 0;
  const del = m ? m.files.reduce((a, f) => a + (f.del || 0), 0) : 0;
  const tab = !!(tabs && tabs.has(s.sid));
  const eff = team && team.members[s.sid] ? (teamRolesCache.get(team.id) || effectiveRoles(team)).get(s.sid) : null;
  const lead = !!(eff && eff.lead);
  const role = eff ? eff.extra : '';
  const roleFromBoard = !!(eff && eff.extraSource === 'board');
  const ctx = cfg().contextSize ? contextGauge(ctxOf(s)) : null; // 설정 contextSize를 끄면 상태 표시줄의 대화 크기도 줄 설명의 크기도 없다
  const cold = coldOf(s, ctx);
  // 줄 막대: 넘길 만큼 커졌거나(노랑·빨강) 식은 세션만. 칸 끝은 첫 답보다 +150k(눈금 +50k·+100k), 첫 답을 모르면 자동 압축 기준의 %
  const gauge = s.alive && ctx && !ctx.compacted && !ctx.estimated && (ctx.level !== 'lo' || cold) ? gaugeBar(ctx) : null;
  const handoffWanted = !codex && !!s.alive && canOpen && !s.worktree && !!ctx && !ctx.compacted && !ctx.estimated && (ctx.level === 'hi' || cold);
  // 오케스트레이션 대장·대장이 연 일꾼은 눌러도 막히므로 단추를 빼고 까닭을 툴팁에 둔다(작업 중은 금방 바뀌어 단추를 두고 누를 때 막는다)
  const orchWhy = handoffWanted ? handoffBlock({ ...s, status: 'idle' }, groupOfSession(s.sid), openWorkerSids()) : '';
  return {
    team: team ? team.id : '', role, roleFromBoard, lead,
    sid: s.sid, title: s.title, state: st.key, meta, tip: (tab ? L('Shown in a tab right now') + '\n' : '') + sessionTooltip(s, st) + (ctx ? '\n' + ctx.tip : '') + (cold ? '\n' + L('No reply for over an hour: the prompt cache has expired, so the next reply re-sends the whole conversation at the higher cache-write price.') : '') + (s.tokens ? '\n' + tokensTip(s.tokens) : '') + (orchWhy ? '\n' + orchWhy : '') + '\n' + hint, canOpen, alive: !!s.alive, codex, tab,
    files: m ? m.files.length : 0, add, del, now: [subText(s, st), nowText(s, st)].filter(Boolean).join(' · '), folder: inWorkspace(s) ? '' : s.project || '', worktree: s.worktree || '',
    overlap: m ? m.files.filter((f) => f.overlap).length : 0,
    ctx, cold, gauge,
    handoff: handoffWanted && !orchWhy,
  };
}

// 세션이 시작부터 쓴 토큰(하위 에이전트 포함). 새로 읽은 몫에는 캐시에 새로 쓴 몫도 넣는다
function tokNum(x) { return x >= 1e6 ? +(x / 1e6).toFixed(1) + 'M' : x >= 1000 ? Math.round(x / 1000) + 'k' : String(x); }
function tokensTip(t, n, closed) {
  const what = n == null ? L('Tokens since the session started (subagents included)')
    : L('Tokens of the {0} session(s) shown in this group, since each started', n) + (closed ? ' ' + L('(including {0} closed worker(s))', closed) : '');
  return what + ': ' + L('{0} new input · {1} read from cache · {2} output', tokNum(t.input + t.cacheWrite), tokNum(t.cacheRead), tokNum(t.output)) + (t.partial ? ' ' + L('(still counting)') : '');
}

// 첫 답 크기(지시문·도구·메모리처럼 새 세션도 처음부터 읽는 몫). 바뀌지 않으므로 기록 파일마다 한 번만 잰다(못 재면 다음에 다시)
const startSizes = new Map();
function startOf(s) {
  if (!s || !s.file || s.agent === 'codex') return 0;
  if (startSizes.has(s.file)) return startSizes.get(s.file);
  const v = orch.startSize(s.file);
  if (v > 0) startSizes.set(s.file, v);
  return v;
}
// 색은 첫 답보다 얼마나 커졌는지로 정한다: 새 세션도 첫 답 크기에서 시작하므로, 넘겨서 줄일 수 있는 몫은 그 차이뿐이다.
// 10만은 대장의 Large 줄(orch.GROW_LARGE)과 전역 지침 19절("첫 답보다 10만쯤 커진 크기")과 같은 선. 첫 답을 모르면 옛 기준(자동 압축 기준의 %)
const GROW_MID = 50000;
const ctxOf = (s) => (s && s.context ? { ...s.context, start: startOf(s) } : null);
// 1시간 넘게 답이 없던 큰 대화: Claude Code 캐시(1시간, API 키·초과 사용은 5분)가 사라져 다음 답이 대화 전체를 비싼 값으로 다시 쓴다
const COLD_MS = 3600e3;
const coldOf = (s, z, now) => !!(s && s.alive && s.status !== 'busy' && z && !z.compacted && !z.estimated && z.level !== 'lo'
  && s.context && s.context.ts > 0 && (now || Date.now()) - s.context.ts > COLD_MS);

// "새 세션으로 넘기기"를 막는 이유(없으면 ''). 대장이 연 일꾼은 대장이 wt-orch로 넘긴다. 오케스트레이션이 켜진 그룹의 대장은
// 일꾼들이 그 세션에 보고하므로 넘기면 보고가 옛 세션으로 간다. worktree 세션은 새 세션을 같은 worktree에 띄울 수 없어 막는다
function handoffBlock(s, g, workers) {
  if (!s || s.agent === 'codex') return L('Only Claude Code sessions can be handed off.');
  if (s.status === 'busy') return L('"{0}" is working right now. Hand it off after it finishes its reply.', s.title);
  if (s.worktree) return L('"{0}" runs in a git worktree. Only sessions in the window folder can be handed off.', s.title);
  if (workers && workers.has(s.sid)) return L('"{0}" is a worker its lead opened. The lead hands workers off with wt-orch.', s.title);
  if (g && g.orch && leadOf(g) === s.sid) return L('"{0}" leads a group with orchestration on, and its workers report to it. Turn orchestration off for that group first.', s.title);
  return '';
}

// 넘기기 전에 물을 것: 승인·답을 기다리는 세션은 사용자가 답하면 옛 세션이 이어서 일해 새 세션과 같은 일을 하게 된다
function handoffAsk(s) {
  if (s && s.status === 'waiting') return L('"{0}" is waiting for your approval or answer. If you answer it after handing off, the old session goes on working alongside the new one. Hand off only if you will leave the old one unanswered.', s.title);
  return '';
}

// 대화 크기(상태 표시줄의 대화 크기 항목): 마지막 응답에 들어간 토큰 ÷ 자동 압축 기준(Claude는 settings의 autoCompactWindow, Codex는 모델 문맥 창)
// 색은 첫 답보다 커진 만큼으로 +5만 미만 초록 · +10만 미만 노랑 · 그 이상 빨강(위 GROW_MID·orch.GROW_LARGE).
// 첫 답을 모르면(Codex·아직 첫 답 전) 자동 압축 기준의 50% 미만 초록 · 80% 미만 노랑 · 그 이상 빨강
function contextGauge(c) {
  if (!c || !(c.used > 0) || !(c.window > 0)) return null;
  const pct = Math.round((c.used / c.window) * 100);
  const n = (x) => (x >= 1e6 ? +(x / 1e6).toFixed(2) + 'M' : Math.round(x / 1000) + 'k');
  const where = c.file ? ' · ' + c.file.replace(os.homedir(), '~') : '';
  // 압축 뒤 아직 응답이 없으면 마지막 숫자는 압축 전 크기다 → 그 숫자 대신 "압축됨"을 보이고 맨 아래로 보낸다
  if (c.compacted && c.compacted.est > 0) {
    // 직전 압축으로 잰 고정 몫을 더한 어림값. 다음 응답이 오면 실제 값으로 바뀐다
    const est = c.compacted.est;
    const p = Math.round((est / c.window) * 100);
    return {
      pct: p, level: p >= 80 ? 'hi' : p >= 50 ? 'mid' : 'lo', estimated: true, text: L('~{0} / {1} (estimated)', n(est), n(c.window)),
      tip: L('Conversation compacted: {0} → about {1} (estimated: summary {2} + the part sent with every request, measured at the previous compaction; usually within 5k). The real size comes with the next reply.', n(c.compacted.pre), n(est), n(c.compacted.post)),
    };
  }
  if (c.compacted) {
    return {
      pct: 0, level: 'lo', compacted: true, text: L('Compacted · updates at next reply'),
      tip: L('Conversation compacted: {0} → summary {1}. The new size is recorded with the next reply; it stays above the summary because instructions and tool lists are always sent.', n(c.compacted.pre), n(c.compacted.post)),
    };
  }
  const tip = {
    'codex-default': () => L('Conversation size {0} / {1} ({2}%) · Codex auto-compact point (estimated: 90% of the model context window)', n(c.used), n(c.window), pct),
    'codex-setting': () => L('Conversation size {0} / {1} ({2}%) · Codex model_auto_compact_token_limit', n(c.used), n(c.window), pct) + where,
    'model-setting': () => L('Conversation size {0} / {1} ({2}%) · auto-compact window saved for this model (/autocompact)', n(c.used), n(c.window), pct) + where,
    env: () => L('Conversation size {0} / {1} ({2}%) · auto-compact window from CLAUDE_CODE_AUTO_COMPACT_WINDOW', n(c.used), n(c.window), pct) + where,
    setting: () => L('Conversation size {0} / {1} ({2}%) · autoCompactWindow setting', n(c.used), n(c.window), pct) + where,
    default: () => L('Conversation size {0} / {1} ({2}%) · default auto-compact point for {3}', n(c.used), n(c.window), pct, c.model || '?'),
  }[c.source] || (() => L('Conversation size {0} / {1} ({2}%) · unknown model, assumed {1}', n(c.used), n(c.window), pct));
  const grow = c.start > 0 ? c.used - c.start : null;
  const level = grow == null ? (pct >= 80 ? 'hi' : pct >= 50 ? 'mid' : 'lo') : grow >= orch.GROW_LARGE ? 'hi' : grow >= GROW_MID ? 'mid' : 'lo';
  const plain = grow == null ? '' : '\n' + L('Every reply re-reads about {0} tokens (first reply {1}, +{2} since).', n(c.used), n(c.start), n(Math.max(0, grow)))
    + (level === 'hi' ? ' ' + L('A new session would start near {0}; hand this one off to save tokens.', n(c.start)) : '');
  return { pct, level, grow, start: c.start || 0, used: c.used, tip: tip() + plain, text: n(c.used) + ' / ' + n(c.window) };
}

function sessionsPayload() {
  const strings = {
    showChanges: L('Show changed files'), review: L('Review all changes'), newSession: L('New session'), newModelTip: L('New Claude Code session with a model you pick'), active: L('Open'),
    newSessionTip: cfg().newSessionTool === 'codex' ? L('New Codex chat (to switch to Claude Code: … menu at the top of this view)') : L('New Claude Code session (to switch to Codex: … menu at the top of this view)'),
    // "열린 세션" = 지금 프로세스가 떠 있는 세션(작업 중·기다림·쉼). 작업 중인 것만 세는 숫자가 아니다
    // 숫자는 화면 쪽에서 채운다 → 자리표시자를 그대로 넘겨 번역 함수가 건드리지 않게 한다
    orch: L('Orchestration'),
    orchTip: L("Orchestration in this group: the group's lead opens worker sessions by itself (up to {0} at a time). Click to turn it on or off.", orchCfg().maxWorkers),
    orchNoLead: L('Choose a lead for this group first: only the lead opens workers.'),
    orchWorkers: L('Workers open: {0}', '{0}'),
    activeTip: L('Show only sessions that are open right now (working, waiting or idle). The number counts this folder: {0}. Other folders: {1}.', '{0}', '{1}'),
    search: L('Search sessions'), searchHint: L('Name, role or folder · Enter: inside conversations'), searchDeep: L('Search conversations and answers for “{0}” (Enter)', '{0}'), noMatch: L('No matching sessions'), legend: L('What the colors mean'),
    archive: L('Archive'), unarchive: L('Restore from archive'), archivedTitle: L('Archived'), archiveRule: L('Choose when sessions move to Archived'),
    rename: L('Rename session'),
    share: L('Copy this conversation for another session'),
    overlapTip: L('{0} file(s) here were also changed by another session. Click to compare or stop the warning.', '{0}'),
    searchInside: L('Press Enter to search inside conversations'),
    boardPc: L('Open the phone board in this computer\'s browser'),
    otherFolders: L('Other folders'), worktreeTip: L('Runs in a git worktree: {0}', '{0}'),
    lgSessions: L('Sessions'), lgFiles: L('Changed files'), lgRow: L('Under each session'),
    lgBusy: L('Working'), lgWaiting: L('Waiting for you (approval or answer)'), lgDone: L('Just finished (less than 10 minutes ago)'), lgIdle: L('Idle'), lgOff: L('Off (no Claude process)'),
    lgA: L('Created in this session'), lgM: L('Modified in this session'), lgD: L('Not on disk anymore (deleted)'), lgQ: L('Guessed from shell commands (not certain)'),
    lgTab: L('Shown in a tab right now'),
    handoff: L('Hand off'), handoffTip: L('Hand off to a new session: a copy of this conversation writes a handoff note, then a new session with the newest model of the same family continues from it. Each reply here re-reads the whole conversation.'),
    cold: L('cold'), coldTip: L('No reply for over an hour: the prompt cache has expired, so the next reply re-sends the whole conversation at the higher cache-write price.'),
    lgGauge: L('Conversation growth since its first reply (yellow +50k, red +100k)'), lgCold: L('No reply for over an hour: the next reply re-sends the whole conversation'),
    thisFolder: L('This folder'), leadName: isKo() ? '대장' : 'Lead', leadTip: L('Lead of this group: takes the reports and gives the instructions'), roleFromBoard: L('Role from the team board (the lead changes it there)'), addToGroup: L('Put in a group'), removeFromGroup: L('Remove from group'), setRole: L('Set role'),
    openBoard: L('Open the group board'), renameGroup: L('Rename group'), deleteGroup: L('Delete group'),
    teamEmpty: L('No sessions yet: use the group button on a session row'), teamTip: L('Group: {0} session(s). The board shows them all in one place.', '{0}'),
    lgNow: L('What it is doing now'), lgDiff: L('Lines added / removed within the time range of the Changed files view'),
    // 변경 규모는 변경 파일 창의 "보는 기간" 안에서, 고칠 때마다 더한 합계(같은 줄을 여러 번 고치면 여러 번 셈)
    diffTip: L('Last {0}: {1} lines added, {2} removed (each edit counted)', spanLong(cfg().lookbackHours), '{1}', '{2}'),
  };
  if (!loaded) return { message: lastError ? L('Read error') : L('Reading sessions…'), detail: lastError || '', strings, phone: phoneTip() };
  if (!sessionsModel.length && !archivedModel.length) return { message: L('No sessions in the last {0}', spanShort(cfg().lookbackHours)), strings, phone: phoneTip() };
  const { mine, groups } = splitByFolder(sessionsModel);
  const tabs = openTabSids(sessionsModel.concat(archivedModel));
  tabKey = claudeTabLabels().sort().join('\n');
  const rowOf = (s) => sessionRow(s, tabs);
  // 사용자가 만든 그룹: 맨 위에 묶어 보여 주고, 그 세션은 폴더 칸·보관함에서 뺀다(한 세션은 한 곳에만)
  const teamList = loadGroups().groups;
  groupsRendered = groupsMemo.mtimeMs;
  const teamOf = new Map();
  for (const g of teamList) for (const sid of Object.keys(g.members)) teamOf.set(sid, g);
  teamRolesCache.clear();
  boardsRendered.clear();
  for (const g of teamList) {
    if (g.memo) boardsRendered.set(g.memo, memoMtime(g.memo));
    teamRolesCache.set(g.id, effectiveRoles(g));
  }
  const all = sessionsModel.concat(archivedModel);
  const free = (s) => !teamOf.has(s.sid);
  const teams = teamList.map((g) => {
    const items = all.filter((s) => teamOf.get(s.sid) === g);
    const counted = items.filter((s) => s.tokens).map((s) => s.tokens);
    const closed = closedWorkersOf(g).map((sid) => { const s = all.find((x) => x.sid === sid); return (s && s.tokens) || extraTokens[sid]; }).filter(Boolean);
    const tok = counted.concat(closed).reduce((a, t) => ({ input: a.input + t.input, cacheWrite: a.cacheWrite + t.cacheWrite, cacheRead: a.cacheRead + t.cacheRead, output: a.output + t.output, partial: a.partial || t.partial }), { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, partial: false });
    const tokAll = tok.input + tok.cacheWrite + tok.cacheRead + tok.output;
    return {
      id: g.id, name: g.name, desc: [groupDescription(items, false), tokAll ? L('{0} tokens', tokNum(tokAll)) : ''].filter(Boolean).join(' · '),
      tokTip: tokAll ? tokensTip(tok, counted.length, closed.length) : '', waiting: items.some((s) => s.alive && s.status === 'waiting'),
      orch: !!g.orch, hasLead: !!leadOf(g), workers: g.orch && leadOf(g) ? orch.openWorkers(orch.readLedger(leadOf(g), HOME)).length : 0,
      total: Object.keys(g.members).length, rows: items.map((s) => sessionRow(s, tabs, g)).sort((a, b) => Number(b.lead) - Number(a.lead)), // 대장을 맨 위에
    };
  });
  const folderGroups = groups.map(([key, items]) => [key, items.filter(free)]).filter(([, items]) => items.length);
  return {
    teams,
    strings,
    compact: !cfg().sessionDetails,
    reading: stillReading ? L('Reading more logs…') : '',
    archived: archivedModel.filter(free).map(rowOf),
    archivedTip: autoArchiveDays() <= 0 ? L('Sessions you archived here.')
      : followsClaudeArchive()
        ? L('Sessions with no conversation for {0} day(s) (the Claude Code setting "Archive Inactive Sessions") and sessions you archived here.', autoArchiveDays())
        : L('Sessions with no conversation for {0} day(s) and sessions you archived here.', autoArchiveDays()),
    // 단추의 숫자는 이 폴더에서 열려 있는 세션 수(머리말의 작업·멈춤·쉼 합과 같다). 다른 폴더는 설명에만 적는다
    phone: phoneTip(),
    openHere: mine.filter((s) => s.alive).length,
    openElsewhere: groups.reduce((n, [, items]) => n + items.filter((s) => s.alive).length, 0),
    mine: mine.filter(free).map(rowOf),
    noneHere: mine.filter(free).length || teams.length ? '' : L('No sessions in this folder'),
    groups: folderGroups.map(([key, items]) => ({
      key,
      desc: groupDescription(items, false),
      waiting: items.some((s) => s.alive && s.status === 'waiting'),
      tip: L('{0} session(s) from another folder ({1}). Expand to see them.\nOpening a conversation brings up the VS Code window of that folder and opens it there.', items.length, key),
      rows: items.map(rowOf),
    })),
  };
}

function nonce() {
  let s = '';
  const c = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) s += c[Math.floor(Math.random() * c.length)];
  return s;
}

class SessionsWebview {
  constructor() {
    this.view = undefined;
    this.ready = false;
  }

  resolveWebviewView(view) {
    this.view = view;
    sessionsView = view;
    this.ready = false;
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.html = sessionsHtml(view.webview);
    view.webview.onDidReceiveMessage((m) => {
      if (!m || typeof m !== 'object') return;
      if (m.type === 'ready') { this.ready = true; rebuildSessions(); }
      else if (m.type === 'open' && typeof m.sid === 'string') openClaudeSession(m.sid);
      else if (m.type === 'reveal' && typeof m.sid === 'string') revealSession(m.sid);
      else if (m.type === 'new') newSession();
      else if (m.type === 'newModel') newClaudeSessionWithModel();
      else if (m.type === 'orchGroup' && typeof m.team === 'string') toggleGroupOrch(m.team);
      else if (m.type === 'overlap' && typeof m.sid === 'string') showOverlaps(m.sid);
      else if (m.type === 'review' && typeof m.sid === 'string') openSessionChanges(m.sid);
      else if (m.type === 'archive' && typeof m.sid === 'string') setArchived(m.sid, true);
      else if (m.type === 'handoff' && typeof m.sid === 'string') startHandoff(m.sid);
      else if (m.type === 'unarchive' && typeof m.sid === 'string') setArchived(m.sid, false);
      else if (m.type === 'pickArchive') pickArchiveAfter();
      else if (m.type === 'rename' && typeof m.sid === 'string') renameSession(m.sid);
      else if (m.type === 'share' && typeof m.sid === 'string') shareConversation(m.sid);
      else if (m.type === 'searchText' && typeof m.q === 'string') searchConversations(m.q);
      else if (m.type === 'group' && typeof m.sid === 'string') addToGroup(m.sid);
      else if (m.type === 'ungroup' && typeof m.sid === 'string') removeFromGroup(m.sid);
      else if (m.type === 'role' && typeof m.sid === 'string') setSessionRole(m.sid);
      else if (m.type === 'board' && typeof m.team === 'string') openGroupBoard(m.team);
      else if (m.type === 'renameGroup' && typeof m.team === 'string') renameGroup(m.team);
      else if (m.type === 'deleteGroup' && typeof m.team === 'string') deleteGroup(m.team);
      else if (m.type === 'phone') phoneBoardPair();
      else if (m.type === 'boardPc') phoneBoardOpen();
    });
    view.onDidChangeVisibility(() => { if (view.visible) { requestScan(false); this.post(); } });
    view.onDidDispose(() => { if (this.view === view) { this.view = undefined; sessionsView = null; this.ready = false; } });
    requestScan(!loaded);
  }

  post() {
    if (!this.view || !this.ready) return;
    this.view.webview.postMessage({ type: 'render', payload: sessionsPayload() });
  }
}

const sessionsWebview = new SessionsWebview();

// "대화 크기" 상태 표시줄 항목(사용량 바로 오른쪽): 지금 열려 있는 세션 중 가장 찬 값만 보이고, 마우스를 올리면 세션마다 표.
// 끝난 세션은 뺀다 — 옛 기준(예: 40만) 시절에 끝난 대화를 지금 기준(30만)과 비교하면 195%처럼 잘못 경고한다.
// 누르면 많이 찬 순으로 골라 그 세션을 연다.
let contextItem = null;
let contextShown = '';
function contextPayload() {
  // 기본은 이 창의 작업 폴더에서 연 세션만(설정 contextSizeScope = all이면 다른 폴더도). 폴더를 안 연 창은 inWorkspace가 모두 참
  const all = cfg().contextSizeScope === 'all';
  const rows = !cfg().contextSize ? [] : sessionsModel.filter((s) => s.alive && (all || inWorkspace(s))).map((s) => {
    const ctx = contextGauge(ctxOf(s));
    return ctx ? { sid: s.sid, title: s.title, canOpen: canOpenSession(s), folder: inWorkspace(s) ? '' : s.project || '', ctx } : null;
  }).filter(Boolean).sort((a, b) => b.ctx.pct - a.ctx.pct);
  return { rows, hi: rows.filter((r) => r.ctx.level === 'hi').length };
}
const mdCell = (t) => String(t == null ? '' : t).replace(/[\\`*_{}[\]()#+!|<>~-]/g, '\\$&').replace(/\s+/g, ' ');
function updateContextItem() {
  if (!contextItem) return;
  const p = contextPayload();
  if (!p.rows.length) { if (contextShown) { contextItem.hide(); contextShown = ''; } return; }
  const top = p.rows[0].ctx;
  const text = '$(comment-discussion) ' + (top.compacted ? L('Compacted') : (top.estimated ? '~' : '') + top.pct + '%');
  // 막대 글자(█░)는 85번 글꼴에서 길이가 다 같아 보였다(0.43.2 화면) → 배경색 칸으로 그린다.
  // VS Code 마우스 올림은 span style 중 background-color(테마 색 var(--vscode-…))만 남기므로 그 형식만 쓴다.
  const bar = (r) => {
    const n = Math.max(0, Math.min(20, Math.round(r.ctx.pct / 5)));
    const fill = r.ctx.level === 'hi' ? 'var(--vscode-charts-yellow)' : 'var(--vscode-progressBar-background)';
    const seg = (color, k) => k ? `<span style="background-color:${color};">${'&nbsp;'.repeat(k)}</span>` : '';
    return seg(fill, n) + seg('var(--vscode-scrollbarSlider-background)', 20 - n);
  };
  // 창을 확대하면 표 폭이 좁아져 막대 뒤 %와 '253k / 300k'가 줄바꿈됐다(0.43.3 화면) → 숫자 칸 안의 띄어쓰기는 &nbsp;
  const nb = (t) => String(t).replace(/ /g, '&nbsp;');
  let md = '**' + L('Conversation size') + '** — ' + L('open sessions against their auto-compact point') + '\n\n'
    // 막대와 %를 따로 두고 % 칸을 오른쪽 정렬: 한 자리 %·굵은 %가 섞여도 숫자 끝이 맞는다(0.43.4 화면). 글자 칸은 머리줄까지 왼쪽 정렬
    + `| ${L('Session')} | ${nb(L('Full'))} | % | ${nb(L('Used / point'))} |\n|:--|:--|--:|--:|\n`;
  for (const r of p.rows) md += `| ${mdCell(r.title)}${r.folder ? ' · ' + mdCell(r.folder) : ''} | ${bar(r)} | ${r.ctx.compacted ? '' : (r.ctx.estimated ? '~' : '') + (r.ctx.level === 'hi' ? '**' + r.ctx.pct + '%**' : r.ctx.pct + '%')} | ${nb(mdCell(r.ctx.text))} |\n`;
  md += '\n' + L('Click to pick one and open it.') + '  \n' + L('Where each point comes from: hover the session row in the Sessions view.');
  const key = text + '\u0000' + md + '\u0000' + p.hi;
  if (key === contextShown) return;
  contextShown = key;
  contextItem.text = text;
  contextItem.backgroundColor = p.hi ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  const tip = new vscode.MarkdownString(md);
  tip.isTrusted = false;
  tip.supportHtml = true; // 막대 span만 쓴다. 세션 이름은 mdCell이 <>를 글자로 막는다
  contextItem.tooltip = tip;
  contextItem.show();
}
async function pickContextSession() {
  const p = contextPayload();
  if (!p.rows.length) return;
  const pick = await vscode.window.showQuickPick(p.rows.map((r) => ({ label: r.title, description: (r.ctx.compacted ? '' : r.ctx.pct + '% · ') + r.ctx.text + (r.folder ? ' · ' + r.folder : ''), sid: r.sid })), { placeHolder: L('Open a session (fullest first)') });
  if (pick) openClaudeSession(pick.sid);
}

function sessionsHtml(webview) {
  const n = nonce();
  return `<!DOCTYPE html>
<html lang="${isKo() ? 'ko' : 'en'}"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${n}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body { margin: 0; padding: 4px 0; font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: transparent; }
  .row { display: block; padding: 0 8px 0 16px; cursor: pointer; outline: none; }
  .l1 { display: flex; align-items: center; gap: 10px; min-height: 30px; font-size: 13.5px; }
  .sub { display: flex; align-items: center; gap: 8px; margin: -6px 0 0; padding-bottom: 6px; min-height: 15px; font-size: 11.5px; color: var(--vscode-descriptionForeground); }
  .now { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .now.busy { color: var(--vscode-charts-green); }
  .now.waiting { color: var(--vscode-charts-blue); }
  .ds { flex-shrink: 0; display: inline-flex; align-items: center; gap: 4px; font-variant-numeric: tabular-nums; }
  .ds .a { color: var(--vscode-gitDecoration-addedResourceForeground); }
  .ds .d { color: var(--vscode-gitDecoration-deletedResourceForeground); }
  .sq { display: inline-flex; gap: 1px; }
  .sq i { display: inline-block; width: 6px; height: 6px; border-radius: 1px; background: var(--vscode-descriptionForeground); opacity: 0.3; }
  .sq i.a { background: var(--vscode-gitDecoration-addedResourceForeground); opacity: 1; }
  .sq i.d { background: var(--vscode-gitDecoration-deletedResourceForeground); opacity: 1; }
  .legend { display: none; margin: 0 10px 8px; padding: 8px 10px; border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.35))); border-radius: 4px; font-size: 12px; }
  .legend.show { display: block; }
  .legend h4 { margin: 6px 0 4px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--vscode-descriptionForeground); }
  .legend h4:first-child { margin-top: 0; }
  .lg { display: flex; align-items: center; gap: 8px; min-height: 20px; }
  .lg .k { width: 16px; display: inline-flex; justify-content: center; flex-shrink: 0; font-weight: 600; }
  .row:hover { background: var(--vscode-list-hoverBackground); }
  .row:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .row.other { cursor: default; }
  /* 지금 탭에 띄워 둔 대화: 옅은 선택 색 바탕 + 왼쪽 막대(상태 색과 겹치지 않는 중립 색) */
  /* 상태는 줄 왼쪽 3px 색 띠로 보인다(점 대신, 0.61.0): 초록 작업 중·파랑 기다림·주황 방금 끝남·회색 쉼·꺼짐은 띠 없음 */
  .row { box-shadow: inset 3px 0 0 var(--band, transparent); }
  .st-busy { --band: var(--vscode-charts-green); } .st-waiting { --band: var(--vscode-charts-blue); } .st-done { --band: var(--vscode-charts-orange); }
  .st-idle, .st-alive { --band: color-mix(in srgb, var(--vscode-descriptionForeground) 45%, transparent); }
  .band { display: inline-block; width: 3px; height: 14px; border-radius: 1px; background: var(--band, transparent); }
  /* 작업 중 띠는 천천히 깜빡인다: 점을 빼며 사라진 "지금 움직이는 중" 신호를 되살린다(0.61.1) */
  @keyframes bandPulse { 50% { box-shadow: inset 3px 0 0 color-mix(in srgb, var(--vscode-charts-green) 25%, transparent); } }
  .row.st-busy, .band.st-busy { animation: bandPulse 1.6s ease-in-out infinite; }
  .band.st-busy { box-shadow: inset 3px 0 0 var(--vscode-charts-green); background: transparent; }
  .band.st-off { width: 2px; border: 1px dashed var(--vscode-descriptionForeground); opacity: 0.6; }
  /* 탭으로 열린 줄은 배경으로 보이고, 왼쪽 선은 상태 띠가 있으면 그 색을 쓴다 */
  .row.tab, .tabkey { background: var(--vscode-list-inactiveSelectionBackground); box-shadow: inset 3px 0 0 var(--band, color-mix(in srgb, var(--vscode-foreground) 65%, transparent)); }
  .row.tab:hover { background: var(--vscode-list-hoverBackground); }
  .row.tab + .row.tab { margin-top: 2px; } /* 탭으로 열린 줄이 이어져도 한 덩어리로 보이지 않게 */
  .tabkey { display: inline-block; width: 14px; height: 12px; border-radius: 2px; }
  .title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .meta { flex-shrink: 0; font-size: 12px; color: var(--vscode-descriptionForeground); }
  /* 단추는 마우스를 올린 줄에서만 시간 자리에 나온다(평소에는 자리를 차지하지 않아 제목이 덜 잘린다. Claude 세션 목록과 같은 방식) */
  .act { flex-shrink: 0; display: none; align-items: center; justify-content: center; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: var(--vscode-icon-foreground, var(--vscode-foreground)); cursor: pointer; }
  .row:hover .act, .row.under .act, .row:focus-visible .act, .row:has(.act:focus-visible) .act { display: inline-flex; }
  .row:hover .meta, .row.under .meta, .row:focus-visible .meta, .row:has(.act:focus-visible) .meta { display: none; }
  .act:hover { background: var(--vscode-toolbar-hoverBackground); }
  .sact { flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: var(--vscode-descriptionForeground); cursor: pointer; }
  .sact:hover { background: var(--vscode-toolbar-hoverBackground); color: var(--vscode-foreground); }
  details > summary { list-style: none; display: flex; align-items: center; gap: 8px; min-height: 28px; padding: 0 8px 0 10px; cursor: pointer; font-size: 12.5px; color: var(--vscode-descriptionForeground); outline: none; }
  details > summary::-webkit-details-marker { display: none; }
  details > summary:hover { background: var(--vscode-list-hoverBackground); }
  details > summary:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .chev { display: inline-block; width: 10px; transition: transform 0.1s; }
  details[open] > summary .chev { transform: rotate(90deg); }
  /* 폴더 묶음 머리줄은 세션 줄과 한눈에 구별되게: 구역 이름 + 폴더 그림 + 작은 글씨 */
  .sect { margin-top: 10px; padding: 9px 10px 3px; border-top: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.25))); font-size: 11px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--vscode-descriptionForeground); }
  details.grp > summary { min-height: 26px; font-size: 12px; }
  /* 사용자가 만든 그룹: 폴더 묶음보다 눈에 띄게(조금 큰 글씨, 아래 선) */
  details.team { margin-bottom: 4px; }
  details.team > summary { min-height: 30px; font-size: 12.5px; border-bottom: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.25))); }
  details.team > summary .gname { opacity: 1; }
  details.team > summary .tacts { display: none; }
  details.team > summary:hover .tacts, details.team > summary:focus-within .tacts { display: inline-flex; }
  .tag.role { color: var(--vscode-foreground); background: transparent; border: 1px solid var(--vscode-textLink-foreground); flex-shrink: 1; min-width: 0; max-width: 7em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .l1 .title { min-width: 5.5em; } /* 꼬리표가 많아도 제목이 몇 글자는 보이게 */
  .row .tag.role { min-width: 2.6em; }
  .tag.role.board { border-style: dashed; } /* 보드에서 읽은 역할 */
  /* 대장: 그룹에 하나뿐인 고정 지위라 채운 배지로 눈에 띄게 */
  .tag.lead { flex-shrink: 0; display: inline-flex; align-items: center; font-weight: 600; color: var(--vscode-editor-background); background: var(--vscode-charts-yellow, #cca700); }
  .l1 .meta { flex-shrink: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } /* 자리가 모자라면 오른쪽 글자부터 줄인다 */
  details.arch { margin-top: 8px; padding-top: 4px; border-top: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.25))); }
  .gicon { flex-shrink: 0; display: inline-flex; color: var(--vscode-descriptionForeground); }
  .gname { color: var(--vscode-foreground); font-weight: 600; opacity: 0.85; }
  .gcount { flex-shrink: 0; min-width: 18px; padding: 0 6px; font-size: 11px; line-height: 17px; text-align: center; border-radius: 9px; color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); }
  .tag.warn { color: var(--vscode-editorWarning-foreground, #cca700); background: transparent; border: 1px solid var(--vscode-editorWarning-foreground, #cca700); }
  button.tag.warn { font: inherit; font-size: 10.5px; line-height: 13px; cursor: pointer; }
  button.tag.warn:hover { background: color-mix(in srgb, var(--vscode-editorWarning-foreground, #cca700) 15%, transparent); }
  .tag.cold { color: var(--vscode-charts-blue); background: transparent; border: 1px solid var(--vscode-charts-blue); }
  .gauge { flex-shrink: 0; position: relative; width: 44px; height: 5px; border-radius: 3px; overflow: hidden; background: linear-gradient(90deg, transparent calc(33.3% - 1px), var(--vscode-editor-background) calc(33.3% - 1px) 33.3%, transparent 33.3% calc(66.6% - 1px), var(--vscode-editor-background) calc(66.6% - 1px) 66.6%, transparent 66.6%), var(--vscode-widget-border, rgba(128, 128, 128, 0.3)); }
  .gauge i { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 3px; background: var(--vscode-charts-green); }
  .gauge.mid i { background: var(--vscode-charts-yellow); }
  .gauge.hi i { background: var(--vscode-charts-red); }
  .gtext { flex-shrink: 0; font-variant-numeric: tabular-nums; }
  .gtext.hi { color: var(--vscode-charts-red); }
  .gtext.mid { color: var(--vscode-charts-yellow); }
  /* 막대는 셋째 줄에 따로 길게 둔다: 둘째 줄의 "지금 하는 일"이 잘리지 않게(사용자 그림, 0.61.0). 좁으면 단추가 다음 줄로 내려간다 */
  .gline { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; margin-top: -3px; padding-bottom: 6px; font-size: 11.5px; color: var(--vscode-descriptionForeground); }
  .gline .gauge { flex: 1 1 40px; width: auto; min-width: 40px; height: 6px; }
  button.handoff { flex-shrink: 0; margin-left: auto; font: inherit; font-size: 11.5px; line-height: 18px; padding: 0 8px; border: 0; border-radius: 3px; cursor: pointer; white-space: nowrap; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button.handoff:hover { background: var(--vscode-button-hoverBackground); }
  button.handoff.hi { color: #fff; background: color-mix(in srgb, var(--vscode-charts-red) 85%, #000); }
  button.handoff.hi:hover { background: var(--vscode-charts-red); }
  .tag.wt { color: var(--vscode-descriptionForeground); background: transparent; border: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.35)); }
  .gdesc { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bell { width: 8px; height: 8px; border-radius: 50%; background: var(--vscode-charts-blue); flex-shrink: 0; }
  details .row { padding-left: 30px; }
  .msg { padding: 8px 16px; color: var(--vscode-descriptionForeground); font-size: 12.5px; }
  .tag { flex-shrink: 0; font-size: 10.5px; line-height: 15px; padding: 0 5px; border-radius: 3px; color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); }
  .row .act + .act { margin-left: -6px; }
  .bar { display: flex; flex-wrap: wrap; row-gap: 2px; align-items: center; gap: 2px; padding: 2px 8px 6px 8px; }
  /* 글자 없는 단추(찾기·휴대폰·컴퓨터·범례)는 좁게: 휴대폰 보드 단추 둘이 붙어도 좁은 옆 창에서 가로 스크롤이 생기지 않게. 그래도 넘치면 다음 줄로 */
  .bar .btn:not(.new):not(#btnActive) { padding: 0 6px; }
  /* 한 줄에 다 안 들어가면 "새 세션" 글자를 빼고 + 만 남긴다(설명은 마우스를 올리면 보임) */
  .bar.tight #lblNew { display: none; }
  .btn { display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 8px; border: 0; border-radius: 4px; background: transparent; color: var(--vscode-foreground); font: inherit; font-size: 12.5px; cursor: pointer; white-space: nowrap; }
  .btn:hover { background: var(--vscode-toolbar-hoverBackground); }
  .btn:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .btn.new { font-weight: 600; }
  .bar .btn.newModel { padding: 0 3px; margin-left: -4px; }
  .btn.on { background: var(--vscode-inputOption-activeBackground, rgba(0, 120, 212, 0.3)); color: var(--vscode-inputOption-activeForeground, var(--vscode-foreground)); }
  .btn svg { flex-shrink: 0; }
  /* 그룹 오케스트레이션 스위치(그룹 첫 줄): 켜짐은 초록 바탕에 손잡이 오른쪽 + "켜짐", 꺼짐은 회색에 왼쪽 + 흐린 "꺼짐"(아이콘 모양만으로는 티가 안 났다) */
  /* 좁은 창에서 안내 글이 스위치 글자를 눌러 "오케스트레이션"이 세 줄로 깨졌다: 스위치는 줄지 않고, 안내 글이 자리가 없으면 아랫줄로 내려간다 */
  .orchsw { flex: none; white-space: nowrap; display: inline-flex; align-items: center; gap: 6px; height: 22px; padding: 0 6px; border: 0; border-radius: 4px; background: transparent; color: var(--vscode-foreground); font: inherit; cursor: pointer; }
  .orchsw:hover { background: var(--vscode-toolbar-hoverBackground); }
  .orchsw:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .orchsw[disabled] { cursor: default; opacity: .6; }
  .orchsw.mini { height: 20px; padding: 0 4px; gap: 4px; font-size: 11.5px; }
  details.team > summary .gname { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  .sw { position: relative; flex-shrink: 0; box-sizing: border-box; width: 28px; height: 16px; border-radius: 8px; border: 1px solid var(--vscode-descriptionForeground, #8b8b8b); transition: background .15s, border-color .15s; }
  .sw::after { content: ''; position: absolute; top: 50%; left: 2px; width: 10px; height: 10px; margin-top: -5px; border-radius: 50%; background: var(--vscode-descriptionForeground, #8b8b8b); transition: left .15s; }
  .orchsw[aria-pressed="true"] .sw { background: var(--vscode-charts-green, #3fb950); border-color: var(--vscode-charts-green, #3fb950); }
  .orchsw[aria-pressed="true"] .sw::after { left: 14px; background: #fff; }
  .orchsw[aria-pressed="true"] b { color: var(--vscode-charts-green, #3fb950); }
  .orchsw[aria-pressed="false"] { color: var(--vscode-descriptionForeground); }
  .spacer { flex: 1; }
  .search { display: none; padding: 0 10px 6px; }
  .search.show { display: block; }
  .search input { width: 100%; box-sizing: border-box; height: 26px; padding: 0 8px; border: 1px solid var(--vscode-input-border, transparent); border-radius: 3px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); font: inherit; font-size: 12.5px; outline: none; }
  .search input:focus { border-color: var(--vscode-focusBorder); }
  .deep { display: block; width: 100%; box-sizing: border-box; margin: 4px 0 0; padding: 3px 8px; border: 0; border-radius: 3px; background: none; color: var(--vscode-textLink-foreground); font: inherit; font-size: 12px; text-align: left; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .deep:hover, .deep:focus { background: var(--vscode-list-hoverBackground); outline: none; }
  .deep[hidden] { display: none; } /* display: block이 hidden 속성을 이기므로 따로 숨긴다(칸을 비워도 옛 글자로 남던 문제) */
  @media (prefers-reduced-motion: reduce) { .sw, .sw::after { transition: none; } .row.st-busy, .band.st-busy { animation: none; } }
</style></head>
<body>
<div class="bar" id="topBar">
  <button class="btn new" id="btnNew"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M8 3v10M3 8h10"/></svg><span id="lblNew"></span></button>
  <button class="btn newModel" id="btnNewModel"><svg width="10" height="14" viewBox="0 0 10 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="m2 6.5 3 3 3-3"/></svg></button>
  <span class="spacer"></span>
  <button class="btn" id="btnActive" aria-pressed="false"><svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor"><path d="M9.5 1 3 9h4.2L6.5 15 13 7H8.8z"/></svg><span id="lblActive"></span></button>
  <button class="btn" id="btnSearch"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3.5 3.5"/></svg></button>
  <button class="btn" id="btnPhone" hidden><svg width="13" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><rect x="4" y="1.5" width="8" height="13" rx="1.6"/><path d="M7 12.2h2"/></svg></button>
  <button class="btn" id="btnBoardPc" hidden><svg width="15" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="1.5" y="2.5" width="13" height="8.5" rx="1.2"/><path d="M6 14h4M8 11v3"/></svg></button>
  <button class="btn" id="btnLegend" aria-pressed="false"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="8" cy="8" r="6.2"/><path d="M6.3 6.2a1.8 1.8 0 1 1 2.5 1.7c-.5.2-.8.6-.8 1.1v.5"/><circle cx="8" cy="11.6" r=".4" fill="currentColor"/></svg></button>
</div>
<div class="search" id="searchBox"><input id="q" type="text" autocomplete="off" spellcheck="false"><button class="deep" id="deep" type="button" hidden></button></div>
<div class="legend" id="legend"></div>
<div id="root" role="list"></div>
<script nonce="${n}">
(function () {
  const vscode = acquireVsCodeApi();
  const saved = vscode.getState() || { open: {} };
  const root = document.getElementById('root');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><path d="M2.5 4h7M2.5 8h5M2.5 12h3"/><circle cx="11" cy="10.5" r="2.6"/><path d="m13 12.5 1.6 1.6"/></svg>';
  let strings = {};
  let last = null;
  saved.active = !!saved.active;
  saved.q = saved.q || '';
  const btnNew = document.getElementById('btnNew');
  const btnActive = document.getElementById('btnActive');
  const btnSearch = document.getElementById('btnSearch');
  const box = document.getElementById('searchBox');
  const q = document.getElementById('q');
  const deep = document.getElementById('deep');
  q.value = saved.q;
  // 제목 거르기 칸 아래: 같은 낱말로 대화 내용·AI 답까지 찾기(Enter와 같다)
  const showDeep = () => { const v = q.value.trim(); deep.hidden = !v; if (v) deep.textContent = String(strings.searchDeep || '').replace('{0}', v); };
  deep.addEventListener('click', () => { const v = q.value.trim(); if (v) vscode.postMessage({ type: 'searchText', q: v }); });
  if (saved.searchOpen) box.classList.add('show');
  const save = () => vscode.setState(saved);
  btnNew.addEventListener('click', () => vscode.postMessage({ type: 'new' }));
  const btnNewModel = document.getElementById('btnNewModel');
  btnNewModel.addEventListener('click', () => vscode.postMessage({ type: 'newModel' }));
  btnActive.addEventListener('click', () => { saved.active = !saved.active; save(); if (last) render(last); });
  btnSearch.addEventListener('click', () => {
    saved.searchOpen = !box.classList.contains('show');
    box.classList.toggle('show', saved.searchOpen);
    if (saved.searchOpen) q.focus(); else { q.value = ''; saved.q = ''; showDeep(); if (last) render(last); }
    save();
  });
  q.addEventListener('input', () => { saved.q = q.value; save(); showDeep(); if (last) render(last); });
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter' && q.value.trim()) { vscode.postMessage({ type: 'searchText', q: q.value.trim() }); return; } if (e.key === 'Escape') { q.value = ''; saved.q = ''; saved.searchOpen = false; box.classList.remove('show'); save(); showDeep(); if (last) render(last); } });
  const reviewIcon = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><path d="M4.5 1.5h5l2.5 2.5v6.5h-7.5z"/><path d="M2.5 4v10.5h7"/><path d="M6.5 6h3.5M6.5 8.3h3.5"/></svg>';
  // 변경 규모: +줄 −줄과 다섯 칸 막대(초록=추가, 빨강=삭제 비율)
  function diffstat(add, del) {
    if (!add && !del) return '';
    const tot = add + del;
    const green = Math.round((5 * add) / tot);
    const red = Math.min(5 - green, Math.round((5 * del) / tot));
    let sq = '';
    for (let i = 0; i < 5; i++) sq += '<i class="' + (i < green ? 'a' : i < green + red ? 'd' : '') + '"></i>';
    const tip = String(strings.diffTip || '').replace('{1}', add).replace('{2}', del);
    return '<span class="ds" title="' + esc(tip) + '"><span class="a">+' + add + '</span><span class="d">−' + del + '</span><span class="sq">' + sq + '</span></span>';
  }
  const archiveIcon = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" stroke-linecap="round"><path d="M2 3.5h12v3H2z"/><path d="M3 6.5v6h10v-6"/><path d="M6.5 9h3"/></svg>';
  const restoreIcon = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" stroke-linecap="round"><path d="M3 8.5v4h10v-4"/><path d="M8 10V2.5"/><path d="M5.5 5 8 2.5 10.5 5"/></svg>';
  const folderIcon = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"><path d="M1.5 4.5v8h13v-6.5h-6l-1.5-1.5z"/></svg>';
  const pencilIcon = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" stroke-linecap="round"><path d="M11 2.5 13.5 5 5.5 13H3v-2.5z"/><path d="M9.5 4 12 6.5"/></svg>';
  const crownIcon = '<svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor" style="margin-right:3px;vertical-align:-1px"><path d="M1.5 4.5 5 8l3-5 3 5 3.5-3.5L13 12.5H3z"/><rect x="3" y="13.2" width="10" height="1.6" rx=".5"/></svg>';
  const teamIcon = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><circle cx="5.5" cy="6" r="2.2"/><circle cx="11" cy="6.5" r="1.8"/><path d="M1.8 13c.4-2.3 1.9-3.6 3.7-3.6s3.3 1.3 3.7 3.6"/><path d="M9.6 10.3c.5-.4 1-.6 1.6-.6 1.4 0 2.5 1 2.9 3"/></svg>';
  const groupAddIcon = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><circle cx="6" cy="6" r="2.3"/><path d="M2 13c.4-2.3 2-3.6 4-3.6 1 0 1.9.3 2.6.9"/><path d="M12 9v5M9.5 11.5h5"/></svg>';
  const groupOutIcon = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><circle cx="6" cy="6" r="2.3"/><path d="M2 13c.4-2.3 2-3.6 4-3.6 1 0 1.9.3 2.6.9"/><path d="M9.5 11.5h5"/></svg>';
  const tagIcon = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><path d="M2 2.5h5.5L14 9l-5 5-6.5-6.5z"/><circle cx="5.2" cy="5.7" r="1"/></svg>';
  const boardIcon = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="11" rx="1"/><path d="M2 6h12M6.5 6v7.5"/></svg>';
  const trashIcon = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.7 9h6.6l.7-9"/></svg>';
  const linkIcon = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.2-2.2a2.6 2.6 0 0 0-3.7-3.7l-.9.9"/><path d="M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.3 9a2.6 2.6 0 0 0 3.7 3.7l.9-.9"/></svg>';
  const gearIcon = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2 1.3"/></svg>';
  function row(r, inArchive) {
    const btn = (act, label, svg) => '<button class="act" data-act="' + act + '" data-sid="' + esc(r.sid) + '" title="' + esc(label) + '" aria-label="' + esc(label) + '">' + svg + '</button>';
    // 보는 기간 안에 바꾼 파일이 없는 세션에는 파일 단추를 두지 않는다(단추가 많다는 사용자 의견, 12-15)
    const acts = (r.team ? btn('role', strings.setRole, tagIcon) + btn('ungroup', strings.removeFromGroup, groupOutIcon) : btn('group', strings.addToGroup, groupAddIcon))
      + btn('rename', strings.rename, pencilIcon)
      + btn('share', strings.share, linkIcon)
      + (inArchive ? '' : r.files ? btn('review', strings.review, reviewIcon) + btn('reveal', strings.showChanges, icon) : '')
      + (inArchive ? btn('unarchive', strings.unarchive, restoreIcon) : btn('archive', strings.archive, archiveIcon));
    const ds = diffstat(r.add || 0, r.del || 0);
    // 둘째 줄: 지금 하는 일(작업 중·기다림일 때)과 변경 규모. 둘 다 없으면 한 줄짜리
    const compact = !!(last && last.compact);
    // 셋째 줄: 대화 크기 막대와 넘기기 단추(마우스를 올려야 보이는 다른 단추와 달리 늘 보인다). 300px 옆 창에서 막대 옆 한 줄에 들도록 단추 글은 짧게, 긴 설명은 툴팁에.
    // 짧게 보기에서도 넘기기 단추가 있으면 둔다
    const hand = r.handoff ? '<button class="handoff' + (r.gauge && r.gauge.level === 'hi' ? ' hi' : '') + '" data-act="handoff" data-sid="' + esc(r.sid) + '" title="' + esc(strings.handoffTip) + '">' + esc(strings.handoff) + '</button>' : '';
    const gline = r.gauge && (!compact || hand) ? '<div class="gline"><span class="gauge ' + esc(r.gauge.level) + '" title="' + esc(r.ctx ? r.ctx.tip : '') + '"><i style="width:' + Number(r.gauge.w) + '%"></i></span><span class="gtext ' + esc(r.gauge.level) + '">' + esc(r.gauge.text) + '</span>' + hand + '</div>' : '';
    const sub = !compact && (r.now || ds) ? '<div class="sub"><span class="now ' + esc(r.state) + '">' + esc(r.now) + '</span>' + ds + '</div>' : '';
    return '<div class="row st-' + esc(r.state) + (r.canOpen ? '' : ' other') + (r.tab ? ' tab' : '') + '" role="listitem" tabindex="0" data-sid="' + esc(r.sid) + '" data-open="' + (r.canOpen ? '1' : '') + '" title="' + esc(r.tip) + '">'
      + '<div class="l1"><span class="title">' + esc(r.title) + '</span>'
      + (r.lead ? '<span class="tag lead" title="' + esc(strings.leadTip + (r.role ? ' · ' + r.role : '')) + '">' + crownIcon + esc(strings.leadName) + '</span>' : '')
      // 좁은 옆 창에서는 대장 줄의 다른 역할을 배지 설명으로만(제목 자리를 남긴다). 보드에는 둘 다 나온다
      + (r.role && !r.lead ? '<span class="tag role' + (r.roleFromBoard ? ' board' : '') + '" title="' + esc(r.roleFromBoard ? strings.roleFromBoard : strings.setRole) + '">' + esc(r.role) + '</span>' : '')
      + (r.codex ? '<span class="tag">Codex</span>' : '')
      + (r.cold ? '<span class="tag cold" title="' + esc(strings.coldTip) + '">' + esc(strings.cold) + '</span>' : '')
      + (r.overlap ? '<button class="tag warn" data-act="overlap" data-sid="' + esc(r.sid) + '" title="' + esc(String(strings.overlapTip || '').replace('{0}', r.overlap)) + '">⚠ ' + r.overlap + '</button>' : '')
      + (inArchive && r.folder ? '<span class="tag">' + esc(r.folder) + '</span>' : '')
      + (r.worktree ? '<span class="tag wt" title="' + esc(String(strings.worktreeTip || '').replace('{0}', r.worktree)) + '">worktree</span>' : '')
      + '<span class="meta">' + esc(r.meta) + '</span>' + acts + '</div>' + sub + gline + '</div>';
  }
  // 색 범례(? 단추)
  const legendBox = document.getElementById('legend');
  const btnLegend = document.getElementById('btnLegend');
  if (saved.legendOpen) legendBox.classList.add('show');
  btnLegend.addEventListener('click', () => {
    saved.legendOpen = !legendBox.classList.contains('show');
    legendBox.classList.toggle('show', saved.legendOpen);
    btnLegend.classList.toggle('on', saved.legendOpen);
    btnLegend.setAttribute('aria-pressed', String(saved.legendOpen));
    save();
  });
  function renderLegend() {
    const s = strings;
    const lg = (k, text) => '<div class="lg"><span class="k">' + k + '</span><span>' + esc(text) + '</span></div>';
    const mark = (ch, v) => '<span style="color:var(--vscode-gitDecoration-' + v + ')">' + ch + '</span>';
    legendBox.innerHTML = '<h4>' + esc(s.lgSessions) + '</h4>'
      + lg('<span class="band st-busy"></span>', s.lgBusy) + lg('<span class="band st-waiting"></span>', s.lgWaiting) + lg('<span class="band st-done"></span>', s.lgDone)
      + lg('<span class="band st-idle"></span>', s.lgIdle) + lg('<span class="band st-off"></span>', s.lgOff) + lg('<span class="tabkey"></span>', s.lgTab)
      + '<h4>' + esc(s.lgRow) + '</h4>'
      + lg('<span style="color:var(--vscode-charts-green)">&#9656;</span>', s.lgNow) + lg('<span class="sq"><i class="a"></i><i class="d"></i></span>', s.lgDiff)
      + lg('<span class="gauge hi"><i style="width:70%"></i></span>', s.lgGauge) + lg('<span class="tag cold">' + esc(s.cold) + '</span>', s.lgCold)
      + '<h4>' + esc(s.lgFiles) + '</h4>'
      + lg(mark('A', 'addedResourceForeground'), s.lgA) + lg(mark('M', 'modifiedResourceForeground'), s.lgM)
      + lg(mark('D', 'deletedResourceForeground'), s.lgD) + lg(mark('?', 'ignoredResourceForeground'), s.lgQ);
    btnLegend.title = s.legend || '';
    btnLegend.setAttribute('aria-label', s.legend || '');
    btnLegend.classList.toggle('on', !!saved.legendOpen);
  }
  // 휴대폰 보드가 이 컴퓨터에서 켜져 있으면 단추가 보인다(누르면 휴대폰 연결 링크)
  const btnPhone = document.getElementById('btnPhone');
  btnPhone.addEventListener('click', () => vscode.postMessage({ type: 'phone' }));
  // 같은 보드를 이 컴퓨터 브라우저로 열기
  const btnBoardPc = document.getElementById('btnBoardPc');
  btnBoardPc.addEventListener('click', () => vscode.postMessage({ type: 'boardPc' }));
  // 머리 단추가 두 줄로 넘어가면 "새 세션" 글자를 뺀다(옆 창 폭·언어·휴대폰 보드 단추 수에 따라). 재기 전에 글자를 다시 보여 넓을 때 되돌린다
  const topBar = document.getElementById('topBar');
  function fitBar() {
    topBar.classList.remove('tight');
    const shown = Array.from(topBar.querySelectorAll('.btn')).filter((b) => !b.hidden);
    if (shown.length > 1 && shown[shown.length - 1].offsetTop > shown[0].offsetTop + 2) topBar.classList.add('tight');
  }
  window.addEventListener('resize', fitBar);
  function render(p) {
    last = p;
    strings = p.strings || {};
    renderLegend();
    btnPhone.hidden = !p.phone;
    if (p.phone) { btnPhone.title = p.phone; btnPhone.setAttribute('aria-label', p.phone); }
    btnBoardPc.hidden = !p.phone;
    if (p.phone) { btnBoardPc.title = strings.boardPc || ''; btnBoardPc.setAttribute('aria-label', strings.boardPc || ''); }
    document.getElementById('lblNew').textContent = strings.newSession || '';
    btnNew.title = strings.newSessionTip || strings.newSession || '';
    btnNewModel.title = strings.newModelTip || '';
    btnNewModel.setAttribute('aria-label', strings.newModelTip || '');
    requestAnimationFrame(fitBar); // "열린 세션 · N" 글자 등 이 그리기에서 바뀌는 것까지 다 들어간 뒤에 잰다
    btnSearch.title = strings.search || '';
    btnSearch.setAttribute('aria-label', strings.search || '');
    q.placeholder = strings.searchHint || strings.search || '';
    showDeep();
    if (p.message) { document.getElementById('lblActive').textContent = strings.active || ''; root.innerHTML = '<div class="msg" title="' + esc(p.detail) + '">' + esc(p.message) + '</div>'; return; }
    document.getElementById('lblActive').textContent = (strings.active || '') + ' · ' + (p.openHere || 0);
    btnActive.title = String(strings.activeTip || '').replace('{0}', p.openHere || 0).replace('{1}', p.openElsewhere || 0);
    btnActive.classList.toggle('on', saved.active);
    btnActive.setAttribute('aria-pressed', String(saved.active));
    const needle = saved.q.trim().toLowerCase();
    const hay = (r) => [r.title, r.role, r.lead ? strings.leadName : '', r.folder, r.worktree, r.codex ? 'codex' : ''].filter(Boolean).join(' ').toLowerCase();
    const keep = (r) => (!saved.active || r.alive) && (!needle || hay(r).includes(needle));
    const filtering = saved.active || !!needle;
    const mine = (p.mine || []).filter(keep);
    let h = '';
    let shown = 0;
    // 사용자가 만든 그룹(맨 위, 처음에는 펼침)
    const sbtn = (act, label, svg, id) => '<button class="sact" data-act="' + act + '" data-team="' + esc(id) + '" title="' + esc(label) + '" aria-label="' + esc(label) + '">' + svg + '</button>';
    for (const t of p.teams || []) {
      // 그룹 이름이 맞으면 그 그룹의 세션을 모두 보여 준다
      const rows = needle && String(t.name || '').toLowerCase().includes(needle) ? t.rows.filter((r) => !saved.active || r.alive) : t.rows.filter(keep);
      if (filtering && !rows.length) continue;
      shown += rows.length;
      const key = 'team:' + t.id;
      const open = needle ? rows.length > 0 : saved.open[key] !== false;
      h += '<details class="grp team" data-key="' + esc(key) + '"' + (open ? ' open' : '') + '><summary title="' + esc(String(strings.teamTip || '').replace('{0}', t.total) + (t.tokTip ? '\\n' + t.tokTip : '')) + '"><span class="chev">›</span>'
        + '<span class="gicon">' + teamIcon + '</span>' + (t.waiting ? '<span class="bell"></span>' : '') + '<span class="gname">' + esc(t.name) + '</span>' + '<span class="gdesc">' + esc(t.desc) + '</span>'
        + '<span class="tacts">' + sbtn('renameGroup', strings.renameGroup, pencilIcon, t.id) + sbtn('deleteGroup', strings.deleteGroup, trashIcon, t.id) + '</span>'
        + '<button class="orchsw mini" data-act="orchGroup" data-team="' + esc(t.id) + '" aria-pressed="' + (t.orch ? 'true' : 'false') + '" title="' + esc(t.hasLead || t.orch ? strings.orchTip + (t.orch ? '\\n' + String(strings.orchWorkers || '').replace('{0}', t.workers) : '') : strings.orchNoLead) + '" aria-label="' + esc(strings.orch) + '">' + (t.orch && t.workers ? '<b>' + esc(t.workers) + '</b>' : '') + '<span class="sw"></span></button>'
        + sbtn('board', strings.openBoard, boardIcon, t.id) + '</summary>'
        + (rows.length ? rows.map((r) => row(r, false)).join('') : '<div class="msg">' + esc(strings.teamEmpty) + '</div>') + '</details>';
    }
    if ((p.teams || []).length && mine.length) h += '<div class="sect">' + esc(strings.thisFolder) + '</div>';
    h += mine.map((r) => row(r, false)).join('');
    if (p.noneHere && !filtering) h += '<div class="msg">' + esc(p.noneHere) + '</div>';
    shown += mine.length;
    let sect = false;
    for (const g of p.groups || []) {
      const rows = g.rows.filter(keep);
      if (filtering && !rows.length) continue;
      shown += rows.length;
      const open = needle ? rows.length > 0 : !!saved.open[g.key];
      if (!sect) { sect = true; h += '<div class="sect">' + esc(strings.otherFolders) + '</div>'; }
      h += '<details class="grp" data-key="' + esc(g.key) + '"' + (open ? ' open' : '') + '><summary title="' + esc(g.tip) + '"><span class="chev">›</span>'
        + '<span class="gicon">' + folderIcon + '</span>' + (g.waiting ? '<span class="bell"></span>' : '') + '<span class="gname">' + esc(g.key) + '</span><span class="gdesc">' + esc(g.desc) + '</span></summary>'
        + rows.map((r) => row(r, false)).join('') + '</details>';
    }
    // 보관함: 맨 아래 접힌 묶음. "실행 중만" 필터에서는 숨기고, 검색하면 맞는 것이 있을 때 펼친다
    const arch = saved.active ? [] : (p.archived || []).filter((r) => !needle || String(r.title).toLowerCase().includes(needle));
    if (arch.length) {
      shown += arch.length;
      h += '<details class="grp arch" data-key="__archived"' + ((needle || saved.open.__archived) ? ' open' : '') + '><summary title="' + esc(p.archivedTip || '') + '"><span class="chev">›</span><span class="gicon">' + archiveIcon + '</span><span class="gname">'
        + esc(strings.archivedTitle) + '</span><span class="gdesc"></span><span class="gcount">' + arch.length + '</span>'
        + '<button class="sact" data-act="pickArchive" title="' + esc(strings.archiveRule) + '" aria-label="' + esc(strings.archiveRule) + '">' + gearIcon + '</button></summary>'
        + arch.map((r) => row(r, true)).join('') + '</details>';
    }
    if (filtering && !shown) h = '<div class="msg">' + esc(strings.noMatch) + '</div>';
    if (p.reading) h += '<div class="msg">' + esc(p.reading) + '</div>';
    root.innerHTML = h;
    markUnder();
  }
  // 마우스를 가만히 두고 목록이 다시 그려지면 브라우저가 :hover를 늦게 바꾼다. 그 사이 보관을 이어 누르면 단추가 숨어 있어
  // 줄이 눌리고 대화가 열렸다(0.63.2까지). 그래서 마지막 마우스 자리의 줄에 직접 표시하고, 마우스가 움직이면 :hover에 맡긴다.
  let mouse = null;
  // 목록이 짧아져 스크롤 막대가 사라지면 단추가 옆으로 밀려 같은 자리 클릭이 줄에 닿는다. 방금 단추를 누른 자리의 줄 클릭은 대화를 열지 않는다
  let pressedAt = null;
  const clearUnder = () => root.querySelectorAll('.row.under').forEach((r) => r.classList.remove('under'));
  function markUnder() {
    clearUnder();
    const el = mouse && document.elementFromPoint(mouse.x, mouse.y);
    const r = el && el.closest('.row');
    if (r) r.classList.add('under');
  }
  root.addEventListener('mousemove', (e) => { mouse = { x: e.clientX, y: e.clientY }; clearUnder(); });
  document.documentElement.addEventListener('mouseleave', () => { mouse = null; pressedAt = null; clearUnder(); });
  root.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (btn) { pressedAt = { x: e.clientX, y: e.clientY }; e.stopPropagation(); e.preventDefault(); vscode.postMessage({ type: btn.dataset.act, sid: btn.dataset.sid, team: btn.dataset.team }); return; }
    if (pressedAt && Math.abs(e.clientX - pressedAt.x) < 5 && Math.abs(e.clientY - pressedAt.y) < 5) return;
    pressedAt = null;
    const r = e.target.closest('.row');
    if (r && r.dataset.open) vscode.postMessage({ type: 'open', sid: r.dataset.sid });
  });
  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const r = e.target.closest && e.target.closest('.row');
    if (r && r === e.target && r.dataset.open) vscode.postMessage({ type: 'open', sid: r.dataset.sid });
  });
  root.addEventListener('toggle', (e) => {
    const d = e.target;
    if (d && d.tagName === 'DETAILS' && !saved.q.trim()) { saved.open[d.dataset.key] = d.open; vscode.setState(saved); }
  }, true);
  window.addEventListener('message', (e) => { if (e.data && e.data.type === 'render') render(e.data.payload); });
  vscode.postMessage({ type: 'ready' });
})();
</script></body></html>`;
}

function sidOf(arg) {
  if (typeof arg === 'string') return arg;
  return arg && arg.s ? arg.s.sid : null;
}

function inWorkspace(s) {
  const folders = vscode.workspace.workspaceFolders || [];
  if (!s.cwd || !folders.length) return true;
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const cwd = norm(s.cwd);
  return folders.some((f) => { const r = norm(f.uri.fsPath); return cwd === r || cwd.startsWith(r + path.sep); });
}

// Codex 대화 열기.
// ① Codex 확장(openai.chatgpt)이 깔려 있으면 그 패널에서 바로 연다. 확장의 URI 처리기가 `<scheme>://openai.chatgpt/local/<대화 ID>`를
//    받으면 그 대화 화면으로 이동한다(26.1111 기준 경로 /local/:conversationId, ID는 UUID 모양만 받음).
// ② 확장이 없거나 열지 못하면 터미널에서 Codex CLI로 이어 연다(codex resume <id>). 터미널은 그 세션의 작업 폴더에서 열린다.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const codexId = (sid) => String(sid || '').replace(/^codex:/, '');
let codexCli = null; // true로 확인된 뒤에만 기억한다(나중에 설치할 수 있으므로 "없음"은 기억하지 않음)
function hasCodexCli() {
  if (codexCli) return Promise.resolve(true);
  if (codexCli === false && hasCodexCli.fixed) return Promise.resolve(false); // 시험에서 고정한 값
  return new Promise((resolve) => {
    execFile('codex', ['--version'], { timeout: 5000 }, (err) => { codexCli = !err; resolve(!err); });
  });
}
async function openCodexSession(s) {
  const id = codexId(s.sid);
  // 명령 줄·주소에 넣는 값이라 UUID 모양일 때만 쓴다
  if (!UUID_RE.test(id)) return vscode.window.showInformationMessage(L('"{0}" is a Codex session. Open it from Codex.', s.title));
  if (vscode.extensions && vscode.extensions.getExtension && vscode.extensions.getExtension('openai.chatgpt')) {
    try {
      const ok = await vscode.env.openExternal(vscode.Uri.parse(`${vscode.env.uriScheme || 'vscode'}://openai.chatgpt/local/${id}`));
      if (ok !== false) return;
    } catch { /* 아래 터미널로 */ }
  }
  if (!(await hasCodexCli())) return vscode.window.showInformationMessage(L('The Codex CLI ("codex") was not found on this machine, so this Codex session cannot be opened from here.'));
  const cwd = s.cwd && fs.existsSync(s.cwd) ? s.cwd : undefined;
  const term = vscode.window.createTerminal({ name: 'Codex · ' + String(s.title || id).replace(/\s+/g, ' ').slice(0, 24), cwd });
  term.show();
  term.sendText('codex resume ' + id, true);
}

// 프로그램(claude -p·Agent SDK)이 돌린 세션인지 기록 앞부분의 entrypoint로 본다. 이 확장이 만든 세션은 만든 뒤 표시를 바꾸므로 열 때 다시 읽는다
function ranByProgram(s) {
  if (!s.file) return false;
  let fd;
  try {
    fd = fs.openSync(s.file, 'r');
    const buf = Buffer.alloc(65536);
    const m = /"entrypoint":"([^"]*)"/.exec(buf.toString('latin1', 0, fs.readSync(fd, buf, 0, buf.length, 0)));
    return !!m && m[1].startsWith('sdk-');
  } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// Claude Code 탭은 프로그램이 돌린 세션을 목록에서 빼고, ID를 줘도 못 찾아 빈 새 대화를 연다(2.1.354에서 확인).
// 터미널의 claude --resume은 ID를 주면 이런 세션도 이어 연다. 이미 연 터미널이 있으면 그것을 앞으로 가져온다(같은 대화를 두 번 띄우지 않게)
function openInClaudeTerminal(s) {
  if (!s.cwd || !fs.existsSync(s.cwd)) return vscode.window.showInformationMessage(L('The folder of "{0}" is not there anymore: {1}', s.title, s.cwd));
  const shellArgs = ['--resume', s.sid];
  const term = (vscode.window.terminals || []).find((t) => !t.exitStatus && String((t.creationOptions || {}).shellArgs) === String(shellArgs))
    || vscode.window.createTerminal({ name: 'Claude · ' + String(s.title).replace(/\s+/g, ' ').slice(0, 24), cwd: s.cwd, shellPath: claudeBin(), shellArgs });
  return term.show();
}

// Claude Code 세션 목록에서 행을 누를 때와 같은 명령(claude-vscode.editor.open)을 부른다.
// 인자 순서(세션 ID, 첫 프롬프트, 열 위치, 묶음 ID, 전체 편집기, 옵션)는 Claude Code 2.1.322 기준이라 판이 바뀌면 달라질 수 있다.
async function openClaudeSession(arg) {
  const sid = sidOf(arg);
  if (!sid) return;
  const s = raw.find((x) => x.sid === sid) || { sid, title: sid.slice(0, 8) };
  if (s.agent === 'codex' || sid.startsWith('codex:')) return openCodexSession(s);
  if (UUID_RE.test(sid) && ranByProgram(s)) return openInClaudeTerminal(s);
  if (!inWorkspace(s)) return handOff(s);
  try {
    await vscode.commands.executeCommand('claude-vscode.editor.open', sid, undefined, undefined, undefined, true, { programmatic: 'honor-preferred-location' });
  } catch (e) {
    try {
      await vscode.env.openExternal(vscode.Uri.parse(`${vscode.env.uriScheme}://anthropic.claude-code/open?session=${encodeURIComponent(sid)}`));
    } catch {
      vscode.window.showWarningMessage(L('Could not open the Claude conversation: {0}', String((e && e.message) || e)));
    }
  }
}

// ---------- 다른 폴더 세션을 그 폴더 창에서 열기 ----------
// Claude Code는 창에 열린 폴더의 대화만 연다(다른 폴더 대화를 이 창에서 이으면 이 창 폴더에서 일하게 된다).
// 그래서 다른 폴더 세션을 누르면 그 폴더 창을 앞으로 가져오고(없으면 물어본 뒤 새 창), 그 창의 Watchtower가 요청 파일을 읽어 대화를 연다.
// 요청 파일에는 세션 ID·작업 폴더·시각·보낸 창·받을 창만 적는다. 받는 창은 그 폴더가 열린 창일 때만, 2분 안의 요청만, 한 창만(이름 바꾸기로 가져감) 연다.
// 같은 컴퓨터(원격 창이면 같은 서버)의 창끼리 이 확장의 globalStorage 폴더를 같이 쓴다.
const HANDOFF_MS = 2 * 60 * 1000;
const WINDOW_STALE_MS = 30 * 60 * 1000; // 창 기록은 10분마다 다시 쓴다. 30분 넘게 그대로면 꺼진 창으로 본다
let windowEntryAt = 0;

function canOpenSession(s) {
  if (!s) return false;
  if (s.agent === 'codex') return UUID_RE.test(codexId(s.sid));
  return inWorkspace(s) || (!!s.cwd && UUID_RE.test(String(s.sid)));
}

function handoffDir(name) { return ctx && ctx.globalStorageUri ? path.join(ctx.globalStorageUri.fsPath, name) : null; }

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// 이 창이 어떤 폴더를 열었는지 적어 둔다(다른 창이 "그 폴더 창"을 찾을 때 본다). 창마다 확장 프로세스가 따로라 pid로 구분한다
function writeWindowEntry() {
  const dir = handoffDir('windows');
  if (!dir) return;
  const wf = vscode.workspace.workspaceFile;
  try {
    writeJsonAtomic(path.join(dir, process.pid + '.json'), {
      pid: process.pid, at: Date.now(),
      folders: (vscode.workspace.workspaceFolders || []).map((f) => ({ uri: f.uri.toString(), path: f.uri.fsPath })),
      workspaceFile: wf && wf.scheme !== 'untitled' ? wf.toString() : null,
    });
    windowEntryAt = Date.now();
  } catch { /* 못 쓰면 다른 창에서 이 창을 못 찾고, 새 창을 열지 물어볼 뿐이다 */ }
}

function removeWindowEntry() {
  const dir = handoffDir('windows');
  if (dir) try { fs.unlinkSync(path.join(dir, process.pid + '.json')); } catch { /* 없음 */ }
}

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); } };

// cwd를 품은 폴더가 열린 다른 창(가장 안쪽 폴더). 꺼진 창 기록은 지운다
function windowFor(cwd) {
  const dir = handoffDir('windows');
  let names = [];
  try { names = dir ? fs.readdirSync(dir) : []; } catch { return null; }
  const norm = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
  const c = norm(cwd);
  let best = null;
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    const f = path.join(dir, n);
    let w;
    try { w = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    const pid = Number(w && w.pid);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    if (!pidAlive(pid) || !(Date.now() - Number(w.at) < WINDOW_STALE_MS)) { try { fs.unlinkSync(f); } catch { /* 이미 지움 */ } continue; }
    for (const fo of Array.isArray(w.folders) ? w.folders : []) {
      if (!fo || typeof fo.path !== 'string' || typeof fo.uri !== 'string') continue;
      const r = norm(fo.path);
      if ((c === r || c.startsWith(r + path.sep)) && (!best || r.length > best.len)) best = { pid, uri: typeof w.workspaceFile === 'string' && w.workspaceFile ? w.workspaceFile : fo.uri, len: r.length };
    }
  }
  return best;
}

async function handOff(s) {
  const folders = vscode.workspace.workspaceFolders || [];
  if (!s.cwd || !folders.length || !UUID_RE.test(String(s.sid))) {
    return vscode.window.showInformationMessage(L('"{0}" is a session from another folder ({1}). Open it from the Claude list in a VS Code window with that folder open.', s.title, s.project || s.cwd));
  }
  if (!fs.existsSync(s.cwd)) return vscode.window.showInformationMessage(L('The folder of "{0}" is not there anymore: {1}', s.title, s.cwd));
  const win = windowFor(s.cwd);
  let target = null;
  if (win) { try { target = vscode.Uri.parse(win.uri); } catch { target = null; } }
  if (!target) {
    const go = L('Open in a new window');
    const pick = await vscode.window.showInformationMessage(L('No VS Code window has the folder of "{0}" open ({1}). Open that folder in a new window and continue the conversation there?', s.title, s.cwd), go);
    if (pick !== go) return undefined;
    target = vscode.Uri.file(s.cwd).with({ scheme: folders[0].uri.scheme, authority: folders[0].uri.authority }); // 원격 창이면 같은 서버의 폴더로
  }
  try {
    writeJsonAtomic(path.join(handoffDir('open-requests'), s.sid + '.json'), { sid: s.sid, cwd: s.cwd, at: Date.now(), from: process.pid, to: win ? win.pid : null });
  } catch (e) {
    return vscode.window.showWarningMessage(L('Could not open the Claude conversation: {0}', String((e && e.message) || e)));
  }
  // 그 폴더가 이미 열린 창이 있으면 VS Code는 새 창 대신 그 창을 앞으로 가져온다
  return vscode.commands.executeCommand('vscode.openFolder', target, { forceNewWindow: true });
}

// 다른 창이 이 창에 맡긴 대화 열기 요청을 받는다(창이 켜질 때, 앞으로 올 때, 주기 확인 때)
function takeOpenRequests() {
  const dir = handoffDir('open-requests');
  if (!dir || !(vscode.workspace.workspaceFolders || []).length) return;
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    const f = path.join(dir, n);
    const old = () => { try { return Date.now() - fs.statSync(f).mtimeMs > HANDOFF_MS; } catch { return false; } };
    if (!n.endsWith('.json')) { if (old()) try { fs.unlinkSync(f); } catch { /* 없음 */ } continue; } // 쓰다 만 파일·가져간 파일
    let r = null;
    try { r = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { if (old()) try { fs.unlinkSync(f); } catch { /* 없음 */ } continue; }
    const at = Number(r && r.at);
    if (!(Date.now() - at < HANDOFF_MS) || at > Date.now() + 5000 || !UUID_RE.test(String(r.sid)) || typeof r.cwd !== 'string') { try { fs.unlinkSync(f); } catch { /* 다른 창이 지움 */ } continue; }
    if (r.from === process.pid || !inWorkspace({ cwd: r.cwd })) continue;
    if (r.to && r.to !== process.pid && pidAlive(Number(r.to))) continue; // 다른 창에 맡긴 요청(그 창이 꺼졌으면 이 창이 받는다)
    const mine = f + '.' + process.pid + '.taken';
    try { fs.renameSync(f, mine); } catch { continue; } // 다른 창이 먼저 가져갔다
    try { fs.unlinkSync(mine); } catch { /* 없음 */ }
    openClaudeSession(r.sid);
  }
}

// 세션 창의 "+ 새 세션": 설정 newSessionTool로 고른 도구(Claude Code 또는 Codex)의 새 대화
function newSession() {
  return cfg().newSessionTool === 'codex' ? newCodexSession() : newClaudeSession();
}

// Codex의 새 대화: Codex 확장(openai.chatgpt)의 "New Codex Agent"(새 편집기 탭), 안 되면 Codex 옆 창의 새 대화,
// 확장이 없으면 작업 폴더 터미널의 Codex CLI. 확장 명령은 공개 문서가 없는 내부 명령이라 판이 바뀌면 다를 수 있다(26.1111 기준)
async function newCodexSession() {
  const has = vscode.extensions && vscode.extensions.getExtension && vscode.extensions.getExtension('openai.chatgpt');
  if (has) {
    for (const cmd of ['chatgpt.newCodexPanel', 'chatgpt.newChat']) {
      try { await vscode.commands.executeCommand(cmd); return; } catch { /* 다음 방법 */ }
    }
  }
  return openCodexTerminal();
}

// Claude 세션 목록의 "+ New session"과 같은 동작(새 탭에 새 대화). 내부 명령이라 판이 바뀌면 다를 수 있다.
async function newClaudeSession() {
  try {
    await vscode.commands.executeCommand('claude-vscode.editor.open');
  } catch (e) {
    try {
      await vscode.commands.executeCommand('claude-vscode.newConversation');
    } catch {
      vscode.window.showWarningMessage(L('Could not open the Claude conversation: {0}', String((e && e.message) || e)), { modal: true });
    }
  }
}

// ---------- 모델을 골라 새 Claude 세션 ----------
// Claude Code 패널의 새 대화는 늘 기본 모델(~/.claude/settings.json의 model)로 시작하고, 패널에서 /model로 바꾸면 기본값까지 바뀐다.
// 그래서 claude -p --model <모델> --session-id <새 ID>로 첫 답 한 번을 받아 세션을 만들고(세션에 모델이 남는다), 그 세션을 패널에서 연다.
// 패널은 이어 열 때 모델을 넘기지 않아 세션에 남은 모델로 계속 돈다(Claude Code 2.1.346에서 확인).
// claude -p로 만든 세션은 기록에 entrypoint "sdk-cli"가 찍히고, Claude Code는 그런 세션을 목록에서 빼고 ID로도 열지 못한다(새 빈 대화가 열림).
// 그래서 이 확장이 만든 세션에 한해 그 표시를 "cli"(터미널에서 시작한 세션)로 바꾼다. 다른 세션의 기록은 건드리지 않는다.
const NEW_MODEL_HEAD = 'This conversation was started by Session Watchtower to set its model.'; // orch.js SETUP_PROMPT와 같다(시작 크기에서 이 답을 뺀다)
const NEW_MODEL_PROMPT = NEW_MODEL_HEAD + ' Reply with the single word: ready';
const NEW_MODEL_TIMEOUT_MS = 180000;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[0-9a-z]+\])?$/;

function newModelChoices() {
  let cur = '';
  try { cur = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8')).model || ''); } catch { /* 설정 파일 없음 */ }
  const items = [
    { label: 'Opus', v: 'opus' },
    { label: 'Sonnet', v: 'sonnet' },
    { label: 'Haiku', v: 'haiku' },
    { label: 'Fable', v: 'fable' },
  ].map((x) => ({ ...x, description: x.v + (cur && cur === x.v ? ' · ' + L('your default') : '') }));
  items.push({ label: L('Other model ID…'), v: '' });
  return items;
}

// 기록의 SDK 표시를 터미널 세션 표시로 바꾼다(새로 쓴 뒤 바꿔 넣기, 권한 그대로). 바꾼 수를 돌려준다
function markSessionInteractive(file) {
  const text = fs.readFileSync(file, 'utf8');
  const n = (text.match(/"entrypoint":"sdk-cli"/g) || []).length;
  if (!n) return 0;
  const out = text.replace(/"entrypoint":"sdk-cli"/g, '"entrypoint":"cli"');
  const mode = fs.statSync(file).mode & 0o777;
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, out, { mode });
  fs.renameSync(tmp, file);
  return n;
}

function findSessionLog(sid) {
  const root = path.join(os.homedir(), '.claude', 'projects');
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch { return null; }
  for (const d of dirs) {
    const f = path.join(root, d, sid + '.jsonl');
    if (fs.existsSync(f)) return f;
  }
  return null;
}

function runClaudeOnce(bin, args, cwd, input, timeoutMs = NEW_MODEL_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const win = process.platform === 'win32';
    const child = execFile(bin, args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true, shell: win && !/\.exe$/i.test(bin), env: cleanClaudeEnv() },
      (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
    if (child.stdin) { child.stdin.on('error', () => { /* 일찍 끝난 프로그램 */ }); child.stdin.end(input); }
  });
}

// claude -p로 모델을 정한 새 세션을 만들고 패널에서 열 수 있게 표시를 바꾼다. { sid } 또는 { error: 사람이 읽을 이유 }
// worktree: 이름을 주면 claude -w로 새 git worktree(<저장소>/.claude/worktrees/<이름>, 브랜치 worktree-<이름>)에서 세션을 시작한다.
// 패널이 이 세션을 이어 열면 Claude Code가 그 worktree에서 띄운다(CLI --resume으로 확인, 2.1.347)
// Claude Code는 worktree를 기본(worktree.baseRef "fresh")으로 원격 기본 브랜치(origin/HEAD)에서 만든다. 그 브랜치가 오래 멈춘 저장소에서는
// 일꾼이 옛 판에서 시작한다. Watchtower 일꾼은 대장 폴더의 지금 커밋에서 시작하게 이 호출에만 "head"를 준다(사용자 설정은 건드리지 않는다).
// 설정은 파일로 넘긴다: Windows에서 셸로 부를 때 JSON 글자가 깨지지 않게(2.1.347에서 --settings 파일로 동작 확인)
function worktreeFromHeadArgs(shell) { return settingsFileArgs('worktree-from-head.json', { worktree: { baseRef: 'head' } }, shell); }

// 이 호출에만 쓰는 Claude Code 설정을 확장 저장소의 파일로 써서 --settings 인자로 돌려준다(못 쓰면 빈 인자)
function settingsFileArgs(name, settings, shell) {
  if (!ctx || !ctx.globalStorageUri) return [];
  const file = path.join(ctx.globalStorageUri.fsPath, name);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(settings));
  } catch { return []; }
  // 셸로 부를 때는 인자를 이어 붙이기만 하므로 빈칸이 있는 경로(사용자 이름 등)는 따옴표로 감싼다
  return ['--settings', shell && /\s/.test(file) ? `"${file}"` : file];
}

// prompt: 첫 질문(없으면 모델 정하기 한 단어 질문). NEW_MODEL_HEAD로 시작해야 그 답이 시작 크기에서 빠진다
async function createModelSession(model, title, folder, worktree, prompt) {
  const sid = crypto.randomUUID();
  const bin = claudeBin();
  const shell = process.platform === 'win32' && !/\.exe$/i.test(bin);
  // 첫 답은 도구·MCP 서버 없이 받는다(빠르고 싸다). 이어 연 패널은 평소대로 도구와 MCP를 쓴다
  const args = ['-p', '--model', model, '--session-id', sid, ...(worktree ? ['-w', worktree, ...worktreeFromHeadArgs(shell)] : []), ...(shell ? [] : ['--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'])];
  const r = await runClaudeOnce(bin, args, folder, prompt || NEW_MODEL_PROMPT);
  const file = findSessionLog(sid);
  if (r.err || !file) {
    const why = r.err && r.err.code === 'ENOENT' ? L('Could not find the Claude Code program. Install the Claude Code extension, or put "claude" on PATH.')
      : r.err && r.err.killed ? L('Claude Code did not answer within {0} seconds.', NEW_MODEL_TIMEOUT_MS / 1000)
        : (r.stderr || r.stdout).trim().split('\n').filter(Boolean).slice(-1)[0] || L('no session log was written');
    return { error: String(why).slice(0, 300) };
  }
  try {
    markSessionInteractive(file);
    if (title) fs.appendFileSync(file, JSON.stringify({ type: 'custom-title', sessionId: sid, customTitle: title }) + '\n');
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
  return { sid };
}

async function newClaudeSessionWithModel() {
  const folder = mcpFolder();
  if (!folder) return vscode.window.showInformationMessage(L('Open a folder first; the new session works in it.'));
  const pick = await vscode.window.showQuickPick(newModelChoices(), { placeHolder: L('Model for the new Claude Code session (one short first reply is sent to set it)') });
  if (!pick) return undefined;
  let model = pick.v;
  if (!model) {
    const typed = await vscode.window.showInputBox({
      prompt: L('Model ID or alias (for example claude-sonnet-5-5 or sonnet)'),
      validateInput: (v) => (MODEL_ID_RE.test(String(v).trim()) ? undefined : L('Letters, digits, dot, dash and underscore only.')),
    });
    model = String(typed || '').trim();
    if (!MODEL_ID_RE.test(model)) return undefined;
  }
  const hhmm = new Date().toTimeString().slice(0, 5);
  const input = await vscode.window.showInputBox({ prompt: L('Name for the new session'), value: `${pick.v ? pick.label : model} · ${hhmm}`,
    validateInput: (v) => (String(v).length > 200 ? L('The name is too long (200 characters at most).') : undefined) });
  if (input === undefined) return undefined;
  const title = String(input).replace(/\s+/g, ' ').trim();
  const made = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: L('Starting a {0} session…', pick.v ? pick.label : model) },
    () => createModelSession(model, title, folder));
  if (made.error) {
    vscode.window.showWarningMessage(L('Could not start the session: {0}', made.error), { modal: true });
    return undefined;
  }
  const sid = made.sid;
  requestScan(true);
  return openClaudeSession(sid);
}

// ---------- 새 세션으로 넘기기 ----------
// 커진 대화는 답마다 그 크기를 다시 읽는다. 옛 대화의 복제본이 인계 글을 쓰면 같은 계열의 최신 모델로 새 세션을 만들어 그 글을 첫 질문에 넣는다.
// 복제본: claude -p --resume <옛 세션> --fork-session --no-session-persistence. 옛 기록 파일은 그대로이고 복제본은 저장되지 않는다
// (2.1.347에서 확인). 같은 모델·같은 도구로 돌려 옛 세션의 프롬프트 캐시를 탄다(12-16 실측: 121k 읽기·2k 쓰기, 10초).
// 복제가 실패하면 예전처럼 인계를 부탁하는 글을 클립보드에 넣고, 사용자가 옛 세션에 붙여 보낸다
const HANDOFF_WAIT_MS = 30 * 60e3;
const HANDOFF_FORK_TIMEOUT_MS = 10 * 60e3; // 큰 대화의 인계 글을 쓰는 데 걸리는 시간 상한
const handoffForks = new Set(); // 복제본이 인계 글을 쓰는 중인 옛 세션
const HANDOFF_POLL_MS = 2000;
const HANDOFF_NOTE_MAX = 60000; // 첫 질문에 넣을 인계 글 상한(글자). 넘으면 파일 경로만 넣는다
const handoffNoteDir = () => path.join(HOME, '.claude', 'session-watchtower', 'handoff');
const handoffWaits = new Map(); // 옛 세션 ID → 기다리기 멈추기

// fork: 복제본에게 보내는 글(답 전체가 인계 글이 된다). 아니면 사용자가 옛 세션에 붙여 보내는 글(Write로 파일에 쓴다)
function handoffRequest(s, note, fork) {
  const k = (x) => Math.round(x / 1000) + 'k';
  const size = s.context && s.context.used > 0 ? (isKo() ? `지금 약 ${k(s.context.used)}` : `about ${k(s.context.used)} now`) : '';
  // 복제본은 원래 세션이 아직 열려 있는 것을 보고 일을 이어 가거나 "원래 탭에서 하라"고 답하기도 해서(12-16 시험) 복제본이라는 것과 할 일을 먼저 말한다
  if (fork) {
    return [`[Session Watchtower handoff] You are a temporary copy of this conversation, made by the Session Watchtower extension only to write a handoff note. The original session is still open; that is expected. This conversation has grown${size ? ` (${size})` : ''}, so the work moves to a new session that starts from your note.`, '',
      '- Do not use any tools and do not continue the work. Your whole reply is saved as the handoff note, so reply with the note only (Markdown), in the language the user writes in.',
      '- Include:', '  1. Goal: what this session was doing and when it is done', "  2. The user's decisions: approvals and decisions word for word, with when they were said",
      '  3. Done: commits, changed files, what was checked', '  4. Left to do: in the order to do it', '  5. Watch out: running tasks, locks, things you were told not to do', '  6. Read first: paths and why',
      `- Write the gist, not a copy of the conversation. For details the new session reads this conversation's log: \`${s.file}\`.`].join('\n');
  }
  if (isKo()) {
    return [`[새 세션으로 넘기기] 이 대화가 커져서${size ? `(${size})` : ''} 새 세션으로 넘기려고 합니다. 새 세션은 아래 인계 파일을 보고 이어서 일하니, 지금까지의 일을 정리해 주세요.`, '',
      `- 쓸 곳: \`${note}\` (Write 도구로 한 번에 쓰고, 다른 일은 시작하지 마세요)`,
      '- 담을 것:', '  1. 목표: 이 세션이 하던 일과 완료 기준', '  2. 사용자가 정한 것: 승인·결정 문장은 원문 그대로, 언제 말했는지와 함께',
      '  3. 끝난 일: 커밋·바뀐 파일·확인한 결과', '  4. 남은 일: 다음에 할 순서대로', '  5. 주의할 점: 돌고 있는 작업·잠금·하지 말라고 한 것', '  6. 먼저 읽을 파일: 경로와 이유',
      `- 대화를 그대로 옮기지 말고 요점만 적어 주세요. 새 세션이 자세한 내용을 찾을 때는 이 대화 기록 \`${s.file}\`을 읽습니다.`,
      '- 다 쓰면 "인계 파일을 썼습니다" 한 줄만 답해 주세요.'].join('\n');
  }
  return [`[Hand off to a new session] This conversation has grown${size ? ` (${size})` : ''}, so it moves to a new session. The new session continues from the handoff file below; please sum up the work so far.`, '',
    `- Write it to: \`${note}\` (one Write call; do not start other work)`,
    '- Include:', '  1. Goal: what this session was doing and when it is done', "  2. The user's decisions: approvals and decisions word for word, with when they were said",
    '  3. Done: commits, changed files, what was checked', '  4. Left to do: in the order to do it', '  5. Watch out: running tasks, locks, things you were told not to do', '  6. Read first: paths and why',
    `- Write the gist, not a copy of the conversation. For details the new session reads this conversation's log: \`${s.file}\`.`,
    '- When done, reply with one line: "Handoff file written".'].join('\n');
}

function handoffSetupPrompt(s, note, noteFile) {
  const body = note.length > HANDOFF_NOTE_MAX ? `(The note is long; read it from ${noteFile}.)` : note;
  return `${NEW_MODEL_HEAD} It continues the session "${s.title}" (${s.sid}); that conversation's log is ${s.file}. `
    + `Below is the handoff note that session wrote (also saved at ${noteFile}). Keep it in mind, and when the user writes next, carry on the work from it. Reply with the single word: ready\n\n<handoff>\n${body}\n</handoff>`;
}

async function startHandoff(sid) {
  const s = sessionBySid(sid);
  const why = handoffBlock(s, groupOfSession(sid), openWorkerSids());
  // 넘기기의 거절·실패는 가운데 확인 창으로: 오른쪽 아래 알림은 몇 초 뒤 알림 센터로 숨어 못 보고 지나친다(사용자 12-16)
  if (why) return vscode.window.showWarningMessage(why, { modal: true });
  if (!s.file) return vscode.window.showWarningMessage(L('Could not find the conversation log of "{0}".', s.title), { modal: true });
  const ask = handoffAsk(s);
  if (ask && (await vscode.window.showWarningMessage(ask, { modal: true }, L('Hand off anyway'))) !== L('Hand off anyway')) return undefined;
  // 돌고 있을지 모르는 백그라운드 작업: 새 세션은 그 작업도 끝 알림도 받지 못한다
  let bg = [];
  try { bg = runningBackground(s.file); } catch { /* 못 읽으면 없는 것으로 */ }
  if (bg.length) {
    const go = L('Hand off anyway');
    const pick = await vscode.window.showWarningMessage(L('"{0}" may still have background work running: {1}. The new session will not see it or its result.', s.title, bg.map((t) => t.what).join(', ')), { modal: true }, go);
    if (pick !== go) return undefined;
  }
  const dir = handoffNoteDir();
  const note = path.join(dir, sid + '.md');
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  } catch (e) { return vscode.window.showWarningMessage(L('Could not prepare the handoff folder: {0}', String((e && e.message) || e)), { modal: true }); }
  if (handoffWaits.has(sid)) handoffWaits.get(sid)();
  if (handoffForks.has(sid)) return vscode.window.showInformationMessage(L('The handoff note of "{0}" is already being written.', s.title), { modal: true });
  handoffForks.add(sid);
  let got;
  try {
    // 복제본이 긴 대화를 다시 읽느라 수십 초 걸린다. 지난 초 수를 보여 멈춘 것과 구분하게 한다
    got = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: L('Writing the handoff note for "{0}"…', s.title) }, (progress) => {
      const t0 = Date.now();
      const tick = setInterval(() => progress.report({ message: L('{0}s', Math.round((Date.now() - t0) / 1000)) }), 1000);
      return forkHandoffNote(s).finally(() => clearInterval(tick));
    });
    if (got.note) fs.writeFileSync(note, got.note + '\n', { mode: 0o600 });
  } catch (e) {
    got = { error: String((e && e.message) || e) };
  } finally { handoffForks.delete(sid); }
  if (got.note) return finishHandoff(s, note);
  const copy = L('Copy the request instead');
  const pick = await vscode.window.showWarningMessage(L('Could not write the handoff note by itself: {0}', got.error), { modal: true }, copy);
  if (pick !== copy) return undefined;
  const since = Date.now() - 1000;
  await vscode.env.clipboard.writeText(handoffRequest(s, note));
  await openClaudeSession(sid);
  vscode.window.showInformationMessage(L('Copied a handoff request. Paste it into "{0}" and send it; when the handoff file is written, the new session starts by itself (waiting up to 30 minutes).', s.title));
  let last = '';
  const until = Date.now() + HANDOFF_WAIT_MS;
  const timer = setInterval(() => {
    if (Date.now() > until) {
      stop();
      vscode.window.showInformationMessage(L('Stopped waiting for the handoff file of "{0}". Press the hand-off button again to retry.', s.title));
      return;
    }
    let st;
    try { st = fs.statSync(note); } catch { return; }
    if (st.mtimeMs < since || !st.size) return;
    const cur = sessionBySid(sid);
    const sig = st.size + ':' + st.mtimeMs;
    // 같은 파일 상태를 두 번 보고, 옛 세션이 답을 마친 뒤에 넘긴다(쓰는 도중의 파일을 읽지 않게)
    if (sig !== last || (cur && cur.status === 'busy')) { last = sig; return; }
    stop();
    finishHandoff(s, note);
  }, HANDOFF_POLL_MS);
  const stop = () => { clearInterval(timer); if (handoffWaits.get(sid) === stop) handoffWaits.delete(sid); };
  handoffWaits.set(sid, stop);
  return undefined;
}

// 옛 대화의 복제본에게 인계 글을 받는다. { note } 또는 { error: 사람이 읽을 이유 }
async function forkHandoffNote(s) {
  const bin = claudeBin();
  const shell = process.platform === 'win32' && !/\.exe$/i.test(bin);
  // 도구 목록을 바꾸면 캐시가 깨지므로 그대로 두고, plan 모드로 읽기만 허락한다. 훅은 끈다(세션 시작·끝 훅이 일이나 글을 보태지 않게)
  const args = ['-p', '--resume', s.sid, '--fork-session', '--no-session-persistence', '--model', handoffModel(s), '--permission-mode', 'plan',
    ...settingsFileArgs('handoff-no-hooks.json', { disableAllHooks: true }, shell), '--output-format', 'json'];
  const r = await runClaudeOnce(bin, args, s.cwd || mcpFolder(), handoffRequest(s, '', true), HANDOFF_FORK_TIMEOUT_MS);
  let out = null;
  try { out = JSON.parse(r.stdout.trim()); } catch { try { out = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { /* 아래에서 알린다 */ } }
  if (out && !out.is_error && typeof out.result === 'string' && out.result.trim()) return { note: out.result.trim() };
  const why = r.err && r.err.code === 'ENOENT' ? L('Could not find the Claude Code program. Install the Claude Code extension, or put "claude" on PATH.')
    : r.err && r.err.killed ? L('Claude Code did not answer within {0} seconds.', HANDOFF_FORK_TIMEOUT_MS / 1000)
      : (out && out.result) || (r.stderr || r.stdout).trim().split('\n').filter(Boolean).slice(-1)[0] || L('no reply');
  return { error: String(why).slice(0, 300) };
}

// 옛 세션의 모델(같은 모델이어야 캐시를 타고 일하는 방식도 같다). 모르면 opus
function handoffModel(s) {
  const m = String((s.context && s.context.model) || '');
  return MODEL_ID_RE.test(m) ? m : 'opus';
}

// 새 세션의 모델: 옛 판 번호를 물려받지 않게 계열 별명(opus 등)으로 띄운다. 어느 판인지는 Claude Code가 정한다. 계열을 모르면 옛 ID 그대로
function handoffNewModel(s) {
  const m = handoffModel(s);
  const f = /^claude-(opus|sonnet|haiku|fable)-\d/.exec(m);
  return f ? f[1] : m;
}

async function finishHandoff(old, noteFile) {
  let note = '';
  try { note = fs.readFileSync(noteFile, 'utf8').trim(); } catch { /* 아래에서 알린다 */ }
  if (!note) return vscode.window.showWarningMessage(L('The handoff file {0} is empty or unreadable.', noteFile), { modal: true });
  const s = sessionBySid(old.sid) || old;
  const model = handoffNewModel(s);
  const title = nextHandoffTitle(s.title);
  const made = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: L('Starting the new session for "{0}"…', s.title) },
    () => createModelSession(model, title, s.cwd || mcpFolder(), '', handoffSetupPrompt(s, note, noteFile)));
  if (made.error) return vscode.window.showWarningMessage(L('Could not start the new session: {0}. The handoff file stays at {1}.', made.error, noteFile), { modal: true });
  // 그룹 자리·역할·대장 지위를 새 세션으로 옮긴다(옛 세션은 그룹에서 빠지고 목록에는 남는다)
  updateGroups((d) => {
    const g = d.groups.find((x) => x.members[s.sid]);
    if (!g) return false;
    g.members[made.sid] = { role: g.members[s.sid].role || '', at: Date.now() };
    delete g.members[s.sid];
    if (g.lead === s.sid) g.lead = made.sid;
    return true;
  });
  requestScan(true);
  await openClaudeSession(made.sid);
  const close = L('Close the old tab');
  const pick = await vscode.window.showInformationMessage(L('"{0}" continues in the new session "{1}". The old conversation and its log stay in the list.', s.title, title), close);
  if (pick !== close) return undefined;
  // 줄어 보이는 탭 이름이 새 세션 이름과도 맞으면 어느 탭인지 가릴 수 없어 닫지 않는다
  const tabs = claudeTabsOf([s.title]);
  const safe = tabs.filter((t) => !tabLabelMatches(title, t.label));
  for (const t of safe) { try { await vscode.window.tabGroups.close(t); } catch { /* 이미 닫힘 */ } }
  if (safe.length < tabs.length) vscode.window.showInformationMessage(L('Close the old tab by hand: its shortened name also fits the new session.'));
  return undefined;
}

// ---------- 대장 오케스트레이션(wt-orch) ----------
// 대장 Claude 세션이 wt-orch 명령(orch.js)으로 일꾼 세션을 열고 닫는다. 명령은 요청 파일을 쓰고, 이 창이 그 요청을 받아
// 모델을 정한 새 세션을 만들어 이 창의 탭으로 열고, 대장의 그룹에 넣고, 장부(orch.js)에 적은 뒤 답 파일을 쓴다.
// 대장의 작업 폴더가 열린 창만 받고(새 창을 열지 않는다), 한 창만 받는다(이름 바꾸기로 가져감).
// 사용자가 만든 그룹의 대장만, 그 그룹의 오케스트레이션 스위치(groups의 orch)가 켜져 있을 때만 연다. 그룹 밖 세션·구성원·일꾼은 못 연다.
// 지시·끝 보고·깨우기는 Claude Code의 SendMessage가 맡는다. 대장이 open에 지시문을 같이 주면 새 세션의 첫 질문에 싣기만 하고,
// 일을 시작하게 하는 말은 대장이 SendMessage로 보낸다(패널의 탭 열기 명령은 첫 글을 입력칸에 채우기만 하고 보내지 않는다, 2.1.356에서 확인).
const ORCH_POLL_MS = 2000;
const ORCH_OPEN_WAIT_MS = 30000; // 탭을 연 뒤 Claude Code가 그 세션을 띄울 때까지
// Claude Code는 새 탭을 연 뒤 입력칸 포커스를 확인하며 그 탭이 앞에 있으면 한 번 더 앞으로 올린다(2.1.347: 200ms + 왕복 최대 800ms 안).
// 그 확인보다 먼저 보던 탭으로 돌아가면 확인이 일꾼 탭을 다시 올려 놓을 수 있어, 연 지 이만큼 지난 뒤 돌아간다
const ORCH_BACK_AFTER_MS = 1200;
// worktree 일꾼은 Claude Code 목록에 없어 막 떴을 때 세션 이름(SendMessage 주소)이 폴더 이름이고, 1 ~ 2초 뒤 제목으로 바뀐다. 그 이름을 이만큼 기다린다
const ORCH_NAME_WAIT_MS = 5000;
// 일꾼을 열며 잠깐 앞에 왔다가 뒤로 보낸 탭(사용자가 아직 안 본 탭). 보던 탭이 닫히면 VS Code는 가장 최근에 앞에 있던 이 탭을 연다
const unseenWorkerTabs = new WeakSet();
let closingWorkerTabs = 0;
// 편집기 칸(탭 묶음)마다 그 칸에 보이는 탭. 칸은 화면 차례(viewColumn)로 구분한다
const tabGroupOf = (t) => ((vscode.window.tabGroups && vscode.window.tabGroups.all) || []).find((g) => (g.tabs || []).includes(t)) || null;
const frontOfGroup = (g) => (g && (g.activeTab || (g.tabs || []).find((x) => x.isActive))) || null;
const FOCUS_GROUP = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth'].map((n) => `workbench.action.focus${n}EditorGroup`);
let orchTimer = null;
let orchBusy = false;

function orchCfg() {
  const c = vscode.workspace.getConfiguration('claudeSessionChanges');
  return {
    maxWorkers: Math.max(1, Math.min(orch.MAX_WORKERS, Number(c.get('orchestration.maxWorkers', orch.DEFAULT_WORKERS)) || orch.DEFAULT_WORKERS)),
    usageLimit: (() => { const v = Number(c.get('orchestration.usageLimitPercent', 0)); return isFinite(v) && v > 0 ? Math.min(100, v) : 0; })(), // 0 = 막지 않음(기본, 사용자 결정 12-15)
  };
}

const orchShimPath = () => path.join(HOME, '.claude', 'session-watchtower', 'bin', process.platform === 'win32' ? 'wt-orch.cmd' : 'wt-orch');

// 명령을 부르기 쉽게 ~/.claude/session-watchtower/bin/wt-orch(Windows는 wt-orch.cmd)를 둔다. 이 판의 orch.js를 이 확장의 node로 돈다
function installOrchShim() {
  const dir = path.join(HOME, '.claude', 'session-watchtower', 'bin');
  const script = path.join(__dirname, 'orch.js');
  const node = process.execPath;
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(dir, 'wt-orch.cmd'), `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${node}" "${script}" %*\r\n`);
    } else {
      const q = (v) => "'" + String(v).replace(/'/g, "'\\''") + "'";
      fs.writeFileSync(path.join(dir, 'wt-orch'), `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${q(node)} ${q(script)} "$@"\n`, { mode: 0o755 });
      fs.chmodSync(path.join(dir, 'wt-orch'), 0o755);
    }
    return path.join(dir, process.platform === 'win32' ? 'wt-orch.cmd' : 'wt-orch');
  } catch { return ''; }
}

// 요청 폴더는 늘 본다: 스위치가 꺼진 그룹·그룹 밖 세션이 열려 하면 4분 기다리게 두지 않고 이유를 바로 답한다(닫기는 늘 받는다)
function startOrchestration() {
  if (orchTimer) { clearInterval(orchTimer); orchTimer = null; }
  if (loadGroups().groups.some((g) => g.orch)) installOrchShim();
  syncLeaders();
  let n = 0;
  orchTimer = setInterval(() => {
    takeOrchRequests();
    if (++n % 5 === 0) { syncLeaders(); closeFinishedWorkers(); askLeadHooks(); }
  }, ORCH_POLL_MS);
}

// 대장 훅(wt-orch hook-compact·hook-agent)은 VS Code의 그룹·설정을 읽지 못한다: 스위치를 켠 그룹의 대장과 일꾼 상한을 orch/leaders.json에 적어 둔다
function syncLeaders() {
  const leaders = {};
  for (const g of loadGroups().groups) { const l = g.orch && leadOf(g); if (l) leaders[l] = g.name; }
  try { orch.writeLeaders(HOME, leaders, orchCfg().maxWorkers); } catch { /* 못 쓰면 다음 확인 때 다시 */ }
}

// 대장이 이끄는 그룹(사용자가 그룹을 만들고 대장을 정한 것만. 자동으로 만들지 않는다)
const orchGroupOf = (leader) => loadGroups().groups.find((g) => leadOf(g) === leader) || null;

// 그룹 첫 줄의 오케스트레이션 스위치. 대장이 없는 그룹은 켜지 않는다(누가 일꾼을 열지 정해지지 않았다)
function toggleGroupOrch(id) {
  const cur = loadGroups().groups.find((g) => g.id === id);
  if (!cur) return;
  if (!cur.orch && !leadOf(cur)) { vscode.window.showInformationMessage(L('Choose a lead for this group first: only the lead opens workers.')); return; }
  const on = !cur.orch;
  updateGroups((d) => { const g = d.groups.find((x) => x.id === id); if (!g) return false; if (on) g.orch = true; else delete g.orch; });
  if (on) installOrchShim();
  syncLeaders();
  vscode.window.setStatusBarMessage(on ? L('Orchestration is on for the group "{0}".', cur.name) : L('Orchestration is off for the group "{0}".', cur.name), 4000);
  if (on) askLeadHooks(id); // 아직 없으면 넣을지 묻는다
}

// 대장 훅 셋을 이 폴더의 .claude/settings.local.json에 넣는다. 대장이 아닌 세션에서는 모두 바로 끝난다.
// SessionStart(compact): 압축 요약에서 빠진 대장 규칙과 명령 경로를 다시 넣는다. PreToolUse(Agent): 대장이 일을 하위 에이전트로 돌리면 막는다.
// Stop(asyncRewake): 대장 깨우기. 대장이 턴을 끝낼 때마다 Claude Code가
// wt-orch hook-stop을 백그라운드로 돌리고, 일꾼이 사용자를 기다리거나 멈추면 그 명령이 2로 끝나며 쉬고 있던 대장을 깨운다.
// 대장이 아닌 세션에서는 바로 끝난다. 남의 설정 파일을 고치는 일이라 사용자가 고를 때만 넣는다(그룹 스위치를 켤 때 묻거나 명령)
const WAKE_HOOK_TIMEOUT_S = 86400;
const settingsLocalOf = (folder) => path.join(folder, '.claude', 'settings.local.json');
function wakeHookEntry() {
  const shim = orchShimPath();
  return process.platform === 'win32'
    ? { type: 'command', shell: 'powershell', asyncRewake: true, timeout: WAKE_HOOK_TIMEOUT_S, command: `& '${shim}' hook-stop; exit $LASTEXITCODE` }
    : { type: 'command', asyncRewake: true, timeout: WAKE_HOOK_TIMEOUT_S, command: `"${shim}" hook-stop` };
}
const shimHook = (cmd) => (process.platform === 'win32'
  ? { type: 'command', shell: 'powershell', timeout: 10, command: `& '${orchShimPath()}' ${cmd}; exit $LASTEXITCODE` }
  : { type: 'command', timeout: 10, command: `"${orchShimPath()}" ${cmd}` });
const LEAD_HOOKS = [
  { event: 'Stop', re: orch.WAKE_HOOK_RE, make: () => ({ hooks: [wakeHookEntry()] }) },
  { event: 'SessionStart', re: orch.leadHookRe('hook-compact'), make: () => ({ matcher: 'compact', hooks: [shimHook('hook-compact')] }) },
  { event: 'PreToolUse', re: orch.leadHookRe('hook-agent'), make: () => ({ matcher: 'Agent|Task', hooks: [shimHook('hook-agent')] }) },
];
// 이 폴더 설정에 대장 훅 셋이 모두 있는가(예전 판이 Stop만 넣은 폴더는 아니다)
function hasLeadHooks(folder) {
  let t = '';
  try { t = fs.readFileSync(settingsLocalOf(folder), 'utf8'); } catch { return false; }
  return LEAD_HOOKS.every((h) => h.re.test(t));
}
// 스위치를 켠 그룹의 대장 폴더에 대장 훅이 하나라도 빠졌으면 그 폴더, 아니면 ''. 그 폴더가 열린 창에서만 본다.
// 넣을 수 없는 옛 Claude Code와 Codex 대장은 빼고, 위 폴더나 사용자 설정에 넣어 둔 훅도 있는 것으로 본다
function leadHooksMissing(g) {
  const s = g.orch && sessionBySid(leadOf(g));
  if (!s || !s.cwd || s.agent === 'codex' || !(vscode.workspace.workspaceFolders || []).length || !inWorkspace(s) || wakeHookTooOld()) return '';
  return LEAD_HOOKS.every((h) => orch.wakeHookFor(s.cwd, HOME, h.re)) ? '' : workspaceRootOf(s.cwd);
}
// 훅이 빠진 대장 폴더마다 한 번만 넣을지 묻는다(스위치를 켜 둔 채 새 판을 받은 사람도 알게). 방금 스위치를 켠 그룹(id)은 물었던 폴더라도 다시 묻는다.
// 알림을 놓쳐도 그룹 보드의 경고는 훅을 넣을 때까지 남는다
const HOOKS_ASKED_KEY = 'claudeSessionChanges.leadHooksAsked';
function askLeadHooks(id) {
  for (const g of loadGroups().groups) {
    const folder = leadHooksMissing(g);
    const asked = ctx.globalState.get(HOOKS_ASKED_KEY, []);
    if (!folder || (g.id !== id && asked.includes(folder))) continue;
    if (!asked.includes(folder)) ctx.globalState.update(HOOKS_ASKED_KEY, [...asked, folder]);
    toggleWakeHook(folder);
  }
}
// 그룹 보드 경고의 "훅 넣기" 단추
async function addLeadHooks(id) {
  const g = groupById(id);
  const folder = g && leadHooksMissing(g);
  if (folder) await applyLeadHooks(folder, true);
  refreshBoards();
}
// asyncRewake를 아는 Claude Code(이 PC에 남은 가장 옛 판 2.1.327에 있음). 모르는 판은 이 훅을 기다리는 보통 Stop 훅으로 돌려
// 일꾼이 기다릴 때까지 대장의 턴이 끝나지 않을 수 있다(추정). 그래서 판을 모르거나 더 옛 판이면 넣지 않는다
const WAKE_HOOK_MIN_CLAUDE = '2.1.327';
let claudeVersionFixed = null; // 시험용
function claudeCodeVersion() {
  if (claudeVersionFixed !== null) return claudeVersionFixed;
  const ext = vscode.extensions && vscode.extensions.getExtension && vscode.extensions.getExtension('anthropic.claude-code');
  return String((ext && ext.packageJSON && ext.packageJSON.version) || '');
}
function versionAtLeast(v, min) {
  const a = String(v).split(/[.-]/).map(Number), b = String(min).split('.').map(Number);
  if (!/^\d+\.\d+\.\d+/.test(String(v))) return false;
  for (let i = 0; i < b.length; i++) if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i];
  return true;
}
const wakeHookTooOld = () => (versionAtLeast(claudeCodeVersion(), WAKE_HOOK_MIN_CLAUDE) ? '' : L('The wake-up hook needs Claude Code {0} or later (this window has {1}). Update Claude Code, or let the lead keep using wt-orch watch.', WAKE_HOOK_MIN_CLAUDE, claudeCodeVersion() || '?'));
// 훅에는 이 PC의 경로가 들어간다. 저장소에 올라가지 않게: git이 이미 그 파일을 추적하면 넣지 않고, 무시하지 않으면
// 그 저장소의 .git/info/exclude(이 PC에만 있고 커밋되지 않음)에 한 줄 더한다. git 저장소가 아니면 할 일이 없다.
// 돌려주는 값: { error } | { excluded: <exclude 파일> } | {}
async function keepSettingsLocalOutOfGit(folder) {
  const f = settingsLocalOf(folder);
  if ((await runGit(folder, ['rev-parse', '--is-inside-work-tree'])) === null) return {};
  if (fs.existsSync(f) && (await runGit(folder, ['ls-files', '--error-unmatch', '--', f])) !== null) return { error: L('git tracks {0}, so the hook (with a path on this computer) would be committed. Stop tracking it first (git rm --cached), then try again.', f) };
  if ((await runGit(folder, ['check-ignore', '-q', '--no-index', '--', f])) !== null) return {};
  const rel = String((await runGit(folder, ['rev-parse', '--git-path', 'info/exclude'])) || '').trim();
  if (!rel) return { error: L('Could not make git ignore {0}, so nothing was changed.', f) };
  const ex = path.resolve(folder, rel);
  try {
    let cur = '';
    try { cur = fs.readFileSync(ex, 'utf8'); } catch { /* 없으면 새로 */ }
    fs.mkdirSync(path.dirname(ex), { recursive: true });
    fs.appendFileSync(ex, (cur && !cur.endsWith('\n') ? '\n' : '') + '**/.claude/settings.local.json\n');
  } catch (e) { return { error: L('Could not make git ignore {0}, so nothing was changed.', f) }; }
  return { excluded: ex };
}
// 훅을 넣거나(on) 뺀다. 바뀌었으면 true(넣을 때 git 무시 줄을 더했으면 { excluded }), 그대로면 false, 못 하면 { error }
async function setWakeHook(folder, on) {
  const f = settingsLocalOf(folder);
  let d = {};
  try { d = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') return { error: L('Could not read {0}: {1}', f, String(e.message || e)) }; }
  if (!d || typeof d !== 'object' || Array.isArray(d)) return { error: L('Could not read {0}: {1}', f, 'not a JSON object') };
  const hooks = d.hooks && typeof d.hooks === 'object' ? d.hooks : {};
  const listOf = (h) => (Array.isArray(hooks[h.event]) ? hooks[h.event] : []);
  const isIn = (h) => listOf(h).some((x) => h.re.test(JSON.stringify(x)));
  const todo = LEAD_HOOKS.filter((h) => isIn(h) !== on);
  if (!todo.length) return false;
  let git = {};
  if (on) {
    const old = wakeHookTooOld();
    if (old) return { error: old };
    git = await keepSettingsLocalOutOfGit(folder);
    if (git.error) return git;
  }
  for (const h of todo) {
    hooks[h.event] = on ? [...listOf(h), h.make()] : listOf(h).filter((x) => !h.re.test(JSON.stringify(x)));
    if (!hooks[h.event].length) delete hooks[h.event];
  }
  d.hooks = hooks;
  if (!Object.keys(hooks).length) delete d.hooks;
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = f + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + '\n');
    fs.renameSync(tmp, f);
  } catch (e) { return { error: String((e && e.message) || e) }; }
  if (on) installOrchShim();
  return git.excluded ? { excluded: git.excluded } : true;
}
async function toggleWakeHook(askFor) {
  const folder = askFor || mcpFolder();
  if (!folder) return vscode.window.showInformationMessage(L('Open a folder first; the new session works in it.'));
  const has = !askFor && hasLeadHooks(folder); // 물을 폴더(askFor)는 훅이 빠진 것을 보고 온 곳이다
  const what = L('Keep the lead on track: Claude Code wakes the lead when a worker waits for you or stalls, gives it the orchestration rules again after its conversation is compacted, and stops it from giving work to subagents instead of workers. This adds three hooks (Stop, SessionStart, PreToolUse) to {0}.', settingsLocalOf(folder));
  const add = L('Add the hooks'), remove = L('Remove the hooks');
  const pick = await vscode.window.showInformationMessage(has ? L('The lead hooks are on for this folder. Remove them?') : what, ...(has ? [remove] : [add]));
  if (pick) await applyLeadHooks(folder, !has);
  return undefined;
}
async function applyLeadHooks(folder, on) {
  const r = await setWakeHook(folder, on);
  refreshBoards();
  if (r && r.error) return vscode.window.showWarningMessage(r.error, { modal: true });
  if (r && r.excluded) vscode.window.showInformationMessage(L('The lead hooks are on for this folder. So that git does not commit it, {0} now has a line for .claude/settings.local.json.', r.excluded));
  else vscode.window.setStatusBarMessage(on ? L('The lead hooks are on for this folder.') : L('The lead hooks are off for this folder.'), 5000);
  return undefined;
}

// 사용 한도가 설정값 이상이면 그 이유(새 일꾼을 열지 않는다). 설정이 0이면 보지 않는다. 모델별 한도는 그 모델 이름이 들어간 것만 본다
function orchUsageBlock(model, limit) {
  if (!limit) return '';
  let u = null;
  try { u = usage.readClaude(); } catch { u = null; }
  if (!u || !Array.isArray(u.windows)) return '';
  const m = String(model).toLowerCase();
  const hit = u.windows.filter((w) => typeof w.percent === 'number' && w.percent >= limit
    && (!w.scope || m.includes(String(w.scope).toLowerCase().split(/\s+/)[0])));
  return hit.length ? L('The plan usage is at {0}% (limit for new workers: {1}%).', Math.round(Math.max(...hit.map((w) => w.percent))), limit) : '';
}

// 대장의 그룹(없으면 대장 이름으로 새로 만들고 대장 역할을 준다)에 일꾼을 넣는다
function joinLeaderGroup(leader, leaderTitle, worker, wanted) {
  const role = orch.oneLine(wanted, ROLE_MAX) || (isKo() ? '일꾼' : 'Worker'); // 대장이 정한 역할(없으면 일꾼)
  updateGroups((d) => {
    const g = d.groups.find((x) => leadOf(x) === leader);
    if (!g) return false; // 그룹은 사용자가 만든다(여기서 만들지 않는다)
    for (const x of d.groups) delete x.members[worker];
    g.members[worker] = { role, at: Date.now() };
  });
}

function claudeTabsOf(titles) {
  const tabs = ((vscode.window.tabGroups && vscode.window.tabGroups.all) || []).flatMap((g) => g.tabs || []);
  return tabs.filter((t) => t && t.input && typeof t.input.viewType === 'string' && CLAUDE_PANEL_RE.test(t.input.viewType) && titles.some((x) => tabLabelMatches(x, t.label)));
}

// 일꾼 탭을 모두 닫는다: 세션 목록에서 한 번 더 열면 같은 대화 탭이 둘이 된다. 닫은 뒤 남은 탭을 다시 세어 사실대로 돌려준다
async function closeWorkerTabs(w) {
  const s = sessionBySid(w.sid);
  const titles = [...new Set([s && s.title, w.title].filter(Boolean))];
  let tabs = 0;
  const groups = () => (vscode.window.tabGroups && vscode.window.tabGroups.all) || [];
  const shownBefore = new Map(groups().map((g) => [g.viewColumn, frontOfGroup(g)]));
  closingWorkerTabs++;
  try {
    for (let pass = 0; pass < 2; pass++) {
      const left = claudeTabsOf(titles);
      if (!left.length) break;
      if (pass) await new Promise((r) => setTimeout(r, 300)); // 닫힌 탭이 목록에서 빠지기를 잠깐 기다린다
      for (const t of pass ? claudeTabsOf(titles) : left) { try { if (await vscode.window.tabGroups.close(t)) tabs++; } catch { /* 이미 닫힌 탭 */ } }
    }
    // 보이던 일꾼 탭을 닫았더니 VS Code가 그 칸에 아직 안 본 새 일꾼 탭을 앞에 놓았으면, 그 칸 안에서 그 앞에 보이던 탭으로 한 번 더 간다.
    // 사용자가 다른 칸을 보고 있었으면 그 칸으로 잠깐 옮겨 바꾼 뒤 보던 칸으로 포커스를 돌린다(칸 번호 명령은 그 칸이 있을 때만 부른다)
    const focusVc = (vc) => FOCUS_GROUP[vc - 1] && groups().some((x) => x.viewColumn === vc) ? vscode.commands.executeCommand(FOCUS_GROUP[vc - 1]).then(() => true, () => false) : Promise.resolve(false);
    const home = (vscode.window.tabGroups && vscode.window.tabGroups.activeTabGroup) || groups().find((x) => x.isActive);
    const homeVc = home && home.viewColumn;
    // 탭을 닫아 칸이 하나 없어졌으면 칸 번호가 당겨져 칸마다 앞서 보이던 탭을 맞출 수 없다. 그때는 건드리지 않는다
    for (const g of groups().length === shownBefore.size ? groups() : []) {
      const now = frontOfGroup(g);
      const was = shownBefore.get(g.viewColumn);
      if (!was || !now || now === was || !unseenWorkerTabs.has(now)) continue;
      if (g.viewColumn !== homeVc && !(await focusVc(g.viewColumn))) continue;
      try { await vscode.commands.executeCommand('workbench.action.openPreviousRecentlyUsedEditorInGroup'); } catch { /* 못 가면 그대로 둔다 */ }
      if (g.viewColumn !== homeVc) await focusVc(homeVc);
    }
  } finally { closingWorkerTabs--; }
  return { tabs, tabsLeft: claudeTabsOf(titles).length };
}

// 대장 작업 폴더를 품은 창 폴더(대장이 그 아래 worktree에 들어가 있어도 일꾼은 창 폴더에서 시작한다. 패널은 창 폴더의 대화만 이어 연다)
function workspaceRootOf(cwd) {
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const c = norm(cwd);
  const hits = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath).filter((r) => c === norm(r) || c.startsWith(norm(r) + path.sep));
  return hits.sort((a, b) => b.length - a.length)[0] || cwd;
}

// 일꾼은 대장과 같은 권한 모드로 연다: 모드가 다르면 대장이 보낸 메시지가 일꾼 탭에서 사용자 승인을 기다리며 멈춘다.
// Claude Code 패널은 세션을 열 때 globalStorage/anthropic.claude-code/session-permission-modes/<세션 ID>.json의 모드를 쓰고,
// 그 파일이 없으면 설정 claudeCode.initialPermissionMode(없으면 수동)로 연다(Claude Code 2.1.346에서 확인).
// 그래서 대장의 그 파일(없으면 대장 기록의 마지막 permissionMode)을 읽어 새 일꾼의 파일을 만든다.
// 계획 모드는 일꾼이 일을 못 하므로 따르지 않는다. 바이패스는 패널이 설정(allowDangerouslySkipPermissions)으로 다시 거른다
const FOLLOW_MODES = new Set(['default', 'acceptEdits', 'auto', 'bypassPermissions', 'dontAsk']);
function claudeModesDir() {
  return ctx ? path.join(path.dirname(ctx.globalStorageUri.fsPath), 'anthropic.claude-code', 'session-permission-modes') : '';
}
function leaderPermissionMode(leader) {
  const dir = claudeModesDir();
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, leader + '.json'), 'utf8')).mode;
    if (m) return String(m);
  } catch { /* 패널이 모드를 적어 두지 않은 세션 */ }
  const f = findSessionLog(leader);
  if (!f) return '';
  try {
    const fd = fs.openSync(f, 'r');
    try {
      // 끝에서부터 512KB씩 앞으로 읽는다: 모드는 사람이 쓴 줄에만 있어, 큰 도구 출력이 이어지면 마지막 모드가 한참 앞에 있다.
      // 조각 경계에 걸친 글을 놓치지 않게 앞 조각에 뒤 조각의 첫 64자를 붙여 본다
      let end = fs.fstatSync(fd).size;
      let next = '';
      while (end > 0) {
        const start = Math.max(0, end - 512 * 1024);
        const buf = Buffer.alloc(end - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        const text = buf.toString('latin1') + next;
        const all = [...text.matchAll(/"permissionMode":"([A-Za-z]+)"/g)];
        if (all.length) return all[all.length - 1][1];
        next = text.slice(0, 64);
        end = start;
      }
      return '';
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
}
function copyLeaderMode(leader, worker) {
  const mode = leaderPermissionMode(leader);
  const dir = claudeModesDir();
  if (!FOLLOW_MODES.has(mode) || !dir || !fs.existsSync(dir)) return '';
  try {
    fs.writeFileSync(path.join(dir, worker + '.json'), JSON.stringify({ mode, updatedAt: Date.now() }));
    return mode;
  } catch { return ''; }
}

async function orchOpen(id, req, leaderLive) {
  const c = orchCfg();
  const title = orch.oneLine(req.title, orch.TITLE_MAX);
  const role = orch.oneLine(req.role, ROLE_MAX);
  const why = orch.checkOpen(req, HOME, c.maxWorkers) || orchUsageBlock(req.model, c.usageLimit) || orch.reserveWorker(req.leader, HOME, id, title, c.maxWorkers, role);
  if (why) return orch.respond(id, HOME, { ok: false, error: why });
  const cwd = workspaceRootOf(leaderLive.cwd);
  // --worktree: 파일을 고치는 일꾼끼리 서로 덮어쓰지 않게 새 worktree에서 시작한다(git 저장소일 때만)
  let wt = null;
  if (req.worktree) {
    if (!fs.existsSync(path.join(cwd, '.git'))) { orch.dropReservation(req.leader, HOME, id); return orch.respond(id, HOME, { ok: false, error: `${cwd} is not the top of a git repository, so there is no worktree to make. Open the worker without --worktree.` }); }
    const name = 'orch-' + id.slice(0, 8);
    wt = { name, branch: 'worktree-' + name, path: path.join(cwd, '.claude', 'worktrees', name) };
  }
  let made;
  const message = typeof req.message === 'string' ? req.message : '';
  try { made = await createModelSession(req.model, title, cwd, wt && wt.name, message ? orch.briefPrompt(leaderLive.name, message, HOME) : undefined); } catch (e) { made = { error: String((e && e.message) || e) }; }
  if (made.error) { orch.dropReservation(req.leader, HOME, id); return orch.respond(id, HOME, { ok: false, error: made.error }); }
  const leaderTitle = (sessionBySid(req.leader) || {}).title || leaderLive.name;
  joinLeaderGroup(req.leader, leaderTitle, made.sid, role);
  const mode = copyLeaderMode(req.leader, made.sid);
  requestScan(true);
  // 일꾼 탭은 열리면서 앞으로 와 사용자가 보던 대장 탭을 가린다(Claude Code의 탭 열기 명령에 포커스를 두는 인자가 없다)
  const before = activeTab();
  const shownBefore = new Map(((vscode.window.tabGroups && vscode.window.tabGroups.all) || []).map((g) => [g.viewColumn, frontOfGroup(g)]));
  await openClaudeSession(made.sid);
  const shownAt = Date.now();
  // 탭을 열면 Claude Code가 그 세션을 띄운다. 띄워져야 SendMessage가 닿는다. 그때의 이름이 SendMessage 주소다
  // 새로 앞에 온 Claude 탭이 일꾼 탭이다. 이름으로 찾지 않는다: worktree 일꾼은 Claude Code 목록에 없어 탭 이름이 일꾼 제목이 아니다
  let live = null;
  let opened = null;
  const noteOpened = () => { const a = !opened && activeClaudeTab(); if (a && a !== before) opened = a; };
  for (const until = Date.now() + ORCH_OPEN_WAIT_MS; Date.now() < until;) {
    noteOpened();
    live = orch.liveSessions(HOME).get(made.sid) || null;
    if (live) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  noteOpened();
  // 일꾼이 뜬 뒤(숨은 탭에서 세션이 뜨는지 확인 못 해 기다린 뒤) 열기 전에 보던 탭(대장·파일 등 종류 상관없이)으로 돌아간다:
  // VS Code의 "앞서 쓴 편집기 열기". 그사이 사용자가 다른 탭으로 옮겼거나, 열기 전에 열린 탭이 없었으면 그대로 둔다
  if (before && opened) {
    const wait = shownAt + ORCH_BACK_AFTER_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    if (activeTab() === opened) {
      const g = tabGroupOf(opened);
      const bg = tabGroupOf(before);
      const prev = g && shownBefore.get(g.viewColumn);
      // 일꾼 탭이 사용자가 보던 칸과 다른 칸(예: 잠긴 Claude 칸)에 열렸다. 전체 "앞서 쓴 편집기"는 포커스만 보던 칸으로 옮기고
      // 일꾼 칸에는 일꾼 탭을 남긴다. 그래서 그 칸 안에서 앞서 보이던 탭으로 돌린 뒤 보던 칸으로 포커스를 옮긴다
      if (g && bg && g.viewColumn !== bg.viewColumn && prev && prev !== opened && g.tabs.includes(prev)) {
        try { await vscode.commands.executeCommand('workbench.action.openPreviousRecentlyUsedEditorInGroup'); } catch { /* 못 돌아가면 일꾼 탭에 둔다 */ }
        const focus = FOCUS_GROUP[bg.viewColumn - 1];
        // 없는 칸 번호로 부르면 VS Code가 칸을 새로 만든다. 그 칸이 아직 있을 때만 부른다
        if (focus && vscode.window.tabGroups.all.some((x) => x.viewColumn === bg.viewColumn)) {
          try { await vscode.commands.executeCommand(focus); } catch { /* 포커스는 일꾼 칸에 남는다 */ }
        }
      } else {
        try { await vscode.commands.executeCommand('workbench.action.openPreviousRecentlyUsedEditor'); } catch { /* 못 돌아가면 일꾼 탭에 둔다 */ }
      }
      if (frontOfGroup(tabGroupOf(opened)) !== opened) unseenWorkerTabs.add(opened);
    }
  }
  if (wt && live && live.name !== title) {
    for (const until = Date.now() + ORCH_NAME_WAIT_MS; Date.now() < until && live.name !== title;) {
      await new Promise((r) => setTimeout(r, 300));
      live = orch.liveSessions(HOME).get(made.sid) || live;
    }
  }
  const name = (live && live.name) || title;
  const folder = (live && live.cwd) || (wt ? wt.path : cwd);
  // worktree 없이 같은 폴더에서 일하는 다른 열린 일꾼(둘 다 파일을 고치면 서로 덮어쓴다)
  const sharedWith = wt ? [] : orch.openWorkers(orch.readLedger(req.leader, HOME)).filter((x) => !x.pending && !x.worktree && x.cwd && path.resolve(x.cwd) === path.resolve(folder)).map((x) => ((sessionBySid(x.sid) || {}).title || x.name));
  orch.recordWorker(req.leader, HOME, { sid: made.sid, name, title, role, model: req.model, cwd: folder, worktree: wt ? wt.name : '', leaderName: leaderLive.name }, id);
  // 새 일꾼은 CLAUDE.md와 대장의 첫 메시지만 안다. 프로젝트 안내(CLAUDE.md)가 없으면 대장에게 알린다
  const guide = ['CLAUDE.md', path.join('.claude', 'CLAUDE.md')].some((f) => { try { return fs.statSync(path.join(cwd, f)).isFile(); } catch { return false; } });
  return orch.respond(id, HOME, { ok: true, sid: made.sid, name, title, role, model: req.model, running: !!live, guide, cwd, mode, ...(message ? { briefed: true } : {}), folder: live ? live.cwd : '', ...(wt ? { worktree: wt } : {}), sharedWith });
}

// 일꾼 역할 바꾸기: 장부와 그룹(대장 그룹에 있는 그 일꾼만)을 같이 바꾼다
function orchRole(id, req) {
  const why = orch.checkRole(req.role);
  if (why) return orch.respond(id, HOME, { ok: false, error: why });
  const role = orch.oneLine(req.role, ROLE_MAX);
  const d = orch.readLedger(req.leader, HOME);
  const w = d.workers.find((x) => x.sid === req.worker && !x.closedAt && !x.pending);
  if (!w || !role) return orch.respond(id, HOME, { ok: false, error: 'no such open worker' });
  orch.setWorkerRole(req.leader, HOME, w.sid, role);
  updateGroups((gd) => {
    const g = gd.groups.find((x) => leadOf(x) === req.leader);
    if (!g || !g.members[w.sid]) return false;
    g.members[w.sid].role = role;
  });
  return orch.respond(id, HOME, { ok: true, role });
}

async function orchClose(id, req) {
  const d = orch.readLedger(req.leader, HOME);
  // leftover: 이미 닫힌 일꾼의 남은 탭만 닫는다(장부·그룹은 그대로)
  const w = d.workers.find((x) => x.sid === req.worker && !x.closedAt === !req.leftover);
  if (!w) return orch.respond(id, HOME, { ok: false, error: req.leftover ? 'no such closed worker' : 'no such open worker' });
  const r = req.leftover ? await closeWorkerTabs(w) : await closeWorker(req.leader, w);
  return orch.respond(id, HOME, { ok: true, ...(req.leftover ? {} : { tabClosed: r.tabs > 0 }), ...r });
}

async function closeWorker(leader, w) {
  const r = await closeWorkerTabs(w);
  orch.markClosed(leader, HOME, w.sid);
  // 닫은 일꾼은 대장 그룹에서도 뺀다: "꺼짐" 카드가 쌓이지 않게. 인계 파일과 맡긴 일은 장부("일꾼과 할 일")에 남는다
  updateGroups((gd) => {
    const g = gd.groups.find((x) => leadOf(x) === leader);
    if (!g || !g.members[w.sid]) return false;
    delete g.members[w.sid];
  });
  return r;
}

// 다 끝내고 인계까지 남긴 채 쉬는 일꾼을 닫는다(대장이 닫기를 잊으면 자리와 탭이 남는다). 그 탭이 있는 창만, 사용자가 그 탭을 보고 있지 않을 때만.
// 탭은 이름으로 찾으므로, 같은 이름의 다른 세션이 떠 있으면 남의 탭을 닫지 않게 건드리지 않는다
async function closeFinishedWorkers() {
  if (orchBusy) return;
  orchBusy = true;
  try {
    for (const g of loadGroups().groups) {
      const leader = g.orch && leadOf(g);
      if (!leader) continue;
      const d = orch.readLedger(leader, HOME);
      if (!orch.openWorkers(d).length) continue;
      const live = orch.liveSessions(HOME);
      for (const w of orch.finishedWorkers(d, live)) {
        const titles = [...new Set([(sessionBySid(w.sid) || {}).title, live.get(w.sid).name, w.title].filter(Boolean))];
        const tabs = claudeTabsOf(titles);
        if (!tabs.length || tabs.includes(activeTab())) continue;
        if ([...live].some(([sid, s]) => sid !== w.sid && titles.includes(s.name))) continue;
        await closeWorker(leader, w);
      }
    }
  } catch { /* 다음 확인 때 다시 */ } finally { orchBusy = false; }
}

// 요청 받기: 대장 세션이 살아 있고 그 작업 폴더가 이 창에 열려 있을 때만 가져간다
async function takeOrchRequests() {
  if (orchBusy || !(vscode.workspace.workspaceFolders || []).length) return;
  const items = orch.pendingRequests(HOME);
  if (!items.length) return;
  orchBusy = true;
  try {
    const live = orch.liveSessions(HOME);
    for (const it of items) {
      const leaderLive = live.get(String(it.req.leader || ''));
      if (!leaderLive || !leaderLive.cwd || !inWorkspace({ cwd: leaderLive.cwd })) continue;
      if (!orch.claimRequest(it)) continue;
      try {
        const g = it.req.op === 'open' ? orchGroupOf(String(it.req.leader)) : null;
        if (it.req.op === 'open' && !g) orch.respond(it.id, HOME, { ok: false, error: L('Only the lead of a group can open workers. The user makes a group in the Sessions view, makes this session its lead, and turns on the group\'s Orchestration switch.') });
        else if (it.req.op === 'open' && !g.orch) orch.respond(it.id, HOME, { ok: false, error: L('Orchestration is off for the group "{0}". The user can turn it on with the switch at the top of that group in the Sessions view.', g.name) });
        else if (it.req.op === 'open') await orchOpen(it.id, it.req, leaderLive);
        else if (it.req.op === 'role') orchRole(it.id, it.req);
        else await orchClose(it.id, it.req);
      } catch (e) {
        try { orch.respond(it.id, HOME, { ok: false, error: String((e && e.message) || e).slice(0, 300) }); } catch { /* 답을 못 쓰면 명령이 기다리다 끝난다 */ }
      }
    }
  } finally { orchBusy = false; }
}

// 사용자가 "변경 파일"을 눌러 불러온 세션: 세션 → 읽기 시작 시각. 보는 기간 밖이어도 그 세션의 마지막 작업 구간을 읽는다(이 창을 다시 불러올 때까지)
// ---------- 바깥에서 세션 열기(주소) ----------
// 데스크톱 알림 배너 등이 여는 주소: vscode://kms-labs.session-watchtower/open?key=…&title=…&folder=…&root=…
// key: 세션 ID sha256 앞 12자(알림 훅이 보내는 값), title: 세션 이름(훅처럼 40자에서 자르고 "…"),
// folder/root: 작업 폴더·프로젝트 폴더 이름. key가 맞는 세션을 먼저 찾고, 없으면 이름으로 찾는다.
// 주소는 마지막으로 앞에 있던 VS Code 창이 받으므로, 보내는 쪽이 그 세션의 창을 먼저 앞으로 가져온다.
// 이미 목록에 있는 세션만 열고, 주소로 받은 글자를 명령이나 프롬프트로 넘기지 않는다.
const sessionKeyOf = (sid) => crypto.createHash('sha256').update(String(sid)).digest('hex').slice(0, 12);
const titleText = (t) => Array.from(String(t || '').replace(/\s+/g, ' ').trim()).filter((ch) => !/\p{C}/u.test(ch)).join('');

function sameTitle(title, wanted) {
  const a = titleText(title);
  const b = titleText(wanted);
  if (!b) return false;
  if (a === b) return true;
  const cut = b.endsWith('…') ? b.slice(0, -1) : b.endsWith('...') ? b.slice(0, -3) : ''; // 알림 쪽에서 잘린 이름
  return cut.trim().length > 0 && a.startsWith(cut);
}

function inFolder(s, folder, root) {
  const parts = String(s.cwd || '').split(/[\\/]/);
  return (!!folder && parts[parts.length - 1] === folder) || (!!root && parts.includes(root));
}

// 기록을 (다시) 읽게 하고 다 읽을 때까지 기다린다. 주소로 막 켜진 창은 아직 아무것도 읽지 않았다.
async function sessionsReady(again, ms) {
  if (again || !loaded) requestScan(false);
  const until = Date.now() + ms;
  while ((!loaded || stillReading || inflight) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
}

async function findSessions(want) {
  const match = () => {
    const list = raw.filter((s) => s && s.sid);
    let hits = want.key ? list.filter((s) => !String(s.sid).startsWith('codex:') && sessionKeyOf(s.sid) === want.key) : [];
    if (!hits.length && want.title) hits = list.filter((s) => sameTitle(s.title, want.title));
    if (hits.length > 1 && (want.folder || want.root)) {
      const near = hits.filter((s) => inFolder(s, want.folder, want.root));
      if (near.length) hits = near;
    }
    return hits;
  };
  await sessionsReady(false, 15000);
  let hits = match();
  if (!hits.length) { await sessionsReady(true, 15000); hits = match(); } // 마지막 읽기 뒤에 생긴 세션일 수 있다
  return hits;
}

async function openFromUri(uri) {
  if (!uri || uri.path !== '/open') return undefined;
  const q = new URLSearchParams(uri.query || '');
  const text = (k) => String(q.get(k) || '').slice(0, 200);
  const key = String(q.get('key') || '');
  const want = { key: /^[0-9a-f]{12}$/.test(key) ? key : '', title: text('title'), folder: text('folder'), root: text('root') };
  if (!want.key && !want.title) return undefined;
  const hits = await findSessions(want);
  if (!hits.length) return vscode.window.showInformationMessage(L('The session "{0}" is not in the list of this window.', want.title || want.key));
  if (hits.length === 1) return openClaudeSession(hits[0].sid);
  hits.sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0));
  const items = hits.map((s) => ({
    label: s.title || s.sid.slice(0, 8),
    description: [s.cwd ? path.basename(s.cwd) : '', s.lastActivity ? fmtAgo(s.lastActivity) : ''].filter(Boolean).join(' · '),
    sid: s.sid,
  }));
  const choice = await vscode.window.showQuickPick(items, { placeHolder: L('Several sessions have this name. Which one?') });
  return choice ? openClaudeSession(choice.sid) : undefined;
}

const pinned = new Map();
let pendingReveal = null;

async function revealSession(arg, afterLoad) {
  const sid = sidOf(arg);
  const s = model.find((x) => x.sid === sid);
  const hasFiles = !!s && (s.files.length > 0 || s.unresolved.length > 0);
  if (!hasFiles && !afterLoad && !aliveOnly && !pinned.has(sid)) {
    // 보는 기간 안에 바꾼 파일이 없는 세션: 그 세션이 마지막으로 일한 구간(보는 기간만큼)을 읽어 온다
    const r = raw.find((x) => x.sid === sid);
    if (r) {
      pinned.set(sid, (r.lastActivity || Date.now()) - cfg().lookbackHours * 3600000);
      pendingReveal = sid;
      requestScan(true);
      return undefined;
    }
  }
  if (!s || !treeView || (afterLoad && !hasFiles)) {
    if (afterLoad) return vscode.window.showInformationMessage(L("No recorded file changes in the last {0} of this session's work.", spanShort(cfg().lookbackHours)));
    return vscode.window.showInformationMessage(aliveOnly ? L('This session is hidden by the "open only" filter.') : L('This session has no changed files in the last {0}.', spanShort(cfg().lookbackHours)));
  }
  try {
    await treeView.reveal({ t: 'session', s }, { select: true, focus: false, expand: true });
  } catch {
    /* 창이 접혀 있으면 실패할 수 있음 */
  }
}

// ---------- 비교 화면 ----------

function git(args, cwd) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 10000 }, (err, out) => resolve(err ? null : out));
  });
}

async function readRecord(file, offset, length) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    await fh.read(buf, 0, length, offset);
    return JSON.parse(buf.toString('utf8'));
  } finally {
    await fh.close();
  }
}

function applyEdit(orig, oldS, newS, all) {
  if (typeof orig !== 'string' || typeof oldS !== 'string' || typeof newS !== 'string' || oldS === '') return null;
  if (all) return orig.split(oldS).join(newS);
  const i = orig.indexOf(oldS);
  if (i < 0) return null;
  return orig.slice(0, i) + newS + orig.slice(i + oldS.length);
}

function hunksToSides(hunks) {
  // 주의: 번역 함수 L과 이름이 겹치지 않게 lefts/rights로 쓴다
  const lefts = [];
  const rights = [];
  (Array.isArray(hunks) ? hunks : []).forEach((h, i) => {
    if (i > 0 || (h && h.oldStart > 1)) {
      const sep = `⋯ ${L('(near line {0})', h.oldStart)} ⋯`;
      lefts.push(sep);
      rights.push(sep);
    }
    for (const l of (h && h.lines) || []) {
      if (typeof l !== 'string') continue;
      const p = l[0];
      const t = l.slice(1);
      if (p === ' ') { lefts.push(t); rights.push(t); } else if (p === '-') lefts.push(t); else if (p === '+') rights.push(t);
    }
  });
  return { left: lefts.join('\n'), right: rights.join('\n'), partial: true };
}

// Codex apply_patch 한 파일 부분 → 비교 양쪽(@@는 구간 나눔)
async function sidesForCodex(c) {
  const o = await readRecord(c.file, c.offset, c.length);
  const text = codexPatchText((o && o.payload) || null) || '';
  const part = parsePatch(text, '')[c.idx];
  if (!part) return { left: '', right: '', partial: true };
  if (part.op === 'Delete') return { left: L('(This file was deleted.)'), right: '', partial: true };
  const lefts = [];
  const rights = [];
  for (const l of part.lines) {
    if (l.startsWith('@@')) { const sep = '⋯'; if (lefts.length || rights.length) { lefts.push(sep); rights.push(sep); } continue; }
    const t = l.slice(1);
    if (l[0] === '+') rights.push(t); else if (l[0] === '-') lefts.push(t); else { lefts.push(t); rights.push(t); }
  }
  return { left: lefts.join('\n'), right: rights.join('\n'), partial: part.op !== 'Add' };
}

async function sidesForEdit(c) {
  const o = await readRecord(c.file, c.offset, c.length);
  const r = (o && o.toolUseResult) || {};
  if (r.type === 'create' || r.type === 'update') return { left: typeof r.originalFile === 'string' ? r.originalFile : '', right: String(r.content || ''), partial: false };
  const right = applyEdit(r.originalFile, r.oldString, r.newString, r.replaceAll);
  if (right !== null) return { left: r.originalFile, right, partial: false };
  return hunksToSides(r.structuredPatch);
}

async function sidesForBash(c) {
  const o = await readRecord(c.file, c.offset, c.length);
  const bd = (o && o.toolUseResult && o.toolUseResult.bashEditDiff) || {};
  const files = Array.isArray(bd.files) ? bd.files : [];
  const fx = files.find((x) => x && x.filePath === c.path) || (c.idx >= 0 ? files[c.idx] : null);
  if (!fx) return { left: '', right: L('(The changed lines of this command were not recorded; only the file name was.)'), partial: true };
  return hunksToSides(fx.hunks);
}

async function sidesForCommit(c) {
  const left = await git(['show', `${c.sha}^:${c.rel}`], c.top);
  const right = await git(['show', `${c.sha}:${c.rel}`], c.top);
  return { left: left === null ? '' : left, right: right === null ? '' : right, partial: false };
}

// 세션이 이 파일을 처음 바꾸기 직전의 커밋된 내용(셸로 바꾼 파일의 기준선)
async function commitTextBefore(p, ts) {
  const dir = path.dirname(p);
  const rel = './' + path.basename(p);
  const sha = await git(['log', '-1', '--format=%H', `--before=${new Date(ts - 1000).toISOString()}`, '--', rel], dir);
  if (!sha || !sha.trim()) return null;
  return git(['show', `${sha.trim()}:${rel}`], dir);
}

// 비교 창에 넣을 가상 문서 두 개(왼쪽·오른쪽). 주소의 경로는 실제 파일 위치처럼 보이게 하고(여러 파일 비교 창의 머리글에 그대로 나온다),
// 어느 비교의 어느 쪽인지는 뒤(query)에 적는다. 두 쪽의 경로가 같아야 "이름 바뀜"으로 표시되지 않는다.
function registerDiff(desc, name, where) {
  const id = String(++diffSeq);
  diffRegistry.set(id, desc);
  if (diffRegistry.size > 300) diffRegistry.delete(diffRegistry.keys().next().value);
  const dir = String(where || '').split(/[\\/]/).filter(Boolean).join('/');
  const mk = (side) => vscode.Uri.from({ scheme: DIFF_SCHEME, path: '/' + (dir ? dir + '/' : '') + name, query: `${id}-${side}` });
  return { left: mk('left'), right: mk('right') };
}

const contentProvider = {
  async provideTextDocumentContent(uri) {
    const [id, side] = String(uri.query || '').split('-');
    const desc = diffRegistry.get(id);
    if (!desc) return L('(Please reopen: the comparison data is gone.)');
    try {
      if (!desc.sides) desc.sides = desc.load();
      const s = await desc.sides;
      return side === 'left' ? s.left : s.right;
    } catch (e) {
      return L('(Could not read the content: {0})', String((e && e.message) || e));
    }
  },
};

function loaderFor(c) {
  if (c.kind === 'edit') return () => sidesForEdit(c);
  if (c.kind === 'bash') return () => sidesForBash(c);
  if (c.kind === 'cxedit') return () => sidesForCodex(c);
  if (c.kind === 'commit' && c.top) return () => sidesForCommit(c);
  return null;
}

// 파일 하나의 "이 세션이 한 변경" 양쪽.
// 왼쪽: 세션이 처음 건드리기 전(편집 기록의 원본 → 커밋 직전 → 그 앞 커밋 순으로 찾음)
// 오른쪽: 편집 도구·커밋으로만 바꿨으면 세션의 마지막 변경 직후(다른 세션 변경이 덜 섞임), 아니면 지금 디스크
async function fileSides(f) {
  const changes = [...f.changes].sort((a, b) => a.ts - b.ts);
  const oldest = changes[0];
  const newest = changes[changes.length - 1];
  const exists = fs.existsSync(f.path);
  let left = null;
  let leftLabel = L('before session');
  if (oldest.created) { left = ''; leftLabel = L('new file'); }
  else if (oldest.kind === 'edit') {
    try { const s = await sidesForEdit(oldest); if (!s.partial) left = s.left; } catch { left = null; }
  } else if (oldest.kind === 'commit' && oldest.top) {
    const t = await git(['show', `${oldest.sha}^:${oldest.rel}`], oldest.top);
    left = t === null ? '' : t;
  }
  if (left === null && exists) {
    const t = await commitTextBefore(f.path, oldest.ts);
    if (t !== null) { left = t; leftLabel = L('last commit before session'); }
  }
  let right = null;
  let rightLabel = L('now');
  if (changes.every((c) => c.kind === 'edit')) {
    try { const s = await sidesForEdit(newest); if (!s.partial) { right = s.right; rightLabel = L('end of session'); } } catch { right = null; }
  } else if (changes.every((c) => c.kind === 'commit') && newest.top) {
    const t = await git(['show', `${newest.sha}:${newest.rel}`], newest.top);
    right = t === null ? '' : t;
    rightLabel = L('end of session');
  }
  return { left, right, exists, title: `${leftLabel} ↔ ${rightLabel}` };
}

async function openChangeDiff(el) {
  const { c, f } = el;
  const name = path.basename(f.path);
  const load = loaderFor(c);
  if (!load) return openFileDiff({ ...el, t: 'file' });
  const label = c.kind === 'commit' ? L('commit {0}', String(c.sha).slice(0, 8)) : `${kindText(c.kind)} ${fmtTime(c.ts, true)}`;
  const u = registerDiff({ load }, name);
  await vscode.commands.executeCommand('vscode.diff', u.left, u.right, `${name} (${label})`, { preview: true });
}

// 비교 화면 한 쌍의 주소(왼쪽은 항상 가상 문서, 오른쪽은 세션 끝 내용 또는 지금 디스크 파일)
async function diffPair(f, s) {
  const name = path.basename(f.path);
  const where = s ? displayDir(f.path, s) : '';
  const sd = await fileSides(f);
  if (sd.left === null) {
    const latest = f.changes.find((c) => loaderFor(c));
    if (!latest) return null;
    const u = registerDiff({ load: loaderFor(latest) }, name, where);
    return { left: u.left, right: u.right, title: `${kindText(latest.kind)} ${fmtTime(latest.ts, true)}` };
  }
  const u = registerDiff({ load: async () => ({ left: sd.left, right: sd.right === null ? '' : sd.right }) }, name, where);
  const right = sd.right !== null ? u.right : sd.exists ? vscode.Uri.file(f.path) : u.right;
  return { left: u.left, right, title: sd.title };
}

// 그림·압축 파일 같은 글자가 아닌 파일인가(앞부분에 0 바이트가 있으면 그렇다고 본다). 이런 파일은 글자 비교 창으로 열 수 없다
function looksBinary(p) {
  let fd;
  try {
    fd = fs.openSync(p, 'r');
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0);
  } catch { return false; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* 이미 닫힘 */ } }
}

// 파일을 그 종류에 맞는 편집기로 연다(그림은 그림 보기로). showTextDocument는 그림에서 "cannot open … binary" 오류를 낸다
function openPlain(p) {
  return vscode.commands.executeCommand('vscode.open', vscode.Uri.file(p), { preview: true });
}

async function openFileDiff(el, o) {
  const { f } = el;
  const name = path.basename(f.path) + (o && o.label ? ' · ' + String(o.label).replace(/\s+/g, ' ').slice(0, 30) : '');
  const preview = !(o && o.keep);
  if (fs.existsSync(f.path) && looksBinary(f.path)) return openPlain(f.path);
  const pair = await diffPair(f, el.s);
  if (!pair) {
    if (fs.existsSync(f.path)) return openPlain(f.path);
    return vscode.window.showInformationMessage(L('{0}: nothing to compare (the file no longer exists).', name));
  }
  await vscode.commands.executeCommand('vscode.diff', pair.left, pair.right, `${name} (${pair.title})`, { preview });
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function run() { while (next < items.length) { const i = next++; try { out[i] = await fn(items[i]); } catch { out[i] = null; } } }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return out;
}

// 세션 하나가 바꾼 파일 전부를 VS Code의 여러 파일 비교 창 하나로 연다
async function openSessionChanges(arg) {
  const sid = sidOf(arg);
  const s = model.find((x) => x.sid === sid);
  if (!s || !s.files.length) {
    return vscode.window.showInformationMessage(L('This session has no changed files in the last {0}.', spanShort(cfg().lookbackHours)));
  }
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: L('Preparing the changes of "{0}"…', s.title) }, async () => {
    const pairs = await mapLimit(s.files, 6, (f) => diffPair(f, s));
    const resources = [];
    s.files.forEach((f, i) => { if (pairs[i]) resources.push([vscode.Uri.file(f.path), pairs[i].left, pairs[i].right]); });
    if (!resources.length) return vscode.window.showInformationMessage(L('{0}: nothing to compare (the file no longer exists).', s.title));
    // 셸 글자로 추정만 한 파일은 바뀐 내용 기록이 없어 비교할 수 없다 → 조용히 빼지 말고 알린다
    const skipped = s.files.length - resources.length;
    if (skipped > 0) vscode.window.showInformationMessage(L('{0} file(s) were left out: they were only guessed from shell commands, so there is no recorded change to compare.', skipped));
    try {
      await vscode.commands.executeCommand('vscode.changes', L('{0} — changed files', s.title), resources);
    } catch {
      // 여러 파일 비교 창이 없는 VS Code면 첫 파일만
      await vscode.commands.executeCommand('vscode.diff', resources[0][1], resources[0][2], path.basename(s.files[0].path), { preview: true });
    }
  });
}

// ---------- 탐색기 표시(지금 고치는 파일) ----------
// VS Code는 확장이 탐색기의 파일 그림을 바꾸거나 움직이게 하는 길을 주지 않는다. 줄 수 있는 것은 글자 배지(2자 이하)·이름 색·마우스 설명뿐이다.
// 그래서 배지 글자를 반달 모양 넷으로 번갈아 바꿔 도는 것처럼 보이게 한다("움직임 줄이기"를 켠 사람에게는 멈춘 점).
// 표시는 파일을 품은 폴더에도 색과 점으로 번진다(접힌 폴더 안에서 고치는 중인 것도 보이게).

const SPIN_FRAMES = ['◐', '◓', '◑', '◒'];
const SPIN_MS = 400;
const SPIN_MAX_FILES = 20; // 한꺼번에 많은 파일이 바뀌면(포매터 등) 돌리지 않고 멈춘 점으로: 0.4초마다 수백 줄을 다시 그리게 하지 않는다
const explorerEvents = new vscode.EventEmitter();
let explorerLive = new Map(); // 경로 열쇠 → { state: 'editing' | 'approval', title, uri }
let spinFrame = 0;
let spinTimer = null;
const pathKey = (p, platform = process.platform) => (platform === 'win32' ? String(p).toLowerCase() : String(p));

// 작업 폴더 안의 파일이면 탐색기가 쓰는 주소로 바꾼다(원격 창은 작업 폴더와 같은 scheme·authority). 폴더 밖이면 null
function workspaceUri(p) {
  const k = pathKey(p);
  for (const f of vscode.workspace.workspaceFolders || []) {
    const r = pathKey(f.uri.fsPath);
    if (!k.startsWith(r.endsWith(path.sep) ? r : r + path.sep)) continue;
    const u = vscode.Uri.file(p);
    return f.uri.scheme && f.uri.scheme !== 'file' ? u.with({ scheme: f.uri.scheme, authority: f.uri.authority }) : u;
  }
  return null;
}

function stopSpin() {
  if (spinTimer) { clearInterval(spinTimer); spinTimer = null; }
}

function updateExplorerMarks() {
  const next = new Map();
  if (cfg().explorerMarks) {
    for (const s of model) {
      if (!s.alive) continue;
      for (const f of s.files) {
        const state = liveState(s, f);
        if (!state) continue;
        const k = pathKey(f.path);
        const had = next.get(k);
        if (had && (had.state === 'approval' || state !== 'approval')) continue; // 승인을 기다리는 쪽이 먼저
        const uri = had ? had.uri : workspaceUri(f.path);
        if (uri) next.set(k, { state, title: String(s.title).replace(/\s+/g, ' ').slice(0, 60), uri });
      }
    }
  }
  const changed = [];
  for (const [k, v] of next) { const o = explorerLive.get(k); if (!o || o.state !== v.state || o.title !== v.title) changed.push(v.uri); }
  for (const [k, v] of explorerLive) if (!next.has(k)) changed.push(v.uri);
  explorerLive = next;
  const editing = () => [...explorerLive.values()].filter((v) => v.state === 'editing').map((v) => v.uri);
  const n = editing().length;
  const spin = n > 0 && n <= SPIN_MAX_FILES && vscode.workspace.getConfiguration('workbench').get('reduceMotion') !== 'on';
  const was = !!spinTimer;
  if (!spin) stopSpin();
  else if (!spinTimer) {
    spinTimer = setInterval(() => {
      spinFrame = (spinFrame + 1) % SPIN_FRAMES.length;
      const uris = editing();
      if (uris.length) explorerEvents.fire(uris); else stopSpin();
    }, SPIN_MS);
    if (spinTimer.unref) spinTimer.unref();
  }
  // 도는 모양 ↔ 멈춘 점으로 표시 방식이 바뀌면, 이미 표시된 파일도 다시 그리게 한다
  if (was !== !!spinTimer && n) explorerEvents.fire(editing());
  if (changed.length) explorerEvents.fire(changed);
}

const explorerMarks = {
  onDidChangeFileDecorations: explorerEvents.event,
  provideFileDecoration(uri) {
    if (!explorerLive.size || !uri || uri.scheme === ITEM_SCHEME || uri.scheme === DIFF_SCHEME || !uri.fsPath) return undefined;
    const e = explorerLive.get(pathKey(uri.fsPath));
    if (!e || uri.scheme !== e.uri.scheme) return undefined;
    const d = e.state === 'approval'
      ? new vscode.FileDecoration('!', L('"{0}" is waiting for your approval to edit this file · Watchtower', e.title), new vscode.ThemeColor('charts.blue'))
      : new vscode.FileDecoration(spinTimer ? SPIN_FRAMES[spinFrame] : '●', L('Being edited now by "{0}" · Watchtower', e.title), new vscode.ThemeColor('charts.green'));
    d.propagate = true;
    return d;
  },
};

// ---------- 파일 장식(A/M/C/S 글자) ----------

const decorations = {
  provideFileDecoration(uri) {
    if (uri.scheme !== ITEM_SCHEME) return undefined;
    switch (uri.query) {
      case 'A': return new vscode.FileDecoration('A', L('Created in this session'), new vscode.ThemeColor('gitDecoration.addedResourceForeground'));
      case 'M': return new vscode.FileDecoration('M', L('Modified in this session'), new vscode.ThemeColor('gitDecoration.modifiedResourceForeground'));
      case 'D': return new vscode.FileDecoration('D', L('Not on disk anymore (deleted)'), new vscode.ThemeColor('gitDecoration.deletedResourceForeground'));
      case '?': return new vscode.FileDecoration('?', L('Guessed from shell commands (not certain)'), new vscode.ThemeColor('gitDecoration.ignoredResourceForeground'));
      default: return undefined;
    }
  },
};

// ---------- 읽기 스레드 ----------

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker(path.join(__dirname, 'worker.js'));
  worker.on('message', onWorkerMessage);
  worker.on('error', (e) => {
    lastError = String((e && e.message) || e);
    worker = null;
    inflight = false;
    provider.fire();
  });
  worker.on('exit', () => { worker = null; inflight = false; });
  return worker;
}

function requestScan(force) {
  if (stopped) return;
  if (inflight) { pending = { force: !!(force || (pending && pending.force)) }; return; }
  inflight = true;
  try {
    ensureWorker().postMessage({ type: 'scan', id: ++reqId, opts: workerOpts({ force: !!force }) });
  } catch (e) {
    inflight = false;
    lastError = String((e && e.message) || e);
    provider.fire();
  }
}

function onWorkerMessage(m) {
  if (m.type === 'partial') {
    // 처음 읽는 도중: 먼저 읽은 세션부터 보여 준다(읽기는 계속됨)
    lastError = null;
    loaded = true;
    stillReading = true;
    raw = m.sessions || [];
    applyInheritedNames(raw);
    statusSessions = raw.filter((s) => s.alive);
    rebuild();
    updateStatusBar();
    return;
  }
  if (m.type === 'status') {
    statusInflight = false;
    // 실행 중 목록만 읽은 결과 + 마지막 전체 읽기에서 본 Codex 작업 중·쉼 세션(마지막 활동 6시간 안)
    statusSessions = (m.sessions || []).concat(raw.filter((s) => s.agent === 'codex' && s.alive));
    updateStatusBar();
    checkWaiting(statusSessions);
    // 이 폴더의 세션이 일하기 시작했으면 다음 주기를 기다리지 않고 기록을 읽는다(멈춤은 여기서 판단하지 않는다: 이 목록의 기록 시각은 낡았을 수 있다)
    if (backgroundWanted() && workingHere()) requestScan(false);
    return;
  }
  inflight = false;
  const wasReading = stillReading;
  stillReading = false;
  if (m.type === 'same' && wasReading) rebuild(); // "더 읽는 중" 표시 지우기
  if (m.type === 'error') {
    lastError = String(m.message || '').split('\n')[0];
    provider.fire();
  } else if (m.type === 'result') {
    lastError = null;
    loaded = true;
    raw = m.sessions || [];
    extraTokens = m.tokens || {};
    try { inheritCleared(raw); } catch (e) { console.error('[clear inherit]', e); } // 실패해도 목록은 그린다
    applyInheritedNames(raw);
    statusSessions = raw.filter((s) => s.alive);
    rebuild();
    updateStatusBar();
    updateUsage();
    if (pendingReveal) { const sid = pendingReveal; pendingReveal = null; revealSession(sid, true); }
  } else if (m.type === 'same' && Date.now() - lastFire > 60000) {
    provider.fire(); // "N분 전·N분째" 글자만 새로
    sessionsWebview.post();
    updateStatusBar();
  }
  // 달라진 것이 없다는 답("same")에도 확인한다: 기다림이 이어지는지, 조용한 지 얼마나 됐는지는 시간이 지나야 알 수 있다
  checkWaiting(statusSessions);
  if (m.type === 'result' || m.type === 'same') { checkStuck(raw.filter((s) => s.alive)); checkCut(raw.filter((s) => s.alive)); } // 방금 기록을 읽은 결과로만 판단한다
  if (pending) {
    const p = pending;
    pending = null;
    requestScan(p.force);
  }
}

// 이 확장의 창이 안 보일 때(사용자가 파일 탐색기를 보고 있을 때)도 탐색기 표시·겹침 알림·멈춤 알림은 대화 기록을 읽어야 맞게 나온다.
// 가벼운 확인(실행 중 목록만)의 "마지막 기록 시각"은 마지막으로 기록을 읽은 때에 멈춰 있어서, 그것만으로 판단하면 틀린다.
// 이 폴더에서 일하는 세션이 있으면 확인 때마다, 없으면 BG_EVERY번에 한 번만 기록을 읽는다(달라진 줄만 읽어 한 번에 몇 ms).
const BG_EVERY = 12;
let bgTicks = 0;
function backgroundWanted() {
  const o = cfg();
  return o.explorerMarks || o.notifyOverlap || o.notifyStuckMinutes > 0;
}
function workingHere() {
  return statusSessions.some((s) => s.alive && (s.status === 'busy' || s.status === 'waiting') && inWorkspace(s));
}

function startTimer() {
  if (timer) clearInterval(timer);
  timer = setInterval(() => {
    takeOpenRequests(); // 다른 창이 맡긴 대화 열기(요청 폴더 하나만 본다)
    if (boardHost && (cfg().phoneBoardEnabled || boardHost.state() !== 'off')) syncBuiltInBoard(false); // 30초에 한 번: 다른 창이 맡던 보드가 꺼졌으면 넘겨받기
    if (Date.now() - windowEntryAt > 10 * 60000) writeWindowEntry();
    updateUsage(); // 파일 시각만 본다(바뀌었을 때만 읽음)
    if (checkMemoRequests()) writeTeamRosters(); // 대장이 보드 연결을 부탁했는지(그룹마다 파일 하나가 있는지만 본다), 결과를 명단에 적는다
    if (groupsChangedOnDisk() || boardFilesChanged()) { rebuildSessions(); checkDeployMoves(); } // 다른 VS Code 창이 그룹을 바꿨거나, 대장이 보드의 역할을 고쳤다
    if (sessionsView && sessionsView.visible) refreshPhoneBoards(false); // 1분에 한 번까지, 세션 창이 보일 때만
    if ((treeView && treeView.visible) || (sessionsView && sessionsView.visible)) { requestScan(false); return; }
    const bg = backgroundWanted();
    if (bg && (workingHere() || bgTicks++ % BG_EVERY === 0)) requestScan(false);
    else if (bg || cfg().statusBar || cfg().notifyWaiting) requestStatus();
  }, cfg().pollSeconds * 1000);
}

// ---------- 아래 상태 표시줄 ----------

let statusItem = null;
let statusSessions = [];
let statusInflight = false;

function requestStatus() {
  if (stopped || statusInflight) return;
  statusInflight = true;
  try {
    ensureWorker().postMessage({ type: 'status', id: ++reqId, opts: workerOpts() });
  } catch {
    statusInflight = false;
  }
}

// 이 폴더의 세션이 승인·답을 기다리기 시작하면 한 번 알린다. 금방 풀리는 대기(자동 승인 등)는 알리지 않으려고 두 번 연속 확인될 때만
const waitingSeen = new Map(); // 세션 → 처음 본 시각 또는 'done'(이미 알림)
function checkWaiting(list) {
  if (!cfg().notifyWaiting) { waitingSeen.clear(); return; }
  const now = new Set();
  for (const s of list) {
    if (!s.alive || s.status !== 'waiting' || !inWorkspace(s)) continue;
    now.add(s.sid);
    const seen = waitingSeen.get(s.sid);
    if (seen === 'done') continue;
    if (!seen) { waitingSeen.set(s.sid, Date.now()); continue; }
    if (Date.now() - seen < 1500) continue;
    waitingSeen.set(s.sid, 'done');
    const what = s.waitingFor === 'permission prompt' ? L('needs approval') : s.waitingFor === 'input needed' ? L('needs answer') : L('waiting');
    const open = L('Open conversation');
    Promise.resolve(vscode.window.showInformationMessage(L('"{0}" is waiting for you: {1}', s.title, what), open)).then((pick) => { if (pick === open) openClaudeSession(s.sid); });
  }
  for (const sid of [...waitingSeen.keys()]) if (!now.has(sid)) waitingSeen.delete(sid);
}

// 끊긴 백그라운드 작업이 있는데 그 뒤 답이 없는 세션을 한 번 알린다(끊김마다 한 번). 이 알림 없이 쉬던 일꾼이 밤새 멈춘 일이 있다(12-15)
const cutSeen = new Map(); // 세션 → 알린 끊김 시각
function checkCut(list) {
  if (!cfg().notifyWaiting) { cutSeen.clear(); return; }
  for (const s of list) {
    const cut = inWorkspace(s) ? cutOf(s) : null;
    if (!cut) { cutSeen.delete(s.sid); continue; }
    if (cutSeen.get(s.sid) === cut.ts) continue;
    cutSeen.set(s.sid, cut.ts);
    const open = L('Open conversation');
    Promise.resolve(vscode.window.showWarningMessage(L('"{0}" had a background task cut when its session restarted, and has not answered since: {1}', s.title, cut.what.join(', ') || '?'), open)).then((pick) => { if (pick === open) openClaudeSession(s.sid); });
  }
}

// 작업 중인데 한참 동안 새 기록이 없는 세션(멈췄을 수 있다)을 한 번 알린다. 기록이 다시 생기면 다음에 또 알릴 수 있다
const stuckSeen = new Map(); // 세션 → 알렸을 때의 마지막 기록 시각
function checkStuck(list) {
  const limit = cfg().notifyStuckMinutes;
  if (!limit) { stuckSeen.clear(); return; }
  const now = new Set();
  for (const s of list) {
    if (!s.alive || s.status !== 'busy' || !inWorkspace(s) || !s.lastActivity) continue;
    now.add(s.sid);
    const quiet = Math.floor((Date.now() - s.lastActivity) / 60000);
    if (quiet < limit) { stuckSeen.delete(s.sid); continue; }
    if (stuckSeen.get(s.sid) === s.lastActivity) continue;
    stuckSeen.set(s.sid, s.lastActivity);
    const open = L('Open conversation');
    Promise.resolve(vscode.window.showWarningMessage(L('"{0}" has been working for {1} minutes without writing anything new. It may be stuck.', s.title, quiet), open)).then((pick) => { if (pick === open) openClaudeSession(s.sid); });
  }
  for (const sid of [...stuckSeen.keys()]) if (!now.has(sid)) stuckSeen.delete(sid);
}

function updateStatusBar() {
  if (!statusItem) return;
  if (!cfg().statusBar) { statusItem.hide(); return; }
  // 숫자는 이 폴더의 세션만 센다(세션 상태 창의 머리말·"열린 세션" 단추와 같은 기준). 다른 폴더는 설명에 따로 적는다
  const groups = { busy: [], waiting: [], done: [], idle: [] };
  const elsewhere = { busy: 0, waiting: 0 };
  for (const s of statusSessions) {
    const k = stateOf(s).key;
    if (!inWorkspace(s)) { if (k in elsewhere) elsewhere[k]++; continue; }
    if (groups[k]) groups[k].push(s);
  }
  const parts = [];
  if (groups.busy.length) parts.push(`$(loading~spin) ${groups.busy.length}`);
  if (groups.waiting.length) parts.push(`$(bell-dot) ${groups.waiting.length}`);
  if (groups.done.length) parts.push(`$(check) ${groups.done.length}`);
  statusItem.text = parts.length ? parts.join('  ') : `$(eye) ${groups.idle.length}`;
  statusItem.backgroundColor = groups.waiting.length ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  const md = new vscode.MarkdownString(undefined, true);
  md.isTrusted = false;
  md.appendMarkdown('**Watchtower**\n\n');
  const line = (icon, label, list) => {
    if (!list.length) return;
    const clean = (t) => String(t || '').replace(/[\\`*_[\]<>|]/g, ' ');
    const names = list.slice(0, 8).map((s) => clean(s.title || s.sid.slice(0, 8)) + (s.activity && !s.activity.done ? ' — ' + clean(activityText(s.activity)) : '')).join(', ');
    md.appendMarkdown(`$(${icon}) **${label}** (${list.length}): ${names}${list.length > 8 ? ' …' : ''}\n\n`);
  };
  line('bell-dot', L('Waiting'), groups.waiting);
  line('loading~spin', L('Working'), groups.busy);
  line('check', L('Just finished'), groups.done);
  line('debug-pause', L('Idle'), groups.idle);
  if (!groups.busy.length && !groups.waiting.length && !groups.done.length && !groups.idle.length) md.appendMarkdown(L('No open sessions') + '\n\n');
  if (elsewhere.busy || elsewhere.waiting) md.appendMarkdown(L('Other folders: working {0} · waiting {1}', elsewhere.busy, elsewhere.waiting) + '\n\n');
  md.appendMarkdown(L('Click to open the Sessions view.'));
  statusItem.tooltip = md;
  statusItem.show();
}

// ---------- 사용량(요금제 한도) 상태 표시줄 ----------
// Claude는 Claude Code가 ~/.claude.json에 받아 둔 값, Codex는 가장 최근 Codex 기록의 마지막 한도 값(usage.js).
// 인터넷에 묻지 않고, 매 주기에 파일 크기·시각만 보고 바뀌었을 때만 읽는다. 글자가 같으면 상태 표시줄을 다시 그리지 않는다.
const USAGE_CODEX_KEY = 'claudeSessionChanges.usageCodexLast';
let usageItem = null;
let usageCodexLast = null; // 마지막으로 읽은 Codex 한도(창을 다시 불러와도 남게 globalState에도 둔다)
let usageShown = '';

function spanOfMinutes(m) {
  if (!m) return '';
  return m % 1440 === 0 ? L('{0} days', m / 1440) : L('{0} hours', Math.round((m / 60) * 10) / 10);
}
// Claude 한도 이름: limits 목록이면 묶음(weekly·session)과 모델 이름, 옛 칸이면 칸 이름으로
function claudeLimitLabel(w) {
  const old = { five_hour: L('{0} hours', 5), seven_day: L('{0} days', 7), seven_day_opus: L('{0} days (Opus)', 7), seven_day_sonnet: L('{0} days (Sonnet)', 7) };
  if (old[w.key]) return old[w.key];
  const span = w.group === 'weekly' ? L('{0} days', 7) : /session|five.?hour|5h/i.test(w.group + ' ' + w.key) ? L('{0} hours', 5) : String(w.group || w.key).replace(/[\\`*_[\]<>|#]/g, ' ');
  return w.scope ? span + ' · ' + w.scope : span;
}

// Claude 사용량 다시 받기: 토큰을 직접 만지지 않고 Claude Code 자신의 명령(claude -p /usage)을 돌려 Claude Code가 받아 두게 한다.
// 실제로 쓰는 동안만(받아 둔 값보다 나중에 Claude 세션이 일했을 때), usageRefreshMinutes보다 오래됐을 때만, 창 여러 개면 하나만 돌린다.
// 한 번에 약 3초·CPU 3초(측정). 모델을 부르지 않는 명령이라 사용량은 줄지 않는다. 받지 못하면(로그인 안 함 등) 1시간 쉰다.
let usageRefreshing = false;
let usageBackoffUntil = 0;
const USAGE_BACKOFF_MS = 3600e3;
function usageStampFile() { return ctx && ctx.globalStorageUri ? path.join(ctx.globalStorageUri.fsPath, 'usage-refresh.stamp') : null; }
function cleanClaudeEnv() {
  // 이 확장 호스트가 Claude 세션 안에서 떴더라도 그 세션의 것으로 보이지 않게(세션 ID·메시지 통로 등은 빼고 설정 폴더는 둔다)
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_(ENTRYPOINT|SESSION_ID|SESSION_ATTENDED|MESSAGING_\w+|CHILD_SESSION|SSE_PORT))$/.test(k)) delete env[k];
  return env;
}
function refreshClaudeUsage(force) {
  if (usageRefreshing) return false;
  const minutes = cfg().usageRefreshMinutes;
  const now = Date.now();
  if (!force) {
    if (!minutes || !cfg().usageStatusBar || now < usageBackoffUntil) return false;
    const cur = usage.readClaude();
    if (cur && now - cur.at < minutes * 60e3) return false;
    // 받아 둔 값 이후에 Claude 세션이 일했을 때만(가만히 있는데 계속 받지 않는다)
    const since = cur ? cur.at : 0;
    if (!raw.some((s) => s.agent !== 'codex' && (s.lastActivity || 0) > since)) return false;
  }
  // 창이 여러 개면 하나만: 같은 컴퓨터의 창들이 함께 보는 표시 파일
  const stamp = usageStampFile();
  if (stamp && !force) {
    try { if (now - fs.statSync(stamp).mtimeMs < Math.max(minutes, 5) * 60e3) return false; } catch { /* 처음 */ }
  }
  try { if (stamp) { fs.mkdirSync(path.dirname(stamp), { recursive: true }); fs.writeFileSync(stamp, String(now)); } } catch { /* 표시만 못 함 */ }
  const before = usage.readClaude();
  const bin = claudeBin();
  const win = process.platform === 'win32';
  const shell = win && !/\.exe$/i.test(bin);
  // MCP 서버는 띄우지 않고(빈 설정), 대화 기록도 남기지 않는다
  const args = ['-p', '/usage', '--no-session-persistence', ...(shell ? [] : ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'])];
  usageRefreshing = true;
  if (usageItem && usageShown) usageItem.text = usageItem.text.replace('$(dashboard)', '$(sync~spin)');
  execFile(bin, args, { cwd: mcpFolder() || os.homedir(), timeout: 60000, maxBuffer: 1024 * 1024, windowsHide: true, shell, env: cleanClaudeEnv() }, () => {
    usageRefreshing = false;
    const after = usage.readClaude();
    if (!after || (before && after.at === before.at)) usageBackoffUntil = Date.now() + USAGE_BACKOFF_MS;
    usageShown = '';
    updateUsage();
  });
  return true;
}

function updateUsage() {
  if (!usageItem) return;
  if (!cfg().usageStatusBar) { if (usageShown) { usageItem.hide(); usageShown = ''; } return; }
  const now = Date.now();
  const claude = usage.readClaude();
  refreshClaudeUsage(false);
  if (cfg().includeCodex) {
    // 가장 최근에 쓴 Codex 세션의 기록 끝만 본다(그 파일이 바뀌었을 때만 읽음)
    let cx = null;
    for (const s of raw) if (s.agent === 'codex' && s.file && (!cx || (s.lastActivity || 0) > (cx.lastActivity || 0))) cx = s;
    const v = cx ? usage.readCodex(cx.file) : null;
    if (!usageCodexLast && ctx) usageCodexLast = ctx.globalState.get(USAGE_CODEX_KEY, null);
    if (v && (!usageCodexLast || v.at > usageCodexLast.at)) { usageCodexLast = v; if (ctx) ctx.globalState.update(USAGE_CODEX_KEY, v); }
  }
  const codex = cfg().includeCodex ? usageCodexLast : null;
  const cw = usage.liveWindows(claude, now);
  const xw = usage.liveWindows(codex, now);
  const top = (ws) => Math.max(...ws.map((w) => w.percent));
  const parts = [];
  // Claude: 전체 한도(모델 구분 없는 칸) 중 가장 많이 쓴 값 + 모델별 한도(Fable 등)는 따로, 많이 쓴 둘까지
  const whole = cw.filter((w) => !w.scope);
  const scoped = cw.filter((w) => w.scope).sort((a, b) => b.percent - a.percent).slice(0, 2);
  if (cw.length) parts.push(`Claude ${Math.round(top(whole.length ? whole : cw))}%` + (whole.length ? scoped.map((w) => ` · ${w.scope} ${Math.round(w.percent)}%`).join('') : ''));
  if (xw.length) parts.push(`Codex ${Math.round(top(xw))}%`);
  if (!parts.length) { if (usageShown) { usageItem.hide(); usageShown = ''; } return; }
  const text = '$(dashboard) ' + parts.join(' · ');
  const when = (ms) => (ms ? L('resets {0}', fmtTime(ms)) : '');
  const row = (label, pct, reset) => `| ${label} | ${Math.round(pct)}% | ${reset} |\n`;
  let md = '**' + L('Plan usage') + '**\n\n';
  if (cw.length) {
    md += `**Claude** — ${L('saved by Claude Code {0}', fmtAgo(claude.at))}\n\n| | | |\n|---|---|---|\n`;
    for (const w of cw) md += row(claudeLimitLabel(w), w.percent, when(w.resetsAt));
    for (const w of cw) if (w.scope && w.share) md += '\n' + L('{0} can use up to {1}% of the weekly limit; it has used {2}% so far.', w.scope, Math.round(w.share.allowance), Math.round(w.share.used)) + '\n';
    if (claude.breakdown && claude.breakdown.length) md += '\n' + L('This week by product: {0}', claude.breakdown.map((r) => r.name + ' ' + Math.round(r.percent) + '%').join(' · ')) + '\n';
    const mins = cfg().usageRefreshMinutes;
    if (mins) md += '\n' + L('While you use Claude, Watchtower has Claude Code re-check this every {0} minutes. Click to re-check now.', mins) + '\n';
    else if (now - claude.at > 3600e3) md += '\n' + L('This is more than an hour old. Claude Code refreshes it when it checks your usage (for example /usage).') + '\n';
    md += '\n';
  }
  if (xw.length) {
    md += `**Codex**${codex.plan ? ' (' + codex.plan.replace(/[^\w .-]/g, '') + ')' : ''} — ${L('from the last Codex log {0}', fmtAgo(codex.at))}\n\n| | | |\n|---|---|---|\n`;
    for (const w of xw) md += row(spanOfMinutes(w.minutes) || w.key, w.percent, when(w.resetsAt));
    md += '\n';
  }
  md += cfg().usageRefreshMinutes ? L('Claude Code itself does the re-check (claude -p /usage); the extension never reads your login.') : L('Read from files already on this computer; nothing is fetched from the internet.');
  const key = text + '\u0000' + md;
  if (key === usageShown) return;
  usageShown = key;
  usageItem.text = text;
  // 색: 100% 또는 Claude가 심각하다고 표시한 한도는 빨강, 90% 이상 또는 Claude가 경고로 표시한 한도는 노랑(Claude Code 자신의 표시와 맞춤)
  const all = cw.concat(xw);
  const bad = all.some((w) => w.percent >= 100 || /critical|exceed|block|error/i.test(w.severity || ''));
  const warn = all.some((w) => w.percent >= 90 || /warn/i.test(w.severity || ''));
  usageItem.backgroundColor = bad ? new vscode.ThemeColor('statusBarItem.errorBackground') : warn ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  const tip = new vscode.MarkdownString(md);
  tip.isTrusted = false;
  usageItem.tooltip = tip;
  usageItem.show();
}

// ---------- 휴대폰 보드(따로 설치한 session-board) ----------
// 확장은 보드를 켜거나 끄지 않는다. 떠 있는 보드를 찾아 세션 창에 단추를 보이고, 보드 폴더의 `cli.js pair`로 휴대폰 연결 링크·코드를 받아 QR로 보여 준다.
// 연결 링크·코드는 10분짜리 한 번 쓰는 열쇠라 저장하거나 기록하지 않는다(패널을 닫으면 사라짐).
let phoneBoards = []; // [{ port, label }]
const phoneTip = () => (phoneBoards.length ? L('Phone board is running. Click for a link to open it on your phone.') : '');
let phoneCheckedAt = 0;
let phoneChecking = null;
let phonePanel = null;
const PHONE_CHECK_MS = 60000;

function refreshPhoneBoards(force) {
  if (phoneChecking) return phoneChecking;
  if (!force && Date.now() - phoneCheckedAt < PHONE_CHECK_MS) return Promise.resolve(phoneBoards);
  phoneCheckedAt = Date.now();
  // 보드가 스스로 적어 둔 실행 정보가 있으면 그 포트 하나만(원격 창에서 넘겨받은 다른 컴퓨터의 포트를 착각하지 않게), 없으면 설정한 포트들
  // 이 확장 안의 보드(설정 phoneBoard.enabled)가 이 창이나 이 컴퓨터의 다른 창에서 돌면 그것, 아니면 따로 설치한 보드의 실행 정보
  const run = builtInRun() || phoneboard.localRun();
  // 이 컴퓨터에 보드가 설치돼 있지 않으면(실행 정보도, cli.js 폴더도 없음) 포트를 보지 않는다.
  // 원격 창이 다른 컴퓨터 보드를 같은 포트로 넘겨받은 곳이나, 보드를 모르는 사람의 컴퓨터에서 휴대폰 단추가 뜨지 않게
  const installed = run || phoneboard.boardFolder(cfg().phoneBoardFolder);
  const look = run ? phoneboard.findBoards([run.port]).then((l) => l.map((b) => ({ ...b, local: true })))
    : installed ? phoneboard.findBoards(cfg().phoneBoardPorts) : Promise.resolve([]);
  phoneChecking = look.then((list) => {
    const before = JSON.stringify(phoneBoards);
    phoneBoards = list;
    phoneChecking = null;
    if (JSON.stringify(list) !== before) sessionsWebview.post();
    return list;
  }, () => { phoneChecking = null; return phoneBoards; });
  return phoneChecking;
}

async function phoneBoardPair() {
  // 1) 이 확장 안의 보드가 돌고 있으면(이 창이든 이 컴퓨터의 다른 창이든) 확장이 직접 연결 코드를 만든다
  const built = builtInRun();
  if (built) return pairBuiltIn(built);
  // 2) 따로 설치한 보드(session-board)가 있으면 그 폴더의 cli.js pair
  const folder = phoneboard.boardFolder(cfg().phoneBoardFolder);
  if (!folder) {
    // 3) 보드가 없다: 켜져 있는데 못 떴으면 이유를, 꺼져 있으면 켤지 묻는다
    if (cfg().phoneBoardEnabled) {
      const st = await syncBuiltInBoard(true);
      if (builtInRun()) return pairBuiltIn(builtInRun());
      return explainBoardProblem(st);
    }
    return offerBoardOn();
  }
  const boards = await refreshPhoneBoards(true);
  if (!boards.length) {
    // 처음 쓰는 사람도 알 수 있게: 무엇인지, 무엇이 필요한지, 더 읽을 곳
    const more = L('How it works');
    const b = await vscode.window.showWarningMessage(L('No phone board is running on this computer (checked port {0}). Start the board first.', (phoneboard.localRun() ? [phoneboard.localRun().port] : cfg().phoneBoardPorts).join(', '))
      + ' ' + L('The phone board is a separate program (session-board) that shows these sessions, their changed files and conversations in your phone\'s browser; this extension only finds it and makes the link.'), { modal: true }, more);
    if (b === more) vscode.env.openExternal(vscode.Uri.parse(README_PHONE));
    return;
  }
  const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: L('Making a link for your phone…') }, () => phoneboard.pair(folder));
  if (!r.ok) {
    vscode.window.showWarningMessage(r.err === 'timeout' ? L('The phone board did not answer in time. Try again.') : L('Could not make a link. Run "node cli.js pair" in {0} to see why.', folder), { modal: true });
    return;
  }
  const port = (boards.find((x) => x.local) || boards[0]).port;
  r.ts = await phoneboard.tailscaleState(port);
  if (!r.ts.served) r.local = true;
  showPhonePanel(r, boards, folder);
}

// ---------- 휴대폰 보드(이 확장 안에서 켜기) ----------
// 설정 phoneBoard.enabled(기본 꺼짐, 컴퓨터마다)가 켜지면 board/(session-board 복사본)를 127.0.0.1:<phoneBoard.port>에 연다.
// 창이 여러 개면 포트가 자물쇠라 한 창만 맡고, 그 창이 닫히면 다른 창이 30초 안에 넘겨받는다. 상태 파일(연결 코드·기기·알림 열쇠)은
// 이 컴퓨터의 확장 저장소(globalStorage/board)에만 생긴다.
let boardHost = null;
let boardSyncAt = 0;
let boardRunKey = ''; // 지금 맡은 보드를 연 설정(포트·이름·알림 시간). 같으면 설정 바뀜 알림이 와도 다시 열지 않는다
const boardKey = () => { const c = cfg(); return [c.phoneBoardPort, c.phoneBoardLabel, c.phoneBoardPushDelay].join('|'); };
function builtInDir() { return ctx && ctx.globalStorageUri ? path.join(ctx.globalStorageUri.fsPath, 'board') : null; }
function builtInRun() { const d = builtInDir(); return d ? boardhost.liveRun(d) : null; }
function boardOptions() {
  const c = cfg();
  return {
    port: c.phoneBoardPort, label: c.phoneBoardLabel, pushDelayS: c.phoneBoardPushDelay,
    stateDir: builtInDir(), standaloneDir: process.env.BOARD_STATE_DIR || path.join(os.homedir(), '.config', 'session-board'),
    groupsFile: groupsFile(), archiveFile: archiveFile(), attentionDir: c.attentionDir, registryDir: path.join(os.homedir(), '.claude', 'sessions'),
  };
}

// 켜짐·꺼짐 설정에 맞춘다. force가 아니면 30초에 한 번까지(다른 창이 맡던 보드가 꺼졌는지 보는 주기 확인)
function syncBuiltInBoard(force) {
  if (!ctx || !boardHost) return Promise.resolve('off');
  if (!force && Date.now() - boardSyncAt < 30000) return Promise.resolve(boardHost.state());
  boardSyncAt = Date.now();
  const c = cfg();
  if (!c.phoneBoardEnabled) return boardHost.ensure(false);
  if (boardHost.state() === 'mine' && boardHost.port() === c.phoneBoardPort) return Promise.resolve('mine');
  const key = boardKey();
  return boardHost.ensure(true, boardOptions()).then((st) => { if (st === 'mine') boardRunKey = key; refreshPhoneBoards(true); return st; });
}

async function offerBoardOn() {
  const on = L('Turn on');
  const more = L('How it works');
  const b = await vscode.window.showInformationMessage(L('The phone board is off. Turn it on? It shows these sessions, their changed files and conversations in your phone\'s browser, read-only. It opens only on this computer; your phone reaches it through your own Tailscale.'), on, more);
  if (b === more) { vscode.env.openExternal(vscode.Uri.parse(README_PHONE)); return undefined; }
  if (b !== on) return undefined;
  await vscode.workspace.getConfiguration(CFG).update('phoneBoard.enabled', true, vscode.ConfigurationTarget.Global);
  const st = await syncBuiltInBoard(true);
  if (builtInRun()) return pairBuiltIn(builtInRun());
  if (st === 'local') return phoneBoardPair(); // 이 컴퓨터에 따로 설치한 보드가 이미 그 포트에서 돈다
  return explainBoardProblem(st);
}

async function explainBoardProblem(st) {
  const port = cfg().phoneBoardPort;
  const msg = st === 'foreign' ? L('Port {0} already shows a phone board from another computer (VS Code forwards it from a remote window). Choose another port in the setting phoneBoard.port.', port)
    : st === 'busy' ? L('Another program uses port {0}. Choose another port in the setting phoneBoard.port.', port)
      : st === 'local' ? L('A phone board already runs on port {0} on this computer, but its folder is not known. Set phoneBoard.folder, or stop that board.', port)
        : L('The phone board could not start: {0}', boardHost ? boardHost.detail() || st : st);
  const open = L('Open the setting');
  const b = await vscode.window.showWarningMessage(msg, { modal: true }, open);
  if (b === open) vscode.commands.executeCommand('workbench.action.openSettings', CFG + '.phoneBoard.' + (st === 'local' ? 'folder' : 'port'));
  return undefined;
}

async function phoneBoardToggle() {
  if (!cfg().phoneBoardEnabled) return offerBoardOn();
  await vscode.workspace.getConfiguration(CFG).update('phoneBoard.enabled', false, vscode.ConfigurationTarget.Global);
  await syncBuiltInBoard(true);
  refreshPhoneBoards(true);
  vscode.window.showInformationMessage(L('The phone board is off. Connected phones keep their connection and see it again when you turn it back on.'));
  return undefined;
}

async function phoneBoardRevoke() {
  const dir = builtInDir();
  const n = dir ? boardhost.deviceCount(dir) : 0;
  if (!n) { vscode.window.showInformationMessage(L('No phone or browser is connected to this phone board.')); return undefined; }
  const yes = L('Disconnect all');
  const b = await vscode.window.showWarningMessage(L('Disconnect all {0} connected phones and browsers? Each needs a new link to connect again.', n), { modal: true }, yes);
  if (b !== yes) return undefined;
  const gone = boardhost.revokeAll(dir);
  vscode.window.showInformationMessage(L('Disconnected {0} device(s).', gone));
  return undefined;
}

const pad2 = (n) => String(n).padStart(2, '0');
// 이 확장 안의 보드로 연결 코드를 만들어 휴대폰 패널을 연다(링크 주소는 보드 cli.js pair와 같은 방법: Tailscale 이름, 없으면 127.0.0.1)
async function pairBuiltIn(run) {
  const boards = await refreshPhoneBoards(true);
  let made;
  try { made = boardhost.pairCode(builtInDir()); } catch (e) { vscode.window.showWarningMessage(L('Could not make a link: {0}', String((e && e.message) || e)), { modal: true }); return undefined; }
  const ts = await phoneboard.tailscaleState(run.port);
  const base = ts.base || `http://127.0.0.1:${run.port}`;
  const t = new Date(made.exp);
  const r = { ok: true, url: base + '/pair?c=' + made.code, code: made.code, until: `${t.getHours()}:${pad2(t.getMinutes())}:${pad2(t.getSeconds())}`, local: !ts.base, ts };
  showPhonePanel(r, boards.length ? boards : [{ port: run.port, label: run.label, local: true }], null);
  return undefined;
}

// 보드를 이 컴퓨터 브라우저로 연다(휴대폰 말고 컴퓨터로도 보기).
// 주소는 휴대폰 연결 링크와 같은 곳(Tailscale 이름)이라, 한 번 연결한 브라우저는 그대로 들어간다(보드가 기기를 180일 기억).
// Tailscale이 없으면 이 컴퓨터의 127.0.0.1 주소를 연다(원격 창이면 VS Code가 그 포트를 이 PC로 넘겨 준다).
// 아직 연결 안 된 브라우저는 보드의 "연결이 필요합니다" 화면이 뜨므로, 알림의 "이 브라우저 연결"로 새 코드를 써서 바로 연결한다.
// 연결 상태를 이 확장이 기억하지 않는다(브라우저 쿠키는 확장이 볼 수 없고, 다른 PC에서 같은 서버에 붙을 수도 있다)
async function phoneBoardOpen() {
  const boards = await refreshPhoneBoards(true);
  const board = boards.find((b) => b.local) || boards[0];
  if (!board) return phoneBoardPair(); // 보드가 없거나 안 켜졌을 때의 안내는 휴대폰 연결과 같다
  let base = await phoneboard.publicBase(board.port);
  if (!base) {
    try { base = String(await vscode.env.asExternalUri(vscode.Uri.parse(`http://127.0.0.1:${board.port}/`))).replace(/\/+$/, ''); } catch { base = `http://127.0.0.1:${board.port}`; }
  }
  await vscode.env.openExternal(vscode.Uri.parse(base + '/'));
  const connect = L('Connect this browser');
  const b = await vscode.window.showInformationMessage(L('Opened the phone board in this computer\'s browser. If the page says this device is not connected yet, press "Connect this browser".'), connect);
  if (b !== connect) return undefined;
  const built = builtInRun();
  if (built && built.port === board.port) {
    const made = boardhost.pairCode(builtInDir());
    return vscode.env.openExternal(vscode.Uri.parse(base + '/pair?c=' + encodeURIComponent(made.code)));
  }
  const folder = phoneboard.boardFolder(cfg().phoneBoardFolder);
  if (!folder) return phoneBoardPair(); // 보드 폴더를 모르면 고르는 안내부터
  const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: L('Connecting this browser to the phone board…') }, () => phoneboard.pair(folder));
  if (!r.ok) {
    vscode.window.showWarningMessage(r.err === 'timeout' ? L('The phone board did not answer in time. Try again.') : L('Could not make a link. Run "node cli.js pair" in {0} to see why.', folder), { modal: true });
    return undefined;
  }
  // 연 주소와 같은 곳으로 코드를 보낸다(쿠키가 그 주소에 남아야 다음부터 바로 들어간다). 코드는 한 번 쓰면 없어지고 저장하지 않는다
  return vscode.env.openExternal(vscode.Uri.parse(base + '/pair?c=' + encodeURIComponent(r.code)));
}

// 휴대폰 보드 설치 안내(README의 휴대폰 보드 절). 확장 정보 화면은 판·설치 방식에 따라 안 열리는 일이 있어 브라우저로 연다
const README_PHONE = 'https://github.com/myoungsuk/session-watchtower#phone-board';
// Tailscale 받는 곳(공식 주소). 휴대폰은 QR로, 컴퓨터는 링크로
const TS_LINKS = {
  phone: 'https://tailscale.com/download',
  android: 'https://play.google.com/store/apps/details?id=com.tailscale.ipn',
  iphone: 'https://apps.apple.com/app/tailscale/id1470499037',
  windows: 'https://tailscale.com/download/windows',
  linux: 'https://tailscale.com/download/linux',
  mac: 'https://tailscale.com/download/mac',
};

function showPhonePanel(r, boards, folder) {
  const media = ctx && ctx.extensionPath ? vscode.Uri.file(path.join(ctx.extensionPath, 'media')) : null;
  if (!phonePanel) {
    phonePanel = vscode.window.createWebviewPanel('claudeSessionChanges.phone', L('Phone board'), vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: media ? [media] : [] });
    phonePanel.onDidDispose(() => { phonePanel = null; });
    phonePanel.webview.onDidReceiveMessage((m) => {
      if (!m || typeof m !== 'object' || !phonePanel) return;
      if ((m.type === 'copyLink' || m.type === 'copyCode') && phonePanel.secret) {
        vscode.env.clipboard.writeText(m.type === 'copyLink' ? phonePanel.secret.url : phonePanel.secret.code);
        vscode.window.showInformationMessage(m.type === 'copyLink' ? L('Copied the link. It works once, within 10 minutes.') : L('Copied the code. It works once, within 10 minutes.'));
      } else if (m.type === 'copyCmd' && typeof m.text === 'string' && m.text.length < 200) vscode.env.clipboard.writeText(m.text);
      else if (m.type === 'openBoard' && phonePanel.secret && phonePanel.last) {
        // 보드 주소만 열면 연결 안 된 브라우저는 보드의 "연결이 필요합니다" 화면에서 막힌다 → 지금 코드가 든 링크로 이 브라우저를 연결한다.
        // 코드는 한 번만 쓰이므로, 휴대폰에는 새 링크가 필요하다고 패널에 표시한다
        const r0 = phonePanel.last.r;
        vscode.env.openExternal(vscode.Uri.parse(r0.url));
        phonePanel.secret = null;
        phonePanel.webview.html = phoneHtml(phonePanel.webview, { ...r0, used: true }, phonePanel.last.boards, phonePanel.last.folder, phonePanel.last.media);
      }
      else if (m.type === 'link' && (Object.values(TS_LINKS).includes(m.url) || m.url === README_PHONE)) vscode.env.openExternal(vscode.Uri.parse(m.url));
      else if (m.type === 'runServe' && phonePanel.last) {
        // serve 명령을 이 컴퓨터(원격 창이면 그 서버)의 터미널에서 돌린다. 처음 한 번은 Tailscale이 HTTPS를 켜는 주소를 보여 준다.
        // 명령은 웹뷰가 보낸 글이 아니라 확장이 만든 것만 쓴다
        const lr = phonePanel.last.r;
        const bd = phonePanel.board || {};
        const cmdText = phoneboard.serveCommand(bd.port || 5290, lr.ts && lr.ts.bin);
        const term = vscode.window.createTerminal(process.platform === 'win32' ? { name: 'Tailscale serve', shellPath: 'powershell.exe' } : { name: 'Tailscale serve' });
        term.show();
        term.sendText(cmdText, true);
      }
      else if (m.type === 'again') phoneBoardPair();
    });
  }
  phonePanel.secret = { url: r.url, code: r.code };
  phonePanel.board = boards.find((b) => b.local) || boards[0];
  phonePanel.last = { r, boards, folder, media };
  phonePanel.webview.html = phoneHtml(phonePanel.webview, r, boards, folder, media);
  phonePanel.reveal();
}

// 휴대폰 보드 패널: 맨 위에 보드 예시 그림, 그 옆에 처음부터 따라 하는 순서(휴대폰 Tailscale은 QR, 컴퓨터는 링크), 마지막에 이 보드의 연결 QR
function phoneHtml(webview, r, boards, folder, media) {
  const n = nonce();
  const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const qr = (text, cell) => { try { return phoneboard.qrSvg(text, cell); } catch { return ''; } };
  const img = (name) => (media && webview.asWebviewUri ? String(webview.asWebviewUri(vscode.Uri.file(path.join(media.fsPath, name)))) : '');
  const board = boards.find((b) => b.local) || boards[0] || {};
  const port = board.port || 5290;
  const many = boards.length > 1 && !boards.some((b) => b.local);
  const link = (key, label) => `<a href="${esc(TS_LINKS[key])}" data-link="${esc(TS_LINKS[key])}">${esc(label)}</a>`;
  const cmd = (text) => `<code>${esc(text)}</code> <button class="mini" data-cmd="${esc(text)}">${esc(L('Copy'))}</button>`;
  const ready = !r.local;
  // ③ 이 컴퓨터: 어디까지 됐는지(설치 → 로그인 → serve) 확인한 결과로 지금 할 일을 앞에 둔다. 다 됐으면 접어 둔다
  const ts = r.ts || {};
  const serveText = phoneboard.serveCommand(port, ts.bin);
  const at = !ts.installed ? 'install' : !ts.dns ? 'login' : !ts.served ? 'serve' : 'done';
  const mark = (step) => (at === step ? ' class="now"' : '');
  const doneMark = (step) => (['install', 'login', 'serve'].indexOf(at) > ['install', 'login', 'serve'].indexOf(step) || at === 'done' ? ' ✓' : '');
  const pcSteps = `<ul class="sub">
      <li${mark('install')}>${esc(L('Install Tailscale on this computer:'))} ${link('windows', 'Windows')} · ${link('mac', 'Mac')} · ${link('linux', 'Linux')}${doneMark('install')}</li>
      <li${mark('login')}>${esc(L('Sign in with the same account as on the phone: on Windows and Mac with the Tailscale icon in the taskbar or menu bar → Log in; on Linux:'))} ${cmd('sudo tailscale up')}${doneMark('login')}</li>
      <li${mark('serve')}>${esc(L('Let the phone reach the board:'))} ${cmd(serveText)} <button class="mini" data-act="runServe">${esc(L('Run it in a terminal'))}</button>${doneMark('serve')}
        <div class="muted">${esc(L('The first time, the command shows a login.tailscale.com address. Open it, turn on "HTTPS certificates" and leave "Tailscale Funnel" off (Funnel would put the board on the internet), then run the command again.'))}</div></li>
      <li>${esc(L('Then press "Make a new link" below. No need to restart VS Code; the link should now start with https.'))}</li>
    </ul>`;
  return `<!DOCTYPE html>
<html lang="${isKo() ? 'ko' : 'en'}"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} data:; script-src 'nonce-${n}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body { margin: 0; padding: 20px 28px 28px; font-family: var(--vscode-font-family); font-size: 13.5px; line-height: 1.5; color: var(--vscode-foreground); background: var(--vscode-editor-background); }
  h1 { margin: 0 0 4px; font-size: 19px; }
  h2 { margin: 22px 0 8px; font-size: 14px; }
  .muted { color: var(--vscode-descriptionForeground); }
  .top { display: flex; gap: 28px; align-items: flex-start; flex-wrap: wrap; margin-top: 14px; }
  .demo { flex: 0 0 auto; width: 250px; border-radius: 16px; overflow: hidden; border: 1px solid var(--vscode-widget-border, rgba(128,128,128,.35)); box-shadow: 0 4px 16px rgba(0,0,0,.25); }
  .demo img { display: block; width: 100%; }
  body.vscode-light .demo .dk, body.vscode-high-contrast-light .demo .dk { display: none; }
  body:not(.vscode-light):not(.vscode-high-contrast-light) .demo .lt { display: none; }
  .caption { font-size: 11.5px; margin-top: 6px; text-align: center; }
  .steps { flex: 1 1 380px; min-width: 300px; }
  ol.main { padding-left: 22px; margin: 0; }
  ol.main > li { margin: 0 0 14px; }
  ol.main > li > b { display: block; margin-bottom: 4px; }
  ul.sub { margin: 6px 0 0; padding-left: 18px; } ul.sub li { margin: 3px 0; }
  .appqr { display: flex; gap: 14px; align-items: center; margin-top: 6px; }
  .qr { padding: 6px; background: #fff; border-radius: 6px; line-height: 0; flex: 0 0 auto; }
  .qr.small svg { width: 110px; height: 110px; }
  .qr.big svg { width: 230px; height: 230px; }
  .qr.used { opacity: 0.25; }
  ul.sub li.now { font-weight: 600; }
  ul.sub li.now::marker { color: var(--vscode-editorWarning-foreground, #cca700); }
  a { color: var(--vscode-textLink-foreground); }
  code { font-family: var(--vscode-editor-font-family); font-size: 12.5px; padding: 1px 5px; border-radius: 3px; background: var(--vscode-textCodeBlock-background, rgba(128,128,128,.15)); }
  details.pc summary { cursor: pointer; color: var(--vscode-charts-green); }
  .pair { display: flex; gap: 24px; align-items: flex-start; flex-wrap: wrap; padding: 14px 16px; border-radius: 8px; border: 1px solid var(--vscode-widget-border, rgba(128,128,128,.35)); }
  .pair > div:last-child { flex: 1 1 260px; min-width: 240px; }
  .code { font-family: var(--vscode-editor-font-family); font-size: 24px; letter-spacing: 0.12em; font-weight: 600; }
  .plink { font-family: var(--vscode-editor-font-family); font-size: 12px; word-break: break-all; margin: 4px 0 10px; }
  button { height: 26px; padding: 0 10px; margin: 0 6px 6px 0; border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); font: inherit; cursor: pointer; }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  button.mini { height: 20px; padding: 0 6px; margin: 0; font-size: 11.5px; }
  .warn { margin-top: 12px; padding: 8px 12px; border-left: 3px solid var(--vscode-editorWarning-foreground, #cca700); background: color-mix(in srgb, var(--vscode-editorWarning-foreground, #cca700) 9%, transparent); }
</style></head><body>
<h1>${esc(L('Phone board: see these sessions on your phone'))}</h1>
<div class="muted">${esc(L('Which session is working or waiting for you, what each changed, and the conversation, in your phone\'s browser. It only shows; to answer, use Claude Code (or its Remote Control).'))} <a href="${esc(README_PHONE)}" data-link="${esc(README_PHONE)}">${esc(L('Full setup guide'))}</a></div>
<div class="top">
  ${img('phone-board-demo-dark.png') ? `<div><div class="demo"><img class="dk" src="${esc(img('phone-board-demo-dark.png'))}" alt="${esc(L('Example of the phone board'))}"><img class="lt" src="${esc(img('phone-board-demo-light.png'))}" alt="${esc(L('Example of the phone board'))}"></div><div class="caption muted">${esc(L('Example (made-up sessions)'))}</div></div>` : ''}
  <div class="steps">
    <h2 style="margin-top:0">${esc(L('Set it up once'))}</h2>
    <ol class="main">
      <li><b>${esc(L('Install the Tailscale app on your phone'))}</b>
        <div class="appqr"><div class="qr small">${qr(TS_LINKS.phone, 4)}</div>
          <div>${esc(L('Scan with the phone camera; the page offers the right store.'))}<br>${link('android', L('Android (Google Play)'))} · ${link('iphone', L('iPhone (App Store)'))}<br><span class="muted">${esc(L('Tailscale is a private network: only your own devices can reach the board, nothing is opened to the internet.'))}</span></div></div></li>
      <li><b>${esc(L('Sign in on the phone and turn the connection on'))}</b>${esc(L('Use the same account as this computer. When the phone asks to allow a VPN, allow it.'))}</li>
      <li><b>${esc(L('Prepare this computer'))}</b>
        ${ready ? `<details class="pc"><summary>${esc(L('This computer is ready ✓'))}</summary>${pcSteps}</details>` : `<div class="warn">${esc(L('Not ready yet: the link below only opens on this computer.'))}</div>${pcSteps}`}</li>
      <li><b>${esc(L('Scan the board code below with the phone camera'))}</b>${esc(L('It opens in Chrome or Safari. Add it to the home screen to open it like an app. On an iPhone home-screen app, type only the code.'))}
        <div class="muted">${esc(L('If the camera opens another app (for example a security app), copy the link and paste it into Chrome, Safari or Samsung Internet, or open the board address and type the 10-letter code.'))}</div></li>
      <li><b>${esc(L('(Optional) Get a buzz when a session waits for you'))}</b>${esc(L('At the bottom of the board on the phone: Notifications → Get them on this device.'))}</li>
    </ol>
  </div>
</div>
<h2>${esc(L('Board code for your phone'))}</h2>
${!ready ? `<div class="warn" style="margin:0 0 10px">${esc(L('The QR code for the phone appears after step 3: the phone cannot open this link yet ({0} only opens on this computer). Finish step 3, then press "Make a new link".', r.url.replace(/\/pair\?c=.*$/, '')))}</div>
<div><button data-act="again">${esc(L('Make a new link'))}</button><button data-act="openBoard" title="${esc(L('Uses this code for the browser on this computer; the phone then needs a new link.'))}">${esc(L('Also open it in this computer\'s browser'))}</button></div>` : `<div class="pair">
  <div class="qr big${r.used ? ' used' : ''}">${qr(r.url, 6)}</div>
  <div>
    <div class="muted">${esc(L('Code'))}</div>
    <div class="code">${esc(r.code)}</div>
    <div class="plink">${esc(r.url)}</div>
    ${r.used ? `<div class="warn" style="margin:0 0 8px">${esc(L('This code was used to open the board in this computer\'s browser. For the phone, press "Make a new link".'))}</div><button data-act="again">${esc(L('Make a new link'))}</button>`
      : `<button data-act="copyLink">${esc(L('Copy link'))}</button><button data-act="copyCode">${esc(L('Copy code'))}</button><button data-act="again">${esc(L('Make a new link'))}</button><button data-act="openBoard" title="${esc(L('Uses this code for the browser on this computer; the phone then needs a new link.'))}">${esc(L('Also open it in this computer\'s browser'))}</button>`}
    <div class="muted">${esc(r.until ? L('Works once, until {0}. A new link makes this one stop working. Do not send it to anyone else.', r.until) : L('Works once, within 10 minutes. A new link makes this one stop working. Do not send it to anyone else.'))}</div>
  </div>
</div>`}
${many ? `<div class="warn">${esc(L('More than one board answers on this computer. This link is for the board in the phone board folder (setting phoneBoard.folder).'))}</div>` : ''}
<script nonce="${n}">
(function () {
  const vscode = acquireVsCodeApi();
  document.body.addEventListener('click', (e) => {
    const a = e.target.closest('a[data-link]');
    if (a) { e.preventDefault(); vscode.postMessage({ type: 'link', url: a.dataset.link }); return; }
    const c = e.target.closest('button[data-cmd]');
    if (c) { vscode.postMessage({ type: 'copyCmd', text: c.dataset.cmd }); c.textContent = '✓'; return; }
    const b = e.target.closest('button[data-act]');
    if (b) vscode.postMessage({ type: b.dataset.act });
  });
})();
</script></body></html>`;
}

// ---------- 명령 ----------

async function setAliveOnly(v) {
  aliveOnly = v;
  await vscode.commands.executeCommand('setContext', CTX_ALIVE, v);
  await ctx.globalState.update(CTX_ALIVE, v);
  rebuild();
}

async function pickWindow() {
  const cur = cfg().lookbackHours;
  // 10 ~ 50분은 시간의 소수로 저장한다(10분 = 0.1667). 고른 값과 지금 값은 분 단위로 비교한다
  const mins = [10, 20, 30, 40, 50].map((m) => Math.round((m / 60) * 10000) / 10000);
  const items = mins.concat([1, 3, 6, 12, 24, 48, 72, 168]).map((h) => ({
    label: h < 1 ? spanLong(h) : h < 24 ? L('{0} hours', h) : L('{0} days', h / 24),
    description: Math.round(h * 60) === Math.round(cur * 60) ? L('current') : '',
    h,
  }));
  const pick = await vscode.window.showQuickPick(items, { placeHolder: L('How far back should changes be shown?') });
  if (!pick) return;
  await vscode.workspace.getConfiguration(CFG).update('lookbackHours', pick.h, vscode.ConfigurationTarget.Global);
}

// ── MCP 서버 창: 이 폴더 기준으로 Claude Code·Codex가 쓰는 MCP 서버를 보여 주고, Claude Code 서버는 이 폴더에서 끄고 켠다 ──
// 끄고 켜기는 Claude Code의 /mcp disable·enable과 같은 곳(~/.claude.json의 이 폴더 항목 disabledMcpServers)에 쓴다(mcp.js).
// 상태 확인은 누를 때만 `claude mcp list`를 돌린다(서버에 실제로 붙어 보고, 로컬 stdio 서버는 잠깐 실행된다).
const MCP_VIEW = 'claudeSessionChanges.mcp';
const MCP_VERIFY_MS = 1500;
const mcpChecks = new Map(); // 폴더 → { at, servers: Map(이름 → { state, detail }), err }
const mcpBusy = new Set(); // 지금 저장 중인 서버 이름
let mcpChecking = false;
let mcpLast = null; // 마지막으로 바꾼 것 { name, off, folder } — 화면 맨 위 "되돌리기"
const mcpIntent = new Map(); // 이름 → 마지막으로 바꾼 차례(저장 뒤 확인은 그 뒤에 또 바꾸지 않았을 때만: 곧바로 되돌리면 앞 확인이 헛경고를 냈다)
let mcpSeq = 0;
let mcpAllowed = new Set(); // 화면에 스위치로 보여 준 이름만 바꿀 수 있다
let mcpWatched = null;
let claudeBinFixed = null; // 시험용

// 폴더를 홈 기준 짧은 경로로(~/…)
const homeShort = (p) => { const h = os.homedir(); return h && p === h ? '~' : h && p.startsWith(h + path.sep) ? '~' + p.slice(h.length) : p; };

function mcpFolder() {
  const ws = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  return ws ? ws.uri.fsPath : null;
}

// Claude Code 확장에 든 실행 파일(세션이 쓰는 것과 같은 판), 없으면 PATH의 claude
function claudeBin() {
  if (claudeBinFixed) return claudeBinFixed;
  const ext = vscode.extensions && vscode.extensions.getExtension && vscode.extensions.getExtension('anthropic.claude-code');
  if (ext && ext.extensionPath) {
    const p = path.join(ext.extensionPath, 'resources', 'native-binary', process.platform === 'win32' ? 'claude.exe' : 'claude');
    if (fs.existsSync(p)) return p;
  }
  return 'claude';
}

const MCP_STATE_TEXT = () => ({
  ok: L('Connected'), warn: L('Connected, tools not read'), auth: L('Needs sign-in'), fail: L('Failed to connect'), unset: L('Not set up'),
  off: L('Off in this folder'), pending: L('Waiting for approval'), rejected: L('Rejected'), on: L('On'), other: L('Unknown'), gone: L('Not in the last check'),
});

function mcpPayload() {
  const folder = mcpFolder();
  if (!folder) return { message: L('Open a folder to see the MCP servers Claude Code uses there.') };
  const info = mcp.listServers(folder);
  const check = mcpChecks.get(folder);
  const ST = MCP_STATE_TEXT();
  const disabled = new Set(info.disabled);
  const writeNote = !info.configOk
    ? (info.configMissing ? L('Claude Code has not created ~/.claude.json yet. Start Claude Code once first.') : L('Could not read ~/.claude.json, so nothing can be switched.'))
    : !info.hasProject ? L('Start Claude Code in this folder once; after that the switches work.') : '';
  const allowed = new Set();
  const row = (name, label, type, base) => {
    const s = check && check.servers.get(name);
    const off = disabled.has(name);
    // 확인한 뒤에 바꾼 것은 설정 파일을 따른다
    let state = s ? s.state : base || (off ? 'off' : 'on');
    // 확인했는데 목록에 없던 것(예: claude.ai에서 지운 커넥터의 옛 연결 기록)
    if (!s && !base && check && check.servers.size) state = 'gone';
    if (off) state = 'off';
    else if (state === 'off') state = 'on';
    const why = writeNote || (state === 'rejected' ? L('This project server was rejected. Approve it in Claude Code (/mcp) first.') : '');
    const can = !why && !mcpBusy.has(name);
    if (!why) allowed.add(name);
    return { name, label, type, state, stateText: ST[state] || ST.other, detail: s && s.detail ? s.detail : '', on: !off, can, busy: mcpBusy.has(name), why };
  };
  const known = new Set([...info.user, ...info.local, ...info.project].map((s) => s.name));
  const names = new Set([...(check ? check.servers.keys() : []), ...info.disabled, ...info.claudeAi]);
  const byLabel = (a, b) => a.label.localeCompare(b.label);
  // 플러그인 서버: 서버가 둘 이상인 플러그인만 머리줄로 묶고, 하나뿐이면 "플러그인 · 서버"(이름이 같으면 하나만)
  const plugins = [...names].filter((n) => n.startsWith('plugin:') && !known.has(n)).map((n) => {
    const [, plugin, ...rest] = n.split(':');
    return { ...row(n, rest.join(':') || plugin, ''), group: plugin };
  }).sort((a, b) => a.group.localeCompare(b.group) || byLabel(a, b));
  const perPlugin = new Map();
  for (const r of plugins) perPlugin.set(r.group, (perPlugin.get(r.group) || 0) + 1);
  for (const r of plugins) if (perPlugin.get(r.group) === 1) { if (r.label !== r.group) r.label = r.group + ' · ' + r.label; delete r.group; }
  const ai = [...names].filter((n) => n.startsWith('claude.ai ') && !known.has(n)).map((n) => row(n, n.slice(10), '')).sort(byLabel);
  const other = [...names].filter((n) => !n.startsWith('plugin:') && !n.startsWith('claude.ai ') && !known.has(n)).map((n) => row(n, n, '')).sort(byLabel);
  const sections = [];
  const add = (id, title, note, rows, always) => { if (rows.length || always) sections.push({ id, title, note, rows }); };
  add('user', L('Added by you (every folder)'), L('Switching one off here turns it off in this folder only.'), info.user.map((s) => row(s.name, s.name, s.type)), true);
  add('local', L('Added for this folder only'), '', info.local.map((s) => row(s.name, s.name, s.type)));
  add('project', L('Project servers (.mcp.json)'), L('Shared with everyone who opens this project. A server that was never approved waits for your approval when a session starts.'),
    info.project.map((s) => row(s.name, s.name, s.type, s.approval === 'pending' ? 'pending' : s.approval === 'rejected' ? 'rejected' : undefined)));
  add('plugins', L('From plugins'), check ? '' : L('Plugin servers show up after "Check status".'), plugins, true);
  add('claudeai', L('claude.ai connectors'), L('Connected or removed in your claude.ai settings. Here you can only turn one off for this folder.'), ai);
  add('other', L('Other servers'), '', other);
  // Codex: config.toml의 enabled를 바꾼다(모든 폴더). 한 줄 표 꼴(이름 = { … })은 고치지 않는다
  const codexRows = info.codex.map((s) => {
    const name = 'codex:' + s.name;
    const why = s.inline ? L('This server is written on one line in config.toml; change it there.') : '';
    if (!why) allowed.add(name);
    return { name, label: s.name, type: s.type, state: s.enabled ? 'on' : 'off', stateText: s.enabled ? ST.on : L('Off (enabled = false)'), detail: '', on: s.enabled, can: !why && !mcpBusy.has(name), busy: mcpBusy.has(name), why };
  });
  if (codexRows.length) sections.push({ id: 'codex', title: L('Codex (every folder)'), note: L('Switching one here sets enabled = false in ~/.codex/config.toml, for every folder. New Codex sessions use the change.'), rows: codexRows });
  mcpAllowed = allowed;
  const errText = check && check.err ? ({
    nobin: L('Could not find the Claude Code program. Install the Claude Code extension, or put "claude" on PATH.'),
    timeout: L('The status check took longer than {0} seconds and was stopped.', 90),
  }[check.err] || L('The status check did not finish. Run "claude mcp list" in a terminal to see why.')) : '';
  return {
    folder: path.basename(folder) || folder,
    folderPath: homeShort(folder),
    keyNote: info.key !== info.folder ? L('Claude Code keeps these switches for the whole repository ({0}).', homeShort(info.key)) : '',
    writeNote,
    checking: mcpChecking,
    checked: check && check.at ? L('Checked {0}', fmtTime(check.at)) : '',
    checkErr: errText,
    last: mcpLast && mcpLast.folder === folder ? { name: mcpLast.name, text: mcpLast.name.startsWith('codex:')
      ? (mcpLast.off ? L('{0} is off for Codex in every folder.', mcpLast.name.slice(6)) : L('{0} is on again for Codex.', mcpLast.name.slice(6)))
      : (mcpLast.off ? L('{0} is off in this folder.', mcpLast.name) : L('{0} is on again in this folder.', mcpLast.name)) } : null,
    sections,
    foot: L('Switches are saved in ~/.claude.json for this folder, the same place as /mcp disable in Claude Code. New Claude sessions use the change; a session that is already open may keep the old state until you reconnect the server in its /mcp.'),
    t: {
      check: L('Check status'), checking: L('Checking…'), refresh: L('Reload'), undo: L('Undo'),
      checkTip: L('Runs "claude mcp list" in this folder. It connects to every server once, as a new session would, and briefly starts the local (stdio) ones.'),
      none: L('None'), folder: L('This folder'),
    },
  };
}

function postMcp() {
  if (!mcpWebview.view || !mcpWebview.ready) return;
  mcpWebview.view.webview.postMessage({ type: 'render', payload: mcpPayload() });
}

async function mcpCheck() {
  const folder = mcpFolder();
  if (!folder || mcpChecking) return;
  mcpChecking = true;
  postMcp();
  let r;
  try { r = await mcp.checkStatus(claudeBin(), folder); } catch { r = { ok: false, err: 'failed' }; }
  mcpChecking = false;
  const prev = mcpChecks.get(folder);
  mcpChecks.set(folder, r.ok ? { at: Date.now(), servers: r.servers, err: '' } : { at: prev ? prev.at : 0, servers: prev ? prev.servers : new Map(), err: r.err || 'failed' });
  postMcp();
}

// Codex 서버 끄고 켜기(config.toml, 모든 폴더)
async function mcpToggleCodex(name, off) {
  const short = name.slice('codex:'.length);
  mcpBusy.add(name);
  postMcp();
  let r;
  try { r = mcp.setCodexEnabled(short, !off); } catch { r = { ok: false, reason: 'write' }; }
  mcpBusy.delete(name);
  if (!r.ok) {
    postMcp();
    vscode.window.showWarningMessage({
      inline: L('This server is written on one line in config.toml; change it there.'),
      missing: L('{0} is no longer in ~/.codex/config.toml.', short),
      read: L('Could not read ~/.codex/config.toml, so nothing was changed.'),
    }[r.reason] || L('Could not save ~/.codex/config.toml, so nothing was changed.'), { modal: true });
    return;
  }
  mcpLast = { name, off: !!off, folder: mcpFolder() };
  const seq = ++mcpSeq;
  mcpIntent.set(name, seq);
  postMcp();
  setTimeout(() => {
    if (mcpIntent.get(name) === seq && mcp.codexEnabled(short) !== !off) vscode.window.showWarningMessage(L('The change to {0} did not stay: another program rewrote ~/.codex/config.toml. Try again.', short), { modal: true });
    postMcp();
  }, MCP_VERIFY_MS);
  const undo = L('Undo');
  const msg = off ? L('{0} is off for Codex in every folder. New Codex sessions start without it.', short) : L('{0} is on again for Codex. New Codex sessions will start it.', short);
  vscode.window.showInformationMessage(msg, undo).then((b) => { if (b === undo) { mcpAllowed.add(name); mcpToggle(name, !off); } });
}

async function mcpToggle(name, off) {
  const folder = mcpFolder();
  if (!folder || typeof name !== 'string' || !mcpAllowed.has(name) || mcpBusy.has(name)) return;
  if (name.startsWith('codex:')) return mcpToggleCodex(name, off);
  mcpBusy.add(name);
  postMcp();
  let r;
  try { r = await mcp.setDisabled(folder, name, !!off); } catch { r = { ok: false, reason: 'write' }; }
  mcpBusy.delete(name);
  if (!r.ok) {
    postMcp();
    const msg = {
      busy: L('Claude Code is writing ~/.claude.json right now, so nothing was changed. Try again in a moment.'),
      noProject: L('Start Claude Code in this folder once; after that the switches work.'),
      read: L('Could not read ~/.claude.json, so nothing was changed.'),
    }[r.reason] || L('Could not save ~/.claude.json, so nothing was changed.');
    vscode.window.showWarningMessage(msg, { modal: true });
    return;
  }
  mcpLast = { name, off: !!off, folder };
  const seq = ++mcpSeq;
  mcpIntent.set(name, seq);
  postMcp();
  // 저장한 뒤 잠시 있다가 다시 읽어, 다른 프로그램이 덮어쓰지 않았는지 본다(그사이 같은 서버를 또 바꿨으면 보지 않는다)
  setTimeout(() => {
    if (mcpIntent.get(name) === seq && mcp.isDisabled(folder, name) !== !!off) vscode.window.showWarningMessage(L('The change to {0} did not stay: another program rewrote ~/.claude.json. Try again.', name), { modal: true });
    postMcp();
  }, MCP_VERIFY_MS);
  const undo = L('Undo');
  const msg = off ? L('{0} is off in this folder. New Claude sessions start without it.', name) : L('{0} is on again in this folder. New Claude sessions will start it.', name);
  vscode.window.showInformationMessage(msg, undo).then((b) => { if (b === undo) { mcpAllowed.add(name); mcpToggle(name, !off); } });
}

// 창이 보이는 동안만 설정 파일을 지켜본다(다른 세션의 /mcp disable 등을 바로 반영)
function watchMcp(on) {
  const file = mcp.claudeConfigPath();
  if (mcpWatched && (!on || mcpWatched !== file)) { fs.unwatchFile(mcpWatched, onMcpFile); mcpWatched = null; }
  if (on && !mcpWatched) { fs.watchFile(file, { interval: 2000, persistent: false }, onMcpFile); mcpWatched = file; }
}
function onMcpFile(cur, prev) { if (cur.mtimeMs !== prev.mtimeMs) postMcp(); }

class McpWebview {
  constructor() { this.view = undefined; this.ready = false; }

  resolveWebviewView(view) {
    this.view = view;
    this.ready = false;
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.html = mcpHtml(view.webview);
    view.webview.onDidReceiveMessage((m) => {
      if (!m || typeof m !== 'object') return;
      if (m.type === 'ready') { this.ready = true; postMcp(); }
      else if (m.type === 'check') mcpCheck();
      else if (m.type === 'refresh') postMcp();
      else if (m.type === 'toggle' && typeof m.name === 'string') mcpToggle(m.name, !!m.off);
      else if (m.type === 'undo' && mcpLast) { mcpAllowed.add(mcpLast.name); mcpToggle(mcpLast.name, !mcpLast.off); }
    });
    view.onDidChangeVisibility(() => { watchMcp(view.visible); if (view.visible) postMcp(); });
    view.onDidDispose(() => { if (this.view === view) { this.view = undefined; this.ready = false; watchMcp(false); } });
    watchMcp(view.visible !== false);
  }
}

const mcpWebview = new McpWebview();

function mcpHtml(webview) {
  const n = nonce();
  return `<!DOCTYPE html>
<html lang="${isKo() ? 'ko' : 'en'}"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${n}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body { margin: 0; padding: 4px 0 10px; font-family: var(--vscode-font-family); font-size: 13px; color: var(--vscode-foreground); background: transparent; }
  .bar { display: flex; align-items: center; gap: 6px; padding: 2px 8px 4px 10px; }
  .where { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--vscode-descriptionForeground); }
  .where b { color: var(--vscode-foreground); font-weight: 600; }
  .btn { display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 9px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px; background: var(--vscode-button-secondaryBackground, transparent); color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); font: inherit; font-size: 12.5px; cursor: pointer; white-space: nowrap; }
  .btn:hover { background: var(--vscode-button-secondaryHoverBackground, var(--vscode-toolbar-hoverBackground)); }
  .btn:disabled { opacity: 0.6; cursor: default; }
  .btn:focus-visible, .sw:focus-visible, summary:focus-visible, .link:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
  .ibtn { width: 24px; padding: 0; justify-content: center; background: transparent; border-color: transparent; }
  .info { margin: 2px 10px 6px; font-size: 11.5px; color: var(--vscode-descriptionForeground); }
  .info.err { color: var(--vscode-errorForeground); }
  .note { margin: 4px 10px 8px; padding: 6px 9px; border-left: 2px solid var(--vscode-editorWarning-foreground, #cca700); font-size: 12px; background: color-mix(in srgb, var(--vscode-editorWarning-foreground, #cca700) 8%, transparent); }
  .last { display: flex; align-items: center; gap: 8px; margin: 2px 10px 8px; padding: 5px 9px; border-radius: 4px; font-size: 12px; background: var(--vscode-list-inactiveSelectionBackground); }
  .last span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .link { border: 0; padding: 0; background: transparent; color: var(--vscode-textLink-foreground); font: inherit; cursor: pointer; }
  .link:hover { text-decoration: underline; }
  details { border-top: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.25))); }
  summary { list-style: none; display: flex; align-items: center; gap: 7px; min-height: 28px; padding: 0 10px; cursor: pointer; font-size: 11px; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase; color: var(--vscode-descriptionForeground); }
  summary::-webkit-details-marker { display: none; }
  summary:hover { background: var(--vscode-list-hoverBackground); }
  .chev { display: inline-block; width: 10px; transition: transform 0.1s; }
  details[open] > summary .chev { transform: rotate(90deg); }
  .cnt { margin-left: auto; min-width: 18px; padding: 0 6px; font-size: 11px; line-height: 17px; text-align: center; border-radius: 9px; letter-spacing: 0; color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); }
  .snote { margin: -2px 10px 6px 27px; font-size: 11.5px; color: var(--vscode-descriptionForeground); }
  .pg { margin: 6px 10px 2px 27px; font-size: 11px; font-weight: 600; color: var(--vscode-descriptionForeground); }
  .row { display: flex; align-items: center; gap: 8px; min-height: 30px; padding: 0 10px 0 27px; }
  .row:hover { background: var(--vscode-list-hoverBackground); }
  /* 서버 이름은 줄의 58%까지 줄이지 않고, 자리가 모자라면 상태 글자를 먼저 줄인다(전체 글은 마우스 설명에) */
  .nm { flex: 0 0 auto; max-width: 58%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .nm + .ty, .nm + .st { margin-left: auto; }
  .row.offrow .nm { opacity: 0.6; }
  .ty { flex-shrink: 0; font-size: 10.5px; line-height: 15px; padding: 0 5px; border-radius: 3px; color: var(--vscode-descriptionForeground); border: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.35)); }
  .st { flex: 0 1 auto; min-width: 7px; display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; color: var(--vscode-descriptionForeground); }
  .stt { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .st i { flex-shrink: 0; width: 7px; height: 7px; border-radius: 50%; background: var(--vscode-descriptionForeground); opacity: 0.5; }
  .st.ok i { background: var(--vscode-charts-green); opacity: 1; }
  .st.warn i, .st.auth i { background: var(--vscode-charts-yellow, #cca700); opacity: 1; }
  .st.fail i, .st.rejected i { background: var(--vscode-charts-red); opacity: 1; }
  .st.pending i { background: var(--vscode-charts-blue); opacity: 1; }
  .st.off i { background: transparent; border: 1.5px solid var(--vscode-descriptionForeground); box-sizing: border-box; }
  .sw { position: relative; flex-shrink: 0; width: 30px; height: 16px; padding: 0; border: 1px solid var(--vscode-checkbox-border, var(--vscode-widget-border, rgba(128, 128, 128, 0.5))); border-radius: 9px; background: var(--vscode-checkbox-background, transparent); cursor: pointer; }
  .sw::after { content: ''; position: absolute; top: 2px; left: 2px; width: 10px; height: 10px; border-radius: 50%; background: var(--vscode-descriptionForeground); transition: left 0.12s; }
  .sw[aria-checked="true"] { background: var(--vscode-button-background); border-color: var(--vscode-button-background); }
  .sw[aria-checked="true"]::after { left: 16px; background: var(--vscode-button-foreground); }
  .sw:disabled { opacity: 0.4; cursor: default; }
  .sw.busy { opacity: 0.6; }
  .ro { flex-shrink: 0; width: 30px; }
  .empty { padding: 2px 10px 8px 27px; font-size: 12px; color: var(--vscode-descriptionForeground); }
  .foot { margin: 10px 10px 0; padding-top: 8px; border-top: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.25))); font-size: 11.5px; line-height: 1.45; color: var(--vscode-descriptionForeground); }
  .msg { padding: 8px 14px; color: var(--vscode-descriptionForeground); font-size: 12.5px; }
  @media (prefers-reduced-motion: reduce) { .sw::after, .chev { transition: none; } }
</style></head>
<body>
<div id="root"></div>
<script nonce="${n}">
(function () {
  const vscode = acquireVsCodeApi();
  const saved = vscode.getState() || { open: {} };
  const root = document.getElementById('root');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const BIG = 8;
  function rowHtml(r) {
    const tip = r.detail ? r.stateText + ' — ' + r.detail : r.stateText;
    let h = '<div class="row' + (r.on ? '' : ' offrow') + '"><span class="nm" title="' + esc(r.name) + '">' + esc(r.label) + '</span>';
    if (r.type) h += '<span class="ty">' + esc(r.type) + '</span>';
    h += '<span class="st ' + esc(r.state) + '" title="' + esc(tip) + '"><i></i><span class="stt">' + esc(r.stateText) + '</span></span>';
    if (r.readonly) h += '<span class="ro" title="' + esc(r.why) + '"></span>';
    else h += '<button class="sw' + (r.busy ? ' busy' : '') + '" role="switch" aria-checked="' + (r.on ? 'true' : 'false') + '" aria-label="' + esc(r.label + ': ' + r.stateText) + '" title="' + esc(r.why || r.name) + '" data-name="' + esc(r.name) + '"' + (r.can ? '' : ' disabled') + '></button>';
    return h + '</div>';
  }
  function render(p) {
    if (p.message) { root.innerHTML = '<div class="msg">' + esc(p.message) + '</div>'; return; }
    const t = p.t || {};
    let h = '<div class="bar"><span class="where" title="' + esc(p.folderPath) + '">' + esc(t.folder) + ': <b>' + esc(p.folder) + '</b></span>';
    h += '<button class="btn" data-act="check" title="' + esc(t.checkTip) + '"' + (p.checking ? ' disabled' : '') + '>' + esc(p.checking ? t.checking : t.check) + '</button>';
    h += '<button class="btn ibtn" data-act="refresh" title="' + esc(t.refresh) + '" aria-label="' + esc(t.refresh) + '"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5v2.8h-2.8"/></svg></button></div>';
    if (p.checked) h += '<div class="info">' + esc(p.checked) + '</div>';
    if (p.checkErr) h += '<div class="info err">' + esc(p.checkErr) + '</div>';
    if (p.keyNote) h += '<div class="info">' + esc(p.keyNote) + '</div>';
    if (p.writeNote) h += '<div class="note">' + esc(p.writeNote) + '</div>';
    if (p.last) h += '<div class="last"><span>' + esc(p.last.text) + '</span><button class="link" data-act="undo">' + esc(t.undo) + '</button></div>';
    for (const s of p.sections || []) {
      const open = s.id in saved.open ? saved.open[s.id] : s.rows.length <= BIG;
      h += '<details data-key="' + esc(s.id) + '"' + (open ? ' open' : '') + '><summary><span class="chev">›</span>' + esc(s.title) + '<span class="cnt">' + s.rows.length + '</span></summary>';
      if (s.note) h += '<div class="snote">' + esc(s.note) + '</div>';
      if (!s.rows.length && !s.note) h += '<div class="empty">' + esc(t.none) + '</div>';
      let g = null;
      for (const r of s.rows) {
        if (r.group !== undefined && r.group !== g) { g = r.group; h += '<div class="pg">' + esc(g) + '</div>'; }
        h += rowHtml(r);
      }
      h += '</details>';
    }
    if (p.foot) h += '<div class="foot">' + esc(p.foot) + '</div>';
    root.innerHTML = h;
  }
  root.addEventListener('click', (e) => {
    const sw = e.target.closest('button.sw');
    if (sw && !sw.disabled) { vscode.postMessage({ type: 'toggle', name: sw.dataset.name, off: sw.getAttribute('aria-checked') === 'true' }); return; }
    const b = e.target.closest('button[data-act]');
    if (b && !b.disabled) vscode.postMessage({ type: b.dataset.act });
  });
  root.addEventListener('toggle', (e) => {
    const d = e.target;
    if (d && d.tagName === 'DETAILS') { saved.open[d.dataset.key] = d.open; vscode.setState(saved); }
  }, true);
  window.addEventListener('message', (e) => { if (e.data && e.data.type === 'render') render(e.data.payload); });
  vscode.postMessage({ type: 'ready' });
})();
</script></body></html>`;
}

function activate(context) {
  stopped = false;
  ctx = context;
  aliveOnly = !!context.globalState.get(CTX_ALIVE, false);
  vscode.commands.executeCommand('setContext', CTX_ALIVE, aliveOnly);

  treeView = vscode.window.createTreeView(VIEW, { treeDataProvider: provider, showCollapseAll: true });
  // 세션 숫자·사용량·대화 크기는 오른쪽에 나란히(사용자 요청). 다른 확장 항목이 사이에 끼지 않게 흔치 않은, 바로 붙은 우선순위를 쓴다
  const STATUS_PRIORITY = 9876.5432;
  statusItem = vscode.window.createStatusBarItem('claudeSessionChanges.status', vscode.StatusBarAlignment.Right, STATUS_PRIORITY + 0.0001);
  statusItem.name = 'Watchtower';
  statusItem.command = SESSIONS_VIEW + '.focus';
  usageItem = vscode.window.createStatusBarItem('claudeSessionChanges.usage', vscode.StatusBarAlignment.Right, STATUS_PRIORITY);
  usageItem.name = L('Plan usage');
  usageItem.command = 'claudeSessionChanges.refreshUsage';
  contextItem = vscode.window.createStatusBarItem('claudeSessionChanges.context', vscode.StatusBarAlignment.Right, STATUS_PRIORITY - 0.0001);
  contextItem.name = L('Conversation size');
  contextItem.command = 'claudeSessionChanges.pickContext';
  context.subscriptions.push(
    treeView,
    statusItem,
    usageItem,
    contextItem,
    vscode.commands.registerCommand('claudeSessionChanges.pickContext', pickContextSession),
    vscode.window.registerWebviewViewProvider(SESSIONS_VIEW, sessionsWebview),
    vscode.window.registerWebviewViewProvider(MCP_VIEW, mcpWebview),
    vscode.commands.registerCommand('claudeSessionChanges.refreshUsage', () => refreshClaudeUsage(true)),
    vscode.commands.registerCommand('claudeSessionChanges.phoneBoardPair', () => phoneBoardPair()),
    vscode.commands.registerCommand('claudeSessionChanges.phoneBoardOpen', () => phoneBoardOpen()),
    vscode.commands.registerCommand('claudeSessionChanges.phoneBoardToggle', () => phoneBoardToggle()),
    vscode.commands.registerCommand('claudeSessionChanges.phoneBoardRevoke', () => phoneBoardRevoke()),
    vscode.commands.registerCommand('claudeSessionChanges.checkMcp', () => { vscode.commands.executeCommand(MCP_VIEW + '.focus'); return mcpCheck(); }),
    vscode.commands.registerCommand('claudeSessionChanges.openSessionChanges', (arg) => openSessionChanges(arg)),
    vscode.commands.registerCommand('claudeSessionChanges.archiveSession', (arg) => setArchived(arg, true)),
    vscode.commands.registerCommand('claudeSessionChanges.revealSession', (arg) => revealSession(arg)),
    vscode.commands.registerCommand('claudeSessionChanges.openClaudeSession', (arg) => openClaudeSession(arg)),
    vscode.window.registerUriHandler({ handleUri: (uri) => openFromUri(uri) }),
    vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, contentProvider),
    vscode.window.registerFileDecorationProvider(decorations),
    vscode.window.registerFileDecorationProvider(explorerMarks),
    ...(vscode.window.tabGroups ? [vscode.window.tabGroups.onDidChangeTabs(onTabsChanged), vscode.window.tabGroups.onDidChangeTabGroups(onTabsChanged)] : []),
    vscode.commands.registerCommand('claudeSessionChanges.refresh', () => requestScan(true)),
    vscode.commands.registerCommand('claudeSessionChanges.showAliveOnly', () => setAliveOnly(true)),
    vscode.commands.registerCommand('claudeSessionChanges.showAll', () => setAliveOnly(false)),
    vscode.commands.registerCommand('claudeSessionChanges.pickWindow', pickWindow),
    vscode.commands.registerCommand('claudeSessionChanges.pickArchiveAfter', pickArchiveAfter),
    vscode.commands.registerCommand('claudeSessionChanges.pickNewSessionTool', pickNewSessionTool),
    vscode.commands.registerCommand('claudeSessionChanges.newSessionWithModel', () => newClaudeSessionWithModel()),
    vscode.commands.registerCommand('claudeSessionChanges.wakeLeadHook', () => toggleWakeHook()),
    vscode.commands.registerCommand('claudeSessionChanges.searchConversations', (q) => searchConversations(typeof q === 'string' ? q : '')),
    vscode.commands.registerCommand('claudeSessionChanges.renameSession', (arg) => renameSession(arg)),
    vscode.commands.registerCommand('claudeSessionChanges.createGroup', () => createGroup()),
    vscode.commands.registerCommand('claudeSessionChanges.planTeam', (id) => planTeam(typeof id === 'string' ? id : undefined)),
    vscode.commands.registerCommand('claudeSessionChanges.addToGroup', (arg, id) => addToGroup(arg, typeof id === 'string' ? id : undefined)),
    vscode.commands.registerCommand('claudeSessionChanges.removeFromGroup', (arg) => removeFromGroup(arg)),
    vscode.commands.registerCommand('claudeSessionChanges.setSessionRole', (arg) => setSessionRole(arg)),
    vscode.commands.registerCommand('claudeSessionChanges.openGroupBoard', (id) => openGroupBoard(typeof id === 'string' ? id : undefined)),
    vscode.commands.registerCommand('claudeSessionChanges.renameGroup', (id) => renameGroup(typeof id === 'string' ? id : undefined)),
    vscode.commands.registerCommand('claudeSessionChanges.deleteGroup', (id) => deleteGroup(typeof id === 'string' ? id : undefined)),
    vscode.commands.registerCommand('claudeSessionChanges.copySummary', (arg) => copySummary(arg)),
    vscode.commands.registerCommand('claudeSessionChanges.copyFolderSummary', () => copyFolderSummary()),
    vscode.commands.registerCommand('claudeSessionChanges.sessionsForFile', (uri) => sessionsForFile(uri)),
    vscode.commands.registerCommand('claudeSessionChanges.resetOverlapIgnore', () => { saveOverlapIgnore([]); rebuild(); vscode.window.showInformationMessage(L('Overlap warnings are on again for every file.')); }),
    vscode.commands.registerCommand('claudeSessionChanges.openFileDiff', (el) => el && el.f && openFileDiff(el)),
    vscode.commands.registerCommand('claudeSessionChanges.openChangeDiff', (el) => el && el.c && openChangeDiff(el)),
    vscode.commands.registerCommand('claudeSessionChanges.openFile', (el) => {
      if (el && el.f && fs.existsSync(el.f.path)) return openPlain(el.f.path);
      return vscode.window.showInformationMessage(L('The file is not on disk anymore.'));
    }),
    vscode.commands.registerCommand('claudeSessionChanges.copyPath', (el) => el && el.f && vscode.env.clipboard.writeText(el.f.path)),
    vscode.commands.registerCommand('claudeSessionChanges.copySessionId', (el) => el && el.s && vscode.env.clipboard.writeText(el.s.sid)),
    vscode.commands.registerCommand('claudeSessionChanges.openSettings', () => vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${context.extension.id}`)),
    treeView.onDidChangeVisibility((e) => { if (e.visible) requestScan(false); }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudeCode.archiveInactiveSessions')) requestScan(true); // 다른 폴더 세션을 읽는 기간도 함께 바뀐다
      if (e.affectsConfiguration('workbench.reduceMotion')) updateExplorerMarks();
      if (!e.affectsConfiguration(CFG)) return;
      if (boardHost && ['enabled', 'port', 'label', 'pushDelaySeconds'].some((k) => e.affectsConfiguration(CFG + '.phoneBoard.' + k))) {
        // 켜기·끄기, 포트·이름·알림 시간이 바뀌면 보드를 새 설정으로 다시 연다(꺼졌으면 닫기만). 이미 그 설정으로 돌고 있으면 그대로 둔다
        const same = cfg().phoneBoardEnabled && boardHost.state() === 'mine' && boardRunKey === boardKey();
        if (!same) boardHost.ensure(false).then(() => syncBuiltInBoard(true));
      }
      startTimer();
      if (e.affectsConfiguration(CFG + '.orchestration')) startOrchestration();
      if (['lookbackHours', 'includeCodex', 'attentionMarkerDir', 'sessionListDays', 'archiveAfter'].some((k) => e.affectsConfiguration(CFG + '.' + k))) requestScan(true);
      else { rebuild(); updateStatusBar(); updateUsage(); }
    }),
    { dispose: () => { if (timer) clearInterval(timer); } },
    vscode.workspace.onDidChangeWorkspaceFolders(() => writeWindowEntry()),
    vscode.window.onDidChangeWindowState((e) => { if (e && e.focused) takeOpenRequests(); }),
  );
  writeWindowEntry();
  boardHost = boardhost.createHost({ log: { info: () => {}, error: (...a) => console.error('[phone board]', ...a) } });
  if (cfg().phoneBoardEnabled) syncBuiltInBoard(true);
  const takeSoon = setTimeout(takeOpenRequests, 1500); // 다른 창이 대화를 열어 달라며 이 창을 막 열었을 수 있다
  if (takeSoon.unref) takeSoon.unref();
  startTimer();
  startOrchestration();
  updateUsage();
  if (treeView.visible) requestScan(true);
  else if (backgroundWanted() || cfg().statusBar || cfg().notifyWaiting) requestStatus();
}

// 끌 때 읽은 결과를 한 번 저장하고 스레드를 닫는다
function deactivate() {
  stopped = true;
  if (timer) clearInterval(timer);
  if (orchTimer) { clearInterval(orchTimer); orchTimer = null; }
  for (const stop of [...handoffWaits.values()]) stop();
  removeWindowEntry();
  const boardDone = boardHost ? boardHost.stop() : Promise.resolve();
  if (liveTimer) { clearTimeout(liveTimer); liveTimer = null; }
  if (tabTimer) { clearTimeout(tabTimer); tabTimer = null; }
  if (boardTimer) { clearTimeout(boardTimer); boardTimer = null; }
  for (const b of boards.values()) if (b.watched) fs.unwatchFile(b.watched, b.onMemo);
  stopSpin();
  watchMcp(false);
  if (searchWorker) { try { searchWorker.terminate(); } catch { /* 이미 끝남 */ } searchWorker = null; }
  const w = worker;
  worker = null;
  if (!w) return boardDone;
  return Promise.all([boardDone, new Promise((resolve) => {
    try { w.postMessage({ type: 'save', opts: workerOpts() }); } catch { /* 무시 */ }
    setTimeout(() => { w.terminate().finally(resolve); }, 400);
  })]).then(() => undefined);
}

module.exports = { activate, deactivate, _test: { handoffNewModel, contextGauge, coldOf, handoffBlock, handoffAsk, sameBoardTitle, nextHandoffTitle, setWakeHook: (f, on) => setWakeHook(f, on), setClaudeVersion: (v) => { claudeVersionFixed = v; }, wakeHookEntry: () => wakeHookEntry(), takeOrchRequests: () => takeOrchRequests(), closeFinishedWorkers: () => closeFinishedWorkers(), syncLeaders: () => syncLeaders(), hasLeadHooks: (f) => hasLeadHooks(f), askLeadHooks: (id) => askLeadHooks(id), addLeadHooks: (id) => addLeadHooks(id), roleBrief: (g, sid) => roleBrief(g, sid), boardPayload: (id) => boardPayload(id), tasksView, memoWaitingSection, parseWhen, modelShort, matchDirty, teamDocTemplates, teamDocCheck, boardState: () => (boardHost ? boardHost.state() : 'off'), syncBuiltInBoard: (f) => syncBuiltInBoard(f), takeOpenRequests: () => takeOpenRequests(), canOpenSession: (s) => canOpenSession(s), usageRefreshing: () => usageRefreshing, parseBoardRoles, hunksToSides, applyEdit, displayDir, fmtTime, sidesForCodex, sameTitle, sessionKeyOf, setCodexCli: (v) => { codexCli = v; hasCodexCli.fixed = true; }, setClaudeBin: (p) => { claudeBinFixed = p; } } };
