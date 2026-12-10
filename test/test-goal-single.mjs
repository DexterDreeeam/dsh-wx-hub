/** Single work round: no summary round, no replay, no prefix — the answer itself. */
import { createBridge } from '../src/bridge.js';

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const events = {};
const delivered = [];
const registered = [];
const outbound = [];
let status = 'idle';

const session = { id: 's1', header: { id: 's1' } };
const agent = {
  id: 's1', session,
  get status() { return status; },
  followup(m) { delivered.push(m); },
  cancel() {},
};
const agentsService = { get: (id) => (id === 's1' ? agent : undefined), list: () => [agent], withoutInitiator: (fn) => fn() };
const toolsService = { register(spec) { registered.push(spec); return () => {}; } };
const ctx = {
  agents: agentsService,
  get: (n) => (n === 'agents' ? agentsService : undefined),
  inject: (_n, cb) => cb({ get: (n) => (n === 'tools' ? toolsService : undefined) }),
  on: (n, fn) => { (events[n] ||= []).push(fn); },
};
const fire = (name, ...args) => { for (const fn of events[name] || []) fn(...args); };
const fireSession = (type, data) => fire('session/event', session, { type, data });

let first = true;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  const json = (b) => ({ ok: true, status: 200, text: async () => JSON.stringify(b), json: async () => b });
  if (u.includes('/getupdates')) {
    await sleep(40);
    if (first) { first = false; return json({ ret: 0, get_updates_buf: 'b', msgs: [{ message_type: 1, from_user_id: 'u1', item_list: [{ type: 1, text_item: { text: '今天几号' } }] }] }); }
    return json({ ret: 0, get_updates_buf: 'b', msgs: [] });
  }
  if (u.includes('/sendmessage')) { outbound.push(JSON.parse(init.body).msg.item_list[0].text_item.text); return json({ ret: 0 }); }
  return json({ ret: 0 });
};

const bridge = createBridge(ctx, {
  getAccounts: () => [{ accountId: 'a1', userId: 'u1', token: 't', baseUrl: 'https://ilinkai.weixin.qq.com', sessionId: 's1' }],
  getConfig: () => ({ goal_mode: true, goal_max_rounds: 16, text_merge_window_sec: 0.08, image_merge_window_sec: 0.16 }),
});
bridge.start();

const results = [];
const check = (label, ok, extra = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ` — ${extra}` : ''}`);

const main = async () => {
  await sleep(300);
  check('task delivered', delivered.length === 1);

  // round 1 work, then confirmation in the same continuation
  status = 'running';
  fireSession('assistant/message', { message: { content: [{ type: 'text', text: '今天是 12 月 10 日。' }] } });
  fireSession('turn/end', { reason: { kind: 'completed' } });
  status = 'idle';
  fire('agent/status', { agent, status: 'idle' });
  await sleep(120);
  check('continuation queued', delivered.length === 2);
  check('continuation is round 1', delivered[1]?.content[0].text.startsWith('<wx_hub_round round="1"'));

  // simple question: model confirms immediately (no args, ends the task)
  const tool = registered.find((t) => t.name === 'wx_hub_finish_goal');
  check('finish takes no parameters', Object.keys(tool.parameters?.properties ?? {}).length === 0);
  const r = await tool.execute({}, { agent });
  await sleep(200);
  check('finish accepted', r.ok === true, JSON.stringify(r));
  status = 'running';
  fireSession('assistant/message', { message: { content: [{ type: 'text', text: '（确认轮，不该发）' }] } });
  fireSession('turn/end', { reason: { kind: 'user' } });
  status = 'idle';
  fire('agent/status', { agent, status: 'idle' });
  await sleep(150);

  check('no extra round queued', delivered.length === 2, `delivered=${delivered.length}`);
  check('exactly one outbound', outbound.length === 1, `outbound=${outbound.length}`);
  check('no summary prefix', !String(outbound[0]).startsWith('✅'), String(outbound[0]).slice(0, 20));
  check('outbound is round-1 answer', String(outbound[0]).includes('12 月 10 日'), String(outbound[0]).slice(0, 40));
  check('confirmation text never sent', !outbound.some((t) => t.includes('不该发')));

  bridge.stop();
  console.log(results.join('\n'));
  const failed = results.filter((r) => r.startsWith('FAIL')).length;
  console.log(`\n${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`);
  process.exit(failed === 0 ? 0 : 1);
};
main().catch((e) => { console.error('TEST ERROR', e); process.exit(1); });
