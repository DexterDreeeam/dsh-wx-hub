/**
 * dsh-wx-hub — settings page (client half).
 *
 * One page: the connected WeChat accounts on top (avatar / name / session),
 * the snake_case parameter table at the bottom. Every parameter maps 1:1 to
 * this plugin's Cordis config, so the host reads the same values.
 */
window.__ModuleLoader__.load({
  id: 'dsh-wx-hub',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const API = '/wx-hub/api';
    const MAX_ACCOUNTS = 8;

    const PARAMS = [
      { key: 'goal_max_rounds', kind: 'number', label: 'goal_max_rounds', hint: '最多自动轮数；多轮完成后一定会汇总' },
      { key: 'default_cwd', kind: 'text', label: 'default_cwd', hint: '新任务的默认工作目录（点击「选择」挑文件夹）' },
      { key: 'max_outgoing_mb', kind: 'number', label: 'max_outgoing_mb', hint: '单个发送文件上限（MB）' },
      { key: 'text_merge_window_sec', kind: 'number', label: 'text_merge_window_sec', hint: '文字消息合并缓冲窗口（秒，可小数，如 2.5）' },
      { key: 'image_merge_window_sec', kind: 'number', label: 'image_merge_window_sec', hint: '图片/文件合并缓冲窗口（秒，可小数，如 4.5）' },
      { key: 'sound_enabled', kind: 'bool', label: 'sound_enabled', hint: '最后一轮结束时播放提示音' },
      { key: 'sound_volume', kind: 'range', min: 0, max: 1, step: 0.05, label: 'sound_volume', hint: '提示音音量 0 ~ 1（拖动即可试听）' },
      { key: 'sound_effect', kind: 'select', label: 'sound_effect', options: ['chime', 'ding', 'double-ding', 'ascending', 'notification'], hint: '提示音类型' },
    ];

    const CSS = `
.wxh-page{display:flex;flex-direction:column;gap:16px;padding:2px 0 24px;font-size:14px;color:var(--dsw-alias-label-primary,inherit)}
.wxh-card{border:1px solid rgba(128,128,128,.16);border-radius:12px;background:rgba(128,128,128,.035)}
.wxh-head{padding:14px 18px 0;font-size:12.5px;font-weight:600;letter-spacing:.2px;color:var(--dsw-alias-label-secondary,inherit)}
.wxh-body{padding:10px 18px 16px}
.wxh-acc{display:flex;align-items:center;gap:14px;padding:9px 10px;border-radius:10px;border:1px solid rgba(128,128,128,.12);background:rgba(128,128,128,.04);margin-bottom:8px}
.wxh-avatar{width:34px;height:34px;border-radius:8px;flex:0 0 auto;display:block}
.wxh-who{min-width:0;flex:1 1 auto}
.wxh-name-row{display:flex;align-items:center;gap:2px;min-width:0}
.wxh-name{font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wxh-icon{background:transparent;border:0;cursor:pointer;font-size:12px;line-height:1;padding:3px 5px;border-radius:5px;color:inherit;opacity:.35;flex:0 0 auto}
.wxh-icon:hover{opacity:.9;background:rgba(128,128,128,.16)}
.wxh-input{background:transparent;border:1px solid var(--dsw-alias-brand-primary,#1976d2);border-radius:6px;padding:2px 7px;font-size:12.5px;color:inherit;outline:none;width:100%;min-width:0;max-width:240px}
.wxh-uid{font:11.5px/1.4 ui-monospace,Consolas,monospace;opacity:.4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wxh-sess{display:flex;align-items:center;gap:6px;flex:0 0 auto}
.wxh-sess-lbl{font-size:11px;opacity:.4}
.wxh-sel{background:transparent;border:1px solid rgba(128,128,128,.28);border-radius:7px;padding:4px 8px;font-size:12px;color:inherit;outline:none;width:200px;cursor:pointer}
.wxh-sel:focus{border-color:var(--dsw-alias-brand-primary,#1976d2)}
.wxh-sel-warn,.wxh-sel-warn:focus{border-color:#d9534f;color:#d9534f}
.wxh-sel option{color:#111}
.wxh-btn{background:transparent;border:1px solid rgba(128,128,128,.24);border-radius:8px;padding:4px 10px;font-size:12px;color:inherit;cursor:pointer;flex:0 0 auto;opacity:.75;transition:.12s}
.wxh-btn:hover{opacity:1;border-color:rgba(128,128,128,.5);background:rgba(128,128,128,.08)}
.wxh-add{width:100%;background:transparent;border:1px dashed rgba(128,128,128,.32);border-radius:10px;padding:9px;font-size:12.5px;color:inherit;opacity:.6;cursor:pointer;transition:.12s}
.wxh-add:hover{opacity:1;border-color:var(--dsw-alias-brand-primary,#1976d2);color:var(--dsw-alias-brand-primary,#1976d2)}
.wxh-add:disabled{opacity:.25;cursor:not-allowed}
.wxh-qr{display:flex;align-items:center;gap:16px;margin-top:10px;padding:12px;border:1px solid rgba(128,128,128,.14);border-radius:10px;background:rgba(128,128,128,.03)}
.wxh-qr img{width:140px;height:140px;border-radius:6px;background:#fff;padding:6px;flex:0 0 auto}
.wxh-qr .hint{font-size:12.5px;opacity:.55}
.wxh-qr .err{color:#d9534f;font-size:12.5px}
.wxh-row{display:flex;align-items:center;gap:12px;padding:9px 0;border-top:1px solid rgba(128,128,128,.10)}
.wxh-row:first-child{border-top:0}
.wxh-row .label{flex:0 0 210px;display:flex;align-items:center;gap:6px;min-width:0;font:12.5px ui-monospace,Consolas,monospace}
.wxh-q{position:relative;width:14px;height:14px;border-radius:50%;border:1px solid rgba(128,128,128,.35);color:var(--dsw-alias-label-secondary,inherit);font:10px/12px ui-sans-serif,sans-serif;text-align:center;cursor:help;flex:0 0 auto;opacity:.55;user-select:none}
.wxh-q:hover{opacity:1;border-color:rgba(128,128,128,.6)}
.wxh-q::after{content:attr(data-tip);position:absolute;bottom:calc(100% + 7px);left:50%;transform:translateX(-50%);width:max-content;max-width:260px;padding:5px 9px;border-radius:6px;background:rgba(28,30,34,.96);color:#fff;font:11.5px/1.55 "Segoe UI","Microsoft YaHei",system-ui,sans-serif;text-align:left;white-space:normal;box-shadow:0 4px 14px rgba(0,0,0,.28);pointer-events:none;opacity:0;visibility:hidden;transition:opacity .12s;z-index:60}
.wxh-q::before{content:"";position:absolute;bottom:calc(100% + 3px);left:50%;transform:translateX(-50%);border:4px solid transparent;border-top-color:rgba(28,30,34,.96);opacity:0;visibility:hidden;transition:opacity .12s;z-index:60;pointer-events:none}
.wxh-q:hover::after,.wxh-q:hover::before,.wxh-q.show::after,.wxh-q.show::before{opacity:1;visibility:visible}
.wxh-page *{box-sizing:border-box}
.wxh-ctl{flex:0 0 auto;display:flex;align-items:center;justify-content:flex-start;width:200px;min-width:0;margin-left:auto}
.wxh-row-right .label{flex:1 1 auto}
.wxh-row-right .wxh-ctl{width:auto;justify-content:flex-end}
.wxh-range-wrap{display:inline-flex;align-items:center;gap:8px;width:100%}
.wxh-range{flex:1 1 auto;height:20px;accent-color:#2f7bd6;cursor:pointer}
.wxh-range-val{font:12.5px ui-monospace,Consolas,monospace;opacity:.6;min-width:32px;text-align:right}
.wxh-num{width:200px;background:transparent;border:1px solid rgba(128,128,128,.24);border-radius:7px;padding:4px 9px;font:12.5px ui-monospace,Consolas,monospace;color:inherit;outline:none;text-align:right}
.wxh-num:focus{border-color:var(--dsw-alias-brand-primary,#1976d2)}
.wxh-txt{width:200px;background:transparent;border:1px solid rgba(128,128,128,.24);border-radius:7px;padding:4px 9px;font:12.5px ui-monospace,Consolas,monospace;color:inherit;outline:none}
.wxh-txt:focus{border-color:var(--dsw-alias-brand-primary,#1976d2)}
.wxh-rowbtn{width:100%;display:inline-flex;gap:6px;align-items:center}
.wxh-rowbtn .wxh-txt{width:auto;flex:1 1 auto;min-width:0}
.wxh-sw{position:relative;display:inline-flex;width:34px;height:20px;flex:0 0 auto;cursor:pointer}
.wxh-sw input{position:absolute;inset:0;margin:0;opacity:0;cursor:pointer;z-index:1}
.wxh-sw .track{position:relative;width:34px;height:20px;border-radius:999px;background:rgba(128,128,128,.5);box-shadow:inset 0 1px 2px rgba(0,0,0,.18);transition:background .15s}
.wxh-sw .track::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.35);transition:transform .15s}
.wxh-sw input:checked+.track{background:#2f7bd6;box-shadow:inset 0 1px 2px rgba(0,0,0,.18)}
.wxh-sw input:checked+.track::after{transform:translateX(14px)}
.wxh-sw input:focus-visible+.track{outline:2px solid #2f7bd6;outline-offset:2px}
.wxh-note{font-size:12.5px;line-height:1.85;opacity:.5;margin:0 2px}
.wxh-note code{font:11.5px ui-monospace,Consolas,monospace;background:rgba(128,128,128,.12);border-radius:4px;padding:1px 5px}
.wxh-del{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:1px solid rgba(217,83,79,.45);border-radius:7px;background:transparent;color:#d9534f;cursor:pointer;flex:0 0 auto;transition:.12s}
.wxh-del:hover{background:rgba(217,83,79,.12);border-color:#d9534f;color:#e05a56}
.wxh-mask{position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:9999}
.wxh-modal{min-width:300px;max-width:400px;padding:18px 20px 16px;border-radius:12px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,inherit);border:1px solid rgba(128,128,128,.2);box-shadow:0 18px 48px rgba(0,0,0,.35)}
.wxh-modal-title{font-size:14px;font-weight:600;margin-bottom:8px}
.wxh-modal-body{font-size:12.5px;line-height:1.65;opacity:.7;margin-bottom:18px;word-break:break-all}
.wxh-modal-actions{display:flex;justify-content:flex-end;gap:8px}
.wxh-modal-actions .wxh-btn{padding:6px 16px;font-size:12.5px}
.wxh-danger{color:#fff;background:#d9534f;border-color:#d9534f}
.wxh-danger:hover{background:#c9302c;border-color:#c9302c;color:#fff}
`;

    /** End-of-turn chime, same five effects as the old sound-on-complete. */
    const SOUNDS = {
      chime: { type: 'sine', notes: [[880, 0, 0.5], [1174.66, 0.12, 0.5]] },
      ding: { type: 'sine', notes: [[1318.51, 0, 0.7]] },
      'double-ding': { type: 'sine', notes: [[1046.5, 0, 0.22], [1318.51, 0.18, 0.45]] },
      ascending: { type: 'sine', notes: [[523.25, 0, 0.2], [659.25, 0.14, 0.2], [783.99, 0.28, 0.4]] },
      notification: { type: 'triangle', notes: [[783.99, 0, 0.18], [1046.5, 0.14, 0.5]] },
    };

    function createChime() {
      let ctxAudio = null;
      const ensure = () => {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        if (!ctxAudio) ctxAudio = new AC();
        if (ctxAudio.state === 'suspended') ctxAudio.resume();
        return ctxAudio;
      };
      return {
        play(name, volume) {
          const c = ensure();
          if (!c) return;
          const def = SOUNDS[name] || SOUNDS.chime;
          const v = Math.max(0, Math.min(1, Number(volume) || 0));
          if (v <= 0) return; // 0 = truly silent
          // Perceptual curve: 0.5 is far quieter than a linear 0.5, so the
          // 0~1 slider has real dynamic range; 1 = full volume.
          const peak = Math.max(0.0005, Math.pow(v, 2.5) * 0.9);
          const now = c.currentTime;
          for (const [freq, at, dur] of def.notes) {
            const osc = c.createOscillator();
            const gain = c.createGain();
            osc.type = def.type;
            osc.frequency.setValueAtTime(freq, now + at);
            gain.gain.setValueAtTime(0.0001, now + at);
            gain.gain.exponentialRampToValueAtTime(peak, now + at + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + at + dur);
            osc.connect(gain);
            gain.connect(c.destination);
            osc.start(now + at);
            osc.stop(now + at + dur + 0.03);
          }
        },
      };
    }

    /** Non-archived sessions, most recently active first. */
    function sessionItems(snapshot) {
      const byId = (snapshot && snapshot.byId) || {};
      return Object.values(byId)
        .filter((row) => row && row.id && row.origin !== 'subagent')
        .map((row) => ({
          id: row.id,
          title: row.title || row.name || row.id.replace(/^session-/, '').slice(0, 8),
          at: row.updatedAt ?? row.lastMessageAt ?? row.header?.updatedAt ?? 0,
        }))
        .sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    }

    function sessionOptions(items) {
      const list = Array.isArray(items) ? items : [];
      return [{ id: '', title: '未选择' }, ...list.map((s) => ({ id: s.id, title: s.title }))];
    }

    function AccountRow({ account, sessions, onRename, onSession, onRemove }) {
      const [editing, setEditing] = React.useState(false);
      const [draft, setDraft] = React.useState(account.name);
      const options = sessionOptions(sessions);
      // "" is the placeholder option, so it must NOT count as a valid binding.
      const valid = typeof account.sessionId === 'string'
        && account.sessionId !== ''
        && options.some((o) => o.id === account.sessionId);
      return h('div', { className: 'wxh-acc' },
        h('img', { className: 'wxh-avatar', src: `${API}/avatar?n=${account.avatar}`, alt: '' }),
        h('div', { className: 'wxh-who' },
          h('div', { className: 'wxh-name-row' },
            editing
              ? h('input', {
                  className: 'wxh-input', defaultValue: draft, autoFocus: true,
                  onKeyDown: (e) => {
                    if (e.key === 'Enter') { onRename(e.currentTarget.value); setEditing(false); }
                    if (e.key === 'Escape') setEditing(false);
                  },
                })
              : h('span', { className: 'wxh-name' }, account.name),
            editing
              ? h('button', {
                  className: 'wxh-icon', title: '确认',
                  onClick: (e) => {
                    const input = e.currentTarget.parentElement.querySelector('input');
                    onRename(input.value); setEditing(false);
                  },
                }, '✓')
              : h('button', {
                  className: 'wxh-icon', title: '修改名字',
                  onClick: () => { setDraft(account.name); setEditing(true); },
                }, '✎'),
          ),
          h('div', { className: 'wxh-uid', title: account.userId },
            account.userId.length > 16 ? `${account.userId.slice(0, 16)}…` : account.userId,
          ),
        ),
        h('div', { className: 'wxh-sess' },
          h('select', {
            // A stale binding (archived/deleted session) falls back to the
            // "未选择" placeholder and turns the control red as a warning.
            className: valid ? 'wxh-sel' : 'wxh-sel wxh-sel-warn',
            value: valid ? account.sessionId : '',
            title: valid ? undefined : '请选择一个会话',
            onChange: (e) => onSession(e.currentTarget.value),
          }, options.map((o) => h('option', { key: o.id, value: o.id }, o.title))),
        ),
        h('button', {
          className: 'wxh-del', title: '移除', 'aria-label': '移除',
          onClick: onRemove,
        },
          h('svg', {
            width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none',
            stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
          },
            h('path', { d: 'M3 6h18' }),
            h('path', { d: 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }),
            h('path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }),
            h('path', { d: 'M10 11v6' }),
            h('path', { d: 'M14 11v6' }),
          ),
        ),
      );
    }

    function Settings({ form, sessions }) {
      const [cfg, setCfg] = React.useState(() => form.getSnapshot().value ?? {});
      const [accounts, setAccounts] = React.useState([]);
      const [sessionList, setSessionList] = React.useState([]);
      const [pinnedIds, setPinnedIds] = React.useState([]);
      // Live slider values while dragging; only committed on release.
      const [draftValues, setDraftValues] = React.useState({});
      const [login, setLogin] = React.useState({ phase: 'idle' });
      const [qrKey, setQrKey] = React.useState(0);
      const [confirmTarget, setConfirmTarget] = React.useState(null);

      // Live session list from the DSH client service (already excludes
      // archived sessions); the host route is a fallback for older builds.
      const [sessionSnap, setSessionSnap] = React.useState(() => (
        sessions && sessions.list && typeof sessions.list.getSnapshot === 'function'
          ? sessions.list.getSnapshot() : null
      ));
      React.useEffect(() => {
        if (!sessions || !sessions.list || typeof sessions.list.getSnapshot !== 'function') return undefined;
        setSessionSnap(sessions.list.getSnapshot());
        return sessions.list.subscribe(() => setSessionSnap(sessions.list.getSnapshot()));
      }, [sessions]);
      const liveSessions = sessionItems(sessionSnap);
      // Titles come from the live client list (the host route only has fallback
      // labels). The host route filters archived sessions, so use it purely as
      // an exclusion set.
      // Non-archived sessions only; pinned ones first, then the most recently
      // active. A session that is neither pinned nor archived stays selectable.
      const hostIds = new Set(sessionList.map((s) => s.id));
      const base = hostIds.size > 0 ? liveSessions.filter((s) => hostIds.has(s.id)) : liveSessions;
      // Only pinned sessions are selectable. If the user pinned nothing, fall
      // back to the whole non-archived list so the control is still usable.
      const allSessions = pinnedIds.length > 0
        ? base.filter((s) => pinnedIds.includes(s.id))
        : base;

      React.useEffect(() => {
        const dispose = form.subscribe(() => setCfg(form.getSnapshot().value ?? {}));
        return dispose;
      }, [form]);

      const loadAccounts = React.useCallback(async () => {
        try {
          const [a, s] = await Promise.all([
            fetch(`${API}/accounts`).then((r) => r.json()).catch(() => ({})),
            fetch(`${API}/sessions`).then((r) => r.json()).catch(() => ({})),
          ]);
          if (a && a.ok) setAccounts(a.accounts ?? []);
          if (s && s.ok) { setSessionList(s.sessions ?? []); setPinnedIds(Array.isArray(s.pinned) ? s.pinned : []); }
        } catch { /* host not ready */ }
      }, []);

      React.useEffect(() => { void loadAccounts(); }, [loadAccounts]);

      // Poll the login flow while a QR is on screen.
      React.useEffect(() => {
        if (login.phase !== 'waiting' && login.phase !== 'scaned') return;
        let alive = true;
        const timer = setInterval(async () => {
          try {
            const res = await fetch(`${API}/login-status`);
            const data = await res.json();
            if (!alive) return;
            if (data.phase === 'done' || data.phase === 'failed' || data.phase === 'idle') {
              setLogin(data);
              await loadAccounts();
            } else {
              setLogin(data);
              if (data.qrUrl) setQrKey((k) => k + 1);
            }
          } catch { /* keep polling */ }
        }, 1200);
        return () => { alive = false; clearInterval(timer); };
      }, [login.phase, loadAccounts]);

      const action = async (body) => {
        try {
          await fetch(`${API}/action`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          await loadAccounts();
        } catch { /* host not ready */ }
      };

      const startLogin = async () => {
        setLogin({ phase: 'waiting', qrUrl: null });
        try {
          await fetch(`${API}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        } catch { setLogin({ phase: 'failed', error: 'host not ready' }); }
      };

      const setParam = (key, value) => {
        form.set(key, value);
        setCfg((prev) => ({ ...prev, [key]: value }));
      };

      const pickFolder = async () => {
        try {
          const res = await fetch(`${API}/pick-folder`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
          });
          const data = await res.json();
          if (data && data.ok && typeof data.path === 'string' && data.path !== '') {
            setParam('default_cwd', data.path);
          }
        } catch { /* host not ready */ }
      };

      const preview = React.useMemo(() => createChime(), []);
      const control = (p) => {
        const value = cfg[p.key];
        if (p.kind === 'bool') {
          return h('label', { className: 'wxh-sw' },
            h('input', { type: 'checkbox', checked: value !== false, onChange: (e) => setParam(p.key, e.currentTarget.checked) }),
            h('span', { className: 'track' }),
          );
        }
        if (p.kind === 'range') {
          const committed = Number(value ?? p.min ?? 0);
          const display = draftValues[p.key] !== undefined ? draftValues[p.key] : committed;
          // Uncontrolled input: the thumb follows the pointer natively. onChange
          // only refreshes the number label; the config write happens on release.
          const commit = (raw) => {
            const next = Number(raw);
            setParam(p.key, next);
            setDraftValues((prev) => {
              const copy = { ...prev };
              delete copy[p.key];
              return copy;
            });
            preview.play(cfg.sound_effect || 'ascending', p.key === 'sound_volume' ? next : (cfg.sound_volume ?? 0.75));
          };
          return h('div', { className: 'wxh-range-wrap' },
            h('input', {
              className: 'wxh-range', type: 'range',
              min: p.min ?? 0, max: p.max ?? 1, step: p.step ?? 0.05,
              defaultValue: committed,
              onChange: (e) => {
                const next = Number(e.currentTarget.value);
                setDraftValues((prev) => ({ ...prev, [p.key]: next }));
              },
              onPointerUp: (e) => commit(e.currentTarget.value),
              onKeyUp: (e) => commit(e.currentTarget.value),
            }),
            h('span', { className: 'wxh-range-val' }, display.toFixed(2)),
          );
        }
        if (p.kind === 'select') {
          return h('select', {
            className: 'wxh-sel', value: value ?? p.options[0],
            onChange: (e) => {
              const next = e.currentTarget.value;
              setParam(p.key, next);
              if (p.key === 'sound_effect') preview.play(next, cfg.sound_volume ?? 0.75);
            },
          }, p.options.map((o) => h('option', { key: o, value: o }, o)));
        }
        if (p.key === 'default_cwd') {
          return h('div', { className: 'wxh-rowbtn' },
            h('input', { className: 'wxh-txt', readOnly: true, value: value ?? '' }),
            h('button', { className: 'wxh-btn', onClick: pickFolder }, '选择'),
          );
        }
        return h('input', {
          className: p.kind === 'number' ? 'wxh-num' : 'wxh-txt',
          type: p.kind === 'number' ? 'number' : 'text',
          value: value ?? '',
          onChange: (e) => setParam(p.key, p.kind === 'number' ? Number(e.currentTarget.value) : e.currentTarget.value),
        });
      };

      return h('div', { className: 'wxh-page' },
        h('div', { className: 'wxh-card' },
          h('div', { className: 'wxh-head' }, '微信'),
          h('div', { className: 'wxh-body' },
            accounts.map((account) => h(AccountRow, {
              key: account.userId,
              account,
              sessions: allSessions,
              onRename: (name) => action({ action: 'rename', userId: account.userId, name }),
              onSession: (sessionId) => action({ action: 'session', userId: account.userId, sessionId }),
              onRemove: () => setConfirmTarget(account),
            })),
            h('button', {
              className: 'wxh-add',
              disabled: login.phase === 'waiting' || login.phase === 'scaned',
              onClick: startLogin,
            }, accounts.length >= MAX_ACCOUNTS ? '重新扫码登录' : '＋ 添加 / 重新扫码'),
            login.phase === 'waiting' || login.phase === 'scaned'
              ? h('div', { className: 'wxh-qr' },
                  login.qrUrl
                    ? h('img', { src: `${API}/qr?t=${qrKey}`, alt: 'QR' })
                    : h('div', { className: 'hint' }, '正在获取二维码…'),
                  h('div', { className: 'hint' }, '用微信扫码登录'),
                )
              : null,
            login.phase === 'failed'
              ? h('div', { className: 'wxh-qr' }, h('div', { className: 'err' }, `登录失败：${login.error ?? '未知错误'}`))
              : null,
          ),
        ),
        h('div', { className: 'wxh-card' },
          h('div', { className: 'wxh-head' }, '配置'),
          h('div', { className: 'wxh-body' },
            PARAMS.map((p) => h('div', { key: p.key, className: p.kind === 'bool' ? 'wxh-row wxh-row-right' : 'wxh-row' },
              h('div', { className: 'label' },
                h('span', null, p.label),
                h('span', { className: 'wxh-q', 'data-tip': p.hint }, '?'),
              ),
              h('div', { className: 'wxh-ctl' }, control(p)),
            )),
          ),
        ),
        h('p', { className: 'wxh-note' },
          '微信里发 ', h('code', null, '/'), ' 开头的消息，有三种用法：',
          h('br'),
          '1. ', h('b', null, '改配置'), ' —— 用自然语言说你想怎么改，比如 ', h('code', null, '/音效改成 ding'), '。',
          h('br'),
          '2. ', h('b', null, '切会话'), ' —— 用自然语言说你要切到哪个会话，比如 ', h('code', null, '/切到 Keavy'), '。',
          h('br'),
          '3. ', h('b', null, '中止任务'), ' —— ', h('code', null, '/Stop'), ' 或 ', h('code', null, '/停止'), '，中止当前正在执行的任务。',
        ),
        confirmTarget
          ? h('div', { className: 'wxh-mask', onClick: () => setConfirmTarget(null) },
              h('div', { className: 'wxh-modal', onClick: (e) => e.stopPropagation() },
                h('div', { className: 'wxh-modal-title' }, '移除这个微信账号？'),
                h('div', { className: 'wxh-modal-body' },
                  `「${confirmTarget.name}」会从列表移除，之后可以重新扫码添加。`),
                h('div', { className: 'wxh-modal-actions' },
                  h('button', { className: 'wxh-btn', onClick: () => setConfirmTarget(null) }, '取消'),
                  h('button', {
                    className: 'wxh-btn wxh-danger',
                    onClick: async () => {
                      const target = confirmTarget;
                      setConfirmTarget(null);
                      await action({ action: 'remove', userId: target.userId });
                    },
                  }, '移除'),
                ),
              ),
            )
          : null,
      );
    }

    return {
      inject: ['slots', 'configForms', 'sessions', 'uiSession'],
      apply(ctx) {
        const form = ctx.configForms.get('dsh-wx-hub');

        ctx.effect(() => {
          const style = document.createElement('style');
          style.setAttribute('data-plugin-css', 'dsh-wx-hub');
          style.textContent = CSS;
          document.head.appendChild(style);
          return () => { style.remove(); };
        });

        // Chime when a WeChat-bound session finishes a turn.
        ctx.effect(() => {
          const chime = createChime();
          let bound = new Set();
          const refreshBound = () => {
            fetch(`${API}/accounts`).then((r) => r.json()).then((data) => {
              if (data && data.ok) {
                bound = new Set((data.accounts ?? []).map((a) => a.sessionId).filter(Boolean));
              }
            }).catch(() => {});
          };
          refreshBound();
          const timer = setInterval(refreshBound, 10000);

          const snapshot = () => {
            const byId = (ctx.sessions.list.getSnapshot() || {}).byId || {};
            const statusService = ctx.uiSession && ctx.uiSession.sessionStatus;
            const statusSnap = statusService && typeof statusService.getSnapshot === 'function'
              ? statusService.getSnapshot() : null;
            const running = new Set();
            for (const id of Object.keys(byId)) {
              const row = byId[id];
              const st = statusSnap && typeof statusSnap.get === 'function' ? statusSnap.get(id) : undefined;
              if ((row && row.running === true) || (st && st.running === true)) running.add(id);
            }
            return running;
          };

          let previous = snapshot();
          const check = () => {
            const next = snapshot();
            const idle = [];
            for (const id of previous) {
              if (!next.has(id) && bound.has(id)) idle.push(id);
            }
            previous = next;
            if (idle.length === 0) return;
            // Exactly one chime per task, at the FINAL idle. Intermediate goal
            // rounds also go idle; only a session the host marks "finished"
            // (its final answer was just sent) is allowed to chime. The short
            // delay lets the host's finalizer run before we ask.
            setTimeout(() => {
              void (async () => {
                let done = new Set();
                try {
                  const res = await fetch(`${API}/goals`);
                  const data = await res.json();
                  if (data && data.ok) done = new Set(data.finished ?? []);
                } catch { /* ignore */ }
                for (const id of idle) {
                  if (!done.has(id)) continue;
                  const value = form.getSnapshot().value || {};
                  if (value.sound_enabled !== false) {
                    chime.play(value.sound_effect || 'ascending', value.sound_volume);
                  }
                }
              })();
            }, 300);
          };
          const disposeStatus = ctx.uiSession && ctx.uiSession.sessionStatus
            && typeof ctx.uiSession.sessionStatus.subscribe === 'function'
            ? ctx.uiSession.sessionStatus.subscribe(check)
            : () => {};
          const disposeList = ctx.sessions.list.subscribe(check);
          return () => { clearInterval(timer); disposeStatus(); disposeList(); };
        });

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dsh-wx-hub',
          order: 60,
          label: () => 'WeChat Hub',
          inject: () => ({ form, sessions: ctx.sessions }),
        }, Settings));
      },
    };
  },
});
