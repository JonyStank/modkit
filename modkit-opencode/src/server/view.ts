import {
  textOf,
  UiTree,
  type ButtonNode,
  type CommandView,
  type InputNode,
  type UiNode,
} from '@atuin/modkit-target/host'

import type { NodeJson, PaneJson, ViewJson } from '../contract.ts'

export interface OpenPane {
  id: string
  title: string
  body: readonly UiNode[]
}

// The buttons and fields a view draws, by the ids it gives them.
interface Controls {
  buttons: Map<string, ButtonNode>
  inputs: Map<string, InputNode>
}

// Where a walk of the nodes is, and the controls it found so far.
interface Walk extends Controls {
  at: string
}

/** Serialized opencode {@link ViewJson} paired with lookup tables of its buttons and fields. */
export class OpencodeView {
  readonly #json: ViewJson
  readonly #controls: Controls

  private constructor({ json, controls }: { json: ViewJson; controls: Controls }) {
    this.#json = json
    this.#controls = controls
  }

  /** Empty view rendered before a session mounts. */
  static readonly EMPTY: OpencodeView = new OpencodeView({
    json: { statuses: [], panes: [], commands: [] },
    controls: { buttons: new Map(), inputs: new Map() },
  })

  /** Serialize rendered statuses, open panes, and commands into an {@link OpencodeView}. */
  static render({
    statuses,
    open,
    commands,
  }: {
    statuses: readonly (readonly UiNode[])[]
    open: readonly OpenPane[]
    commands: readonly Pick<CommandView, 'name' | 'description'>[]
  }): OpencodeView {
    const controls: Controls = { buttons: new Map(), inputs: new Map() }
    const json: ViewJson = {
      statuses: statuses.map((status, index) =>
        OpencodeView.#nodesJson(status, { ...controls, at: `status${index}` }),
      ),
      panes: open.map((pane): PaneJson => ({
        id: pane.id,
        title: pane.title,
        body: OpencodeView.#nodesJson(pane.body, { ...controls, at: `pane-${pane.id}` }),
      })),
      commands: commands.map(({ name, description }) => ({ name, description })),
    }
    return new OpencodeView({ json, controls })
  }

  get json(): ViewJson {
    return this.#json
  }

  button(id: string): ButtonNode | undefined {
    return this.#controls.buttons.get(id)
  }

  input(id: string): InputNode | undefined {
    return this.#controls.inputs.get(id)
  }

  static #nodesJson(nodes: readonly UiNode[], walk: Walk): NodeJson[] {
    return nodes.map((node, index) =>
      OpencodeView.#nodeJson({ node, here: `${walk.at}.${index}`, walk }),
    )
  }

  static #nodeJson({ node, here, walk }: { node: UiNode; here: string; walk: Walk }): NodeJson {
    const children = (nodes: readonly UiNode[]): NodeJson[] =>
      OpencodeView.#nodesJson(nodes, { ...walk, at: here })
    return UiTree.visit<NodeJson>(node, {
      string: (text) => text,
      text: (textNode) => ({
        kind: 'Text',
        tone: textNode.tone,
        bold: textNode.bold,
        ...(textNode.color !== undefined && { color: textNode.color }),
        ...(textNode.background !== undefined && { background: textNode.background }),
        children: children(textNode.children),
      }),
      link: (linkNode) => ({
        kind: 'Link',
        href: linkNode.href,
        children: children(linkNode.children),
      }),
      stack: (stack) => ({
        kind: stack.kind,
        gap: stack.gap,
        ...(stack.border !== undefined && { border: stack.border }),
        ...(stack.borderTone !== undefined && { borderTone: stack.borderTone }),
        ...(stack.paddingX !== undefined && { paddingX: stack.paddingX }),
        ...(stack.paddingY !== undefined && { paddingY: stack.paddingY }),
        children: children(stack.children),
      }),
      button: (button) => OpencodeView.#buttonJson({ node: button, here, walk }),
      input: (input) => OpencodeView.#inputJson({ node: input, here, walk }),
      img: ({ png, columns, rows, fallback }) => ({
        kind: 'Img',
        png: png.base64,
        columns,
        rows,
        fallback,
      }),
      markdown: (md) => ({ kind: 'Markdown', text: md.text }),
    })
  }

  // The id of the control `name` names at `here`, which a press or a submit names it by.
  static #idOf({
    name,
    here,
    at,
    taken,
  }: {
    name: string
    here: string
    at: string
    taken: ReadonlyMap<string, unknown>
  }): string {
    const named = `${at.split('.')[0] ?? at}:${name}`
    // Two controls of one pane may share a key or a hotkey, as in separate lists; the later one is
    // told apart by where it is.
    return taken.has(named) ? `${named}@${here}` : named
  }

  static #inputJson({
    node,
    here,
    walk: { at, inputs },
  }: {
    node: InputNode
    here: string
    walk: Walk
  }): NodeJson {
    const id = OpencodeView.#idOf({ name: UiTree.inputKey(node, here), here, at, taken: inputs })
    inputs.set(id, node)
    return {
      kind: 'Input',
      id,
      ...(node.hotkey !== undefined && { hotkey: node.hotkey }),
      ...(node.label !== undefined && { label: node.label }),
      ...(node.placeholder !== undefined && { placeholder: node.placeholder }),
      value: node.value,
    }
  }

  static #buttonJson({
    node,
    here,
    walk: { at, buttons },
  }: {
    node: ButtonNode
    here: string
    walk: Walk
  }): NodeJson {
    const id = OpencodeView.#idOf({ name: UiTree.buttonKey(node, here), here, at, taken: buttons })
    buttons.set(id, node)
    return {
      kind: 'Button',
      id,
      label: textOf(node.children),
      ...(node.hotkey !== undefined && { hotkey: node.hotkey }),
    }
  }
}
