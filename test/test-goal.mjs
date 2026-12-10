/**
 * End-to-end test of the wx-hub goal flow with a mocked iLink + mocked DSH.
 * Run: node test-goal.mjs
 */
import { createBridge } from '../src/bridge.js';

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

// ── mock DSH ────────────────────────────────────────────────────────────────
const events = {};
const delivered = [];
const registered = [];
let agentStatus = 'idle';

const session = { id: 's1', header: { id: 's1' } };
const agent = {
  id: 's1',
  session,
  get status() { return agentStatus; },
  followup(message) { delivered.push(message); },
  cancel() {},
};
const agentsService = {
  get: (id) => (id === 's1' ? agent : undefined),
  list: () => [agent],
  withoutInitiator: (fn) => fn(),
};
const toolsService = {
  register(spec) { registered.push(spec); return () => {}; },
};
const ctx = {
  agents: agentsService,
  get(name) { return name === 'agents' ? agentsService : undefined; },
  inject(_names, cb) { cb({ get: (n) => (n === 'tools' ? toolsService : undefined) }); },
  on(name, fn) { (events[name] ||= []).push(fn); },
};
const fire = (name, ...args) => { for (const fn of events[name] || []) fn(...args); };
const fireSession = (type, data) => fire('session/event', session, { type, data });

// ── mock iLink ──────────────────────────────────────────────────────────────
const outbound = [];
let firstGetUpdates = true;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  const json = (body) => ({
    ok: true, status: 200,
    text: async () => JSON.stringify(body),
    json: async () => body,
  });
  if (u.includes('/ilink/bot/getupdates')) {
    await sleep(40);
    if (firstGetUpdates) {
      firstGetUpdates = false;
      return json({
        ret: 0,
        get_updates_buf: 'buf-1',
        msgs: [{
          message_type: 1,
          from_user_id: 'u1',
          item_list: [{ type: 1, text_item: { text: '把 README 补全' } }],
        }],
      });
    }
    return json({ ret: 0, get_updates_buf: 'buf-1', msgs: [] });
  }
  if (u.includes('/ilink/bot/sendmessage')) {
    outbound.push(JSON.parse(init.body).msg.item_list[0].text_item.text);
    return json({ ret: 0 });
  }
  return json({ ret: 0 });
};

// ── bridge ─────────────────────────────────────────────────────────────────
const accounts = [{
  accountId: 'a1', userId: 'u1', token: 'token-u1',
  baseUrl: 'https://ilinkai.weixin.qq.com', sessionId: 's1',
}];
const config = {
  goal_mode: true, goal_max_rounds: 16, work_steps: 'minimal', default_cwd: '',
  max_outgoing_mb: 20, text_merge_window_sec: 0.08, image_merge_window_sec: 0.16,
  sound_enabled: true, sound_volume: 0.75, sound_effect: 'ascending',
};
const bridge = createBridge(ctx, { getAccounts: () => accounts, getConfig: () => config });
bridge.start();

const finishTool = () => {
  const tool = registered.find((t) => t.name === 'wx_hub_finish_goal');
  return tool;
};
const results = [];
const check = (label, ok, extra = '') => {
  results.push(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ` — ${extra}` : ''}`);
};

const main = async () => {
  await sleep(300); // buffer (80ms) + delivery
  check('user task delivered', delivered.length === 1 && delivered[0].content[0].text === '把 README 补全');
  check('first task source is user', delivered[0]?.source?.kind === 'user');
  check('goal active during work', bridge.activeGoals().includes('s1'), JSON.stringify(bridge.activeGoals()));

  // work round 1 finishes
  agentStatus = 'running';
  fireSession('assistant/message', { message: { content: [{ type: 'text', text: '第一轮做完了一半' }] } });
  fireSession('turn/end', { reason: { kind: 'completed' } });
  agentStatus = 'idle';
  fire('agent/status', { agent, status: 'idle' });
  await sleep(120);

  const cont = delivered[delivered.length - 1];
  check('continuation queued', delivered.length === 2);
  check('continuation source is wx-hub', cont?.source?.kind === 'wx-hub', cont?.source?.kind);
  check('continuation formatted round 1', cont?.content[0].text.startsWith('<wx_hub_round round="1" max="16">'));
  check('continuation carries objective', cont?.content[0].text.includes('把 README 补全'));
  check('no outbound yet', outbound.length === 0, `outbound=${outbound.length}`);

  // work round 2 finishes
  agentStatus = 'running';
  fireSession('assistant/message', { message: { content: [{ type: 'text', text: '第二轮做完了' }] } });
  fireSession('turn/end', { reason: { kind: 'completed' } });
  agentStatus = 'idle';
  fire('agent/status', { agent, status: 'idle' });
  await sleep(120);
  check('round 2 queued', delivered.length === 3);

  // model confirms on round 3: the tool takes no arguments and ends the task
  const tool = finishTool();
  check('finish tool registered', Boolean(tool));
  check('finish takes no parameters', Object.keys(tool.parameters?.properties ?? {}).length === 0);
  const finish = await tool.execute({}, { agent });
  await sleep(200);
  check('finish accepted', finish.ok === true, JSON.stringify(finish));

  // the model's own turn ends right after the tool call
  agentStatus = 'running';
  fireSession('assistant/message', { message: { content: [{ type: 'text', text: '确认轮不该发出去的文本' }] } });
  fireSession('turn/end', { reason: { kind: 'user' } });
  agentStatus = 'idle';
  fire('agent/status', { agent, status: 'idle' });
  await sleep(200);

  check('no summary round queued', delivered.length === 3, `delivered=${delivered.length}`);
  check('exactly one outbound', outbound.length === 1, `outbound=${outbound.length}`);
  check('goal cleared after finish', bridge.activeGoals().length === 0, JSON.stringify(bridge.activeGoals()));
  check('finished marker set for final', bridge.finishedGoals().includes('s1'), JSON.stringify(bridge.finishedGoals()));
  check('outbound has round prefix', String(outbound[0]).startsWith('\u2705'), String(outbound[0]).slice(0, 10));
  check('outbound carries previous answer', String(outbound[0]).includes('第二轮做完了'));
  check('confirmation text never sent', !outbound.some((t) => t.includes('确认轮不该发出去的文本')));
  check('round 1 text never sent', !outbound.some((t) => t.includes('第一轮做完了一半')));

  bridge.stop();
  console.log(results.join('\n'));
  const failed = results.filter((r) => r.startsWith('FAIL')).length;
  console.log(`\n${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`);
  process.exit(failed === 0 ? 0 : 1);
};

main().catch((err) => { console.error('TEST ERROR', err); process.exit(1); });
