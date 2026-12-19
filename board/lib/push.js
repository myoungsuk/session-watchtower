'use strict';
// 휴대폰 알림(Web Push).
// - 기기가 구독할 때 암호 열쇠(p256dh·auth)를 주면 짧은 알림 내용(세션 제목, 마지막 말 한 줄 80자)을 RFC 8291(aes128gcm)로
//   그 기기만 풀 수 있게 암호화해 실어 보낸다. 푸시 서버(안드로이드 크롬이면 구글 FCM)는 내용을 읽지 못한다.
//   휴대폰은 이 내용으로 바로 알림을 띄워, Tailscale로 보드에 다시 묻는 시간이 들지 않는다(로컬 수정 2026-12-19).
// - 열쇠가 없는 예전 구독에는 예전처럼 내용 없이 "깨워라" 신호만 보내고, sw.js가 보드에 직접(쿠키로) 물어 글자를 정한다.
// - 서버 신원은 VAPID(ES256) 키로 밝힌다. 키와 구독 목록은 stateDir에 0600으로 둔다.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 알려진 푸시 서버만 받는다(연결된 기기라도 임의 주소로 서버가 요청을 보내게 하지 않음)
const ALLOWED_HOSTS = [/^fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];
const MAX_SUBS = 20;

function validEndpoint(e) {
  if (typeof e !== 'string' || e.length > 1000) return false;
  try {
    const u = new URL(e);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && ALLOWED_HOSTS.some((r) => r.test(u.hostname));
  } catch {
    return false;
  }
}

// 브라우저 구독 열쇠 모양: p256dh는 P-256 공개 열쇠(65바이트, 0x04로 시작), auth는 16바이트
function validKeys(k) {
  if (!k || typeof k.p256dh !== 'string' || typeof k.auth !== 'string' || k.p256dh.length > 120 || k.auth.length > 40) return false;
  const p = Buffer.from(k.p256dh, 'base64url');
  const a = Buffer.from(k.auth, 'base64url');
  return p.length === 65 && p[0] === 4 && a.length === 16;
}

// RFC 8291(Web Push 암호화) + RFC 8188(aes128gcm): 받는 기기의 열쇠로만 풀리는 본문 하나를 만든다
function encrypt(plain, p256dhB64, authB64) {
  const uaPublic = Buffer.from(p256dhB64, 'base64url');
  const authSecret = Buffer.from(authB64, 'base64url');
  const ecdh = crypto.createECDH('prime256v1');
  const asPublic = ecdh.generateKeys();
  const shared = ecdh.computeSecret(uaPublic);
  const salt = crypto.randomBytes(16);
  const hkdf = (s, ikm, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, len));
  const ikm = hkdf(authSecret, shared, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([plain, Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const head = Buffer.alloc(21);
  salt.copy(head, 0);
  head.writeUInt32BE(4096, 16);
  head[20] = asPublic.length;
  return Buffer.concat([head, asPublic, ct]);
}

function createPush(stateDir, opts = {}) {
  const keyFile = path.join(stateDir, 'vapid.json');
  const subFile = path.join(stateDir, 'push.json');
  const subject = opts.subject || 'mailto:session-board@localhost';
  const fetchFn = opts.fetch || ((...a) => globalThis.fetch(...a));

  function writeJson(file, data) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  }

  let keyMemo = null;
  function keys() {
    if (keyMemo) return keyMemo;
    let k = readJson(keyFile, null);
    if (!k || typeof k.publicKey !== 'string' || typeof k.privatePem !== 'string') {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const jwk = publicKey.export({ format: 'jwk' });
      const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
      k = { publicKey: raw.toString('base64url'), privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
      writeJson(keyFile, k);
    }
    keyMemo = { publicKey: k.publicKey, privateKey: crypto.createPrivateKey(k.privatePem) };
    return keyMemo;
  }

  // 푸시 서버마다(aud) 12시간짜리 서명을 만들어 1시간 동안 다시 쓴다
  const jwtCache = new Map();
  function authHeader(endpoint, now = Date.now()) {
    const aud = new URL(endpoint).origin;
    const hit = jwtCache.get(aud);
    if (hit && now - hit.at < 3600e3) return hit.value;
    const k = keys();
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = enc({ typ: 'JWT', alg: 'ES256' }) + '.' + enc({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject });
    const sig = crypto.sign('sha256', Buffer.from(unsigned), { key: k.privateKey, dsaEncoding: 'ieee-p1363' });
    const value = `vapid t=${unsigned}.${sig.toString('base64url')}, k=${k.publicKey}`;
    jwtCache.set(aud, { at: now, value });
    return value;
  }

  function list() {
    const d = readJson(subFile, { subs: [] });
    return Array.isArray(d.subs) ? d.subs.filter((s) => s && validEndpoint(s.endpoint) && typeof s.deviceId === 'string') : [];
  }

  // keys: 브라우저 구독의 { p256dh, auth }(base64url). 모양이 맞을 때만 적는다(아니면 내용 없는 알림)
  function subscribe(deviceId, endpoint, keys, now = Date.now()) {
    if (!validEndpoint(endpoint) || !deviceId) return false;
    const subs = list().filter((s) => s.endpoint !== endpoint);
    const sub = { deviceId, endpoint, created: now };
    if (validKeys(keys)) { sub.p256dh = keys.p256dh; sub.auth = keys.auth; }
    subs.push(sub);
    writeJson(subFile, { subs: subs.slice(-MAX_SUBS) });
    return true;
  }

  // 이 기기의 구독만 지운다(다른 기기 구독은 못 지움). endpoint를 안 주면 이 기기 것 전부
  function unsubscribe(deviceId, endpoint) {
    const subs = list();
    const keep = subs.filter((s) => !(s.deviceId === deviceId && (!endpoint || s.endpoint === endpoint)));
    if (keep.length !== subs.length) writeJson(subFile, { subs: keep });
    return subs.length - keep.length;
  }

  // payload(객체)가 있고 구독에 열쇠가 있으면 암호화해 싣는다
  async function sendOne(s, payload) {
    const headers = { TTL: '600', Urgency: 'high', Authorization: authHeader(s.endpoint) };
    let body = '';
    if (payload && s.p256dh && s.auth) {
      body = encrypt(Buffer.from(JSON.stringify(payload)), s.p256dh, s.auth);
      headers['Content-Encoding'] = 'aes128gcm';
      headers['Content-Type'] = 'application/octet-stream';
    }
    const res = await fetchFn(s.endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
    return res.status;
  }

  // liveDevices: 지금 연결돼 있는 기기 id 모음(연결을 끊은 기기 구독은 보내지 않고 지운다)
  // only: 이 기기에만 보낼 때(시험 알림). payload: 알림 내용(짧은 객체, 없으면 내용 없는 알림)
  async function sendAll(liveDevices, only, payload) {
    const subs = list();
    const drop = new Set();
    const out = [];
    for (const s of subs) {
      if (!liveDevices.has(s.deviceId)) { drop.add(s.endpoint); continue; }
      if (only && s.deviceId !== only) continue;
      let status = 0;
      try { status = await sendOne(s, payload); } catch { status = -1; }
      // 404·410: 휴대폰이 구독을 버림(앱 삭제·권한 해제 등) → 지운다
      if (status === 404 || status === 410) drop.add(s.endpoint);
      out.push({ deviceId: s.deviceId, host: new URL(s.endpoint).hostname, status });
    }
    if (drop.size) writeJson(subFile, { subs: list().filter((s) => !drop.has(s.endpoint)) });
    return { results: out, removed: drop.size };
  }

  return { publicKey: () => keys().publicKey, subscribe, unsubscribe, list, sendAll, authHeader };
}

// 새 대기를 알릴지 정한다. 대기가 생기고 delayMs 동안 그대로면 알린다(PC 앞에서 바로 답하면 휴대폰이 울리지 않게).
// 같은 대기(세션:시작 시각)는 한 번만 알리고, 알림끼리는 gapMs 이상 띄운다(몰리면 하나로 합침).
// gapMs는 30초에서 5초로 줄였다(로컬 수정 2026-12-19): 두 번째 대기 알림이 30초까지 늦었다. 같은 tag라 알림은 하나로 바뀌어 쌓이지 않는다
function createNotifier({ delayMs = 60000, gapMs = 5000 } = {}) {
  let first = true;
  const pending = new Map(); // key -> 처음 본 시각
  const notified = new Map(); // key -> 알린 시각
  let lastFire = 0;
  let owed = false;
  // keys: 지금 대기 목록의 키 모음(Set), 또는 키 → 기다리기 시작한 시각(Map). 알릴 때가 되면 true.
  // Map이면 지연을 처음 본 때가 아니라 기다리기 시작한 때부터 센다(로컬 수정 2026-12-19): 읽기가 늦어 늦게 알아챈 만큼 또 기다리지 않는다
  function step(keys, now = Date.now()) {
    if (first) { first = false; for (const k of keys.keys()) notified.set(k, now); return false; }
    for (const k of keys.keys()) {
      const since = keys instanceof Map ? Number(keys.get(k)) || now : now;
      if (!notified.has(k) && !pending.has(k)) pending.set(k, Math.min(now, since));
    }
    let due = false;
    for (const [k, t] of pending) {
      if (!keys.has(k)) { pending.delete(k); continue; } // 그 사이에 답함
      if (now - t >= delayMs) { pending.delete(k); notified.set(k, now); due = true; }
    }
    for (const [k, t] of notified) if (!keys.has(k) && now - t > 24 * 3600e3) notified.delete(k);
    if (due) owed = true;
    if (owed && now - lastFire >= gapMs) { owed = false; lastFire = now; return true; }
    return false;
  }
  return { step };
}

module.exports = { createPush, createNotifier, validEndpoint, validKeys, encrypt, ALLOWED_HOSTS };
