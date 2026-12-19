'use strict';
// 휴대폰 알림 받기. 푸시에 암호화된 짧은 내용(세션 제목·마지막 말 한 줄)이 실려 오면 그것으로 바로 띄운다(로컬 수정 2026-12-19).
// 내용 없이 오면(예전 구독) 여기서 보드에 직접 물어 글자를 정한다.
// 화면 내용은 저장하지 않는다(오프라인 캐시 없음). 알림을 누르면 기다리는 세션을 바로 연다.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

async function getJson(u) {
  const r = await fetch(u, { credentials: 'same-origin', cache: 'no-store' });
  return r.ok ? r.json() : null;
}

// 화면에서 고른 알림 설정(세션 이름 보이기). 페이지가 Cache Storage에 적어 둔다
async function prefs() {
  try {
    const c = await caches.open('sb-prefs');
    const r = await c.match('/__sb_prefs');
    return r ? await r.json() : {};
  } catch {
    return {};
  }
}

// 알림 글의 영어판. 언어는 화면에서 고른 것(페이지가 적어 둔 prefs.lang) → 브라우저 언어 → 한국어 순서
const EN = {
  '세션 보드': 'Session Board',
  '답을 기다리는 세션이 있습니다.': 'A session is waiting for your answer.',
  '시험 알림입니다. 이 기기로 알림이 잘 옵니다.': 'This is a test notification. Notifications reach this device.',
  '기다리던 세션은 그 사이에 끝났습니다.': 'The waiting session finished in the meantime.',
  '세션': 'Session',
  '{0} 외 {1}개 · 답을 기다림': '{0} and {1} more · waiting for your answer',
  '{0} · 답을 기다림': '{0} · waiting for your answer',
  '답을 기다리는 세션 {0}개': 'Sessions waiting for your answer: {0}',
  '{0} 외 {1}개': '{0} and {1} more',
  '답을 기다림': 'Waiting for your answer',
  '답이 끝난 세션 {0}개': 'Sessions that finished answering: {0}',
  '{0} 외 {1}개 · 답 끝남': '{0} and {1} more · finished',
  '{0} · 답 끝남': '{0} · finished',
  '답 끝남': 'Finished',
};
function langOf(pf) {
  if (pf && (pf.lang === 'ko' || pf.lang === 'en')) return pf.lang;
  const n = self.navigator && self.navigator.language;
  return n ? (/^ko\b/i.test(n) ? 'ko' : 'en') : 'ko';
}

// 알림 띄우기 설정. 같은 tag면 앞 알림을 바꾸고, renotify로 바꿀 때도 다시 울린다(팝업으로 뜰지는 휴대폰의 알림 채널 설정이 정한다)
function display(title, body, tag, url, at) {
  return self.registration.showNotification(title, { body, tag, renotify: true, silent: false, timestamp: at || Date.now(), icon: '/icon-192.png', badge: '/badge-96.png', data: { url } });
}

// 실려 온 내용으로 바로 띄운다. 세션 이름·마지막 말은 사용자가 켠 경우에만(잠금 화면에도 보임), 아니면 개수만
function showPayload(d, pf, T) {
  const head = T('세션 보드') + (d.label ? ' · ' + d.label : '');
  if (d.kind === 'test') return display(head, T('시험 알림입니다. 이 기기로 알림이 잘 옵니다.'), 'sb-test', '/', d.at);
  const n = Number(d.n) || 0;
  const url = d.sid ? '/#s=' + encodeURIComponent(d.sid) : '/';
  if (!n) return display(head, T('답을 기다리는 세션이 있습니다.'), 'sb-wait', url, d.at);
  // 차례가 끝나서 생긴 대기(Stop 훅 표시)는 "답 끝남"으로 쓴다. 승인·질문은 예전 글 그대로(로컬 수정 2026-12-19)
  const done = d.akind === 'done';
  if (!pf.names) return display(head, Number(d.done) === n ? T('답이 끝난 세션 {0}개', n) : T('답을 기다리는 세션 {0}개', n), 'sb-wait', url, d.at);
  const name = String(d.title || T('세션')).slice(0, 60);
  const title = done ? (n > 1 ? T('{0} 외 {1}개 · 답 끝남', name, n - 1) : T('{0} · 답 끝남', name)) : n > 1 ? T('{0} 외 {1}개', name, n - 1) : name;
  return display(title, String(d.text || (done ? T('답 끝남') : T('답을 기다림'))).slice(0, 80), 'sb-wait', url, d.at);
}

async function show(e) {
  // 설정은 먼저 읽는다(보드에 못 닿아 기본 글자로 띄울 때도 고른 언어로)
  const pf = await prefs();
  const L = langOf(pf) === 'en' ? (ko) => EN[ko] || ko : (ko) => ko;
  const T = (ko, ...a) => L(ko).replace(/\{(\d)\}/g, (m, i) => (a[i] != null ? String(a[i]) : m));
  let d = null;
  try { d = e && e.data ? e.data.json() : null; } catch { d = null; }
  if (d && d.v === 1) return showPayload(d, pf, T);
  let title = T('세션 보드');
  let body = T('답을 기다리는 세션이 있습니다.');
  let tag = 'sb-wait';
  let url = '/';
  try {
    const [st, last] = await Promise.all([getJson('/api/state'), getJson('/api/push/last')]);
    if (st && st.label) title = T('세션 보드') + ' · ' + st.label;
    if (last && last.kind === 'test' && Date.now() - last.at < 120000) {
      body = T('시험 알림입니다. 이 기기로 알림이 잘 옵니다.');
      tag = 'sb-test';
    } else if (st) {
      // 화면과 같게 12시간 넘은 대기는 빼고 센다(새로 생긴 대기가 아니므로). 전부 오래됐으면 그대로
      const all = (st.attention || []).slice().sort((a, b) => (b.since || 0) - (a.since || 0));
      const fresh = all.filter((a) => Date.now() - (a.since || 0) < 12 * 3600e3);
      const list = fresh.length ? fresh : all;
      const n = list.length;
      if (!n) body = T('기다리던 세션은 그 사이에 끝났습니다.');
      else {
        // 가장 최근에 기다리기 시작한 세션을 연다
        url = '/#s=' + encodeURIComponent(list[0].sid);
        if (pf.names) {
          // 사용자가 켠 경우에만 세션 이름을 보인다(잠금 화면에도 보임)
          if (list[0].host) title = T('세션 보드') + ' · ' + list[0].host;
          const name = String(list[0].title || T('세션')).slice(0, 80);
          body = list[0].kind === 'done' ? (n > 1 ? T('{0} 외 {1}개 · 답 끝남', name, n - 1) : T('{0} · 답 끝남', name))
            : n > 1 ? T('{0} 외 {1}개 · 답을 기다림', name, n - 1) : T('{0} · 답을 기다림', name);
        } else {
          body = list.every((a) => a.kind === 'done') ? T('답이 끝난 세션 {0}개', n) : T('답을 기다리는 세션 {0}개', n);
        }
      }
    }
  } catch { /* 보드에 못 닿으면 기본 글자 */ }
  return display(title, body, tag, url);
}

self.addEventListener('push', (e) => e.waitUntil(show(e)));

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) {
      if (new URL(c.url).origin !== self.location.origin) continue;
      // 열려 있는 보드 창을 앞으로 가져오고 그 세션을 열라고 알린다
      if ('focus' in c) await c.focus();
      c.postMessage({ type: 'open', url });
      return undefined;
    }
    return self.clients.openWindow(url);
  })());
});
