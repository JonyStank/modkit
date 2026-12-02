import type {
  ExtensionAPI,
  ExtensionContext,
  ToolResultEvent,
  ToolResultEventResult,
} from '@earendil-works/pi-coding-agent'

import { NodeTargetRuntime } from '@atuin/modkit-target-node/runtime/node-runtime'
import type { Tags } from '@atuin/modkit-target-node/runtime/store'
import {
  ModVerdict,
  type CommandView,
  type HarnessAdapter,
  type Images,
  type Mod,
  type Options,
  type RuntimeHosts,
  type ToolRow,
  type UiNode,
} from '@atuin/modkit-target/host'

import { PI_CAPABILITIES, type PiCapabilities } from '../spec.ts'
import { createSessionResources, type PiSessionResources } from './harness.ts'
import { PiEvent, type Block, type PiCall } from './hooks.ts'
import { PiLineRenderer } from './lines.ts'
import { Overlays } from './overlays.ts'
import { PiThemePaint } from './paint.ts'

const STATUS_COLUMNS = 400

export interface Session {
  mod: Mod<Options>
  options: Options
  images: Images
  pi: ExtensionAPI
  plugin: string
  dir: string
  state: Tags
  registerCommand: (command: CommandView) => void
  redrawCards: () => void
}

export class PiRuntime extends NodeTargetRuntime<ExtensionContext, PiCapabilities> {
  readonly #pi: ExtensionAPI
  readonly #plugin: string
  readonly #dir: string
  readonly #state: Tags
  readonly #registerCommand: (command: CommandView) => void
  readonly #redrawCards: () => void
  readonly #overlays: Overlays
  #resources: PiSessionResources | undefined = undefined
  #statuses = 0

  constructor(session: Session) {
    const { mod, options, images, pi, plugin, dir, state, registerCommand, redrawCards } = session
    super({ mod, options, images, capabilities: PI_CAPABILITIES })
    this.#pi = pi
    this.#plugin = plugin
    this.#dir = dir
    this.#state = state
    this.#registerCommand = registerCommand
    this.#redrawCards = redrawCards
    this.#overlays = this.own(
      new Overlays({
        press: ({ ctx, button }) => {
          void this.press(ctx, { button, surface: 'terminal' })
        },
        submit: ({ ctx, input, value }) => {
          void this.submit(ctx, { input, value })
        },
        dismiss: (id) => {
          void this.dismiss(id)
        },
        report: (failure) => {
          this.#resources?.report(failure)
        },
      }),
    )
  }

  async startSession(ctx: ExtensionContext): Promise<void> {
    return this.start(ctx)
  }

  stop(ctx: ExtensionContext): void {
    this[Symbol.dispose]()
    this.#drawStatuses(ctx, [])
  }

  endTurn(): void {
    this.turnEnded()
  }

  cardsUnder(row: ToolRow): readonly UiNode[] {
    return this.cards(row)
  }

  toggleFocus(): void {
    this.#overlays.toggleFocus()
  }

  async beforeCall(event: PiCall, ctx: ExtensionContext): Promise<Block | undefined> {
    try {
      const verdict = ModVerdict.from(
        await this.verdictFor(PiEvent.from({ event, cwd: ctx.cwd }).toCall()),
      )
      const outcome = await verdict.resolve({
        canAsk: ctx.hasUI,
        confirm: async (ask) => ctx.ui.confirm(`${this.#plugin} asks`, ask),
      })
      if (!outcome.allow) return { block: true, reason: outcome.reason }
      if (outcome.note !== undefined && ctx.hasUI) ctx.ui.notify(outcome.note, 'info')
      return undefined
    } catch {
      return undefined
    }
  }

  async afterCall(
    event: ToolResultEvent,
    ctx: ExtensionContext,
  ): Promise<ToolResultEventResult | undefined> {
    try {
      const result = PiEvent.from({ event, cwd: ctx.cwd }).toResult(event)
      if (result === undefined) return undefined
      const followup = await this.followupFor(result)
      if (followup.note !== undefined && ctx.hasUI) ctx.ui.notify(followup.note, 'info')
      return PiEvent.appendFollowup({ event, followup })
    } catch {
      return undefined
    }
  }

  async run(name: string, ctx: ExtensionContext): Promise<string | undefined> {
    return this.answerCommand(ctx, name)
  }

  protected override adapter(ctx: ExtensionContext): HarnessAdapter {
    const resources = this.own(
      createSessionResources({
        pi: this.#pi,
        ctx,
        plugin: this.#plugin,
        dir: this.#dir,
        state: this.#state,
        signal: this.signal,
      }),
    )
    this.#resources = resources
    return resources.harness
  }

  protected override hosts(): RuntimeHosts<ExtensionContext, PiCapabilities> {
    return {
      panes: {
        open: (ctx, { id, title, focus }) => {
          if (ctx.mode !== 'tui') {
            return { isPlaced: false, reason: 'pi shows panes in its terminal UI' }
          }
          this.#overlays.show({
            ctx,
            id: id.toString(),
            title,
            body: this.paneBody(id) ?? [],
            focus,
          })
          return { isPlaced: true }
        },
        close: (_ctx, id) => {
          this.#overlays.forget(id.toString())
        },
        isShown: (_ctx, id) => this.#overlays.has(id.toString()),
      },
      commands: {
        register: (_ctx, command) => {
          this.#registerCommand(command)
        },
      },
      view: {
        redraw: (ctx) => {
          if (this.isDisposed) return
          this.#drawStatuses(ctx, this.statuses())
          this.#overlays.redraw((id) => this.paneBody(id))
          this.#redrawCards()
        },
      },
    }
  }

  #statusKey(index: number): string {
    return `${this.#plugin}.${index}`
  }

  #drawStatuses(ctx: ExtensionContext, statuses: readonly (readonly UiNode[])[]): void {
    if (!ctx.hasUI) return
    // The footer pi draws takes a line of text, so a status draws each fallback.
    const paint = new PiThemePaint(ctx.ui.theme).paint({
      hasKeys: false,
      isLine: true,
      drawsImages: false,
    })
    const renderer = new PiLineRenderer(paint)
    for (const [index, status] of statuses.entries()) {
      const line = renderer.render(status, STATUS_COLUMNS).join(' ')
      ctx.ui.setStatus(this.#statusKey(index), line === '' ? undefined : line)
    }
    for (let index = statuses.length; index < this.#statuses; index += 1) {
      ctx.ui.setStatus(this.#statusKey(index), undefined)
    }
    this.#statuses = statuses.length
  }
}
