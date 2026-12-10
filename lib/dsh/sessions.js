/**
 * DSH session mapper: binds a WeChat user to a live DSH agent.
 *
 * Creates fresh agents through `ctx.agents.create` (minting a durable
 * session id) or resumes persisted ones through `ctx.agents.resume` after
 * a DSH restart. All service access goes through `ctx.get(...)` with
 * undefined checks — this plugin has zero runtime coupling to
 * `@deepseek-ai/*` packages.
 */
import crypto from "node:crypto";
import { createUserMessage } from "./messages.js";
import { modelSelectionFromProjection } from "./types.js";
/**
 * Host wording for "this session's recorded cwd is not inside the workspace
 * you asked for" (`cannot attach session …: its cwd resolves to …`).
 *
 * Matched by message rather than by error class: the bridge has no runtime
 * `@deepseek-ai/*` import, and the class is host-internal. Only the cwd clause
 * is treated as fatal — a registry that merely failed to create a workspace
 * must not cost the user their binding.
 */
const WORKSPACE_CWD_MISMATCH = /cwd resolves to/i;
/**
 * Mint a durable session id for a WeChat-bound session — the SAME format the
 * GUI uses (`session-<uuid>`, the same mint the session controller uses). Uniform
 * ids keep WeChat-created sessions indistinguishable from GUI-created ones
 * everywhere (lists, workspace accounting, log exports).
 */
export function mintSessionId() {
    return `session-${crypto.randomUUID()}`;
}
export class AgentStore {
    ctx;
    ensuring = new Map();
    constructor(ctx) {
        this.ctx = ctx;
    }
    agents() {
        return this.ctx.get("agents");
    }
    /** The live agent for a bound user state, if any. */
    get(user) {
        if (!user.sessionId)
            return undefined;
        return this.agents()?.get(user.sessionId);
    }
    /**
     * Ensure a live agent for the user state. Creates a fresh session when
     * none is bound yet; resumes the persisted session otherwise.
     * Returns `{ agent }` (agent undefined when the agents service is
     * unavailable or create/resume failed). With `replaceOnResumeFailure`,
     * a corrupt or unreadable bound session is unbound and replaced.
     */
    ensure(user, options) {
        // Serialize check/create for this user. Re-read the mutable binding after
        // the previous call finishes, including its resume-failure replacement.
        const previous = this.ensuring.get(user.userId);
        const run = (previous ?? Promise.resolve()).then(() => this.ensureNow(user, options), () => this.ensureNow(user, options));
        this.ensuring.set(user.userId, run);
        const clear = () => {
            if (this.ensuring.get(user.userId) === run)
                this.ensuring.delete(user.userId);
        };
        void run.then(clear, clear);
        return run;
    }
    async ensureNow(user, options) {
        const agents = this.agents();
        if (!agents)
            return { agent: undefined };
        let replacedSessionId;
        let replacedReason;
        // The GUI archive set is invisible to `agents.get()` / `agents.resume()`:
        // an archived session whose agent is still in memory is reused as if
        // nothing happened, and after a restart it resumes just as happily. The
        // user, though, has told DSH "this conversation is over" — and on 0.2.2+
        // every turn of it is ended as `blocked` before the first step. Retire the
        // binding instead of feeding a session nothing will ever answer from.
        if (user.sessionId && this.sessionArchived(user.sessionId)) {
            if (!options?.replaceOnResumeFailure)
                return { agent: undefined };
            console.error(`[dsh-wechat] bound session ${user.sessionId} is archived; minting a replacement`);
            replacedSessionId = user.sessionId;
            replacedReason = "archived";
            user.sessionId = "";
        }
        if (user.sessionId) {
            const live = agents.get(user.sessionId);
            if (live)
                return { agent: live };
            let handle;
            try {
                handle = await agents.resume({
                    resumeSessionId: user.sessionId,
                    setup: agentSetup,
                });
            }
            catch (err) {
                console.error(`[dsh-wechat] resume session ${user.sessionId} failed: ${String(err)}`);
                if (!options?.replaceOnResumeFailure)
                    return { agent: undefined };
                replacedSessionId = user.sessionId;
                replacedReason = "unreadable";
                user.sessionId = "";
            }
            if (handle) {
                const attachError = await this.attachToWorkspace(user.cwd, user.sessionId);
                if (attachError && WORKSPACE_CWD_MISMATCH.test(attachError) && options?.replaceOnResumeFailure) {
                    // The binding and the session disagree about where this conversation
                    // lives (`/workspace switch` before this check existed, or a session
                    // moved in the GUI). The host refused the attach; measured behavior
                    // on 0.2.1 was an agent loop that never consumed the inbox — a
                    // silent black hole. Treat it exactly like an unreadable log.
                    console.error(`[dsh-wechat] bound session ${user.sessionId} does not belong to ${user.cwd}: ${attachError}`);
                    replacedSessionId = user.sessionId;
                    replacedReason = "cwd-mismatch";
                    user.sessionId = "";
                }
                else {
                    return { agent: handle.agent };
                }
            }
        }
        try {
            // The preset this session will actually run: the deployment default
            // (settings document first — the same one the GUI edits and /preset
            // switch writes). Recording it in the header (like the GUI's
            // composeAgent does) keeps /session list's Preset column populated and
            // makes a later resume mount the same composition.
            const rosterDefault = this.ctx.get("agentPresets")?.defaultId;
            const presetForSession = rosterDefault;
            const sessionId = mintSessionId();
            const handle = await agents.create({
                sessionId,
                meta: {
                    cwd: user.cwd,
                    ...(presetForSession ? { agentPreset: presetForSession } : {}),
                },
                setup: agentSetup,
            });
            // Persist the binding so a later restart resumes this session.
            user.sessionId = sessionId;
            await this.attachToWorkspace(user.cwd, sessionId);
            return { agent: handle.agent, replacedSessionId, replacedReason };
        }
        catch (err) {
            console.error(`[dsh-wechat] create session failed: ${String(err)}`);
            return { agent: undefined, replacedSessionId, replacedReason };
        }
    }
    /**
     * Whether the GUI archive set hides this session.
     *
     * Read straight from dsh-workspace's registry (the same set the sidebar and
     * `/s list` filter on). A host without the registry, or without the field,
     * archives nothing — which is the truthful reading, not an error.
     */
    sessionArchived(sessionId) {
        try {
            const archived = this.ctx.get("workspaceRegistry")
                ?.archivedSessionIds;
            return Array.isArray(archived) && archived.includes(sessionId);
        }
        catch {
            // A failing registry must not take every message down with it: "cannot
            // prove it is archived" degrades to the pre-existing reuse behavior.
            return false;
        }
    }
    /**
     * Account the session to the workspace owning `cwd` (create it on first
     * use), exactly like the GUI's session.create remote does via
     * `workspace.attachSession`. Without this, WeChat-created sessions fall
     * into the sidebar's "ungrouped" bucket: the workspace registry derives
     * membership from its durable `sessionIds` records, which only
     * `attachSession` (or the startup bootstrap) populates.
     *
     * Returns the host's error message when the attach was refused (the caller
     * decides whether that is fatal — only a cwd mismatch is), or `undefined`
     * on success and on non-attach faults.
     */
    async attachToWorkspace(cwd, sessionId) {
        const registry = this.ctx.get("workspaceRegistry");
        if (!registry)
            return undefined;
        try {
            let workspace = await registry.resolveByPath(cwd);
            if (!workspace)
                workspace = await registry.create(cwd);
            await workspace.attachSession(sessionId);
            return undefined;
        }
        catch (err) {
            // Non-fatal by default: the session still works, it just shows ungrouped.
            const message = err instanceof Error ? err.message : String(err);
            console.error(`[dsh-wechat] attach session ${sessionId} to workspace failed: ${message}`);
            return message;
        }
    }
    /**
     * Deliver a user-role message to the agent.
     *
     * `mode` mirrors the DSH `ui-conversation.busyEnter` preference (the GUI's
     * 「繁忙时 Enter 键行为」): `"queue"` routes through `agent.followup` — an
     * ordinary follow-up turn, the behavior while idle and the historical
     * default; `"steer"` routes through `agent.steer` — an idle driver starts a
     * turn, a running driver consumes the message at its nearest step boundary
     * (a closed window degrades to the next waking queue turn, never lost).
     * The caller resolves the mode from agent.status + the shared setting.
     */
    followup(agent, content, mode = "queue", onCreated) {
        const message = createUserMessage({
            content,
            // kind 'user' — identical to messages sent from the GUI chat box, so
            // the WeChat user's messages render as ordinary user messages (a
            // 'plugin' source renders as "context injection" in the GUI).
            source: { kind: "user" },
        });
        // Record the minted id BEFORE followup/steer. Those calls synchronously
        // emit `agent/inbox/spliced`; the surface-prompt marker must already
        // know this id or the splice handler treats the WeChat message as GUI.
        onCreated?.(message.id);
        if (mode === "steer") {
            agent.steer(message);
        }
        else {
            agent.followup(message);
        }
        return message.id;
    }
}
/**
 * Agent-scoped composition applied to every WeChat-bound session (fresh
 * create or resume): a preset mount joins the agent to its recorded (or
 * deployment-default) agent preset so the preset's tools and prompt sections
 * cover it — the same composition the GUI's `composeAgent` installs — and a
 * model-selection pair of waterfalls keeps the prompt variables and request
 * routing populated exactly like the GUI does. Registered on the agent's own
 * scoped context so it never leaks into other sessions.
 *
 * NOTE: the WeChat surface prompt ("you are chatting through WeChat") is NOT
 * registered here anymore — it lives in a global dynamic runtime context
 * registered by index.ts (`dsh-wechat-surface`), whose text is evaluated per assembly
 * from the bridge's per-session message-source map. That makes the prompt
 * follow the *message source* (WeChat vs GUI), so any session — old or new,
 * GUI- or WeChat-created — gets the WeChat prompt exactly while WeChat
 * messages drive it, and never while GUI messages drive it.
 */
/**
 * DSH 0.1.5 removed `ctx.agent`; `setup` now receives `(agentCtx, agent)`.
 * Fall back to the legacy context property so a 0.1.2 host still works.
 */
function setupAgent(agentCtx, agent) {
    if (agent)
        return agent;
    const legacy = agentCtx?.agent;
    return legacy;
}
/**
 * Give a session that has no route at all a durable model selection.
 *
 * DSH 0.2.2 stops a step before any waterfall runs when the Agent has no
 * route: `preStep` reads `agent.model.current()` and throws "has no
 * provider/model: set AgentOptions.provider and AgentOptions.model or record
 * a model selection". `current()` only reads a recorded `model/selection` or
 * `AgentOptions` — never the log's request header. A WeChat-minted session is
 * created with neither (the bridge never knew the deployment route), and the
 * `agent/request` rewrite that used to fill it in at request time is gone, so
 * the first turn of every new session died.
 *
 * Record what the session would have run on anyway, in the same cascade the
 * bridge reports elsewhere: keep an existing route untouched, otherwise take
 * the resumed session's last request header (a legacy session keeps its
 * historical model), then the deployment default the GUI's new-session path
 * uses. Writing the selection is the GUI's own durable record, so the picker
 * shows it too.
 */
function seedModelSelection(ctx, agent) {
    const model = agent?.model;
    if (!model || typeof model.current !== "function" || typeof model.select !== "function") {
        return; // pre-0.2.2 host: the request waterfall owns the route instead.
    }
    try {
        if (model.current() !== undefined)
            return;
        const logged = agent?.session?.requestHeader?.()?.config;
        const candidate = logged?.provider && logged.model
            ? {
                provider: logged.provider,
                model: logged.model,
                ...(logged.reasoningEffort ? { reasoningEffort: logged.reasoningEffort } : {}),
            }
            : ctx.get?.("agentDefaultModel")?.currentSelection();
        if (!candidate?.provider || !candidate.model)
            return;
        model.select(candidate);
    }
    catch (err) {
        // Non-fatal: the turn will surface the Host's own diagnostic if the
        // deployment really has no default route to fall back to.
        console.error(`[dsh-wechat] seed model selection failed: ${String(err)}`);
    }
}
export async function agentSetup(agentCtx, agent) {
    const ctx = agentCtx;
    const live = setupAgent(agentCtx, agent);
    // Preset mount — the GUI's composeAgent equivalent. The session's recorded
    // preset (header.agentPreset, written at creation) decides its tools and
    // prompt; an absent one falls back to the roster default (`mount` with no
    // id). Without this, WeChat-created sessions lack the preset's tools
    // (pwsh, fs, web, skill, …) and prompt sections entirely.
    const presets = ctx.get?.("agentPresets");
    if (presets) {
        try {
            await presets.mount(agentCtx, live?.session?.header?.agentPreset);
        }
        catch (err) {
            console.error(`[dsh-wechat] preset mount failed: ${String(err)}`);
        }
    }
    // Both newer host lines own per-Session model selection, but the route
    // reaches the request through two different doors, and the bridge must pick
    // by capability — not by "does sessionController exist":
    //
    // - DSH 0.2.2+ (`agent.model` present) records the choice on the Session
    //   (`model/selection`) and refuses to start a step without one — BEFORE
    //   any waterfall — then rejects an `agent/request` that disagrees with the
    //   fixed route. There the bridge may only seed the record and publish
    //   prompt variables.
    // - DSH 0.2.1 (sessionController present, no `agent.model`) has no durable
    //   accessor: a fresh session's route can only come from the `agent/request`
    //   waterfall (its emptiness check runs AFTER it), so the bridge has to keep
    //   filling it in. Dropping that listener (dsh-wechat 0.16.1) broke every
    //   WeChat-created session there with "has no provider/model".
    //
    // Both branches read the live `modelSelection` projection rather than a
    // setup-time snapshot, so a GUI switch reaches WeChat immediately.
    const controller = ctx.get?.("sessionController");
    const hostOwnsSelection = typeof controller?.selectModel === "function";
    const modelAccessor = live?.model;
    const hostRecordsSelection = typeof modelAccessor?.select === "function";
    // 0.2.2 refuses to start a step for a route-less Agent, before any
    // waterfall runs; a WeChat-minted session has neither AgentOptions nor a
    // recorded selection. Record one up front (no-op when the session already
    // has a route). See `seedModelSelection`.
    if (hostRecordsSelection)
        seedModelSelection(ctx, live);
    if (!hostOwnsSelection) {
        const logged = live?.session?.requestHeader?.()?.config;
        const defaults = ctx.get?.("agentDefaultModel")?.currentSelection();
        const selected = logged?.provider && logged.model
            ? {
                provider: logged.provider,
                model: logged.model,
                ...(logged.reasoningEffort ? { reasoningEffort: logged.reasoningEffort } : {}),
            }
            : defaults;
        if (!selected?.provider || !selected.model)
            return;
        ctx.on?.("system-prompt/assemble", async (_assembly, _context, next) => {
            const assembled = (await next());
            return {
                ...assembled,
                variables: {
                    ...assembled.variables,
                    provider: selected.provider,
                    model: selected.model,
                },
            };
        });
        ctx.on?.("agent/request", async (_payload, next) => {
            const resolved = (await next());
            return {
                ...resolved,
                provider: selected.provider,
                model: selected.model,
                ...(selected.reasoningEffort === undefined
                    ? {}
                    : { reasoningEffort: selected.reasoningEffort }),
            };
        });
        return;
    }
    const defaultModel = ctx.get?.("agentDefaultModel");
    const projections = ctx.get?.("sessionProjections");
    const currentSelection = () => {
        const session = live?.session;
        if (session && projections) {
            try {
                const projected = modelSelectionFromProjection(projections.snapshot(session)?.values?.["modelSelection"]);
                if (projected?.provider && projected.model)
                    return projected;
            }
            catch {
                // Projection unavailable for this session; fall through to the log.
            }
        }
        const logged = live?.session?.requestHeader?.()?.config;
        if (logged?.provider && logged.model) {
            return {
                provider: logged.provider,
                model: logged.model,
                ...(logged.reasoningEffort ? { reasoningEffort: logged.reasoningEffort } : {}),
            };
        }
        return defaultModel?.currentSelection();
    };
    // The prompt (`{{model}}`) follows the live selection on both host lines.
    // The route follows it too on 0.2.1 (the waterfall below); on 0.2.2 the
    // Host's own step selection already owns the route and rewriting it would
    // be rejected, so the listener is not registered at all.
    let assembledSelection;
    ctx.on?.("system-prompt/assemble", async (_assembly, _context, next) => {
        const selected = currentSelection();
        const assembled = (await next());
        if (!hostRecordsSelection)
            assembledSelection = selected;
        if (!selected?.provider || !selected.model)
            return assembled;
        return {
            ...assembled,
            variables: {
                ...assembled.variables,
                provider: selected.provider,
                model: selected.model,
            },
        };
    });
    if (!hostRecordsSelection) {
        // DSH 0.2.1: no durable selection accessor exists, and its emptiness check
        // runs after this waterfall, so filling the route here is both necessary
        // and safe. The prompt snapshot keeps `{{model}}` and the request on the
        // same step (a mid-step switch lands on the next assembly).
        ctx.on?.("agent/request", async (_payload, next) => {
            const resolved = (await next());
            const selected = assembledSelection ?? currentSelection();
            if (!selected?.provider || !selected.model)
                return resolved;
            const { reasoningEffort: _inherited, ...withoutInheritedEffort } = resolved;
            return {
                ...withoutInheritedEffort,
                provider: selected.provider,
                model: selected.model,
                ...(selected.reasoningEffort === undefined
                    ? {}
                    : { reasoningEffort: selected.reasoningEffort }),
            };
        });
    }
}
//# sourceMappingURL=sessions.js.map