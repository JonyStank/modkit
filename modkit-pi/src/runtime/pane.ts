import {
  CURSOR_MARKER,
  Input as Editor,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type KeyId,
} from '@earendil-works/pi-tui'

import { UiTree, type ButtonNode, type InputNode, type UiNode } from '@atuin/modkit-target/host'

import { PICK_MARK, PiLineRenderer, type Paint } from './lines.ts'

export const FOCUS_KEY = 'alt+m'

const MODIFIERS = new Set(['ctrl', 'shift', 'alt', 'super'])
const SPECIAL_KEYS = new Set([
  'escape',
  'esc',
  'enter',
  'return',
  'tab',
  'space',
  'backspace',
  'delete',
  'insert',
  'clear',
  'home',
  'end',
  'pageUp',
  'pageDown',
  'up',
  'down',
  'left',
  'right',
  'f1',
  'f2',
  'f3',
  'f4',
  'f5',
  'f6',
  'f7',
  'f8',
  'f9',
  'f10',
  'f11',
  'f12',
])
const BASE_CHAR = /^[a-z0-9`\-=[\]\\;',./!@#$%^&*()_+|~{}:"<>?]$/u

function isKeyId(raw: string): raw is KeyId {
  const parts = raw.split('+')
  const base = parts.at(-1)
  if (base === undefined || (!BASE_CHAR.test(base) && !SPECIAL_KEYS.has(base))) return false
  const mods = parts.slice(0, -1)
  return new Set(mods).size === mods.length && mods.every((mod) => MODIFIERS.has(mod))
}

export interface PaneState {
  title: string
  body: readonly UiNode[]
}

// What tab and enter pick among `body`'s buttons and fields, said short enough to leave the hint
// room for its other keys.
function picksIn(body: readonly UiNode[]): string | undefined {
  const kinds = new Set(
    UiTree.of(body)
      .controls()
      .map((control) => control.kind),
  )
  if (kinds.size === 0) return undefined
  if (kinds.size > 1) return 'pick'
  return kinds.has('Button') ? 'buttons' : 'fields'
}

function hintOf({
  isFocused,
  isTyping,
  canScroll,
  picks,
}: {
  isFocused: boolean
  isTyping: boolean
  canScroll: boolean
  // What tab and enter pick in the pane, such as "buttons", or undefined for nothing.
  picks: string | undefined
}): string {
  if (!isFocused) return ` ${FOCUS_KEY} to use `
  if (isTyping) return ' enter submit · esc stop typing '
  const keys = [
    ...(canScroll ? ['↑↓ scroll'] : []),
    ...(picks === undefined ? [] : [`tab/enter ${picks}`]),
    'esc close',
    `${FOCUS_KEY} prompt`,
  ]
  return ` ${keys.join(' · ')} `
}

// A pane's frame: a side and a space each way across, and an edge above and below.
const FRAME_COLUMNS = 4
const FRAME_ROWS = 2
const CORNER_COLUMNS = 3

// `text` cut to fit an edge `width` wide, with the edge's line run before or after it.
function edged({
  text,
  width,
  end,
  isAfter,
}: {
  text: string
  width: number
  end: string
  isAfter: boolean
}): string {
  const kept = truncateToWidth(text, Math.max(0, width - FRAME_COLUMNS), end)
  const run = '─'.repeat(Math.max(0, width - CORNER_COLUMNS - visibleWidth(kept)))
  return isAfter ? `${kept}${run}` : `${run}${kept}`
}

// The scroll that brings the line the keyboard is on into view, the picked button's or the field's
// typed into, or `scroll` when it shows already.
function revealing({
  scroll,
  body,
  room,
  isTyping,
}: {
  scroll: number
  body: readonly string[]
  room: number
  isTyping: boolean
}): number {
  const mark = isTyping ? CURSOR_MARKER : PICK_MARK
  const at = body.findIndex((line) => line.includes(mark))
  if (at === -1 || (at >= scroll && at < scroll + room)) return scroll
  return at < scroll ? at : at - room + 1
}

interface DrawnPane {
  lines: string[]
  scroll: number
  room: number
}

function paneLines({
  pane,
  isFocused,
  width,
  height,
  scroll = 0,
  isRevealing = false,
  isTyping = false,
  paint,
}: {
  pane: PaneState
  isFocused: boolean
  width: number
  height?: number | undefined
  scroll?: number
  isRevealing?: boolean
  isTyping?: boolean
  paint: (hasKeys: boolean) => Paint
}): DrawnPane {
  if (width < FRAME_COLUMNS) return { lines: [], scroll: 0, room: 0 }
  const inner = width - FRAME_COLUMNS
  const look = paint(isFocused)
  const body = new PiLineRenderer(look).render(pane.body, inner)
  const room = height === undefined ? body.length : Math.max(1, height - FRAME_ROWS)
  const from = Math.max(
    0,
    Math.min(
      isRevealing || isTyping ? revealing({ scroll, body, room, isTyping }) : scroll,
      body.length - room,
    ),
  )
  const hint = hintOf({
    isFocused,
    isTyping,
    canScroll: body.length > room,
    picks: picksIn(pane.body),
  })
  const top = `╭─${edged({ text: ` ${pane.title} `, width, end: '…', isAfter: true })}╮`
  const bottom = `╰${edged({ text: hint, width, end: '', isAfter: false })}─╯`
  const tone = isFocused ? 'success' : undefined
  const side = look.border({ tone, text: '│' })
  const shown = body
    .slice(from, from + room)
    .map((line) => `${side} ${line}${' '.repeat(Math.max(0, inner - visibleWidth(line)))} ${side}`)
  const lines = [look.border({ tone, text: top }), ...shown, look.border({ tone, text: bottom })]
  return { lines, scroll: from, room }
}

const SCROLLS: readonly { key: KeyId; by: (room: number) => number }[] = [
  { key: 'up', by: () => -1 },
  { key: 'down', by: () => 1 },
  { key: 'pageUp', by: (room) => -room },
  { key: 'pageDown', by: (room) => room },
]

const PICKS: readonly { key: KeyId; by: number }[] = [
  { key: 'tab', by: 1 },
  { key: 'shift+tab', by: -1 },
]

// The key a pane's field goes by: its own key or hotkey, or else `at`, its place among the pane's
// fields, which buttons coming and going leave as it was.
const fieldKey = ({ input, at }: { input: InputNode; at: number }): string =>
  UiTree.inputKey(input, `field:${at}`)

// The fields among `inputs` that go by `key`, in order. Two fields in separate rows can share a key.
const fieldsKeyed = (inputs: readonly InputNode[], key: string): InputNode[] =>
  inputs.filter((input, at) => fieldKey({ input, at }) === key)

// A field's placeholder as its editor draws it, dim as the pane draws it.
const dimmed =
  (paint: Paint): ((text: string) => string) =>
  (text) =>
    paint.text({
      text,
      tone: 'dim',
      bold: false,
      color: undefined,
      background: undefined,
      href: undefined,
    })

export class PaneComponent implements Component {
  readonly #pane: PaneState
  readonly #isFocused: () => boolean
  readonly #height: () => number | undefined
  readonly #paint: (hasKeys: boolean) => Paint
  readonly #press: (button: ButtonNode) => void
  readonly #submit: (input: InputNode, value: string) => void
  readonly #close: () => void
  readonly #redraw: () => void
  #scroll = 0
  #room = 0
  // Which of the pane's buttons and fields the keyboard is on.
  #picked: number | undefined = undefined
  // The field typed into, by the key it goes by, and what it holds while it's typed into.
  // `nth` tells the field apart from others that share its key.
  #typing: { key: string; nth: number; editor: Editor } | undefined = undefined
  // True from a move of the keyboard to the render that scrolls its button into view.
  #isRevealing = false

  constructor({
    pane,
    isFocused,
    height,
    paint,
    press,
    submit,
    close,
    redraw,
  }: {
    pane: PaneState
    isFocused: () => boolean
    height: () => number | undefined
    paint: (hasKeys: boolean) => Paint
    press: (button: ButtonNode) => void
    submit: (input: InputNode, value: string) => void
    close: () => void
    redraw: () => void
  }) {
    this.#pane = pane
    this.#isFocused = isFocused
    this.#height = height
    this.#paint = paint
    this.#press = press
    this.#submit = submit
    this.#close = close
    this.#redraw = redraw
  }

  render(width: number): string[] {
    const typing = this.#typing
    const field = this.#pickTyped()
    const picked = this.#pickedControl()
    const drawn = paneLines({
      pane: this.#pane,
      isFocused: this.#isFocused(),
      width,
      height: this.#height(),
      scroll: this.#scroll,
      isRevealing: this.#isRevealing,
      isTyping: typing !== undefined,
      paint: (hasKeys) => ({
        ...this.#paint(hasKeys),
        ...(hasKeys && { picked }),
        ...(hasKeys &&
          typing !== undefined &&
          field !== undefined && {
            editing: { input: field, lines: (inner: number) => typing.editor.render(inner) },
          }),
      }),
    })
    this.#scroll = drawn.scroll
    this.#isRevealing = false
    this.#room = drawn.room
    return drawn.lines
  }

  handleInput(data: string): void {
    if (this.#pickTyped() !== undefined && this.#typing !== undefined) {
      this.#typing.editor.handleInput(data)
      this.#redraw()
      return
    }
    if (matchesKey(data, 'escape')) {
      this.#close()
      return
    }
    const control = matchesKey(data, 'enter') ? this.#pickedControl() : this.#hotkeyed(data)
    if (control === undefined) {
      if (this.#scrolled(data) || this.#moved(data)) this.#redraw()
      return
    }
    this.#act(control)
  }

  // Press `control`, a button, or start typing into it, a field.
  #act(control: ButtonNode | InputNode): void {
    if (control.kind === 'Button') {
      this.#press(control)
      return
    }
    this.#type(control)
    this.#redraw()
  }

  // Start typing into `input` from the text it holds, with the cursor after it.
  #type(input: InputNode): void {
    const inputs = UiTree.of(this.#pane.body).inputs()
    const key = fieldKey({ input, at: inputs.indexOf(input) })
    const nth = fieldsKeyed(inputs, key).indexOf(input)
    this.#typing = { key, nth, editor: this.#editorFor(input) }
  }

  // Enter submits what `input`'s editor holds, to the field the mod draws for it by then, and esc
  // stops typing.
  #editorFor(input: InputNode): Editor {
    const editor = new Editor({
      prompt: input.label ?? '',
      ...(input.placeholder !== undefined && { placeholder: input.placeholder }),
      placeholderStyle: dimmed(this.#paint(true)),
    })
    // Pasted, as pi's editor moves its cursor only as keys do: a paste leaves it after the text,
    // where `setValue` leaves it before.
    editor.handleInput(`\u001B[200~${input.value}\u001B[201~`)
    editor.focused = true
    editor.onSubmit = (value) => {
      const field = this.#stopTyping()
      if (field !== undefined) this.#submit(field, value)
      this.#redraw()
    }
    editor.onEscape = () => {
      this.#stopTyping()
      this.#redraw()
    }
    return editor
  }

  // Move the keyboard onto the field typed into, where the mod draws it now, and return that field.
  // Typing stops when the mod no longer draws the field, so the keys go back to the pane.
  #pickTyped(): InputNode | undefined {
    if (this.#typing === undefined) return undefined
    const { key, nth } = this.#typing
    const tree = UiTree.of(this.#pane.body)
    const field = fieldsKeyed(tree.inputs(), key)[nth]
    this.#picked = field === undefined ? undefined : tree.controls().indexOf(field)
    if (field === undefined) this.#typing = undefined
    return field
  }

  // Stop typing, with the keyboard left on the field typed into, and return that field, if the mod
  // still draws it.
  #stopTyping(): InputNode | undefined {
    const field = this.#pickTyped()
    this.#typing = undefined
    return field
  }

  #pickedControl(): ButtonNode | InputNode | undefined {
    return this.#picked === undefined
      ? undefined
      : UiTree.of(this.#pane.body).controls()[this.#picked]
  }

  #hotkeyed(data: string): ButtonNode | InputNode | undefined {
    return UiTree.of(this.#pane.body)
      .controls()
      .find(({ hotkey }) => hotkey !== undefined && isKeyId(hotkey) && matchesKey(data, hotkey))
  }

  #scrolled(data: string): boolean {
    const scroll = SCROLLS.find(({ key }) => matchesKey(data, key))
    if (scroll === undefined) return false
    // Held past either end at the next render, which knows how tall the body is.
    this.#scroll = Math.max(0, this.#scroll + scroll.by(this.#room))
    return true
  }

  // Tab moves the keyboard to the next of the pane's buttons and fields, shift+tab to the one before.
  #moved(data: string): boolean {
    const step = PICKS.find(({ key }) => matchesKey(data, key))?.by
    const count = UiTree.of(this.#pane.body).controls().length
    if (step === undefined || count === 0) return false
    const from = this.#picked ?? (step > 0 ? -1 : 0)
    this.#picked = (from + step + count) % count
    this.#isRevealing = true
    return true
  }

  // oxlint-disable-next-line eslint/class-methods-use-this -- pi's Component asks for it
  invalidate(): void {
    // Drawn afresh from the pane's state on every render, so there's nothing cached to drop.
  }
}
