/**
 * dsh-wx-hub — multi-account WeChat (iLink) hub for DeepSeek Harness.
 *
 * Host entry. Keeps its own state under `~/.dsh-wx-hub`:
 *   users.json  the connected WeChat accounts (bot id, user id, name, avatar)
 *   auth/       the iLink tokens (per account)
 *
 * The settings page talks to the routes below; the model talks through
 * `wx_send`. Message routing into DSH sessions lives in `bridge.js` (loaded
 * lazily so this module works even when the bridge cannot start).
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import { login } from '../lib/weixin/auth.js';
import { qrSvgFor } from '../lib/qr.js';
import { sendTextMessage, sendMediaMessage } from '../lib/weixin/send.js';
import { UploadMediaType } from '../lib/weixin/types.js';
import { createBridge } from './bridge.js';
import { log, logError } from './log.js';

export const name = 'dsh-wx-hub';
export const inject = ['agents', 'tools'];

const HOME = os.homedir();
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(HOME, '.dsh-wx-hub');
const USERS = path.join(DIR, 'users.json');
const OVERRIDES = path.join(DIR, 'overrides.json');
const CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c';
const MAX_ACCOUNTS = 8;

/** Resolved defaults — also the fallback when Cordis hands over unresolved schemas. */
const DEFAULTS = {
  goal_max_rounds: 16,
  default_cwd: os.homedir(),
  max_outgoing_mb: 20,
  text_merge_window_sec: 3,
  image_merge_window_sec: 6,
  sound_enabled: true,
  sound_volume: 0.75,
  sound_effect: 'ascending',
};

export const Config = z.object({
  goal_max_rounds: z.number().default(16)
    .description('最多自动轮数；多轮完成后一定会汇总').volatile(),
  default_cwd: z.string().default(os.homedir())
    .description('新任务的默认工作目录（在设置页里选择文件夹）').volatile(),
  max_outgoing_mb: z.number().default(20)
    .description('单个发送文件上限（MB）').volatile(),
  text_merge_window_sec: z.number().default(3)
    .description('文字消息合并缓冲窗口（秒，可小数）').volatile(),
  image_merge_window_sec: z.number().default(6)
    .description('图片/文件合并缓冲窗口（秒，可小数）').volatile(),
  sound_enabled: z.boolean().default(true)
    .description('最后一轮结束时在 PC 上播放提示音').volatile(),
  sound_volume: z.number().min(0).max(1).default(0.75)
    .description('提示音音量 0 ~ 1').volatile(),
  sound_effect: z.union(['chime', 'ding', 'double-ding', 'ascending', 'notification'])
    .default('ascending')
    .description('提示音类型').volatile(),
});

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return fallback; }
}
function saveJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf-8');
}

/** First avatar index in 1..8 that no account uses yet, or 0 when full. */
function freeAvatar(accounts) {
  const used = new Set(accounts.map((a) => a.avatar));
  for (let i = 1; i <= MAX_ACCOUNTS; i++) if (!used.has(i)) return i;
  return 0;
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

function sendJson(res, code, value) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(value));
}

export function apply(ctx, config = {}) {
  let accounts = loadJson(USERS, { accounts: [] }).accounts ?? [];
  let overrides = loadJson(OVERRIDES, {});
  let pending = null; // { phase, qrUrl, error }
  const configPlain = () => {
    const out = {};
    for (const [key, value] of Object.entries(config ?? {})) {
      if (value !== null && typeof value === 'object') continue; // unresolved schema node
      out[key] = value;
    }
    return out;
  };
  const effectiveConfig = () => ({ ...DEFAULTS, ...configPlain(), ...overrides });

  const persist = () => saveJson(USERS, { accounts });
  const replaceAccounts = (next) => {
    saveJson(USERS, { accounts: next });
    accounts = next;
  };
  const publicAccount = (a) => ({
    userId: a.userId, accountId: a.accountId, name: a.name, avatar: a.avatar, sessionId: a.sessionId ?? '',
  });

  // Inbound/outbound message bridge (one long-poll per connected account).
  log('host', 'apply', {
    accounts: accounts.length, logFile: OVERRIDES.replace('overrides.json', 'wx-hub.log'),
    config: effectiveConfig(),
  });
  const bridge = createBridge(ctx, {
    getAccounts: () => accounts,
    getConfig: effectiveConfig,
    onSessionCleared: () => persist(),
    storageDir: DIR,
  });
  ctx.effect(() => {
    bridge.start();
    return () => bridge.stop();
  });

  /** Log in one more bot. Resolves when the scan lands (or the flow fails). */
  async function startLogin() {
    if (pending && (pending.phase === 'waiting' || pending.phase === 'scaned')) return;
    pending = { phase: 'waiting', qrUrl: null };
    log('host', 'login start');
    try {
      const token = await login({
        baseUrl: 'https://ilinkai.weixin.qq.com',
        botType: '3',
        storageDir: DIR,
        persistToken: false,
        log: (message) => log('login', String(message)),
        renderQrUrl: (url) => {
          pending = { phase: 'waiting', qrUrl: url };
          log('host', 'qr ready');
        },
      });
      if (!token.accountId || !token.userId || !token.token || !token.baseUrl) {
        throw new Error('微信未返回完整的登录凭据，请重试');
      }
      const byId = accounts.find((account) => account.accountId === token.accountId);
      if (byId && byId.userId !== token.userId) throw new Error('扫码微信与现有绑定账号不一致');
      const existing = byId ?? accounts.find((account) => account.userId === token.userId);
      if (!existing && accounts.length >= MAX_ACCOUNTS) throw new Error(`最多连接 ${MAX_ACCOUNTS} 个微信号`);
      const refreshed = {
        ...(existing ?? { name: token.accountId, avatar: freeAvatar(accounts), sessionId: '' }),
        accountId: token.accountId, userId: token.userId, token: token.token, baseUrl: token.baseUrl,
      };
      const next = existing ? accounts.map((account) => account === existing ? refreshed : account)
        : [...accounts, refreshed];
      replaceAccounts(next);
      bridge.refresh(refreshed.accountId);
      pending = { phase: 'done' };
    } catch (err) {
      logError('host', 'login failed', err);
      pending = { phase: 'failed', error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ── tools ────────────────────────────────────────────────────────────────
  ctx.inject(['tools'], (toolsCtx) => {
    const tools = toolsCtx.get('tools');
    log('host', 'tools inject fired', { hasTools: Boolean(tools) });
    if (!tools) return;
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

    const callingSession = (context) => context?.agent?.session?.id ?? context?.agent?.session?.header?.id;
    tools.register({
      name: 'wx_send',
      description:
        'Send text, a local file (image / video / file), or both to the WeChat accounts bound to this session. '
        + 'An optional user id limits delivery to a matching account in this session.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Text message to send.' },
          file_path: { type: 'string', description: 'Absolute path of an image / video / file to send.' },
          user_id: { type: 'string', description: 'Optional WeChat user id bound to this session; otherwise send to all.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args, context) => {
        const sessionId = callingSession(context);
        if (!bridge.canSend(sessionId)) return { ok: false, error: 'wx_send is unavailable in this session or round' };
        const bound = bridge.accountsForSession(sessionId);
        const recipients = args.user_id ? bound.filter((account) => account.userId === args.user_id) : bound;
        if (recipients.length === 0) return { ok: false, error: 'the requested WeChat account is not bound to this session' };
        const text = typeof args.text === 'string' ? args.text : '';
        const filePath = typeof args.file_path === 'string' ? args.file_path.trim() : '';
        if (text.trim() === '' && filePath === '') {
          return { ok: false, error: 'text or file_path is required' };
        }
        let file;
        if (filePath !== '') {
          if (!path.isAbsolute(filePath)) return { ok: false, error: 'file_path must be absolute' };
          const limitMb = Number(effectiveConfig().max_outgoing_mb) || 20;
          const limit = limitMb * 1024 * 1024;
          let buffer;
          try {
            const stat = fs.statSync(filePath);
            if (!stat.isFile()) return { ok: false, error: `not a file: ${filePath}` };
            if (stat.size > limit) return { ok: false, error: `file too large: maximum is ${limitMb}MB` };
            buffer = fs.readFileSync(filePath);
            if (buffer.length > limit) return { ok: false, error: `file too large: maximum is ${limitMb}MB` };
          } catch (err) {
            logError('host', 'could not read outgoing file', err, { file: filePath });
            return { ok: false, error: `could not read file: ${filePath}` };
          }
          const ext = path.extname(filePath).toLowerCase();
          const imageExt = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'];
          const videoExt = ['.mp4', '.mov', '.avi', '.mkv', '.webm'];
          const mediaType = imageExt.includes(ext) ? UploadMediaType.IMAGE
            : videoExt.includes(ext) ? UploadMediaType.VIDEO : UploadMediaType.FILE;
          file = { buffer, mediaType, name: path.basename(filePath) };
        }
        const results = await Promise.all(recipients.map(async (recipient) => {
          const current = () => bridge.accountsForSession(sessionId)
            .find((account) => account.accountId === recipient.accountId && account.userId === recipient.userId);
          const outcome = { account: recipient.name, user_id: recipient.userId, file_sent: false, text_sent: false };
          try {
            let account = current();
            if (!account) throw new Error('account is no longer bound to this session');
            if (file) {
              await sendMediaMessage(account.userId, file.mediaType, file.buffer, {
                baseUrl: account.baseUrl, token: account.token, cdnBaseUrl: CDN_BASE, fileName: file.name,
              });
              outcome.file_sent = true;
            }
            if (text.trim() !== '') {
              account = current();
              if (!account) throw new Error('account is no longer bound to this session');
              await sendTextMessage(account.userId, text, { baseUrl: account.baseUrl, token: account.token });
              outcome.text_sent = true;
            }
            return { ...outcome, ok: true };
          } catch (err) {
            logError('host', 'wx_send failed', err, { accountId: recipient.accountId });
            return { ...outcome, ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        }));
        return { ok: results.every((result) => result.ok), recipients: results };
      },
    }, {
      // wx-hub tools never appear outside the WeChat-bound session.
      when: (context) => bridge.canSend(callingSession(context)),
    });

    tools.register({
      name: 'wx_config_set',
      description:
        'Change one wx-hub setting. Use it when the WeChat user sends a "/" message that asks to change '
        + 'the plugin configuration (natural language). Keys: goal_max_rounds, '
        + 'default_cwd, max_outgoing_mb, text_merge_window_sec, image_merge_window_sec, sound_enabled, '
        + 'sound_volume, sound_effect. Afterwards tell the user the parameter changed from the old value to the new one.',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Setting name (snake_case).' },
          value: { description: 'New value (boolean / number / string as appropriate).' },
        },
        required: ['key', 'value'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args, context) => {
        if (!bridge.commandAccount(callingSession(context))) return { ok: false, error: 'this is not an active WeChat slash command' };
        const key = String(args.key ?? '').trim();
        if (!(key in DEFAULTS)) return { ok: false, error: `unknown key: ${key}` };
        const before = effectiveConfig()[key];
        let value = args.value;
        if (typeof DEFAULTS[key] === 'boolean') {
          value = value === true || value === 'true' || value === 'on' || value === 1;
        } else if (typeof DEFAULTS[key] === 'number') {
          value = Number(value);
          if (!Number.isFinite(value)) return { ok: false, error: 'value must be a number' };
          if (key === 'goal_max_rounds' && (!Number.isInteger(value) || value < 1)) {
            return { ok: false, error: 'goal_max_rounds must be a positive integer' };
          }
        } else {
          value = String(value);
        }
        overrides = { ...overrides, [key]: value };
        saveJson(OVERRIDES, overrides);
        log('host', 'config set', { key, from: before, to: value });
        return { ok: true, key, from: before, to: value };
      },
    }, {
      // Hidden from the model unless this turn is a "/" message on a bound session.
      when: (context) => bridge.slashCommandSession(context?.agent?.session?.id ?? context?.agent?.session?.header?.id),
    });

    tools.register({
      name: 'wx_switch_session',
      description:
        'Switch the WeChat user\'s bound DSH session. Use it when the WeChat user sends a "/" message that '
        + 'asks to switch to another session. The pinned-session catalogue in the prompt lists every '
        + 'candidate with its full id: pick the right one and pass that full id. The user is shown the '
        + "session's display name, not the id. The WeChat account comes from the calling session, never "
        + 'from the argument.',
      parameters: {
        type: 'object',
        properties: { session: { type: 'string', description: 'Full session id (session-<uuid>) copied from the catalogue.' } },
        required: ['session'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args, context) => {
        const callerSessionId = callingSession(context);
        const source = bridge.commandAccount(callerSessionId);
        if (!source) return { ok: false, error: 'this is not an active WeChat slash command' };
        const target = String(args.session ?? '').trim();
        if (!target) return { ok: false, error: 'session is required' };
        let rows = [];
        try {
          const query = ctx.get('sessionQuery');
          rows = query && typeof query.listSessions === 'function' ? await query.listSessions() : [];
        } catch { rows = []; }
        let pinned = [];
        try {
          const registry = ctx.get('workspaceRegistry');
          pinned = Array.isArray(registry?.pinnedSessionIds) ? registry.pinnedSessionIds : [];
        } catch { pinned = []; }
        const candidates = pinned.length > 0
          ? rows.filter((row) => row?.header && pinned.includes(row.header.id))
          : rows;
        const titleOf = (row) => String(row?.title ?? row?.header?.title ?? '').trim();
        // Cache titles live outside listSessions(); fall back to the projection cache.
        const displayTitle = (row) => titleOf(row) || cachedSessionTitle(row?.header?.id);
        const norm = (value) => String(value ?? '').replace(/\s+/g, '').toLowerCase();
        const match = candidates.find((row) => displayTitle(row) === target)
          ?? candidates.find((row) => displayTitle(row).toLowerCase() === target.toLowerCase())
          ?? candidates.find((row) => norm(displayTitle(row)) === norm(target))
          ?? candidates.find((row) => row?.header?.id === target);
        if (!match) return { ok: false, error: `session not found among pinned sessions: ${target}` };
        const account = bridge.commandAccount(callerSessionId);
        if (!account || account.accountId !== source.accountId) {
          return { ok: false, error: 'the WeChat command is no longer active' };
        }
        const title = displayTitle(match) || match.header.id.replace(/^session-/, '').slice(0, 8);
        if (account.sessionId === match.header.id) return { ok: true, session: match.header.id, title };
        replaceAccounts(accounts.map((item) => item === account ? { ...item, sessionId: match.header.id } : item));
        bridge.markSwitched(callerSessionId);
        bridge.refresh();
        // Confirm in WeChat directly: the turn may end before the model replies
        // and the binding has already moved, so a direct send is reliable.
        try {
          await sendTextMessage(account.userId, `已切换到「${title}」`, { baseUrl: account.baseUrl, token: account.token });
        } catch (err) {
          logError('host', 'switch confirmation send failed', err, { accountId: account.accountId });
        }
        return { ok: true, session: match.header.id, title };
      },
    }, {
      // Hidden from the model unless this turn is a "/" message on a bound session.
      when: (context) => bridge.slashCommandSession(context?.agent?.session?.id ?? context?.agent?.session?.header?.id),
    });
  });

  // ── settings-page routes ─────────────────────────────────────────────────
  ctx.inject(['webServer'], (httpCtx) => {
    const webServer = httpCtx.get('webServer');
    if (!webServer) return;

    webServer.register({
      kind: 'exact',
      path: '/wx-hub/api/avatar',
      handler: (req, res) => {
        const url = new URL(req.url ?? '', 'http://localhost');
        const n = Number(url.searchParams.get('n'));
        if (!Number.isInteger(n) || n < 1 || n > MAX_ACCOUNTS) { sendJson(res, 404, { ok: false }); return; }
        const file = path.join(PLUGIN_DIR, '..', 'avatars', `wx-avatar-${n}.svg`);
        try {
          const svg = fs.readFileSync(file, 'utf-8');
          res.statusCode = 200;
          res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
          res.setHeader('Cache-Control', 'public, max-age=86400');
          res.end(svg);
        } catch {
          sendJson(res, 404, { ok: false });
        }
      },
    });

    webServer.register({
      kind: 'exact',
      path: '/wx-hub/api/sessions',
      handler: async (_req, res) => {
        try {
          const query = ctx.get('sessionQuery');
          const ws = ctx.get('workspaceRegistry');
          const archived = new Set(Array.isArray(ws?.archivedSessionIds) ? ws.archivedSessionIds : []);
          const rows = query && typeof query.listSessions === 'function' ? await query.listSessions() : [];
          const items = rows
            .filter((row) => row && row.header && !archived.has(row.header.id))
            .map((row) => ({
              id: row.header.id,
              title: row.title ?? row.header.title ?? row.name ?? row.header.id.slice(0, 8),
              updatedAt: row.updatedAt ?? row.header.updatedAt ?? row.lastMessageAt ?? row.header.lastMessageAt ?? 0,
            }))
            .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
          sendJson(res, 200, { ok: true, sessions: items, pinned: Array.isArray(ws?.pinnedSessionIds) ? ws.pinnedSessionIds : [] });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      },
    });

    webServer.register({
      kind: 'exact',
      path: '/wx-hub/api/goals',
      handler: (_req, res) => {
        sendJson(res, 200, { ok: true, sessions: bridge.activeGoals(), finished: bridge.finishedGoals() });
      },
    });

    // Watch the session store: an account must never stay bound to a session
    // that was archived or deleted in the GUI. The store has no public change
    // event a third-party plugin can subscribe to, so reconcile on a timer and
    // clear the binding as soon as the session disappears.
    const checkAccounts = async () => {
      try {
        const query = ctx.get('sessionQuery');
        const ws = ctx.get('workspaceRegistry');
        const archived = new Set(Array.isArray(ws?.archivedSessionIds) ? ws.archivedSessionIds : []);
        const rows = query && typeof query.listSessions === 'function' ? await query.listSessions() : [];
        if (!Array.isArray(rows) || rows.length === 0) return;
        const live = new Set(rows
          .filter((row) => row && row.header && !archived.has(row.header.id))
          .map((row) => row.header.id));
        let changed = false;
        for (const account of accounts) {
          if (!account.sessionId || live.has(account.sessionId)) continue;
          log('host', 'cleared stale session binding', {
            accountId: account.accountId,
            sessionId: account.sessionId,
            archived: archived.has(account.sessionId),
          });
          account.sessionId = '';
          changed = true;
        }
        if (changed) {
          persist();
          bridge.refresh();
        }
      } catch (err) {
        logError('host', 'session check failed', err);
      }
    };
    void checkAccounts();
    webServer.register({
      kind: 'exact',
      path: '/wx-hub/api/accounts',
      handler: async (_req, res) => {
        // The user is looking at the settings page: reconcile right now so the
        // row shows "（未选择）" instead of a session that was archived.
        await checkAccounts();
        sendJson(res, 200, { ok: true, accounts: accounts.map(publicAccount), maxAccounts: MAX_ACCOUNTS });
      },
    });

    webServer.register({
      kind: 'exact',
      path: '/wx-hub/api/pick-folder',
      handler: async (_req, res) => {
        try {
          const { execFile } = await import('node:child_process');
          const script = 'Add-Type -AssemblyName System.Windows.Forms;'
            + ' $d = New-Object System.Windows.Forms.FolderBrowserDialog;'
            + ' $d.Description = "选择微信任务的默认工作目录";'
            + ' if ($d.ShowDialog() -eq "OK") { $d.SelectedPath }';
          execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { timeout: 300000, windowsHide: false }, (err, stdout) => {
            if (err) {
              logError('host', 'folder picker failed', err);
              sendJson(res, 200, { ok: false, error: err.message });
              return;
            }
            const picked = String(stdout ?? '').trim();
            log('host', 'folder picked', { picked });
            sendJson(res, 200, { ok: picked !== '', path: picked });
          });
        } catch (err) {
          sendJson(res, 200, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      },
    });

    webServer.register({
      kind: 'exact',
      path: '/wx-hub/api/login',
      handler: async (req, res) => {
        await readBody(req);
        void startLogin();
        sendJson(res, 200, { ok: true });
      },
    });

    webServer.register({
      kind: 'exact',
      path: '/wx-hub/api/login-status',
      handler: (_req, res) => {
        sendJson(res, 200, { ok: true, ...(pending ?? { phase: 'idle' }) });
      },
    });

    webServer.register({
      kind: 'exact',
      path: '/wx-hub/api/qr',
      handler: (_req, res) => {
        const url = pending && pending.qrUrl;
        if (!url) { sendJson(res, 404, { ok: false, error: 'no qr' }); return; }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(qrSvgFor(url));
      },
    });

    webServer.register({
      kind: 'exact',
      path: '/wx-hub/api/action',
      handler: async (req, res) => {
        const body = await readBody(req);
        const action = body.action;
        if (action === 'rename') {
          const account = accounts.find((a) => a.userId === body.userId);
          if (!account) { sendJson(res, 404, { ok: false, error: 'account not found' }); return; }
          const next = String(body.name ?? '').trim();
          if (next) { account.name = next; persist(); }
          sendJson(res, 200, { ok: true, account: publicAccount(account) });
          return;
        }
        if (action === 'session') {
          const account = accounts.find((a) => a.userId === body.userId);
          if (!account) { sendJson(res, 404, { ok: false, error: 'account not found' }); return; }
          const sessionId = String(body.sessionId ?? '');
          const updated = { ...account, sessionId };
          replaceAccounts(accounts.map((item) => item === account ? updated : item));
          bridge.refresh();
          sendJson(res, 200, { ok: true, account: publicAccount(updated) });
          return;
        }
        if (action === 'remove') {
          const next = accounts.filter((a) => a.userId !== body.userId);
          if (next.length !== accounts.length) {
            replaceAccounts(next);
            bridge.refresh();
          }
          sendJson(res, 200, { ok: true, accounts: accounts.map(publicAccount) });
          return;
        }
        sendJson(res, 400, { ok: false, error: `unknown action: ${String(action)}` });
      },
    });
  });
}
