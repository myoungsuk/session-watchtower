'use strict';
// 휴대폰 보드(내장)용 세션 읽기 스레드. 보드를 맡은 창에서만 돈다.
// 이 확장의 scanner.js(정본)로 이 창 폴더만이 아니라 모든 폴더의 세션을 10초마다 읽는다(따로 설치하는 session-board와 같은 방식).
// 대기 표시 폴더(attentionDir)에 파일이 생기거나 지워지면 10초를 기다리지 않고 곧 읽는다. 보드는 읽을 때만 휴대폰에 알릴지 정하므로,
// 알림 지연(pushDelayS)이 지난 뒤에도 한 번 더 읽는다(아니면 지연이 1초여도 다음 읽기까지 최대 10초 더 늦는다)
const fs = require('fs');
const path = require('path');
const { parentPort, workerData } = require('worker_threads');
const scanner = require('./scanner');

const cfg = workerData;
const model = scanner.createModel();
const opts = {
  lookbackHours: cfg.lookbackHours,
  includeCodex: true,
  attentionDir: cfg.attentionDir,
  cacheFile: cfg.cacheFile,
  listDays: 0,
  otherListDays: cfg.listDays,
  workspaceDirs: [],
  progressMs: 1e9,
};
const SOON_MS = 300; // 표시 파일이 여러 번 바뀌어도 한 번만 읽게 잠깐 모은다

let timer = null;
let after = null;
let stopped = false;
function tick() {
  if (stopped) return;
  clearTimeout(timer);
  try {
    const res = model.scan(opts);
    parentPort.postMessage({ sessions: res.sessions, at: Date.now() });
  } catch (e) {
    parentPort.postMessage({ error: String((e && e.message) || e) });
  }
  timer = setTimeout(tick, cfg.scanMs);
}
// 표시 파일 목록(이름·고친 시각). 읽기만 해도 오는 알림(Windows는 마지막 접근 시각도 알린다)으로 계속 다시 읽지 않게, 이게 바뀔 때만 움직인다
let lastSig = '';
function markerSig() {
  try {
    return fs.readdirSync(cfg.attentionDir).filter((f) => f.endsWith('.pending')).sort()
      .map((f) => { try { return f + ':' + fs.statSync(path.join(cfg.attentionDir, f)).mtimeMs; } catch { return f; } }).join('|');
  } catch { return ''; }
}
function soon() {
  if (stopped) return;
  const sig = markerSig();
  if (sig === lastSig) return;
  lastSig = sig;
  clearTimeout(timer);
  timer = setTimeout(tick, SOON_MS);
  if (cfg.pushDelayS > 0) {
    clearTimeout(after);
    // 보드는 지연을 표시가 생긴 때부터 센다(표시는 방금 생겼다). 지연이 막 지난 때 읽어야 첫 읽기 뒤 지연을 또 기다리지 않는다
    after = setTimeout(tick, Math.max(SOON_MS, cfg.pushDelayS * 1000 + 100));
  }
}
let watcher = null;
try {
  if (cfg.attentionDir) {
    watcher = fs.watch(cfg.attentionDir, soon);
    watcher.on('error', () => { try { watcher.close(); } catch { /* 이미 닫힘 */ } watcher = null; }); // 폴더가 지워지면 10초 읽기만 남는다
  }
} catch { watcher = null; } // 폴더가 없거나 지켜볼 수 없으면 10초마다 읽기만 한다
parentPort.on('message', (m) => {
  if (m === 'stop') { stopped = true; clearTimeout(timer); clearTimeout(after); if (watcher) watcher.close(); }
});
lastSig = cfg.attentionDir ? markerSig() : '';
tick();
