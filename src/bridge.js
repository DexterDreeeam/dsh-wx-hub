/**
 * WeChat message bridge â��⬝ inbound monitor, buffering, `/` operator, reply relay
 * and a goal loop modelled on the dsh-auto-goal plugin.
 *
 * Goal flow (per bound session):
 *   user task â⬝��â⬝��â�º work round(s) â⬝��â⬝��â�º (model calls wx_hub_finish_goal) â⬝��â⬝��â�º final
 *   - continuation messages use their own source kind (`wx-hub`), never `user`,
 *     and carry the formatted `<wx_hub_round round="N" max="M">` text;
 *   - only the model's work rounds count (`goal_max_rounds`);
 *   - the final answer sent to WeChat is the summary round's output when several
 *     work rounds ran, or the single work round's own answer when only one did
 *     (there is no replay round);
 *   - nothing else is ever sent to WeChat.
 */
import { getUpdates } from '../lib/weixin/api.js';
import { sendTextMessage } from '../lib/weixin/send.js';
import { AgentStore } from '../lib/dsh/sessions.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseAesKey, downloadAndDecrypt } from '../lib/weixin/media.js';
import { createUserMessage } from '../lib/messages.js';
import { filterMarkdown } from '../lib/adapter/markdown-filter.js';
import { log, logError } from './log.js';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const MessageType = { USER: 1, BOT: 2 };
const ItemType = { TEXT: 1, IMAGE: 2, VOICE: 3, FILE: 4, VIDEO: 5 };
const CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c';
const MEDIA_DIR = path.join(os.homedir(), '.dsh-wx-hub', 'tempfile');

function detectImageExtension(buffer) {
  if (!buffer || buffer.length < 12) return 'jpg';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) return 'gif';
  if (buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) return 'webp';
  return 'jpg';
}
const OWN_SOURCE = 'wx-hub';

const BUSY_NOTICE = '任务正在执行，等待当前任务结束，或使用 "/停止" 或者 "/Stop" 来中止当前执行的任务。';
const STOPPED_NOTICE = '当前任务已被中止';
const NO_TASK_NOTICE = '没有正在执行的任务';

function textOf(content) {
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text').map((b) => b.text).join('').trim();
}

function parseMessage(message) {
  const items = Array.isArray(message?.item_list) ? message.item_list : [];
  const parts = [];
  const medias = [];
  for (const item of items) {
    if (!item) continue;
    if (item.type === ItemType.TEXT && typeof item.text_item?.text === 'string') {
      parts.push(item.text_item.text);
    } else if (item.type === ItemType.VOICE && typeof item.voice_item?.text === 'string') {
      // WeChat already transcribed the voice note — take the transcript as text.
      parts.push(item.voice_item.text);
    } else if (item.type === ItemType.IMAGE && item.image_item?.media) {
      medias.push({ kind: 'image', media: item.image_item.media });
    } else if (item.type === ItemType.FILE && item.file_item?.media) {
      medias.push({ kind: 'file', media: item.file_item.media, name: item.file_item.file_name });
    }
  }
  return { text: parts.join('\n').trim(), medias };
}

const isStop = (text) => /^\/(stop|停止)\s*$/i.test(text.trim());
const isCommand = (text) => /^\/\S/.test(text.trim());

const continuationPrompt = (objective, round, max) => [
  `<wx_hub_round round="${round}" max="${max}">`,
  objective,
  '</wx_hub_round>',
  '',
  '如果前面的内容已经满足用户的目标，只调用 wx_hub_finish_goal。',
  '否则继续推进，不要问「是否要继续」。',
  '只有确实需要用户决定某个问题时，才调用 ask_user_question 停下来。',
].join('\n');

const summaryPrompt = (objective, rounds) => [
  `<wx_hub_summary rounds="${rounds}">`,
  objective,
  '</wx_hub_summary>',
  '',
  '这是本次目标的最后一轮。请把前面几轮的全部工作汇总成一份面向用户的最终总结：',
  '1) 做了什么；2) 结果与产出（关键文件、命令、结论）；3) 后续建议或待办。',
  '不要再调用任何工具，不要再问问题，也不要再调用 wx_hub_finish_goal，直接输出总结。',
].join('\n');

function formatQuestions(items) {
  const lines = [];
  const total = items.length;
  items.forEach((q, i) => {
    const header = typeof q?.header === 'string' && q.header !== '' ? q.header : '提问';
    lines.push(total > 1 ? `❓ 问题 ${i + 1}/${total} [${header}]` : `❓ [${header}]`);
    lines.push(String(q?.question ?? ''));
    if (typeof q?.detail === 'string' && q.detail !== '') lines.push(q.detail);
    const options = Array.isArray(q?.options) ? q.options : [];
    if (options.length > 0) {
      lines.push('');
      options.forEach((o, j) => {
        const label = typeof o === 'string' ? o : (o && o.label) || '';
        lines.push(`  ${j + 1}. ${label}`);
      });
    }
    if (i < total - 1) lines.push('');
  });
  return lines.join('\n');
}

const PARAM_DOCS = {
  goal_max_rounds: '最多自动工作轮数，到达后强制收尾',
  default_cwd: '新任务的默认工作目录',
  max_outgoing_mb: '单个发送文件上限（MB）',
  text_merge_window_sec: '文字消息合并窗口（秒，可小数）',
  image_merge_window_sec: '图片/文件合并窗口（秒，可小数）',
  sound_enabled: '最后一条结束时是否播放提示音',
  sound_volume: '提示音音量 0 ~ 1',
  sound_effect: '提示音类型：chime / ding / double-ding / ascending / notification',
};

const configLinesFor = (config) => Object.keys(PARAM_DOCS)
  .filter((key) => key in config)
  .map((key) => `- ${key} = ${JSON.stringify(config[key])}  ← ${PARAM_DOCS[key]}`);

const commandPrompt = (text, sessionLines, configLines) => [
  '<wx_hub_command>',
  `用户通过微信发送了 / 指令：${text}`,
  '这是要求你修改 wx-hub 的配置，或切换这个微信号绑定的会话，不是普通任务。',
  '',
  '全部置顶会话（含标题、id、工作目录、最后活跃时间）：',
  sessionLines.length > 0 ? sessionLines.join('\n') : '（当前没有置顶会话）',
  '',
  '切换会话时：先根据上面的列表判断用户想切到哪一个会话，再调用 wx_switch_session，session 参数传该会话的完整 id。',
  '',
  '当前 wx-hub 配置项（含当前值和说明；修改时用 wx_config_set，传 key + value）：',
  configLines.length > 0 ? configLines.join('\n') : '（无）',
  '',
  '改配置时：根据用户意图选对应的 key 和值，调用 wx_config_set。',
  '完成后用一句话告诉用户改了什么（例如：参数 goal_max_rounds 从 16 改成了 20）。',
  '</wx_hub_command>',
].join('\n');

export function createBridge(ctx, options) {
  const getAccounts = options.getAccounts;
  const getConfig = options.getConfig ?? (() => ({}));
  const dshSessions = new AgentStore(ctx);

  const monitors = new Map(); // accountId -> { stopped, buf }
  const buffers = new Map();  // accountId -> { texts, timer }
  const states = new Map();   // sessionId -> goal state
  const replies = new Map();  // sessionId -> { text } (last assistant text)
  const finishedAt = new Map(); // sessionId -> time the final answer was sent
  /** Sessions whose current turn is a "/" command: only the wx tools may run. */
  const restrictedSessions = new Set();
  /** sessionId -> account, captured when a "/" command starts (the binding
   *  may move to another session during the turn, so lookups at turn end fail). */
  const commandReplies = new Map();
  /** sessionId -> disposer of the agent-scoped tool restriction for a "/" turn. */
  const restrictDisposers = new Map();
  /** Sessions where the DSH question picker was already disabled. */
  const questionHidden = new Set();

  const findAccountBySession = (sessionId) => getAccounts().find((a) => a.sessionId === sessionId);
  const cfg = () => { try { return getConfig() ?? {}; } catch { return {}; } };
  const maxRounds = () => Math.max(1, Number(cfg().goal_max_rounds) || 16);

  async function send(account, text) {
    try {
      // WeChat renders a markdown subset differently from user-typed text; pipe
      // every outbound body through the same streaming filter the official
      // channel uses (vendored from dsh-wechat).
      const body = filterMarkdown(text).trim();
      if (body === '') return;
      await sendTextMessage(account.userId, body, { baseUrl: account.baseUrl, token: account.token });
      log('bridge', 'sent to wechat', { accountId: account.accountId, chars: body.length });
    } catch (err) {
      logError('bridge', 'sendTextMessage failed', err, { accountId: account.accountId, chars: text.length });
    }
  }

  // â⬝��â⬝�� goal state â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��
  function stateFor(sessionId) {
    return sessionId ? states.get(sessionId) : undefined;
  }

  function newState(sessionId, account, objective) {
    const state = {
      objective,
      rounds: 0,
      armed: true,
      driving: false,
      inContinuation: false,
      summaryPending: false,
      awaitingSummary: false,
      turnEnded: false,
      lastAnswer: '',
      prevAnswer: '',
      finalAnswer: '',
      ownIds: new Set(),
      account,
    };
    states.set(sessionId, state);
    finishedAt.delete(sessionId);
    return state;
  }

  function clearState(sessionId) { states.delete(sessionId); }

  // â⬝��â⬝�� model tool: wx_hub_finish_goal (the "done" marker) â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��
  ctx.inject(['tools'], (toolsCtx) => {
    const tools = toolsCtx.get('tools');
    log('bridge', 'tools inject fired', { hasTools: Boolean(tools) });
    if (!tools) return;
    // A non-stop "/" message must not touch the workspace: deny every tool
    // except the wx-hub settings and session-switch tools for that turn.
    if (typeof tools.guard === 'function') {
      tools.guard((exec) => {
        try {
          const sessionId = exec?.agent?.session?.id ?? exec?.agent?.session?.header?.id;
          if (!sessionId || !restrictedSessions.has(sessionId)) return undefined;
          const name = exec?.name ?? exec?.toolName ?? exec?.tool?.name
            ?? exec?.definition?.name ?? exec?.call?.name ?? '';
          if (name === 'wx_config_set' || name === 'wx_switch_session' || name === '') return undefined;
          log('bridge', 'tool blocked for slash command', { sessionId, name });
          return 'only wx_config_set / wx_switch_session are available for "/" commands';
        } catch (err) {
          return undefined;
        }
      });
    }
    tools.register({
      name: 'wx_hub_finish_goal',
      description:
        'Confirm that the WeChat task is done and end it. Call it once the requested work is complete '
        + 'and the answer is ready; if the goal is not complete, do NOT call it - keep working in this '
        + 'round. Calling it takes no arguments: the hub ends the task immediately and sends the final '
        + 'answer back to WeChat.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args, exec) => {
        const agent = exec && exec.agent;
        if (!agent) {
          log('bridge', 'finish_goal rejected', { reason: 'no calling agent' });
          return { ok: false, error: 'no calling agent' };
        }
        const sessionId = agent.session && (agent.session.id ?? agent.session.header?.id);
        const state = stateFor(sessionId);
        if (!state || !state.armed) {
          log('bridge', 'finish_goal rejected', { sessionId, reason: 'no active goal' });
          return { ok: false, error: 'no active wechat goal' };
        }
        if (!(state.rounds === 0 || state.inContinuation)) {
          log('bridge', 'finish_goal rejected', { sessionId, reason: 'outside a goal turn', rounds: state.rounds });
          return { ok: false, error: 'wx_hub_finish_goal is only allowed during a goal turn' };
        }
        // The finished round's own output is discarded: the final answer is the
        // previous work round's answer. Nothing else runs after this — no
        // confirmation round, no summary round.
        const answer = state.prevAnswer || state.lastAnswer || '';
        const rounds = state.rounds;
        const account = state.account;
        state.armed = false;
        state.summaryPending = false;
        state.awaitingSummary = false;
        clearState(sessionId);
        finishedAt.set(sessionId, Date.now());
        const body = rounds > 1
          ? `✅ 已完成（共 ${rounds} 轮）\n\n${answer}`
          : answer;
        log('bridge', 'finish_goal final', { sessionId, rounds, chars: body.length });
        if (body !== '') void send(account, body);
        try {
          agent.cancel({ kind: 'user' });
        } catch (err) {
          logError('bridge', 'finish_goal cancel failed', err, { sessionId });
        }
        return { ok: true };
      },
    }, {
      // wx-hub tools never appear outside the WeChat-bound session.
      when: (context) => Boolean(findAccountBySession(context?.agent?.session?.id ?? context?.agent?.session?.header?.id)),
    });

    tools.register({
      name: 'wx_hub_ask_question',
      description:
        'Ask the WeChat user for information you cannot derive. Call this INSTEAD of ask_user_question: '
        + 'the questions are printed to WeChat as the final answer of this task and the task is aborted; '
        + 'the user replies in the next message with the requested context, so do not call any other tool '
        + 'after this one. Pass every question you need answered now (numbered Q1..Qn).',
      parameters: {
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            description: 'Questions to ask, in order.',
            items: {
              type: 'object',
              properties: {
                header: { type: 'string', description: 'Short topic label.' },
                question: { type: 'string', description: 'The question text.' },
                detail: { type: 'string', description: 'Optional extra context.' },
                options: {
                  type: 'array',
                  description: 'Optional answer choices; the user may reply with the number or the label.',
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string' },
                      description: { type: 'string' },
                    },
                    required: ['label'],
                  },
                },
              },
              required: ['question'],
            },
          },
        },
        required: ['questions'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args, exec) => {
        const agent = exec && exec.agent;
        const sessionId = agent?.session?.id;
        const account = findAccountBySession(sessionId);
        const items = Array.isArray(args?.questions) ? args.questions : [];
        if (items.length === 0) return { ok: false, error: 'questions is required' };
        if (!account) return { ok: false, error: 'this session is not bound to a WeChat account' };
        const text = formatQuestions(items);
        await send(account, text);
        clearState(sessionId);
        log('bridge', 'ask_question sent', { sessionId, questions: items.length });
        try {
          agent.cancel({ kind: 'user' });
        } catch (err) {
          logError('bridge', 'ask_question cancel failed', err, { sessionId });
        }
        return { ok: true, sent: true, questions: items.length };
      },
    }, {
      // wx-hub tools never appear outside the WeChat-bound session.
      when: (context) => Boolean(findAccountBySession(context?.agent?.session?.id ?? context?.agent?.session?.header?.id)),
    });
  });

  // â⬝��â⬝�� session events: answer capture + own-message fence â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��
  ctx.on('session/event', (session, event) => {
    try {
      if (!event || typeof event !== 'object') return;
      const sessionId = session && (session.id ?? session.header?.id);
      if (!sessionId) return;
      // wx-hub logic never runs for a session that is not bound to an account.
      if (!findAccountBySession(sessionId)) return;

      if (event.type === 'user/message') {
        const state = stateFor(sessionId);
        if (!state) return;
        const data = event.data || {};
        if (state.ownIds.has(data.id)) { state.ownIds.delete(data.id); return; }
        if (!data.source || data.source.kind !== 'user') return;
        const text = textOf(data.content);
        // Same handling as the WeChat inbound, but the message was typed in
        // the DSH UI: /stop aborts, any other slash restricts the turn.
        if (findAccountBySession(sessionId) && /^\//.test(text.trim())) {
          if (isStop(text)) {
            const live = agentFor(sessionId);
            try { live?.cancel({ kind: 'user' }); } catch (err) { logError('bridge', 'dsh /stop failed', err, { sessionId }); }
            return;
          }
          if (!isStop(text)) restrictedSessions.add(sessionId);
        }
        if (text !== '') state.objective = text;
        return;
      }

      if (event.type === 'agent/status') return;

      if (event.type === 'assistant/message') {
        const text = textOf(event.data && event.data.message && event.data.message.content);
        if (text !== '') replies.set(sessionId, { text });
        const state = stateFor(sessionId);
        if (state && text !== '') state.lastAnswer = text;
        return;
      }

      if (event.type === 'turn/end') {
        restrictedSessions.delete(sessionId);
        if (restrictDisposers.has(sessionId)) {
          try { restrictDisposers.get(sessionId)(); } catch (err) { /* already lifted */ }
          restrictDisposers.delete(sessionId);
        }
        if (commandReplies.has(sessionId)) {
          const commandAccount = commandReplies.get(sessionId);
          commandReplies.delete(sessionId);
          restrictedSessions.delete(sessionId);
          const pending = replies.get(sessionId);
          if (commandAccount && pending && pending.text !== '') void send(commandAccount, pending.text);
        }
        const state = stateFor(sessionId);
        if (!state) return;
        // Gate for the idle-driven continuation: only a real turn end may
        // advance the goal. `agent/status` idles repeat, `turn/end` does not.
        state.turnEnded = true;
        const kind = event.data && event.data.reason && event.data.reason.kind;
        if (kind !== 'completed') {
          // Anything that is not a normal completion â��⬝ `/stop`, the GUI's stop
          // button, an error â��⬝ force-pauses the goal: no confirmation round and
          // no summary round are queued on top of a stopped turn.
          clearState(sessionId);
          log('bridge', 'goal force-stopped', { sessionId, kind });
          return;
        }
        // The summary round's output is the final answer: send it, then forget
        // the goal. No other round is forwarded to WeChat.
        if (state.awaitingSummary) {
          const pending = replies.get(sessionId);
          const summary = pending ? pending.text : state.lastAnswer;
          state.awaitingSummary = false;
          clearState(sessionId);
          finishedAt.set(sessionId, Date.now());
          log('bridge', 'summary ready', { sessionId, rounds: state.rounds, chars: summary.length });
          if (summary !== '') {
            // Several work rounds: same leading digest dsh-wechat uses, but the
            // count is work rounds only (the confirmation round never counts).
            void send(state.account, `✅ 已完成（共 ${state.rounds} 轮）\n\n${summary}`);
          }
        }
      }
    } catch (err) {
      logError('bridge', 'session/event handler failed', err);
    }
  });

  // â⬝��â⬝�� agent idle: summary first, then the next goal round â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle' || !agent) return;
    const sessionId = agent.session && (agent.session.id ?? agent.session.header?.id);
    const state = stateFor(sessionId);
    if (!state) return;
    state.inContinuation = false;
    if (state.driving) return;
    // Only a completed turn may advance the goal: `agent/status` idle repeats
    // (the followup does not always flip the status to running), `turn/end`
    // fires exactly once per round.
    if (!state.turnEnded) return;
    if (state.summaryPending) {
      state.summaryPending = false;
      void drive(agent, state, sessionId, true);
      return;
    }
    if (!state.armed) return;
    if (state.rounds >= maxRounds()) {
      state.armed = false;
      state.summaryPending = true;
      void drive(agent, state, sessionId, true);
      return;
    }
    void drive(agent, state, sessionId, false);
  });

  async function drive(agent, state, sessionId, summary) {
    state.driving = true;
    state.turnEnded = false;
    try {
      await sleep(0);
      if (agent.status !== 'idle') return;
      if (!summary) {
        if (!state.armed) return;
        if (state.rounds >= maxRounds()) { state.armed = false; return; }
        if (state.lastAnswer !== '') state.prevAnswer = state.lastAnswer;
        state.rounds += 1;
        state.inContinuation = true;
      }

      if (summary) {
        // One work round with no continuation: its own answer is the final
        // answer and there is no replay round. Several work rounds: one
        // formatted summary round, whose output becomes the final answer.
        if (state.rounds <= 1) {
          const answer = state.finalAnswer || state.prevAnswer || state.lastAnswer;
          clearState(sessionId);
          finishedAt.set(sessionId, Date.now());
          log('bridge', 'single round final', { sessionId, chars: answer.length });
          if (answer !== '') void send(state.account, answer);
          return;
        }
        state.awaitingSummary = true;
      }

      const text = summary
        ? summaryPrompt(state.objective, state.rounds)
        : continuationPrompt(state.objective, state.rounds, maxRounds());
      const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: OWN_SOURCE },
      });
      state.ownIds.add(message.id);
      const queue = () => { agent.followup(message); };
      if (typeof ctx.agents.withoutInitiator === 'function') ctx.agents.withoutInitiator(queue);
      else queue();
      log('bridge', 'round queued', { sessionId, round: state.rounds, summary, chars: text.length });
    } catch (err) {
      state.inContinuation = false;
      if (!summary) state.rounds -= 1;
      state.armed = false;
      state.summaryPending = false;
      logError('bridge', 'could not queue round', err, { sessionId });
    } finally {
      state.driving = false;
    }
  }

  // â⬝��â⬝�� agent delivery â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��
  function agentFor(sessionId) {
    if (!sessionId) return undefined;
    try { return dshSessions.get({ sessionId }) ?? undefined; } catch { return undefined; }
  }

/** Session display title from DSH's own projection cache (listSessions omits it).
   *  The title object sits at an unstable depth, so search recursively. */
  function cachedSessionTitle(sessionId) {
    try {
      const file = path.join(os.homedir(), '.dsh', 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
      if (!fs.existsSync(file)) return '';
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const find = (value, depth) => {
        if (!value || typeof value !== 'object' || depth > 8) return '';
        const t = value.title;
        if (t && typeof t === 'object' && typeof t.val === 'string' && t.val.trim() !== '') return t.val.trim();
        for (const v of Object.values(value)) {
          const found = find(v, depth + 1);
          if (found !== '') return found;
        }
        return '';
      };
      return find(data, 0);
    } catch {
      return '';
    }
  }

  /** Last activity: newest write of the session log file (listSessions reports 0). */
  function sessionLastActive(sessionId) {
    try {
      const base = path.join(os.homedir(), '.dsh', 'sessions');
      for (const group of fs.readdirSync(base)) {
        const file = path.join(base, group, sessionId, 'session.v4.jsonl.zstd');
        if (fs.existsSync(file)) return fs.statSync(file).mtimeMs;
      }
    } catch {
      /* no session store readable */
    }
    return 0;
  }

  /** Human-readable lines for every pinned session, newest activity first. */
  async function pinnedSessionLines() {
    try {
      const query = ctx.get('sessionQuery');
      const registry = ctx.get('workspaceRegistry');
      const pinned = Array.isArray(registry?.pinnedSessionIds) ? registry.pinnedSessionIds : [];
      const rows = query && typeof query.listSessions === 'function' ? await query.listSessions() : [];
      return rows
        .filter((row) => row && row.header && pinned.includes(row.header.id))
        .map((row) => {
          const title = String(row.title ?? row.header.title ?? '').trim() || cachedSessionTitle(row.header.id) || '(无标题)';
          const cwd = String(row.header.cwd ?? '').trim() || '(未知)';
          const at = Number(row.updatedAt ?? row.header.updatedAt ?? row.lastMessageAt ?? 0) || sessionLastActive(row.header.id);
          const when = at > 0
            ? new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
            : '未知';
          return `- 「${title}」 id=${row.header.id} 工作目录=${cwd} 最后活跃=${when}`;
        });
    } catch (err) {
      logError('bridge', 'pinned session listing failed', err);
      return [];
    }
  }

  async function pushToAgent(sessionId, text, restrictTools) {
    try {
      // Lazy watch (no timers): check the binding only when it is about to be
      // used. A session archived in the GUI drops its binding immediately.
      if (dshSessions.sessionArchived(sessionId)) {
        const account = findAccountBySession(sessionId);
        if (account) {
          account.sessionId = '';
          log('bridge', 'cleared archived session binding', { accountId: account.accountId, sessionId });
          if (typeof options.onSessionCleared === 'function') options.onSessionCleared();
        }
        return false;
      }
      // Prefer the session's own cwd: resuming with a different cwd makes the
      // workspace attach fail and the resume returns no agent.
      let cwd = String(cfg().default_cwd || '').trim();
      try {
        const query = ctx.get('sessionQuery');
        const rows = query && typeof query.listSessions === 'function'
          ? await query.listSessions() : [];
        const row = rows.find((r) => r && r.header && r.header.id === sessionId);
        if (row && typeof row.header.cwd === 'string' && row.header.cwd !== '') {
          cwd = row.header.cwd;
        }
      } catch (err) {
        logError('bridge', 'session cwd lookup failed', err, { sessionId });
      }
      log('bridge', 'delivering with cwd', { sessionId, cwd });
      if (cwd !== '') {
        try {
          fs.mkdirSync(cwd, { recursive: true });
        } catch (err) {
          logError('bridge', 'mkdir cwd failed', err, { cwd });
        }
      }
      const result = await dshSessions.ensure(
        { userId: sessionId, sessionId, ...(cwd !== '' ? { cwd } : {}) },
        { replaceOnResumeFailure: false },
      );
      const agent = result && result.agent;
      if (!agent) {
        log('bridge', 'ensure returned no agent', { sessionId });
        return false;
      }
      // The WeChat session must never raise the DSH question picker: the model
      // has to call wx_hub_ask_question, which prints the list and ends the task.
      if (!questionHidden.has(sessionId) && agent.ctx) {
        try {
          const scopedTools = agent.ctx.tools ?? (typeof agent.ctx.get === 'function' ? agent.ctx.get('tools') : undefined);
          if (scopedTools && typeof scopedTools.restrict === 'function') {
            scopedTools.restrict({ deny: ['ask_user_question'] });
            questionHidden.add(sessionId);
            log('bridge', 'ask_user_question hidden for wechat session', { sessionId });
          }
        } catch (err) {
          logError('bridge', 'question tool restrict failed', err, { sessionId });
        }
      }
      if (Array.isArray(restrictTools) && restrictTools.length > 0) {
        try {
          const scoped = agent.ctx;
          const tools = scoped?.tools ?? (typeof scoped?.get === 'function' ? scoped.get('tools') : undefined);
          if (tools && typeof tools.restrict === 'function') {
            restrictDisposers.set(sessionId, tools.restrict({ allow: restrictTools }));
            log('bridge', 'tools restricted for slash turn', { sessionId, allow: restrictTools });
          }
        } catch (err) {
          logError('bridge', 'tool restrict failed', err, { sessionId });
        }
      }
      dshSessions.followup(agent, [{ type: 'text', text }]);
      log('bridge', 'delivered to session', { sessionId, chars: text.length });
      return true;
    } catch (err) {
      logError('bridge', 'agent delivery failed', err, { sessionId });
      return false;
    }
  }

  // â⬝��â⬝�� inbound â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��
  function flush(account) {
    const entry = buffers.get(account.accountId);
    if (!entry) return;
    buffers.delete(account.accountId);
    if (entry.timer) clearTimeout(entry.timer);
    const text = entry.texts.join('\n').trim();
    if (text === '' || !account.sessionId) return;
    // Goal mode is always on: every task resets the goal state and is delivered
    // as the user's own request (source user).
    newState(account.sessionId, account, text);
    log('bridge', 'flush buffer', {
      accountId: account.accountId, messages: entry.texts.length, chars: text.length,
    });
    void pushToAgent(account.sessionId, text);
  }

  function queue(account, text, withMedia) {
    const config = cfg();
    const windowMs = withMedia
      ? (Number(config.image_merge_window_sec) || 6) * 1000
      : (Number(config.text_merge_window_sec) || 3) * 1000;
    const entry = buffers.get(account.accountId) ?? { texts: [], timer: null };
    entry.texts.push(text);
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => flush(account), windowMs);
    buffers.set(account.accountId, entry);
    log('bridge', 'buffered', { accountId: account.accountId, windowMs, media: withMedia, count: entry.texts.length });
  }

  /** Download + decrypt one inbound media item, return the model-facing note. */
  async function saveInboundMedia(item) {
    try {
      const aesKey = parseAesKey(item.media);
      if (!aesKey) return '';
      const buffer = await downloadAndDecrypt(item.media.encrypt_query_param, aesKey, CDN_BASE, item.media.filekey);
      fs.mkdirSync(MEDIA_DIR, { recursive: true });
      const ext = item.kind === 'image'
        ? detectImageExtension(buffer)
        : (path.extname(item.name || '') || '.bin').replace('.', '');
      const file = path.join(MEDIA_DIR, `${Date.now()}-${Math.random().toString(16).slice(2, 8)}.${ext}`);
      fs.writeFileSync(file, buffer);
      log('bridge', 'media saved', { kind: item.kind, file, bytes: buffer.length });
      // Deliver as an @-mention so the DSH message list renders a file chip
      // instead of plain prose (dsh-wechat uses the same at-ref style).
      const pointer = file.split(path.sep).join('/');
      const mention = /\s/.test(pointer) ? `@"${pointer}"` : `@${pointer}`;
      return item.kind === 'image' ? `[收到图片] ${mention}` : `[收到文件: ${item.name ?? 'unknown'}] ${mention}`;
    } catch (err) {
      logError('bridge', 'media download failed', err, { kind: item.kind });
      return '';
    }
  }
  async function handleInbound(account, message) {
    try {
      const { text, medias } = parseMessage(message);
      log('bridge', 'inbound', {
        accountId: account.accountId, chars: text.length, media: medias.length, text: text.slice(0, 120),
      });
      if (text === '' && medias.length === 0) return;

      if (text !== '' && isStop(text)) {
        const state = stateFor(account.sessionId);
        const agent = agentFor(account.sessionId);
        const running = agent && agent.status !== undefined && agent.status !== 'idle';
        log('bridge', 'stop command', { accountId: account.accountId, running });
        if (state) clearState(account.sessionId);
        if (!running) { await send(account, NO_TASK_NOTICE); return; }
        try { agent.cancel({ kind: 'user' }); } catch (err) { logError('bridge', 'agent.cancel failed', err); }
        await send(account, STOPPED_NOTICE);
        return;
      }

      const agent = agentFor(account.sessionId);
      if (agent && agent.status !== undefined && agent.status !== 'idle') {
        log('bridge', 'busy notice', { accountId: account.accountId, status: agent.status });
        await send(account, BUSY_NOTICE);
        return;
      }

      if (text !== '' && isCommand(text)) {
        log('bridge', 'command message', { accountId: account.accountId, text: text.slice(0, 120) });
        clearState(account.sessionId);
        restrictedSessions.add(account.sessionId);
        commandReplies.set(account.sessionId, account);
        const sessionLines = await pinnedSessionLines();
        const configLines = configLinesFor(cfg());
        log('bridge', 'slash command context', { sessions: sessionLines.length, configs: configLines.length });
        void pushToAgent(account.sessionId, commandPrompt(text, sessionLines, configLines), ['wx_config_set', 'wx_switch_session']);
        return;
      }

      let fullText = text;
      for (const item of medias) {
        const note = await saveInboundMedia(item);
        if (note !== '') fullText = fullText === '' ? note : fullText + '\n' + note;
      }
      if (fullText.trim() === '') return;
      queue(account, fullText, medias.length > 0);
    } catch (err) {
      logError('bridge', 'handleInbound failed', err, { accountId: account.accountId });
    }
  }

  function startAccount(account) {
    if (monitors.has(account.accountId)) return;
    const state = { stopped: false, buf: '' };
    monitors.set(account.accountId, state);
    log('bridge', 'monitor start', {
      accountId: account.accountId, sessionId: account.sessionId, baseUrl: account.baseUrl,
    });

    (async () => {
      while (!state.stopped) {
        try {
          const resp = await getUpdates({
            baseUrl: account.baseUrl,
            token: account.token,
            get_updates_buf: state.buf,
            timeoutMs: 38_000,
          });
          if (resp && typeof resp.errcode === 'number' && resp.errcode !== 0) {
            log('bridge', 'getupdates rejected', {
              accountId: account.accountId, ret: resp.ret, errcode: resp.errcode, errmsg: resp.errmsg,
            });
            await sleep(3000);
            continue;
          }
          if (resp && typeof resp.get_updates_buf === 'string' && resp.get_updates_buf !== '') {
            state.buf = resp.get_updates_buf;
          }
          const messages = resp?.msgs ?? [];
          if (messages.length > 0) {
            log('bridge', 'getupdates batch', { accountId: account.accountId, count: messages.length });
          }
          for (const message of messages) {
            if (!message || message.message_type === MessageType.BOT) continue;
            const from = message.from_user_id ?? message.from;
            if (from && from !== account.userId) {
              log('bridge', 'ignored message from other user', { accountId: account.accountId, from });
              continue;
            }
            void handleInbound(account, message);
          }
        } catch (err) {
          logError('bridge', 'getupdates failed', err, { accountId: account.accountId });
          await sleep(3000);
        }
      }
      log('bridge', 'monitor stop', { accountId: account.accountId });
    })();
  }

  return {
    start() {
      const accounts = getAccounts();
      log('bridge', 'start', { accounts: accounts.map((a) => a.accountId) });
      for (const account of accounts) startAccount(account);
    },
    refresh() { for (const account of getAccounts()) startAccount(account); },
    /** Session ids whose goal is still running â��⬝ the UI chimes only when a
     *  bound session goes idle while it is NOT in this set (the final round). */
    activeGoals() {
      return [...states.keys()];
    },
    finishedGoals() {
      return [...finishedAt.keys()];
    },
    /** True only during the turn triggered by a "/" message on a bound session. */
    slashCommandSession(sessionId) {
      return restrictedSessions.has(sessionId);
    },
    stop() {
      for (const state of monitors.values()) state.stopped = true;
      monitors.clear();
      for (const entry of buffers.values()) if (entry.timer) clearTimeout(entry.timer);
      buffers.clear();
      states.clear();
      replies.clear();
      log('bridge', 'stopped');
    },
  };
}


