/**
 * Claude Code runtime adapter that mounts a modkit mod onto Claude Code's hook engine.
 *
 * Lifecycle:
 * - The generated entry module makes one {@link ClaudeCodeRuntime} and registers its hooks.
 * - On `session.start`, preloads persisted state atoms into memory (so synchronous renders can
 *   read state without awaiting), then starts the session `ModkitTargetRuntime` runs: Claude Code
 *   registers its slash commands, ticks it, and bumps the view atom on every state-driven
 *   re-render so `ui.render` hooks redraw.
 * - Decision hooks fail open via `.catch((_, e, next) => next(e))` so mod faults never block the
 *   agent.
 *
 * Validator constraints (`claude plugin validate`):
 * - `on` is only called as `on("<event>", hook)` or passed to a top-level function of the bundle.
 * - `$` is only called as `$.noun.method(...)` or passed to a top-level function: never to a
 *   method, kept or returned. {@link engineOf} binds a hook's `$` into the {@link ClaudeEngine}
 *   that {@link ClaudeCodeRuntime}'s methods take instead.
 * - State helpers are imported directly by name from `modkit-claude:state`.
 *
 * @module
 */

import type {
  EngineInterface,
  On,
  RenderInput,
  ToolCallInput,
  ToolCallResult,
  ToolCheckResult,
  Events,
} from 'claude-code'
import { readEnv } from 'modkit-claude:env'
import { bumpView, load, plugin, readView, save } from 'modkit-claude:state'

import {
  asRecord,
  errorMessage,
  FailureReporter,
  McpResponse,
  ModkitTargetRuntime,
  type ButtonNode,
  type Followup,
  type Harness,
  type HarnessAdapter,
  type Images,
  type InputNode,
  type Mod,
  type Options,
  type PaneOpened,
  type PaneOpening,
  type Repeat,
  type RuntimeHosts,
  type ShellResult,
  type ToolResult,
  type ToolRow,
  type Verdict,
} from '@atuin/modkit-target/host'

import { CLAUDE_CODE_CAPABILITIES, type ClaudeCodeCapabilities } from '../spec.ts'
import { ClaudeCompletion } from './answers.ts'
import { ClaudeVerdict } from './decide.ts'
import { Drawing } from './draw.ts'
import { ClaudeMcpText } from './mcp-text.ts'

function callsFor($: EngineInterface): Pick<Harness, 'mcp' | 'complete' | 'resume' | 'copy'> {
  return {
    mcp: async ({ server, tool, input }) => {
      try {
        const result =
          input === undefined
            ? await $.mcp.call(server, tool)
            : await $.mcp.call(server, tool, { ...input })
        const answer = McpResponse.parse(result).toResult()
        const setAside = answer.isOk
          ? new ClaudeMcpText(answer.text).setAsidePath(await $.session.id())
          : undefined
        return setAside === undefined ? answer : { ...answer, text: await $.fs.read(setAside) }
      } catch (error) {
        return { isOk: false, reason: errorMessage(error) }
      }
    },
    complete: async (request) => {
      try {
        return new ClaudeCompletion(await $.model.complete(request)).toCompletion()
      } catch (error) {
        return { isAnswered: false, reason: 'refused', detail: errorMessage(error) }
      }
    },
    resume: async (id) => {
      try {
        const loaded = await $.session.load({ id })
        return loaded.skip === undefined
          ? { isResumed: true }
          : { isResumed: false, reason: loaded.skip }
      } catch (error) {
        return { isResumed: false, reason: errorMessage(error) }
      }
    },
    copy: async (text, where) => {
      const surface = where?.surface
      const copied = await $.ui.copy({ text, ...(surface !== undefined && { surface }) })
      return copied.isCopied ? { isCopied: true } : { isCopied: false, reason: copied.reason }
    },
  }
}

async function harnessFor($: EngineInterface): Promise<HarnessAdapter> {
  const stored = await load($)
  const { report } = FailureReporter.for({
    plugin,
    notify: (line) => {
      $.ui.toast(line)
    },
  })
  return {
    name: 'claude-code',
    session: { id: await $.session.id() },
    cwd: async () => $.session.cwd(),
    root: async () => $.session.root(),
    env: async (name) => readEnv($, name),
    store: {
      get: (key) => stored.get(key),
      set: (key, value) => {
        stored.set(key, value)
        save($, { key, stored: value }).catch((error: unknown) => {
          report({ phase: 'render', error })
        })
      },
    },
    run: async (argv, options) => {
      const ran = await $.process.run(argv, {
        ...(options?.cwd !== undefined && { cwd: options.cwd }),
        ...(options?.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
      })
      return { exitCode: ran.exitCode, stdout: ran.stdout, stderr: ran.stderr }
    },
    notify: (text) => {
      $.ui.toast(text)
      return 'now'
    },
    log: (text) => {
      $.ui.log(text)
      return 'now'
    },
    inject: async (text) => {
      const appended = await $.session.append({
        message: { type: 'user', content: [{ type: 'text', text }] },
      })
      // The row waits for the model's next request; the person never sees it.
      return appended.deny === undefined ? 'queued' : 'dropped'
    },
    ...callsFor($),
    now: () => Date.now(),
    report,
  }
}

/**
 * The engine calls a hook of the mod makes, bound to that hook's `$`.
 *
 * Claude Code's validator lets a plugin call `$` as `$.noun.method(...)` and pass it only to
 * top-level functions, so {@link ClaudeCodeRuntime} reaches the engine through one of these.
 */
export interface ClaudeEngine {
  readonly harness: () => Promise<HarnessAdapter>
  readonly readView: () => Promise<unknown>
  readonly bumpView: () => Promise<unknown>
  readonly cwd: EngineInterface['session']['cwd']
  readonly toast: EngineInterface['ui']['toast']
  readonly open: EngineInterface['ui']['open']
  readonly close: EngineInterface['ui']['close']
  readonly focus: EngineInterface['ui']['focus']
  readonly panes: EngineInterface['ui']['panes']
  readonly resolve: EngineInterface['ui']['resolve']
  readonly register: EngineInterface['command']['register']
  readonly repeat: EngineInterface['clock']['every']
}

/** The {@link ClaudeEngine} of the hook that `$` was handed to. */
export function engineOf($: EngineInterface): ClaudeEngine {
  return {
    harness: async () => harnessFor($),
    readView: async () => readView($),
    bumpView: async () => bumpView($),
    cwd: async () => $.session.cwd(),
    toast: (text) => {
      $.ui.toast(text)
    },
    open: async (pane) => $.ui.open(pane),
    close: async (pane) => $.ui.close(pane),
    focus: async (args) => $.ui.focus(args),
    panes: async () => $.ui.panes(),
    resolve: (e) => $.ui.resolve(e),
    register: async (command) => $.command.register(command),
    // oxlint-disable-next-line unicorn/no-array-method-this-argument -- $.clock.every schedules a tick; it is no array's every
    repeat: (ms, tick) => $.clock.every(ms, tick),
  }
}

// A hook's input, the `next` that hands it on, and its result, as Claude Code declares each event.
type Input<K extends keyof Events> = Events[K][0]
type Next<K extends keyof Events> = (e: Input<K>) => Promise<Events[K][1]>
type Result<K extends keyof Events> = Events[K][1]

function decided(
  engine: ClaudeEngine,
  { verdict, mine, canAsk }: { verdict: ToolCheckResult; mine: Verdict; canAsk: boolean },
): ToolCheckResult {
  if (mine !== undefined && 'ask' in mine && !canAsk && mine.otherwise === 'allow') {
    engine.toast(mine.ask)
  }
  return new ClaudeVerdict(verdict).merge({ mine, canAsk })
}

function followedBy(engine: ClaudeEngine, ran: ToolCallResult, followup: Followup): ToolCallResult {
  if (followup.note !== undefined) engine.toast(followup.note)
  if (followup.context === undefined) return ran
  return { ...ran, context: [...(ran.context ?? []), followup.context] }
}

/**
 * Open `pane` in front of the plugin's others, with the keyboard.
 *
 * Claude Code hands a pane the keyboard only from the prompt, so a pane of the plugin's holding it
 * is closed first, and opened again behind, whether or not `pane` opens.
 */
async function openInFront(
  engine: ClaudeEngine,
  { id, title }: Omit<PaneOpening, 'focus'>,
): Promise<PaneOpened> {
  const panes = await engine.panes()
  const holding = panes.filter((pane) => pane.isFocused && !id.equals(pane.id))
  await Promise.all(holding.map(async (pane) => engine.close({ id: pane.id })))
  try {
    return await engine.open({ id: id.toString(), title, focus: true })
  } finally {
    await Promise.all(holding.map(async (pane) => engine.open({ id: pane.id, title: pane.title })))
  }
}

const ENVELOPE = new Set(['tool', 'tool_use_id', 'consent', 'agentId', 'requestMeta'])

const argumentsOf = (e: ToolCallInput): Readonly<Record<string, unknown>> =>
  Object.fromEntries(Object.entries(e).filter(([key]) => !ENVELOPE.has(key)))

function rowOf(props: RenderInput['props']): ToolRow | undefined {
  const { tool_use_id: id, tool, input, isRunning, isErrored } = props
  if (typeof id !== 'string' || typeof tool !== 'string') return undefined
  return {
    id,
    tool,
    input: asRecord(input),
    isRunning: isRunning === true,
    failed: isErrored === true,
  }
}

/**
 * A mod's session on Claude Code: what each of Claude Code's hooks asks of the session, and how
 * Claude Code does what the session needs.
 *
 * Each method takes the {@link ClaudeEngine} of the hook it serves, as {@link engineOf} binds it to
 * that hook's `$`.
 */
export class ClaudeCodeRuntime extends ModkitTargetRuntime<ClaudeEngine, ClaudeCodeCapabilities> {
  // The key of the element that holds each pane's ring, by the pane's id. Claude Code doesn't raise
  // a plugin's own `ui.focus` hook for a move that the plugin makes, so #focus notes those moves.
  readonly #rings = new Map<string, string | undefined>()
  // How many times each field was submitted, by its site's id and its key, which Drawing draws it by.
  readonly #submits = new Map<string, number>()

  constructor({ mod, options, images }: { mod: Mod<Options>; options: Options; images: Images }) {
    super({ mod, options, images, capabilities: CLAUDE_CODE_CAPABILITIES })
  }

  /** The `tool.check` hook for a tool the mod's `beforeTool` names. */
  async checkTool(
    engine: ClaudeEngine,
    e: Input<'tool.check'>,
    next: Next<'tool.check'>,
  ): Promise<Result<'tool.check'>> {
    const verdict = await next(e)
    if (!this.hasStarted) return verdict
    const input = asRecord(e.input)
    const call = { id: e.tool_use_id ?? '', tool: e.tool, input, cwd: await engine.cwd() }
    return decided(engine, {
      verdict,
      mine: await this.beforeTool(call),
      canAsk: e.approver !== undefined,
    })
  }

  /** The `tool.call` hook for a tool the mod's `afterTool` names. */
  async callTool(
    engine: ClaudeEngine,
    e: Input<'tool.call'>,
    next: Next<'tool.call'>,
  ): Promise<Result<'tool.call'>> {
    const ran = await next(e)
    if (!this.hasStarted || ran.deny !== undefined) return ran
    const result: ToolResult = {
      id: e.tool_use_id ?? '',
      tool: e.tool,
      input: argumentsOf(e),
      cwd: await engine.cwd(),
      output: ran.text ?? '',
      failed: ran.isError === true,
    }
    return followedBy(engine, ran, await this.afterTool(result))
  }

  /** The `ui.render` hook for the rows of a tool the mod's `toolCards` names. */
  async renderCards(
    engine: ClaudeEngine,
    e: Input<'ui.render'>,
    next: Next<'ui.render'>,
  ): Promise<Result<'ui.render'>> {
    await engine.readView()
    const row = rowOf(e.props)
    const cards = row === undefined ? [] : this.cards(row)
    if (cards.length === 0) return next(e)
    const drawn = await next(e)
    const under = this.#drawingFor(engine, e).nodes(cards, 'card')
    return h(engine.resolve(e).Box, { flexDirection: 'column' }, drawn, ...under)
  }

  /** The `session.start` hook: mount the mod, register its commands and start its tick. */
  async startSession(
    engine: ClaudeEngine,
    e: Input<'session.start'>,
    next: Next<'session.start'>,
  ): Promise<Result<'session.start'>> {
    const started = await next(e)
    await this.start(engine)
    return started
  }

  /** The `session.load` hook: the conversation is swapped for another session, the mod with it. */
  async loadSession(
    engine: ClaudeEngine,
    e: Input<'session.load'>,
    next: Next<'session.load'>,
  ): Promise<Result<'session.load'>> {
    const loaded = await next(e)
    if (loaded.id !== undefined) void this.restart(engine, loaded.id)
    return loaded
  }

  /** The `turn.complete` hook: tell the mod a turn ended. */
  async completeTurn(
    _engine: ClaudeEngine,
    e: Input<'turn.complete'>,
    next: Next<'turn.complete'>,
  ): Promise<Result<'turn.complete'>> {
    const completed = await next(e)
    this.turnEnded()
    return completed
  }

  /** The `ui.close` hook: keep a pane the person closed closed, and tell the mod. */
  async closeUi(
    _engine: ClaudeEngine,
    e: Input<'ui.close'>,
    next: Next<'ui.close'>,
  ): Promise<Result<'ui.close'>> {
    const closed = await next(e)
    this.#rings.delete(e.id)
    for (const field of this.#submits.keys()) {
      if (field.startsWith(`${e.id}\n`)) this.#submits.delete(field)
    }
    if (e.origin.kind === 'person') await this.dismiss(e.id)
    return closed
  }

  /** The `ui.focus` hook for a pane: note the element the person moves its ring onto. */
  async focusPane(
    _engine: ClaudeEngine,
    e: Input<'ui.focus'>,
    next: Next<'ui.focus'>,
  ): Promise<Result<'ui.focus'>> {
    const moved = await next(e)
    if (moved.deny === undefined) this.#rings.set(e.requestId, e.element)
    return moved
  }

  /**
   * The `ui.key` hook for Escape in a pane. Claude Code's field hands the keys back to the prompt on
   * Escape. When a hotkey's button leads the field, the ring moves back onto that button instead, as
   * a submit moves it, so that the pane keeps the keys.
   */
  async escapePane(
    engine: ClaudeEngine,
    e: Input<'ui.key'>,
    next: Next<'ui.key'>,
  ): Promise<Result<'ui.key'>> {
    const lead = Drawing.leadOf(this.paneBody(e.requestId) ?? [], {
      drawn: this.#rings.get(e.requestId),
      submits: (key) => this.#submits.get(`${e.requestId}\n${key}`) ?? 0,
    })
    if (lead === undefined) return next(e)
    // Claude Code hands the key on unless its hook answers within 50 ms, so the move isn't awaited.
    // A move that fails leaves the ring where it was, which is all a failed Esc can do.
    this.#focus(engine, { requestId: e.requestId, key: lead }).catch(() => undefined)
    return {}
  }

  /** The `tool.check` hook for Bash: the mod's `beforeShell` verdict. */
  async checkShell(
    engine: ClaudeEngine,
    e: Input<'tool.check'>,
    next: Next<'tool.check'>,
  ): Promise<Result<'tool.check'>> {
    const verdict = await next(e)
    const { command } = asRecord(e.input)
    if (!this.hasStarted || typeof command !== 'string') return verdict
    const call = { id: e.tool_use_id ?? '', command, cwd: await engine.cwd() }
    return decided(engine, {
      verdict,
      mine: await this.beforeShell(call),
      canAsk: e.approver !== undefined,
    })
  }

  /** The `tool.call` hook for Bash: the mod's `afterShell` followup. */
  async callShell(
    engine: ClaudeEngine,
    e: Input<'tool.call'>,
    next: Next<'tool.call'>,
  ): Promise<Result<'tool.call'>> {
    const ran = await next(e)
    if (!this.hasStarted || ran.deny !== undefined || typeof e.command !== 'string') return ran
    const result: ShellResult = {
      id: e.tool_use_id ?? '',
      command: e.command,
      cwd: await engine.cwd(),
      output: ran.text ?? '',
      exitCode: ClaudeVerdict.parseExitCode(ran),
      failed: ran.isError === true,
    }
    return followedBy(engine, ran, await this.afterShell(result))
  }

  /** The `ui.render` hook for the session's mode line, which the mod's statuses follow. */
  async renderStatus(
    engine: ClaudeEngine,
    e: Input<'ui.render'>,
    next: Next<'ui.render'>,
  ): Promise<Result<'ui.render'>> {
    await engine.readView()
    const statuses = this.statuses()
    if (statuses.length === 0) return next(e)
    const elements = engine.resolve(e)
    const modes = await next(e)
    const drawing = this.#drawingFor(engine, e)
    const drawn = statuses.map((status, index) => {
      const key = `status.${index}`
      return h(elements.Box, { key, flexDirection: 'row' }, ...drawing.nodes(status, key))
    })
    const hasModes = Array.isArray(e.props['modes']) && e.props['modes'].length > 0
    const between = hasModes ? [h(elements.Text, { key: 'modes.after', dimColor: true }, '·')] : []
    return h(elements.Box, { flexDirection: 'row', gap: 1 }, modes, ...between, ...drawn)
  }

  /** The `ui.render` hook for a pane, which draws the body of one of the mod's. */
  async renderPane(
    engine: ClaudeEngine,
    e: Input<'ui.render'>,
    next: Next<'ui.render'>,
  ): Promise<Result<'ui.render'>> {
    await engine.readView()
    const body = this.paneBody(e.requestId)
    if (body === undefined) return next(e)
    const elements = engine.resolve(e)
    return h(elements.Box, { flexDirection: 'column' }, ...this.#drawingFor(engine, e).nodes(body))
  }

  /** The `command.run` hook: run one of the mod's commands, or toggle its pane. */
  async runCommand(
    engine: ClaudeEngine,
    e: Input<'command.run'>,
    next: Next<'command.run'>,
  ): Promise<Result<'command.run'>> {
    const reply = await this.answerCommand(engine, e.command)
    return reply === undefined ? next(e) : { text: reply }
  }

  protected override async adapter(engine: ClaudeEngine): Promise<HarnessAdapter> {
    const harness = await engine.harness()
    return {
      ...harness,
      // Claude Code skips a plugin's own `session.load` hook for a swap the plugin asks for. The
      // mod on the session it left stops before the resume answers.
      resume: async (id) => {
        const resumed = await harness.resume(id)
        if (resumed.isResumed) void this.restart(engine, id)
        return resumed
      },
    }
  }

  protected override repeat(engine: ClaudeEngine, { everyMs, tick }: Repeat): void {
    engine.repeat(everyMs, tick)
  }

  protected override hosts(): RuntimeHosts<ClaudeEngine, ClaudeCodeCapabilities> {
    return {
      panes: {
        open: async (engine, { id, title, focus }) =>
          focus ? openInFront(engine, { id, title }) : engine.open({ id: id.toString(), title }),
        close: async (engine, id) => engine.close({ id: id.toString() }),
        isShown: async (engine, id) => {
          const panes = await engine.panes()
          return panes.some((pane) => id.equals(pane.id) && pane.isShown)
        },
      },
      commands: {
        register: async (engine, { name, description }) => engine.register({ name, description }),
      },
      view: {
        redraw: async (engine) => engine.bumpView(),
      },
    }
  }

  // A Drawing for the surface `e` renders on, whose buttons press and fields submit on that hook's
  // `$`, and whose ring is the one of the site `e` draws.
  #drawingFor(engine: ClaudeEngine, e: RenderInput): Drawing {
    return new Drawing({
      elements: engine.resolve(e),
      press: async (button: ButtonNode) => this.press(engine, { button, surface: e.surface }),
      submit: async ({ input, key, value }: { input: InputNode; key: string; value: string }) => {
        const field = `${e.requestId}\n${key}`
        this.#submits.set(field, (this.#submits.get(field) ?? 0) + 1)
        await this.submit(engine, { input, value })
        await engine.bumpView()
      },
      focus: async (key: string) => this.#focus(engine, { requestId: e.requestId, key }),
      submits: (key: string) => this.#submits.get(`${e.requestId}\n${key}`) ?? 0,
    })
  }

  // Move the ring of the site `requestId` names onto the element of `key`. For one of the mod's
  // panes, the ring is noted as moved at once, so an Esc pressed while it moves isn't taken twice,
  // and noted back where it was if Claude Code refuses the move.
  async #focus(
    engine: ClaudeEngine,
    { requestId, key }: { requestId: string; key: string },
  ): Promise<void> {
    if (this.paneBody(requestId) === undefined) {
      await engine.focus({ requestId, key })
      return
    }
    const before = this.#rings.get(requestId)
    this.#rings.set(requestId, key)
    const moved = await engine.focus({ requestId, key })
    if (moved.deny === undefined || this.#rings.get(requestId) !== key) return
    if (before === undefined) this.#rings.delete(requestId)
    else this.#rings.set(requestId, before)
  }
}

/**
 * Register the hooks every mod takes, each one a method of `runtime` given the hook's engine.
 *
 * A top-level function, since Claude Code's validator lets `on` and `$` be passed only to one.
 */
export function registerHooks(on: On, runtime: ClaudeCodeRuntime): void {
  on('session.start', async ($, e, next) => runtime.startSession(engineOf($), e, next))
  on('session.load', async ($, e, next) => runtime.loadSession(engineOf($), e, next))
  on('turn.complete', async ($, e, next) => runtime.completeTurn(engineOf($), e, next))
  on('ui.close', async ($, e, next) => runtime.closeUi(engineOf($), e, next)).catch(
    async (_$, e, next) => next(e),
  )
  on('tool.check', { tool: 'Bash' }, async ($, e, next) =>
    runtime.checkShell(engineOf($), e, next),
  ).catch(async (_$, e, next) => next(e))
  on('tool.call', { tool: 'Bash' }, async ($, e, next) =>
    runtime.callShell(engineOf($), e, next),
  ).catch(async (_$, e, next) => next(e))
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) =>
    runtime.renderStatus(engineOf($), e, next),
  )
  on('ui.render', { component: 'Pane' }, async ($, e, next) =>
    runtime.renderPane(engineOf($), e, next),
  )
  on('ui.focus', { component: 'Pane' }, async ($, e, next) =>
    runtime.focusPane(engineOf($), e, next),
  )
  on('ui.key', { component: 'Pane', key: 'escape' }, async ($, e, next) =>
    runtime.escapePane(engineOf($), e, next),
  ).catch(async (_$, e, next) => next(e))
  on('command.run', async ($, e, next) => runtime.runCommand(engineOf($), e, next)).catch(
    async (_$, e, next) => next(e),
  )
}
