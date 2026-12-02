/**
 * Translator from `@atuin/modkit` {@link UiNode} trees to Claude Code `h()` render nodes.
 *
 * Claude Code's `Text` element only accepts strings and inline elements (nested `Text`s and
 * `Link`s), so other children inside a `Text` or `Link` node are flattened via `textOf()`, while
 * bare strings and `Link`s outside a `Text` node are wrapped in one. Every emitted element receives
 * a deterministic key (`at.<index>`, or explicit `key` / `hotkey:<k>` on buttons).
 *
 * An `Img` is Claude Code's `Image` where the surface has one, the terminal's: Claude Code picks the
 * protocol, and draws the fallback as the `alt` where the terminal speaks none. Every other surface
 * refuses a tree holding an `Image`, so draws the fallback as text.
 *
 * An `Input` is Claude Code's `Input`. Claude Code gives a field no hotkey, so a field with a hotkey
 * is led by a button of that hotkey, which moves the ring onto the field. Claude Code draws that
 * button as `hotkey: label`, so its label is the field's label without a trailing colon. A submit
 * or Escape moves the ring back onto the button, so that the pane's other hotkeys answer again.
 *
 * Claude Code empties a field on a submit, and draws the field's value again only when it changes.
 * So each submit draws the field under a new key, and Claude Code shows the value the mod draws.
 *
 * @module
 */

import type { Elements, RenderNode } from 'claude-code'

import {
  textOf,
  UiTree,
  type ButtonNode,
  type ImgNode,
  type InputNode,
  type LinkNode,
  type StackNode,
  type TextNode,
  type Tone,
  type UiNode,
} from '@atuin/modkit-target/host'

function toneProps(tone: Tone): Readonly<Record<string, unknown>> {
  switch (tone) {
    case 'plain':
      return {}
    case 'dim':
      return { dimColor: true }
    case 'warning':
    case 'success':
    case 'error':
      break
  }
  return { color: tone }
}

function borderToneProps(tone: Tone | undefined): Readonly<Record<string, unknown>> {
  switch (tone) {
    case undefined:
    case 'plain':
      return {}
    case 'dim':
      return { borderDimColor: true }
    case 'warning':
    case 'success':
    case 'error':
      break
  }
  return { borderColor: tone }
}

const boxProps = (node: StackNode): Readonly<Record<string, unknown>> => ({
  flexDirection: node.kind === 'Column' ? 'column' : 'row',
  gap: node.gap,
  ...(node.border !== undefined && {
    borderStyle: node.border,
    ...borderToneProps(node.borderTone),
  }),
  ...(node.paddingX !== undefined && { paddingX: node.paddingX }),
  ...(node.paddingY !== undefined && { paddingY: node.paddingY }),
})

// The key of the button that leads the field of key `field`.
const leadKeyOf = (field: string): string => `${field}.hotkey`

// The key a field is drawn under after `submits` submits.
const drawnKeyOf = (field: string, submits: number): string =>
  submits === 0 ? field : `${field}~${submits}`

/**
 * Drawing modkit {@link UiNode} trees with the elements one Claude Code surface resolves, and
 * pressing their buttons through `press`, which runs on that surface's `$`.
 *
 * Claude Code holds a press or a submit until the promise `press` or `submit` returns settles, and
 * what the mod opens meanwhile is the person's. `focus` moves the surface's ring onto the element of
 * a key. `submits` counts the submits of the field of a key, which `submit` adds one to.
 */
export class Drawing {
  readonly #elements: Elements
  readonly #press: (button: ButtonNode) => Promise<void>
  readonly #submit: (submitted: { input: InputNode; key: string; value: string }) => Promise<void>
  readonly #focus: (key: string) => Promise<void>
  readonly #submits: (key: string) => number

  constructor({
    elements,
    press,
    submit,
    focus,
    submits,
  }: {
    elements: Elements
    press: (button: ButtonNode) => Promise<void>
    submit: (submitted: { input: InputNode; key: string; value: string }) => Promise<void>
    focus: (key: string) => Promise<void>
    submits: (key: string) => number
  }) {
    this.#elements = elements
    this.#press = press
    this.#submit = submit
    this.#focus = focus
    this.#submits = submits
  }

  /**
   * The key of the button leading the field of `nodes` that is drawn under `drawn`, when a hotkey
   * leads it. `submits` counts the submits of the field of a key, as the Drawing's own does.
   */
  static leadOf(
    nodes: readonly UiNode[],
    { drawn, submits }: { drawn: string | undefined; submits: (key: string) => number },
  ): string | undefined {
    // A field a hotkey leads goes by its own key or its hotkey, never by its place.
    const led = UiTree.of(nodes)
      .inputs()
      .find((input) => {
        const key = UiTree.inputKey(input, '')
        return input.hotkey !== undefined && drawnKeyOf(key, submits(key)) === drawn
      })
    return led === undefined ? undefined : leadKeyOf(UiTree.inputKey(led, ''))
  }

  /** Draw `nodes`, keying each by its position under `at`. */
  nodes(nodes: readonly UiNode[], at = 'n'): RenderNode[] {
    const elements = this.#elements
    return nodes.map((node, index): RenderNode => {
      const key = `${at}.${index}`
      return UiTree.visit(node, {
        string: (text) => h(elements.Text, { key }, text),
        text: (textNode) => this.#text(textNode, key),
        link: (linkNode) => h(elements.Text, { key }, this.#link(linkNode, `${key}.0`)),
        stack: (stack) =>
          h(elements.Box, { key, ...boxProps(stack) }, ...this.nodes(stack.children, key)),
        button: (button) => this.#button(button, key),
        input: (input) => this.#input(input, key),
        img: (img) => this.#image(img, key),
        markdown: (md) => h(elements.Markdown, { key, text: md.text }),
      })
    })
  }

  // What a `Text` or a `Link` holds: strings, and `Text`s and `Link`s as elements of their own.
  #inline(nodes: readonly UiNode[], key: string): RenderNode[] {
    return nodes.map((node, index) => {
      if (typeof node === 'string') return node
      switch (node.kind) {
        case 'Text':
          return this.#text(node, `${key}.${index}`)
        case 'Link':
          return this.#link(node, `${key}.${index}`)
        case 'Column':
        case 'Row':
        case 'Button':
        case 'Input':
        case 'Img':
        case 'Markdown':
          break
      }
      return textOf([node])
    })
  }

  #link(node: LinkNode, key: string): RenderNode {
    return h(this.#elements.Link, { key, href: node.href }, ...this.#inline(node.children, key))
  }

  #text(node: TextNode, key: string): RenderNode {
    const children = this.#inline(node.children, key)
    const props = {
      key,
      ...toneProps(node.tone),
      ...(node.color !== undefined && { color: node.color }),
      ...(node.background !== undefined && { backgroundColor: node.background }),
      ...(node.bold && { weight: 'bold' }),
    }
    return h(this.#elements.Text, props, ...children)
  }

  #image(node: ImgNode, key: string): RenderNode {
    const { Image, Text } = this.#elements
    if (Image === undefined) return h(Text, { key }, node.fallback)
    return h(Image, {
      key,
      source: { png: node.png.base64 },
      columns: node.columns,
      rows: node.rows,
      // Claude Code requires an alt, and takes a single space for none.
      alt: node.fallback === '' ? ' ' : node.fallback,
    })
  }

  #button(node: ButtonNode, key: string): RenderNode {
    return h(this.#elements.Button, {
      key: UiTree.buttonKey(node, key),
      label: textOf(node.children),
      plain: true,
      ...(node.hotkey !== undefined && { hotkey: node.hotkey }),
      onPress: async () => this.#press(node),
    })
  }

  #input(node: InputNode, key: string): RenderNode {
    const { Box, Button, Input } = this.#elements
    const inputKey = UiTree.inputKey(node, key)
    const leadKey = leadKeyOf(inputKey)
    const drawnKey = drawnKeyOf(inputKey, this.#submits(inputKey))
    const field = h(Input, {
      key: drawnKey,
      ...(node.hotkey === undefined && node.label !== undefined && { label: node.label }),
      ...(node.placeholder !== undefined && { placeholder: node.placeholder }),
      value: node.value,
      onSubmit: async (value: string) => {
        await this.#submit({ input: node, key: inputKey, value })
        if (node.hotkey !== undefined) await this.#focus(leadKey)
      },
    })
    if (node.hotkey === undefined) return field
    const lead = h(Button, {
      key: leadKey,
      label: (node.label ?? '').replace(/\s*:?\s*$/u, ''),
      plain: true,
      hotkey: node.hotkey,
      onPress: async () => this.#focus(drawnKey),
    })
    return h(Box, { key, flexDirection: 'row', gap: 1 }, lead, field)
  }
}
