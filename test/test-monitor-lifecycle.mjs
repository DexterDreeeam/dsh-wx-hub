import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createBridge } from '../src/bridge.js';

const storageDir = mkdtempSync(path.join(tmpdir(), 'wx-hub-monitor-'));
const session = { id: 's1' };
const delivered = [];
const agent = { session, status: 'idle', followup: (message) => delivered.push(message) };
const agents = { get: () => agent };
const ctx = { agents, get: (name) => name === 'agents' ? agents : undefined, inject() {}, on() {} };
let accounts = [{
  accountId: 'a1', userId: 'u1', token: 'first', baseUrl: 'https://wechat.invalid', sessionId: 's1',
}];
const bridge = createBridge(ctx, {
  getAccounts: () => accounts, getConfig: () => ({ text_merge_window_sec: 0.1 }), storageDir,
});
const polls = [];
const outbound = [];
const notifyTokens = [];
const reply = (data) => ({ ok: true, text: async () => JSON.stringify(data) });
const incoming = (text) => ({
  message_type: 1, from_user_id: 'u1', item_list: [{ type: 1, text_item: { text } }],
});

globalThis.fetch = async (url, init) => {
  if (url.endsWith('/getupdates')) {
    return new Promise((resolve) => {
      polls.push({
        token: init.headers.Authorization, cursor: JSON.parse(init.body).get_updates_buf,
        signal: init.signal, resolve: (data) => resolve(reply(data)),
      });
    });
  }
  if (url.endsWith('/notifystart')) {
    notifyTokens.push(init.headers.Authorization);
    return reply({ ret: 0 });
  }
  if (url.endsWith('/sendmessage')) {
    outbound.push(JSON.parse(init.body).msg.item_list[0].text_item.text);
    return reply({ ret: 0 });
  }
  throw new Error(`unexpected mock URL ${url}`);
};

async function until(predicate) {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await sleep(10);
  }
  assert.fail('timed out waiting for the bridge');
}

try {
  bridge.start();
  await until(() => polls.length === 1);
  polls[0].resolve({ ret: -14 });
  await until(() => notifyTokens.length === 1);
  assert.deepEqual(notifyTokens, [polls[0].token]);

  accounts = [{ ...accounts[0], token: 'renewed' }];
  bridge.refresh('a1');
  await until(() => polls.length === 2);
  assert.notEqual(polls[1].token, polls[0].token);
  polls[1].resolve({ ret: 0, get_updates_buf: 'saved-cursor', msgs: [incoming('待取消'), incoming('/Stop')] });
  await until(() => outbound.length === 1 && polls.length === 3);
  assert.equal(outbound[0], '当前任务已被中止');
  await sleep(160);
  assert.equal(delivered.length, 0);

  bridge.refresh('a1');
  await until(() => polls.length === 4);
  assert.equal(polls[2].signal.aborted, true);
  assert.equal(polls[3].cursor, '');
  polls[2].resolve({ ret: 0, msgs: [incoming('旧监听不得转发')] });
  accounts = [];
  bridge.refresh();
  assert.equal(polls[3].signal.aborted, true);
  polls[3].resolve({ ret: 0, msgs: [incoming('已移除账号不得转发')] });
  await sleep(160);
  assert.equal(delivered.length, 0);
  assert.equal(polls.length, 4);
} finally {
  bridge.stop();
  for (const poll of polls) poll.resolve({ ret: 0, msgs: [] });
  rmSync(storageDir, { recursive: true, force: true });
}
