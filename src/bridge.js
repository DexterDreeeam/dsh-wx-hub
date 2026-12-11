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
import { createHash, randomUUID } from 'node:crypto';
import { clearSyncBuf, startMonitor } from '../lib/weixin/monitor.js';
import { sendTextMessage } from '../lib/weixin/send.js';
import { MessageType, MessageItemType as ItemType } from '../lib/weixin/types.js';
import { AgentStore } from '../lib/dsh/sessions.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseAesKey, downloadAndDecrypt } from '../lib/weixin/media.js';
import { createUserMessage } from '../lib/messages.js';
import { filterMarkdown } from '../lib/adapter/markdown-filter.js';
import { log, logError } from './log.js';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c';
const STORAGE_DIR = path.join(os.homedir(), '.dsh-wx-hub');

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
    } else if (item.type === ItemType.VIDEO && item.video_item?.media) {
      medias.push({ kind: 'video', media: item.video_item.media });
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
  '这是确认轮。如果前面的工作已满足用户目标，只调用 wx_hub_finish_goal。',
  '否则本轮转为新的工作轮，直接推进；不要在做完本轮工作后调用 wx_hub_finish_goal。',
  '只有确实需要用户决定某个问题时，才调用 ask_user_question 停下来。',
].join('\n');

const summaryPrompt = (objective, rounds) => [
  `<wx_hub_summary rounds="${rounds}">`,
  objective,
  '</wx_hub_summary>',
  '',
  '只汇总前面所有工作轮的内容，不要把确认轮算进去。请给用户一份最终总结：',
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
  const storageDir = options.storageDir ?? STORAGE_DIR;
  const dshSessions = new AgentStore(ctx);

  const monitors = new Map();
  const buffers = new Map();
  const downloads = new Set();
  const states = new Map();
  const commands = new Map();
  const finished = new Set();
  const questionRestrictions = new Map();
  let running = false;

  const sessionIdOf = (session) => session?.id ?? session?.header?.id;
  const accountsForSession = (sessionId) => sessionId
    ? getAccounts().filter((account) => account.sessionId === sessionId) : [];
  const isBound = (sessionId) => accountsForSession(sessionId).length > 0;
  const cfg = () => getConfig() ?? {};
  const maxRounds = () => {
    const value = Number(cfg().goal_max_rounds);
    return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 16;
  };
  const currentAccount = (accountId, sessionId) => accountsForSession(sessionId)
    .find((account) => account.accountId === accountId);
  const commandAccount = (sessionId) => {
    const command = commands.get(sessionId);
    return command && !command.switched ? currentAccount(command.accountId, sessionId) : undefined;
  };

  async function send(account, text) {
    try {
      // WeChat renders a markdown subset differently from user-typed text; pipe
      // every outbound body through the same streaming filter the official
      // channel uses (vendored from dsh-wechat).
      const body = filterMarkdown(text).trim();
      if (body === '') return false;
      await sendTextMessage(account.userId, body, { baseUrl: account.baseUrl, token: account.token });
      log('bridge', 'sent to wechat', { accountId: account.accountId, chars: body.length });
      return true;
    } catch (err) {
      logError('bridge', 'sendTextMessage failed', err, { accountId: account.accountId, chars: text.length });
      return false;
    }
  }

  async function sendToSession(sessionId, text) {
    const results = await Promise.all(accountsForSession(sessionId).map((account) => send(account, text)));
    return results.filter(Boolean).length;
  }

  // â⬝��â⬝�� goal state â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��
  function newState(sessionId, objective, submitted = true) {
    const state = { objective, limit: maxRounds(), phase: 'work', answers: [], answer: '', submitted };
    states.set(sessionId, state);
    finished.delete(sessionId);
    return state;
  }

  function finalize(sessionId, state, summary = '') {
    if (states.get(sessionId) !== state) return;
    states.delete(sessionId);
    const count = state.answers.length;
    const answer = count <= 1 ? (state.answers[0] ?? '') : summary || [
      '汇总未生成，以下是各工作轮的结果：',
      ...state.answers.flatMap((text, index) => text ? [`第 ${index + 1} 轮\n${text}`] : []),
    ].join('\n\n');
    const body = count > 1 ? `✅ 已完成（共 ${count} 轮）\n\n${answer}` : answer;
    if (body !== '') {
      finished.add(sessionId);
      void sendToSession(sessionId, body);
    } else {
      log('bridge', 'goal finished without an answer', { sessionId, count });
    }
  }

  function finishWork(sessionId, state) {
    if (state.answers.length > 1) state.phase = 'pending-summary';
    else finalize(sessionId, state);
  }

  function onSummaryPhase(state) {
    return state?.phase === 'summary' || state?.phase === 'pending-summary';
  }

  function clearCommand(sessionId) {
    const command = commands.get(sessionId);
    if (!command) return undefined;
    commands.delete(sessionId);
    releaseCommandRestriction(sessionId, command);
    return command;
  }

  function releaseCommandRestriction(sessionId, command) {
    const dispose = command.dispose;
    command.dispose = undefined;
    try { dispose?.(); }
    catch (err) { logError('bridge', 'slash restriction cleanup failed', err, { sessionId }); }
  }

  function releaseQuestionRestriction(sessionId) {
    const dispose = questionRestrictions.get(sessionId);
    questionRestrictions.delete(sessionId);
    try { dispose?.(); }
    catch (err) { logError('bridge', 'question restriction cleanup failed', err, { sessionId }); }
  }

  function restrictQuestions(sessionId, agent) {
    if (questionRestrictions.has(sessionId)) return;
    try {
      const scoped = agent?.ctx;
      const tools = scoped?.tools ?? scoped?.get?.('tools');
      const dispose = tools?.restrict?.({ deny: ['ask_user_question'] });
      if (typeof dispose === 'function') questionRestrictions.set(sessionId, dispose);
    } catch (err) {
      logError('bridge', 'could not hide native question tool', err, { sessionId });
    }
  }

  function cancelAgent(agent, sessionId) {
    try {
      void Promise.resolve(agent?.cancel({ kind: 'user' }))
        .catch((err) => logError('bridge', 'agent.cancel failed', err, { sessionId }));
    } catch (err) {
      logError('bridge', 'agent.cancel failed', err, { sessionId });
    }
  }

  // â⬝��â⬝�� model tool: wx_hub_finish_goal (the "done" marker) â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��
  ctx.inject(['tools'], (toolsCtx) => {
    const tools = toolsCtx.get('tools');
    log('bridge', 'tools inject fired', { hasTools: Boolean(tools) });
    if (!tools) return;
    // A non-stop "/" message must not touch the workspace: deny every tool
    // except the wx-hub settings and session-switch tools for that turn.
    if (typeof tools.guard === 'function') {
      tools.guard((exec) => {
        const sessionId = sessionIdOf(exec?.agent?.session);
        const command = commands.get(sessionId);
        if (!isBound(sessionId)) return undefined;
        const name = exec?.name ?? exec?.toolName ?? exec?.tool?.name
          ?? exec?.definition?.name ?? exec?.call?.name ?? '';
        if (command && name && name !== 'wx_config_set' && name !== 'wx_switch_session') {
          return 'only wx_config_set / wx_switch_session are available for "/" commands';
        }
        if (states.get(sessionId)?.phase === 'summary') return 'tools are not available during the summary round';
        if (name === 'ask_user_question') return 'use wx_hub_ask_question in a WeChat-bound session';
        return undefined;
      });
    }
    tools.register({
      name: 'wx_hub_finish_goal',
      description:
        'During a WeChat confirmation round, call this before doing any work only if the previous '
        + 'work rounds already met the goal. The hub discards this confirmation round and sends '
        + 'the sole work answer or requests a summary of all completed work rounds.',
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
        const agent = exec?.agent;
        const sessionId = sessionIdOf(agent?.session);
        const state = states.get(sessionId);
        if (!isBound(sessionId) || state?.phase !== 'confirm') {
          return { ok: false, error: 'wx_hub_finish_goal is only allowed during a confirmation round' };
        }
        state.phase = 'confirmed';
        state.answer = '';
        cancelAgent(agent, sessionId);
        return { ok: true };
      },
    }, {
      when: (context) => {
        const id = sessionIdOf(context?.agent?.session);
        return isBound(id) && states.get(id)?.phase === 'confirm';
      },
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
        const agent = exec?.agent;
        const sessionId = sessionIdOf(agent?.session);
        const state = states.get(sessionId);
        const items = Array.isArray(args?.questions) ? args.questions : [];
        if (items.length === 0) return { ok: false, error: 'questions is required' };
        if (!isBound(sessionId) || onSummaryPhase(state) || commands.has(sessionId)) {
          return { ok: false, error: 'questions require a WeChat-bound work or confirmation round' };
        }
        const sent = await sendToSession(sessionId, formatQuestions(items));
        if (sent === 0) return { ok: false, error: 'could not send the questions to WeChat' };
        if (states.get(sessionId) !== state || !isBound(sessionId)) {
          return { ok: true, sent, questions: items.length };
        }
        const active = state ?? newState(sessionId, '');
        active.phase = 'aborting';
        cancelAgent(agent, sessionId);
        return { ok: true, sent, questions: items.length };
      },
    }, {
      when: (context) => {
        const id = sessionIdOf(context?.agent?.session);
        return isBound(id) && !onSummaryPhase(states.get(id)) && !commands.has(id);
      },
    });
  });

  // Session events
  ctx.on('session/event', (session, event) => {
    try {
      const sessionId = sessionIdOf(session);
      if (!running || !sessionId || !event) return;
      const bound = isBound(sessionId);
      const data = event.data ?? {};
      const message = data.message ?? data;
      const state = states.get(sessionId);
      const command = commands.get(sessionId);
      if (event.type === 'turn/end') {
        const completed = data.reason?.kind === 'completed';
        if (command) {
          clearCommand(sessionId);
          if (bound && completed && !command.switched && command.answer) {
            void sendToSession(sessionId, command.answer);
          }
          return;
        }
        if (!state) return;
        if (!bound || state.phase === 'aborting') {
          states.delete(sessionId);
        } else if (state.phase === 'confirmed') {
          finishWork(sessionId, state);
        } else if (state.phase === 'summary') {
          if (completed) finalize(sessionId, state, state.answer);
          else if (data.reason?.kind === 'user') states.delete(sessionId);
          else finalize(sessionId, state);
        } else if (!completed) {
          states.delete(sessionId);
        } else if (state.phase === 'work' || state.phase === 'confirm') {
          state.answers.push(state.answer);
          state.answer = '';
          if (state.answers.length >= state.limit) finishWork(sessionId, state);
          else state.phase = 'pending-confirm';
        }
        const agent = agentFor(sessionId);
        if (agent?.status === 'idle') scheduleRound(agent, sessionId);
        return;
      }

      if (!bound) return;
      if (event.type === 'user/message') {
        if (command || message.source?.kind === OWN_SOURCE) return;
        const text = textOf(message.content);
        if (isStop(text)) {
          stopSession(sessionId, true);
        } else if (!state) {
          restrictQuestions(sessionId, agentFor(sessionId));
          newState(sessionId, text);
        }
      } else if (event.type === 'assistant/message') {
        const text = textOf(message.content);
        if (text === '') return;
        if (command) command.answer = text;
        else if (!state) newState(sessionId, '').answer = text;
        else if (['work', 'confirm', 'summary'].includes(state.phase)) state.answer = text;
      }
    } catch (err) {
      logError('bridge', 'session/event handler failed', err);
    }
  });

  // Agent idle
  ctx.on('agent/status', ({ agent, status }) => {
    if (running && status === 'idle' && agent) scheduleRound(agent, sessionIdOf(agent.session));
  });

  function scheduleRound(agent, sessionId) {
    const state = states.get(sessionId);
    if (!state || !isBound(sessionId)
      || (state.phase !== 'pending-confirm' && state.phase !== 'pending-summary')) return;
    void drive(agent, state, sessionId, state.phase);
  }

  async function drive(agent, state, sessionId, pending) {
    await sleep(0);
    if (agent.status !== 'idle' || states.get(sessionId) !== state
      || !isBound(sessionId) || state.phase !== pending) return;
    const summary = pending === 'pending-summary';
    state.phase = summary ? 'summary' : 'confirm';
    try {
      const text = summary
        ? summaryPrompt(state.objective, state.answers.length)
        : continuationPrompt(state.objective, state.answers.length + 1, state.limit);
      state.answer = '';
      const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: OWN_SOURCE },
      });
      state.submitted = true;
      const queue = () => agent.followup(message);
      if (typeof ctx.agents.withoutInitiator === 'function') await ctx.agents.withoutInitiator(queue);
      else await queue();
      log('bridge', 'round queued', { sessionId, workRounds: state.answers.length, summary });
    } catch (err) {
      logError('bridge', 'could not queue round', err, { sessionId });
      finalize(sessionId, state);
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

  async function pushToAgent(sessionId, text, isCurrent, beforeDelivery) {
    try {
      // Lazy watch (no timers): check the binding only when it is about to be
      // used. A session archived in the GUI drops its binding immediately.
      if (dshSessions.sessionArchived(sessionId)) {
        const accounts = accountsForSession(sessionId);
        for (const account of accounts) {
          account.sessionId = '';
          log('bridge', 'cleared archived session binding', { accountId: account.accountId, sessionId });
        }
        if (accounts.length > 0) {
          if (typeof options.onSessionCleared === 'function') options.onSessionCleared();
          refresh();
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
      if (!isCurrent()) return false;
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
      if (!isCurrent() || isRunning(agent)) return false;
      restrictQuestions(sessionId, agent);
      beforeDelivery(agent);
      await agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      }));
      log('bridge', 'delivered to session', { sessionId, chars: text.length });
      return true;
    } catch (err) {
      logError('bridge', 'agent delivery failed', err, { sessionId });
      return false;
    }
  }

  // â⬝��â⬝�� inbound â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��â⬝��
  const isRunning = (agent) => agent?.status !== undefined && agent.status !== 'idle';

  function dropBuffer(accountId) {
    const entry = buffers.get(accountId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    buffers.delete(accountId);
    return true;
  }

  function stopSession(sessionId, inTurn = false) {
    let pending = false;
    for (const [accountId, entry] of buffers) {
      if (entry.sessionId === sessionId) pending = dropBuffer(accountId) || pending;
    }
    for (const job of downloads) {
      if (job.sessionId !== sessionId) continue;
      job.controller.abort();
      downloads.delete(job);
      pending = true;
    }
    const state = states.get(sessionId);
    const command = commands.get(sessionId);
    const agent = agentFor(sessionId);
    const activeTurn = inTurn || isRunning(agent) || Boolean(command?.delivered)
      || Boolean(state?.submitted && ['work', 'confirm', 'confirmed', 'summary'].includes(state.phase));
    if (activeTurn && state) state.phase = 'aborting';
    else if (activeTurn && !command) newState(sessionId, '').phase = 'aborting';
    else states.delete(sessionId);
    if (command) {
      command.switched = true;
      if (!command.delivered || !activeTurn) clearCommand(sessionId);
    }
    if (activeTurn) cancelAgent(agent, sessionId);
    return pending || Boolean(state || command) || activeTurn;
  }

  async function flush(accountId, entry) {
    if (buffers.get(accountId) !== entry) return;
    dropBuffer(accountId);
    const sessionId = entry.sessionId;
    const account = currentAccount(accountId, sessionId);
    const text = entry.texts.join('\n').trim();
    if (!account || text === '') return;
    if (states.has(sessionId) || commands.has(sessionId) || isRunning(agentFor(sessionId))) {
      await send(account, BUSY_NOTICE);
      return;
    }
    const state = newState(sessionId, text, false);
    const active = () => states.get(sessionId) === state && state.phase === 'work'
      && Boolean(currentAccount(accountId, sessionId));
    log('bridge', 'flush buffer', {
      accountId, messages: entry.texts.length, chars: text.length,
    });
    if (!await pushToAgent(sessionId, text, active, () => { state.submitted = true; })
      && states.get(sessionId) === state && state.phase === 'work') {
      states.delete(sessionId);
      const current = currentAccount(accountId, sessionId);
      if (current) await send(current, '无法将任务交给当前会话，请检查 DSH 的会话状态后重试。');
    }
  }

  function queue(accountId, sessionId, text, withMedia) {
    const config = cfg();
    const windowMs = withMedia
      ? (Number(config.image_merge_window_sec) || 6) * 1000
      : (Number(config.text_merge_window_sec) || 3) * 1000;
    if (buffers.get(accountId)?.sessionId !== sessionId) dropBuffer(accountId);
    const entry = buffers.get(accountId) ?? { sessionId, texts: [], timer: null };
    entry.texts.push(text);
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      void flush(accountId, entry).catch((err) => logError('bridge', 'buffer flush failed', err, { accountId, sessionId }));
    }, windowMs);
    buffers.set(accountId, entry);
    log('bridge', 'buffered', { accountId, windowMs, media: withMedia, count: entry.texts.length });
  }

  /** Download + decrypt one inbound media item, return the model-facing note. */
  async function saveInboundMedia(item, signal) {
    try {
      const aesKey = parseAesKey(item.media);
      if (!aesKey || !item.media.encrypt_query_param) throw new Error('inbound media is missing its key or reference');
      const buffer = await downloadAndDecrypt(item.media.encrypt_query_param, aesKey, CDN_BASE, item.media.filekey, signal);
      if (signal.aborted) return '';
      const mediaDir = path.join(storageDir, 'tempfile');
      fs.mkdirSync(mediaDir, { recursive: true });
      const fileExt = typeof item.name === 'string' ? path.extname(item.name) : '';
      const ext = item.kind === 'image' ? `.${detectImageExtension(buffer)}`
        : item.kind === 'video' ? '.mp4' : /^\.[a-z0-9]{1,12}$/i.test(fileExt) ? fileExt : '.bin';
      const file = path.join(mediaDir, `${randomUUID()}${ext}`);
      fs.writeFileSync(file, buffer);
      log('bridge', 'media saved', { kind: item.kind, file, bytes: buffer.length });
      // Deliver as an @-mention so the DSH message list renders a file chip
      // instead of plain prose (dsh-wechat uses the same at-ref style).
      const pointer = file.split(path.sep).join('/');
      const mention = /\s/.test(pointer) ? `@"${pointer}"` : `@${pointer}`;
      const label = item.kind === 'image' ? '收到图片'
        : item.kind === 'video' ? '收到视频' : `收到文件: ${item.name ?? 'unknown'}`;
      return `[${label}] ${mention}`;
    } catch (err) {
      if (signal.aborted) return '';
      logError('bridge', 'media download failed', err, { kind: item.kind });
      return '';
    }
  }
  async function handleInbound(account, message) {
    const { accountId, sessionId } = account;
    try {
      const { text, medias } = parseMessage(message);
      log('bridge', 'inbound', {
        accountId, chars: text.length, media: medias.length,
      });
      if (text === '' && medias.length === 0) return;
      if (!sessionId) {
        await send(account, '此账号尚未绑定 DSH 会话，请先在 WeChat Hub 设置页选择会话。');
        return;
      }

      if (text !== '' && isStop(text)) {
        await send(account, stopSession(sessionId) ? STOPPED_NOTICE : NO_TASK_NOTICE);
        return;
      }

      if (states.has(sessionId) || commands.has(sessionId) || isRunning(agentFor(sessionId))) {
        await send(account, BUSY_NOTICE);
        return;
      }

      if (text !== '' && isCommand(text)) {
        const command = { accountId, answer: '' };
        commands.set(sessionId, command);
        const sessionLines = await pinnedSessionLines();
        const active = () => commands.get(sessionId) === command && Boolean(commandAccount(sessionId));
        if (!active()) return;
        const restrict = (agent) => {
          const scoped = agent.ctx;
          const tools = scoped?.tools ?? scoped?.get?.('tools');
          command.dispose = tools?.restrict?.({ allow: ['wx_config_set', 'wx_switch_session'] });
          command.delivered = true;
        };
        if (!await pushToAgent(sessionId, commandPrompt(text, sessionLines, configLinesFor(cfg())), active, restrict)
          && commands.get(sessionId) === command) {
          clearCommand(sessionId);
          const current = currentAccount(accountId, sessionId);
          if (current) await send(current, '无法执行微信指令，请检查 DSH 的会话状态后重试。');
        }
        return;
      }

      let fullText = text;
      if (medias.length > 0) {
        const job = { accountId, sessionId, controller: new AbortController() };
        downloads.add(job);
        let failed = false;
        try {
          for (const item of medias) {
            const note = await saveInboundMedia(item, job.controller.signal);
            if (job.controller.signal.aborted || !currentAccount(accountId, sessionId)) return;
            if (note !== '') fullText = fullText === '' ? note : fullText + '\n' + note;
            else failed = true;
          }
        } finally {
          downloads.delete(job);
        }
        const current = currentAccount(accountId, sessionId);
        if (failed && current) void send(current, '有媒体未能下载，请重新发送。');
      }
      if (fullText.trim() === '') return;
      queue(accountId, sessionId, fullText, medias.length > 0);
    } catch (err) {
      logError('bridge', 'handleInbound failed', err, { accountId: account.accountId });
    }
  }

  function startAccount(account, resetCursor) {
    const { accountId, token, baseUrl, userId } = account;
    const controller = new AbortController();
    const state = { controller, token, baseUrl, userId };
    const dir = path.join(storageDir, 'monitors', createHash('sha256').update(accountId).digest('hex'));
    if (resetCursor) clearSyncBuf(dir);
    monitors.set(accountId, state);
    log('bridge', 'monitor start', {
      accountId, sessionId: account.sessionId,
    });

    void startMonitor({
      token, baseUrl, storageDir: dir, abortSignal: controller.signal,
      log: (message) => log('bridge', message, { accountId }),
      onMessage(message) {
        if (controller.signal.aborted || monitors.get(accountId) !== state) return;
        const current = getAccounts().find((item) => item.accountId === accountId);
        if (!current || current.token !== token || current.baseUrl !== baseUrl || current.userId !== userId) return;
        if (!message || message.message_type === MessageType.BOT) return;
        if ((message.from_user_id ?? message.from) !== userId) {
          log('bridge', 'ignored message without the bound sender', { accountId });
          return;
        }
        void handleInbound(current, message);
      },
    }).catch((err) => {
      if (!controller.signal.aborted) logError('bridge', 'monitor exited', err, { accountId });
    }).finally(() => {
      if (monitors.get(accountId) === state) monitors.delete(accountId);
      log('bridge', 'monitor stop', { accountId });
    });
  }

  function refresh(restartId) {
    if (!running) return;
    const accounts = new Map(getAccounts().map((account) => [account.accountId, account]));
    const restarted = new Set();
    for (const [id, monitor] of monitors) {
      const account = accounts.get(id);
      if (account && id !== restartId && monitor.token === account.token
        && monitor.baseUrl === account.baseUrl && monitor.userId === account.userId) continue;
      monitor.controller.abort();
      monitors.delete(id);
      restarted.add(id);
    }
    if (restartId) restarted.add(restartId);
    for (const [id, entry] of buffers) {
      if (restarted.has(id) || accounts.get(id)?.sessionId !== entry.sessionId) dropBuffer(id);
    }
    for (const job of downloads) {
      if (!restarted.has(job.accountId) && accounts.get(job.accountId)?.sessionId === job.sessionId) continue;
      job.controller.abort();
      downloads.delete(job);
    }
    for (const sessionId of states.keys()) {
      if (!isBound(sessionId)) states.delete(sessionId);
    }
    for (const sessionId of finished) {
      if (!isBound(sessionId)) finished.delete(sessionId);
    }
    for (const sessionId of questionRestrictions.keys()) {
      if (!isBound(sessionId)) releaseQuestionRestriction(sessionId);
    }
    for (const [sessionId, command] of commands) {
      if (commandAccount(sessionId)) continue;
      command.switched = true;
      if (!command.delivered) clearCommand(sessionId);
      else if (!isBound(sessionId)) releaseCommandRestriction(sessionId, command);
    }
    for (const [id, account] of accounts) {
      if (!monitors.has(id)) startAccount(account, restarted.has(id));
    }
  }

  return {
    start() {
      running = true;
      refresh();
    },
    refresh,
    accountsForSession,
    canSend(sessionId) {
      const state = states.get(sessionId);
      return isBound(sessionId) && !commands.has(sessionId) && !onSummaryPhase(state)
        && state?.phase !== 'confirmed' && state?.phase !== 'aborting';
    },
    commandAccount,
    markSwitched(sessionId) {
      const command = commands.get(sessionId);
      if (command) command.switched = true;
    },
    /** Session ids whose goal is still running â��⬝ the UI chimes only when a
     *  bound session goes idle while it is NOT in this set (the final round). */
    activeGoals() {
      return [...states.keys()];
    },
    finishedGoals() {
      return [...finished];
    },
    /** True only during the turn triggered by a "/" message on a bound session. */
    slashCommandSession(sessionId) {
      return Boolean(commandAccount(sessionId));
    },
    stop() {
      running = false;
      for (const state of monitors.values()) state.controller.abort();
      monitors.clear();
      for (const id of buffers.keys()) dropBuffer(id);
      for (const job of downloads) job.controller.abort();
      downloads.clear();
      for (const id of commands.keys()) clearCommand(id);
      for (const id of questionRestrictions.keys()) releaseQuestionRestriction(id);
      states.clear();
      finished.clear();
      log('bridge', 'stopped');
    },
  };
}


