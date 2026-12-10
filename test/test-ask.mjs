/** wx_hub_ask_question: questions printed to WeChat as the answer, then the task aborts. */
import { createBridge } from '../src/bridge.js';

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const registered = [];
const outbound = [];
const cancels = [];
const session = { id: 's1', header: { id: 's1' } };
const agent = { id: 's1', session, cancel: (reason) => cancels.push(reason) };
const agentsService = { get: () => agent, list: () => [agent], withoutInitiator: (fn) => fn() };
const ctx = {
  agents: agentsService,
  get: (n) => (n === 'agents' ? agentsService : undefined),
  inject: (_n, cb) => cb({ get: (n) => (n === 'tools' ? { register: (s) => { registered.push(s); return () => {}; } } : undefined) }),
  on: () => {},
};

globalThis.fetch = async (url, init) => {
  const u = String(url);
  const json = (b) => ({ ok: true, status: 200, text: async () => JSON.stringify(b), json: async () => b });
  if (u.includes('/sendmessage')) {
    outbound.push(JSON.parse(init.body).msg.item_list[0].text_item.text);
    return json({ ret: 0 });
  }
  return json({ ret: 0 });
};

const bridge = createBridge(ctx, {
  getAccounts: () => [{ accountId: 'a1', userId: 'u1', token: 't', baseUrl: 'https://ilinkai.weixin.qq.com', sessionId: 's1' }],
  getConfig: () => ({}),
});

const tool = registered.find((t) => t.name === 'wx_hub_ask_question');
const results = [];
const check = (label, ok, extra = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ` — ${extra}` : ''}`);

const main = async () => {
  check('tool registered', Boolean(tool));
  const r = await tool.execute({
    questions: [
      { header: '范围', question: '要处理哪些文件？', options: [{ label: '全部' }, { label: '仅 src' }] },
      { header: '格式', question: '输出格式用哪种？', options: [{ label: 'Markdown' }, { label: '纯文本' }] },
    ],
  }, { agent });
  await sleep(150);

  check('result ok', r && r.ok === true, JSON.stringify(r));
  check('exactly one outbound', outbound.length === 1, `n=${outbound.length}`);
  const text = outbound[0] ?? '';
  check('has Q1 header', text.includes('1/2'), text.slice(0, 60));
  check('has Q2 header', text.includes('2/2'));
  check('has question 1', text.includes('要处理哪些文件？'));
  check('has question 2', text.includes('输出格式用哪种？'));
  check('has options', text.includes('全部') && text.includes('仅 src'));
  check('no Q1= format hint', !/Q1\s*=/.test(text), text.slice(-80));
  check('task aborted via cancel', cancels.length === 1, JSON.stringify(cancels));

  bridge.stop();
  console.log(results.join('\n'));
  const failed = results.filter((x) => x.startsWith('FAIL')).length;
  console.log(`\n${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`);
  process.exit(failed === 0 ? 0 : 1);
};
main().catch((e) => { console.error('TEST ERROR', e); process.exit(1); });
