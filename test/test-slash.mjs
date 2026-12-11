/** "/" prefix routing: stop direct; other slash messages expose only the two wx tools. */
import { createBridge } from '../src/bridge.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const events = {};
const delivered = [];
const registered = [];
const outbound = [];
let guardFn;
let status = 'idle';
let slashRestriction = 0;
const session = { id: 's1', header: { id: 's1' } };
const agent = {
  id: 's1', session,
  get status() { return status; },
  followup(m) { delivered.push(m); },
  cancel() { status = 'idle'; },
  ctx: {
    tools: { restrict(spec) {
      if (!spec.allow) return () => {};
      slashRestriction += 1;
      return () => { slashRestriction -= 1; };
    } },
  },
};
const agentsService = { get: (id) => (id === 's1' ? agent : undefined), list: () => [agent], withoutInitiator: (fn) => fn() };
const toolsService = {
  register(spec) { registered.push(spec); return () => {}; },
  guard(fn) { guardFn = fn; },
};
const ctx = {
  agents: agentsService,
  get: (n) => (n === 'agents' ? agentsService : undefined),
  inject: (_n, cb) => cb({ get: (n) => (n === 'tools' ? toolsService : undefined) }),
  on: (n, fn) => { (events[n] ||= []).push(fn); },
};
const fire = (name, ...args) => { for (const fn of events[name] || []) fn(...args); };
const fireSession = (type, data) => fire('session/event', session, { type, data });

let nextCommand = '/把音量改成0.5';
globalThis.fetch = async (url, init) => {
  const u = String(url);
  const json = (b) => ({ ok: true, status: 200, text: async () => JSON.stringify(b), json: async () => b });
  if (u.includes('/getupdates')) {
    await sleep(30);
    if (nextCommand) {
      const text = nextCommand;
      nextCommand = '';
      return json({ ret: 0, msgs: [{ message_type: 1, from_user_id: 'u1', item_list: [{ type: 1, text_item: { text } }] }] });
    }
    return json({ ret: 0, msgs: [] });
  }
  if (u.includes('/sendmessage')) {
    outbound.push(JSON.parse(init.body).msg.item_list[0].text_item.text);
    return json({ ret: 0 });
  }
  return json({ ret: 0 });
};

const storageDir = mkdtempSync(path.join(tmpdir(), 'wx-hub-slash-'));
const account = { accountId: 'a1', userId: 'u1', token: 't', baseUrl: 'https://ilinkai.weixin.qq.com', sessionId: 's1' };
const bridge = createBridge(ctx, {
  storageDir,
  getAccounts: () => [account],
  getConfig: () => ({ text_merge_window_sec: 0.08, image_merge_window_sec: 0.16 }),
});
bridge.start();

const results = [];
const check = (label, ok, extra = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ` — ${extra}` : ''}`);
const callGuard = (name, opts = {}) => guardFn({
  name,
  agent: { session: opts.session ?? session },
  ...(opts.alt ? { tool: { name: opts.alt } } : {}),
});

const main = async () => {
  await sleep(400);
  check('slash command delivered as prompt', delivered.length === 1 && delivered[0].content[0].text.includes('<wx_hub_command>'));
  check('guard registered', typeof guardFn === 'function');

  check('blocks file tool on slash turn', typeof callGuard('read') === 'string', String(callGuard('read')));
  check('blocks alt-shape tool name', typeof callGuard('pwsh', { alt: 'pwsh' }) === 'string');
  check('allows wx_config_set', callGuard('wx_config_set') === undefined);
  check('allows wx_switch_session', callGuard('wx_switch_session') === undefined);
  check('unknown name not blocked', callGuard('') === undefined);
  check('other session unaffected', callGuard('read', { session: { id: 'other' } }) === undefined);

  // the slash turn ends: its answer is relayed and the restriction lifts
  status = 'running';
  fireSession('assistant/message', { message: { content: [{ type: 'text', text: '参数 sound_volume 从 0.75 改成了 0.5' }] } });
  fireSession('turn/end', { reason: { kind: 'completed' } });
  await sleep(300);

  check('answer relayed to wechat', outbound.length === 1 && outbound[0].includes('sound_volume'), `n=${outbound.length}`);
  check('restriction lifted after turn', callGuard('read') === undefined);

  status = 'idle';
  nextCommand = '/切换会话';
  await sleep(250);
  check('second slash command has a scoped restriction', slashRestriction === 1);
  bridge.markSwitched('s1');
  account.sessionId = 's2';
  bridge.refresh();
  fireSession('assistant/message', { message: { content: [{ type: 'text', text: '不重复发送旧会话的切换确认' }] } });
  fireSession('turn/end', { reason: { kind: 'completed' } });
  check('old slash restriction gone after switch', slashRestriction === 0 && callGuard('read') === undefined);
  check('no second reply after switch', outbound.length === 1);

  bridge.stop();
  rmSync(storageDir, { recursive: true, force: true });
  console.log(results.join('\n'));
  const failed = results.filter((r) => r.startsWith('FAIL')).length;
  console.log(`\n${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`);
  process.exit(failed === 0 ? 0 : 1);
};
main().catch((e) => { console.error('TEST ERROR', e); process.exit(1); });
