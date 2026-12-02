import * as v from 'valibot'

import { primitive, type Component } from '../runtime/element.ts'
import { CallbackSchema } from '../runtime/schema.ts'

/** Resolved `Input` element with a fault-isolated `submit` callback. */
export interface InputNode {
  kind: 'Input'
  /** Explicit element `key`, which targets address the field by. */
  key?: string
  hotkey: string | undefined
  label: string | undefined
  placeholder: string | undefined
  value: string
  /** Invoke the field's `onSubmit` with `value`. Exceptions are reported and never thrown. */
  submit: (value: string) => Promise<void>
}

export interface InputProps {
  /** Single key that moves to the field while its pane has keyboard focus. */
  hotkey?: string
  /** Text drawn before the field. */
  label?: string
  /** Text drawn dim while the field is empty. */
  placeholder?: string
  /** The text the field holds when drawn. */
  value?: string
  /** Runs on Enter with the field's text. */
  onSubmit: (value: string) => unknown
}

/** One-line text field. Enter submits it, and hands the keys back to its pane's hotkeys. */
export const Input: Component<InputProps> = primitive({
  name: 'Input',
  schema: v.object({
    hotkey: v.optional(v.string()),
    label: v.optional(v.string()),
    placeholder: v.optional(v.string()),
    value: v.optional(v.string(), ''),
    onSubmit: CallbackSchema,
  }),
  node: ({ props, key, scope }) => ({
    kind: 'Input',
    ...(key !== undefined && { key }),
    hotkey: props.hotkey,
    label: props.label,
    placeholder: props.placeholder,
    value: props.value,
    submit: scope.action(props.onSubmit, 'submit'),
  }),
  text: ({ node }) => {
    const hotkey = node.hotkey === undefined ? '' : `[${node.hotkey}] `
    return `${hotkey}${node.label ?? ''}${node.value === '' ? (node.placeholder ?? '') : node.value}`
  },
})
