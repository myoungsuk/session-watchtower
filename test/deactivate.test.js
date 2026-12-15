'use strict';
// 끈 뒤에는 읽기 스레드를 다시 띄우지 않는다. 끄는 동안 옛 스레드가 보낸 답(상태·결과)이 다시 읽기를 부르면
// 새 스레드가 생겨 프로세스가 끝나지 않았다(전체 시험에서 builtin-board 파일이 70분 멈춤, 12-15).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fx = require('./helpers/fixture');

const { project, markers } = fx.makeHome();
// 고치기 전 코드에서는 새 스레드가 프로세스를 붙잡아 이 파일이 끝나지 않는다. 멈추지 말고 실패로 끝낸다
test.after(() => { setTimeout(() => { console.error('[deactivate] a worker thread is still alive'); process.exit(1); }, 5000).unref(); });

test('끈 뒤에 다시 읽기를 불러도 읽기 스레드가 새로 생기지 않는다', async () => {
  const stub = require('./helpers/vscode-stub').install({
    extDir: path.join(__dirname, '..'), language: 'en', workspace: project,
    config: { attentionMarkerDir: markers, pollSeconds: 2, notifyStuckMinutes: 0, notifyWaiting: false },
  });
  const ext = require('../extension.js');
  ext.activate(stub.context);
  await ext.deactivate();
  const ports = () => process.getActiveResourcesInfo().filter((x) => x === 'MessagePort').length;
  assert.strictEqual(ports(), 0, '끄면 스레드가 모두 끝난다');
  await stub.commands.get('claudeSessionChanges.refresh')(); // 끄는 동안 도착한 옛 스레드의 답이 부르는 것과 같은 길
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual(ports(), 0, '끈 뒤에는 읽기 스레드를 새로 띄우지 않는다');
});
