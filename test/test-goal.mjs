/**
 * End-to-end test of the wx-hub goal flow with a mocked iLink + mocked DSH.
 * Run: node test-goal.mjs
 */
import { createBridge } from '../src/bridge.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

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
globalThis.fetch = async (url, init) => {
  const u = String(url);
  const json = (body) => ({
    ok: true, status: 200,
    text: async () => JSON.stringify(body),
    json: async () => body,
  });
  if (u.includes('/ilink/bot/getupdates')) {
    await sleep(40);
    return json({ ret: 0, msgs: [] });
  }
  if (u.includes('/ilink/bot/sendmessage')) {
    const message = JSON.parse(init.body).msg;
    outbound.push({ to: message.to_user_id, text: message.item_list[0].text_item.text });
    return json({ ret: 0 });
  }
  return json({ ret: 0 });
};

// ── bridge ─────────────────────────────────────────────────────────────────
const accounts = ['other', 'u1', 'u2'].map((userId) => ({
  accountId: `a-${userId}`, userId, token: `token-${userId}`,
  baseUrl: 'https://ilinkai.weixin.qq.com', sessionId: userId === 'other' ? 's2' : 's1',
}));
const config = {
  goal_mode: true, goal_max_rounds: 16, work_steps: 'minimal', default_cwd: '',
  max_outgoing_mb: 20, text_merge_window_sec: 0.08, image_merge_window_sec: 0.16,
  sound_enabled: true, sound_volume: 0.75, sound_effect: 'ascending',
};
const storageDir = mkdtempSync(path.join(tmpdir(), 'wx-hub-goal-'));
const bridge = createBridge(ctx, { getAccounts: () => accounts, getConfig: () => config, storageDir });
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
  fire('session/event', { id: 'unbound' }, {
    type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '不得转发' }] } },
  });
  fire('session/event', { id: 'unbound' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  check('unbound session not tracked or sent', bridge.activeGoals().length === 0 && outbound.length === 0);
  fireSession('user/message', { content: [{ type: 'text', text: '把 README 补全' }] });
  const tool = finishTool();
  check('finish rejected in first work round', (await tool.execute({}, { agent })).ok === false);
  check('goal active during work', bridge.activeGoals().includes('s1'), JSON.stringify(bridge.activeGoals()));

  // work round 1 finishes
  agentStatus = 'running';
  fireSession('assistant/message', { message: { content: [{ type: 'text', text: '第一轮做完了一半' }] } });
  fireSession('turn/end', { reason: { kind: 'completed' } });
  agentStatus = 'idle';
  fire('agent/status', { agent, status: 'idle' });
  await sleep(120);

  const cont = delivered[delivered.length - 1];
  check('continuation queued', delivered.length === 1);
  check('continuation source is wx-hub', cont?.source?.kind === 'wx-hub', cont?.source?.kind);
  check('confirmation can become work round 2', cont?.content[0].text.startsWith('<wx_hub_round round="2" max="16">'));
  check('continuation carries objective', cont?.content[0].text.includes('把 README 补全'));
  check('no outbound yet', outbound.length === 0, `outbound=${outbound.length}`);

  // work round 2 finishes
  agentStatus = 'running';
  fireSession('assistant/message', { message: { content: [{ type: 'text', text: '第二轮做完了' }] } });
  fireSession('turn/end', { reason: { kind: 'completed' } });
  agentStatus = 'idle';
  fire('agent/status', { agent, status: 'idle' });
  await sleep(120);
  check('confirmation for two completed rounds queued', delivered.length === 2);

  // model confirms on round 3: the tool takes no arguments and ends the task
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

  check('one summary queued for both work rounds', delivered.length === 3
    && delivered[2].content[0].text.startsWith('<wx_hub_summary rounds="2">'));
  check('no outbound until summary ends', outbound.length === 0);
  check('finish rejected during summary', (await tool.execute({}, { agent })).ok === false);
  accounts.find((account) => account.userId === 'u1').sessionId = 's2';
  accounts.find((account) => account.userId === 'other').sessionId = 's1';
  bridge.refresh();
  fireSession('assistant/message', { message: { content: [{ type: 'text', text: '首轮处理结构，次轮补全内容。' }] } });
  fireSession('turn/end', { reason: { kind: 'completed' } });
  await sleep(100);

  check('each current binding receives it once', outbound.map(({ to }) => to).sort().join(',') === 'other,u2');
  check('goal cleared after finish', bridge.activeGoals().length === 0, JSON.stringify(bridge.activeGoals()));
  check('finished marker set for final', bridge.finishedGoals().includes('s1'), JSON.stringify(bridge.finishedGoals()));
  check('both recipients get only the summary and count', outbound.every(({ text }) =>
    text.startsWith('✅ 已完成（共 2 轮）') && text.endsWith('首轮处理结构，次轮补全内容。')));

  bridge.stop();
  rmSync(storageDir, { recursive: true, force: true });
  console.log(results.join('\n'));
  const failed = results.filter((r) => r.startsWith('FAIL')).length;
  console.log(`\n${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`);
  process.exit(failed === 0 ? 0 : 1);
};

main().catch((err) => { console.error('TEST ERROR', err); process.exit(1); });
