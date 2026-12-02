import type {
  Followup,
  Mod,
  Options,
  ShellCall,
  ShellResult,
  Surface,
  ToolCall,
  ToolResult,
  ToolRow,
  Verdict,
} from '@atuin/modkit'
import {
  mount,
  PaneId,
  PaneReconciler,
  type ButtonNode,
  type HarnessAdapter,
  type Images,
  type InputNode,
  type Mounted,
  type UiNode,
} from '@atuin/modkit/host'

import type { Capabilities } from './capabilities.ts'
import {
  NOP_COMMAND_HOST,
  NOP_VIEW_HOST,
  NopPaneHost,
  type Awaitable,
  type CommandHost,
  type PaneHost,
  type RuntimeHosts,
  type ViewHost,
} from './hosts.ts'

// How often a session refreshes the mod's resources.
const TICK = Temporal.Duration.from({ seconds: 1 })

// Until a session starts, a failure has nowhere to be reported.
const REPORT_NOTHING: HarnessAdapter['report'] = () => undefined

// What a tool call is followed by while no session started.
const NO_FOLLOWUP: Followup = {}

/** A callback a target's harness calls every `everyMs`. */
export interface Repeat {
  everyMs: number
  tick: () => void
}

/** A button of the mod's, pressed on `surface`. */
export interface ButtonPress {
  button: ButtonNode
  surface: Surface
}

/** A field of the mod's, submitted with `value`. */
export interface InputSubmit {
  input: InputNode
  value: string
}

/** A shell or tool call intercepted before execution. */
export type HookedCall =
  | ({ readonly kind: 'shell' } & ShellCall)
  | ({ readonly kind: 'tool' } & ToolCall)

/** A shell or tool result intercepted after execution. */
export type HookedResult =
  | ({ readonly kind: 'shell' } & ShellResult)
  | ({ readonly kind: 'tool' } & ToolResult)

const paneKey = (id: string | PaneId): string => (typeof id === 'string' ? id : id.toString())

/**
 * A mod's session, which every target runs the same way: single-flight mount on `start`,
 * capability-enforced surface hosts, pane syncing, ticks, and hook dispatch.
 *
 * Parameterizing by `Caps extends Capabilities` ties the target's shared `CAPABILITIES` constant
 * to its runtime hosts at compile time: non-dropped `panes` and `commands` must be supplied by
 * {@link hosts}, while dropped ones receive `Nop*` hosts populated with their declared `why`.
 */
export abstract class ModkitTargetRuntime<
  Engine,
  Caps extends Capabilities = Capabilities,
> implements Disposable {
  readonly #mod: Mod<Options>
  readonly #options: Options
  readonly #images: Images
  readonly #capabilities: Caps
  #panes: PaneHost<Engine>
  #commands: CommandHost<Engine> = NOP_COMMAND_HOST
  #view: ViewHost<Engine> = NOP_VIEW_HOST
  #mounted: Mounted | undefined = undefined
  // The session the harness runs now, which the mod is to be mounted on.
  #session: string | undefined = undefined
  // The session the mounted mod was mounted on.
  #mountedOn: string | undefined = undefined
  // The mount under way or done: its setup, without the queries it starts the session with.
  #opening: Promise<void> | undefined = undefined
  // The queries the first mount starts the session with, which `start` waits for too.
  #starting: Promise<void> = Promise.resolve()
  // The panes of commands that a stopped mount toggled, for the next mount to close the ones it
  // neither toggles nor shows.
  #left: PaneId[] = []
  #isDisposed = false
  #report: HarnessAdapter['report'] = REPORT_NOTHING
  readonly #reconciler = new PaneReconciler()
  // True while a command or a button press runs its synchronous part, up to its first `await`.
  // Background pane syncs wait it out, so a pane it opens opens on the interaction's own engine,
  // with keyboard focus and the relaxed placement rules an interaction gets.
  #isAnswering = false

  constructor({
    mod,
    options,
    images,
    capabilities,
  }: {
    mod: Mod<Options>
    options: Options
    images: Images
    capabilities: Caps
  }) {
    this.#mod = mod
    this.#options = options
    this.#images = images
    this.#capabilities = capabilities
    this.#panes = new NopPaneHost(
      capabilities.panes.kind === 'dropped' ? capabilities.panes.why : undefined,
    )
  }

  /** Whether the session started and has not been disposed. */
  protected get hasStarted(): boolean {
    return this.#mounted !== undefined && !this.#isDisposed
  }

  /** Whether the session has been torn down. */
  protected get isDisposed(): boolean {
    return this.#isDisposed
  }

  /** Active pane host (guaranteed real when `Caps['panes']` is not `'dropped'`). */
  protected get panes(): PaneHost<Engine> {
    return this.#panes
  }

  /** The adapter the mod's handlers reach the harness through for the session. */
  protected abstract adapter(engine: Engine): Awaitable<HarnessAdapter>

  /** Have the harness call `repeat.tick` every `repeat.everyMs` for the rest of the session. */
  protected abstract repeat(engine: Engine, repeat: Repeat): void

  /** Provide the surface hosts required by `Caps`. */
  protected abstract hosts(): RuntimeHosts<Engine, Caps>

  /**
   * Single-flight mount of the mod for a session: concurrent calls share one startup promise.
   */
  protected async start(engine: Engine): Promise<void> {
    this.#opening ??= this.#mount(engine)
    await this.#opening
    await this.#starting
  }

  /**
   * The harness swapped the conversation for its session `session`. The mod on the session the
   * conversation left stops at once, so that what its handlers do next is dropped, and the mod mounts
   * afresh on `session` once the mount under way is set up. A swap that keeps the session, as a
   * rewind does, changes nothing. The panes on screen stay, and close where the mod there doesn't
   * show them.
   */
  protected async restart(engine: Engine, session: string): Promise<void> {
    const opening = this.#opening
    if (opening === undefined || session === this.#session) return
    this.#session = session
    this.#unmount()
    // The hook that started a failed mount reports it; the new session mounts regardless.
    this.#opening = opening.catch(() => undefined).then(async () => this.#remount(engine))
    return this.#opening
  }

  /** Mark the session torn down, stopping queries and suppressing further redraws or pane syncs. */
  [Symbol.dispose](): void {
    this.#isDisposed = true
    this.#mounted?.[Symbol.dispose]()
  }

  /** A turn of the session's ended: refresh what the mod reads on one, without holding the turn. */
  protected turnEnded(): void {
    if (!this.#isDisposed) void this.#mounted?.event('turn.end')
  }

  /** The mod's verdict on a shell command before it runs. */
  protected async beforeShell(call: ShellCall): Promise<Verdict> {
    return this.#mounted?.beforeShell(call)
  }

  /** What the mod follows a shell command's result with. */
  protected async afterShell(result: ShellResult): Promise<Followup> {
    return (await this.#mounted?.afterShell(result)) ?? NO_FOLLOWUP
  }

  /** The mod's verdict on a tool call before it runs. */
  protected async beforeTool(call: ToolCall): Promise<Verdict> {
    return this.#mounted?.beforeTool(call)
  }

  /** What the mod follows a tool call's result with. */
  protected async afterTool(result: ToolResult): Promise<Followup> {
    return (await this.#mounted?.afterTool(result)) ?? NO_FOLLOWUP
  }

  /** Route a shell or tool call to `beforeShell` or `beforeTool`. */
  protected async verdictFor(call: HookedCall): Promise<Verdict> {
    return call.kind === 'shell' ? this.beforeShell(call) : this.beforeTool(call)
  }

  /** Route a shell or tool result to `afterShell` or `afterTool`. */
  protected async followupFor(result: HookedResult): Promise<Followup> {
    return result.kind === 'shell' ? this.afterShell(result) : this.afterTool(result)
  }

  /** The cards the mod draws under a row of the session's tool calls. */
  protected cards(row: ToolRow): readonly UiNode[] {
    return this.#mounted?.cards(row) ?? []
  }

  /** The mod's statuses, one row of nodes each. */
  protected statuses(): readonly (readonly UiNode[])[] {
    return this.#mounted?.view().statuses ?? []
  }

  /** The body of pane `id`, one a command toggles or one the mod shows. */
  protected paneBody(id: string | PaneId): readonly UiNode[] | undefined {
    const key = paneKey(id)
    const view = this.#mounted?.view()
    const command = view?.commands.find((one) => one.pane?.id.equals(key) === true)
    return command?.pane?.body ?? view?.panes.find((pane) => pane.id === key)?.body
  }

  /**
   * Answer the person running command `name`: run it, or close the pane it toggles when that shows
   * and open it otherwise. The reply to tell them, or undefined when the mod has no command `name`.
   */
  protected async answerCommand(engine: Engine, name: string): Promise<string | undefined> {
    const mounted = this.#mounted
    const command = mounted?.view().commands.find((one) => one.name === name)
    if (mounted === undefined || command === undefined) return undefined
    if (command.pane === undefined) {
      const { done, shown } = this.#answering(engine, async () => mounted.ran(name))
      const [reply] = await Promise.all([done, shown])
      return reply ?? ''
    }
    return this.#toggled(engine, { id: command.pane.id, title: command.pane.title })
  }

  /**
   * Answer the person pressing one of the mod's buttons, on the engine of the hook that drew it.
   *
   * Settles once the panes that its handler shows before its first await are open, not when the
   * handler ends, so a harness that holds the press until then opens them as the person's.
   */
  protected async press(engine: Engine, { button, surface }: ButtonPress): Promise<void> {
    return this.#answering(engine, async () => button.press({ surface })).shown
  }

  /** Answer the person submitting one of the mod's fields, as {@link press} answers a button. */
  protected async submit(engine: Engine, { input, value }: InputSubmit): Promise<void> {
    return this.#answering(engine, async () => input.submit(value)).shown
  }

  /** The person closed pane `id`: keep it closed while the mod shows it, and tell the mod. */
  protected async dismiss(id: string | PaneId): Promise<void> {
    const key = paneKey(id)
    if (!this.#reconciler.dismiss(key)) return
    await this.#mounted?.closed(key)
  }

  // Read through a method so TypeScript does not keep `#isDisposed` narrowed to `false` across `await`.
  #stopped(): boolean {
    return this.#isDisposed
  }

  async #mount(engine: Engine): Promise<void> {
    if (this.#stopped()) return
    this.#bindHosts()
    this.#reconciler.reset()
    const adapter = await this.adapter(engine)
    if (this.#stopped()) return
    this.repeat(engine, {
      everyMs: TICK.total('millisecond'),
      tick: () => {
        if (!this.#stopped()) void this.#mounted?.tick()
      },
    })
    await this.#mountOn(engine, adapter)
  }

  // Mount the mod on the session the harness runs now, unless it is mounted there already, as when
  // a later swap's mount came first.
  async #remount(engine: Engine): Promise<void> {
    if (this.#stopped() || this.#isOnSession()) return
    this.#unmount()
    const adapter = await this.adapter(engine)
    if (this.#stopped()) return
    await this.#mountOn(engine, adapter)
    const left = this.#left.filter((id) => this.paneBody(id) === undefined)
    this.#left = []
    await Promise.all(left.map(async (id) => this.#closeShown(engine, id)))
  }

  // Whether the mod is mounted on the session the harness runs now.
  #isOnSession(): boolean {
    return this.#mounted !== undefined && this.#mountedOn === this.#session
  }

  // Stop the mounted mod, noting the panes its commands toggle for the next mount to close.
  #unmount(): void {
    this.#left = [...this.#left, ...this.#commandPanes()]
    this.#mounted?.[Symbol.dispose]()
    this.#mounted = undefined
  }

  // Close pane `id` if it shows.
  async #closeShown(engine: Engine, id: PaneId): Promise<void> {
    if (await this.#panes.isShown(engine, id)) await this.#panes.close(engine, id)
  }

  // The panes of the mounted mod's commands.
  #commandPanes(): PaneId[] {
    return (this.#mounted?.view().commands ?? []).flatMap((command) =>
      command.pane === undefined ? [] : [command.pane.id],
    )
  }

  // Mount the mod on the session `adapter` reaches. The reconciler keeps the panes it knows open,
  // so the ones the mod there doesn't show close.
  async #mountOn(engine: Engine, adapter: HarnessAdapter): Promise<void> {
    this.#session ??= adapter.session.id
    this.#mountedOn = adapter.session.id
    this.#report = (failure) => {
      adapter.report(failure)
    }
    const mounted = mount({ mod: this.#mod, options: this.#options, adapter, images: this.#images })
    this.#mounted = mounted
    mounted.subscribe(() => {
      if (this.#stopped()) return
      void this.#view.redraw(engine)
      if (!this.#isAnswering) void this.#syncPanes(engine, false)
    })
    void this.#syncPanes(engine, false)
    await this.#registerCommands(engine, mounted)
    if (this.#stopped()) return
    // Kept out of the mount, so that a query that hangs doesn't hold a later swap behind it.
    this.#starting = this.#greet(engine, mounted)
  }

  // Start the session for `mounted`: the queries it reads at a session's start, then a redraw.
  async #greet(engine: Engine, mounted: Mounted): Promise<void> {
    await mounted.event('session.start')
    if (!this.#stopped() && this.#mounted === mounted) await this.#view.redraw(engine)
  }

  async #registerCommands(engine: Engine, mounted: Mounted): Promise<void> {
    for (const command of mounted.view().commands) {
      if (this.#stopped()) return
      // oxlint-disable-next-line no-await-in-loop -- a harness takes registrations one at a time
      await this.#commands.register(engine, command)
    }
  }

  #bindHosts(): void {
    const provided: {
      readonly panes?: PaneHost<Engine>
      readonly commands?: CommandHost<Engine>
      readonly view?: ViewHost<Engine>
    } = this.hosts()
    this.#panes =
      provided.panes ??
      new NopPaneHost(
        this.#capabilities.panes.kind === 'dropped' ? this.#capabilities.panes.why : undefined,
      )
    this.#commands = provided.commands ?? NOP_COMMAND_HOST
    this.#view = provided.view ?? NOP_VIEW_HOST
  }

  // Answer an interaction of the person's with `start`, the handler it runs: the panes its
  // synchronous part shows open on `engine`, the interaction's, and take the keyboard. `done`
  // settles with the handler, `shown` once those panes are open.
  #answering<T>(
    engine: Engine,
    start: () => Promise<T>,
  ): { done: Promise<T>; shown: Promise<void> } {
    this.#isAnswering = true
    const done = Promise.try(start)
    this.#isAnswering = false
    return { done, shown: this.#syncPanes(engine, true) }
  }

  async #toggled(engine: Engine, { id, title }: { id: PaneId; title: string }): Promise<string> {
    if (await this.#panes.isShown(engine, id)) {
      await this.#panes.close(engine, id)
      return `${title} closed.`
    }
    const opened = await this.#panes.open(engine, { id, title, focus: true })
    return opened.isPlaced ? `${title} opened.` : `${title} waits: ${opened.reason}`
  }

  // Reconciles before its first await, so the first change goes out in the caller's turn.
  async #syncPanes(engine: Engine, isAnswer: boolean): Promise<void> {
    const mounted = this.#mounted
    if (mounted === undefined || this.#isDisposed) return
    const changes = this.#reconciler.reconcile(mounted.view().panes)
    for (const change of changes) {
      const id = PaneId.parse(change.id)
      const apply = (): Awaitable<unknown> =>
        change.kind === 'close'
          ? this.#panes.close(engine, id)
          : this.#panes.open(engine, { id, title: change.title, focus: isAnswer })
      // oxlint-disable-next-line no-await-in-loop -- a host that moves panes around (Claude Code bringing one to the front) must see each change before the next
      await Promise.try(apply).catch((error: unknown) => {
        this.#report({ phase: 'render', error })
      })
    }
  }
}
