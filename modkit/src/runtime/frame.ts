import type { Harness, Store, Stored } from '../harness/types.ts'
import type { Query } from '../ui/hooks/query.ts'
import type { Images } from '../ui/img.ts'
import type { Callback } from './schema.ts'

export interface QueryRegistration {
  query: Query<unknown, unknown>
  key: string | undefined
  input: unknown
}

/** Runtime services supplied to components and hooks during a single render pass. */
export interface RenderScope {
  readonly harness: Harness
  readonly store: Store
  /** The PNGs the mod's build embeds, which its `Img`s draw. */
  readonly images: Images
  /** Persist `stored` under `key` and trigger a re-render. */
  write: (change: { key: string; stored: Stored }) => void
  /**
   * Wrap a handler of the person's interactions, a button's `onPress` or a field's `onSubmit`, so
   * what it throws is reported to the adapter in `phase` instead of thrown.
   */
  action: (handler: Callback, phase: 'press' | 'submit') => (input: unknown) => Promise<void>
  query: (registration: QueryRegistration) => void
  refresh: (id: string) => Promise<void>
}

/** Active component execution frame exposed to hooks via {@link activeFrame}. */
export interface Frame {
  readonly scope: RenderScope
  readonly component: string
}

const frames: Frame[] = []

/** Run `fn` with `frame` pushed onto the active render stack, popping it on exit. */
export function withFrame<T>(frame: Frame, fn: () => T): T {
  frames.push(frame)
  try {
    return fn()
  } finally {
    frames.pop()
  }
}

/**
 * Return the innermost active render {@link Frame}.
 *
 * @throws {Error} If called outside of a component render (`hook` names the caller in the error).
 */
export function activeFrame(hook: string): Frame {
  const frame = frames.at(-1)
  if (frame === undefined) throw new Error(`${hook} runs only while a component renders`)
  return frame
}

/** Return `true` while a component render is on the call stack. */
export const isRendering = (): boolean => frames.length > 0
