'use strict';
// 휴대폰 알림 내용(로컬 수정 2026-12-19, board/lib/push.js): 열쇠를 준 구독에는 짧은 내용을 RFC 8291(aes128gcm)로 암호화해 싣고,
// 열쇠가 없는 예전 구독에는 내용 없이 보낸다. 받는 쪽(휴대폰 브라우저)처럼 풀어서 내용이 그대로 나오는지 본다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createPush, createNotifier, encrypt, validKeys } = require('../board/lib/push.js');

// 휴대폰 브라우저 몫: 구독 열쇠를 만들고, 받은 본문을 푼다
function receiver() {
  const ecdh = crypto.createECDH('prime256v1');
  const pub = ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    keys: { p256dh: pub.toString('base64url'), auth: auth.toString('base64url') },
    decrypt(body) {
      const salt = body.subarray(0, 16);
      const rs = body.readUInt32BE(16);
      const idlen = body[20];
      const asPublic = body.subarray(21, 21 + idlen);
      const ct = body.subarray(21 + idlen);
      assert.strictEqual(rs, 4096);
      const shared = ecdh.computeSecret(asPublic);
      const hkdf = (s, ikm, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, len));
      const ikm = hkdf(auth, shared, Buffer.concat([Buffer.from('WebPush: info\0'), pub, asPublic]), 32);
      const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
      const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
      const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
      d.setAuthTag(ct.subarray(ct.length - 16));
      const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
      assert.strictEqual(plain[plain.length - 1], 2, '마지막 기록 표시(0x02)');
      return plain.subarray(0, plain.length - 1).toString('utf8');
    },
  };
}

test('암호화한 알림 내용을 받는 기기의 열쇠로 풀면 그대로 나오고, 다른 기기 열쇠로는 풀리지 않는다', () => {
  const r = receiver();
  const msg = JSON.stringify({ v: 1, title: '세션 제목', text: '다음: 폰에서 확인해 주세요' });
  assert.strictEqual(r.decrypt(encrypt(Buffer.from(msg), r.keys.p256dh, r.keys.auth)), msg);
  const other = receiver();
  assert.throws(() => other.decrypt(encrypt(Buffer.from(msg), r.keys.p256dh, r.keys.auth)));
});

test('구독 열쇠 모양 검사: 65바이트 P-256 공개 열쇠와 16바이트 auth만 받는다', () => {
  const r = receiver();
  assert.ok(validKeys(r.keys));
  assert.ok(!validKeys(null));
  assert.ok(!validKeys({ p256dh: r.keys.p256dh }));
  assert.ok(!validKeys({ p256dh: Buffer.alloc(65).toString('base64url'), auth: r.keys.auth }), '0x04로 시작하지 않음');
  assert.ok(!validKeys({ p256dh: r.keys.p256dh, auth: Buffer.alloc(8).toString('base64url') }));
});

test('열쇠를 준 구독에는 내용을 암호화해 싣고(aes128gcm), 열쇠가 없는 예전 구독에는 내용 없이 보낸다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swt-push-'));
  const sent = [];
  const push = createPush(dir, { fetch: async (url, o) => { sent.push({ url, o }); return { status: 201 }; } });
  const r = receiver();
  assert.ok(push.subscribe('dev-new', 'https://fcm.googleapis.com/fcm/send/new', r.keys));
  assert.ok(push.subscribe('dev-old', 'https://fcm.googleapis.com/fcm/send/old'));
  const payload = { v: 1, kind: 'wait', n: 1, title: '보드 고치기', text: '다음: 확인' };
  const res = await push.sendAll(new Set(['dev-new', 'dev-old']), null, payload);
  assert.deepStrictEqual(res.results.map((x) => x.status), [201, 201]);
  const byUrl = Object.fromEntries(sent.map((x) => [x.url.split('/').pop(), x.o]));
  assert.strictEqual(byUrl.new.headers['Content-Encoding'], 'aes128gcm');
  assert.strictEqual(byUrl.new.headers.Urgency, 'high');
  assert.deepStrictEqual(JSON.parse(r.decrypt(byUrl.new.body)), payload);
  assert.ok(!byUrl.new.body.includes(Buffer.from('보드 고치기')), '푸시 서버로 가는 본문에 글자가 그대로 보이지 않는다');
  assert.strictEqual(byUrl.old.body, '');
  assert.ok(!('Content-Encoding' in byUrl.old.headers));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('알림 사이 간격은 5초: 두 번째 대기가 30초까지 늦지 않는다', () => {
  const n = createNotifier({ delayMs: 1000 });
  const t0 = 1_000_000;
  assert.strictEqual(n.step(new Set(), t0), false); // 처음 읽기
  n.step(new Set(['a:1']), t0 + 100);
  assert.strictEqual(n.step(new Set(['a:1']), t0 + 1200), true, '첫 대기 알림');
  n.step(new Set(['a:1', 'b:2']), t0 + 2000);
  assert.strictEqual(n.step(new Set(['a:1', 'b:2']), t0 + 3100), false, '5초 안이면 모아 둔다');
  assert.strictEqual(n.step(new Set(['a:1', 'b:2']), t0 + 6300), true, '5초가 지나면 바로 알린다');
});
