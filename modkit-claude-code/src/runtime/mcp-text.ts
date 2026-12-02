/**
 * What `$.mcp.call` hands a plugin for an MCP answer over Claude Code's size cap.
 *
 * @module
 */

// The first line of the note `$.mcp.call` hands over in place of an answer over Claude Code's size
// cap, which it wrote to the file `path` names.
const SET_ASIDE =
  /^Error: result \([^)]*\) exceeds maximum allowed tokens\. Output has been saved to (?<path>[^\n]+)\.(?:\n|$)/u

// A file in the tool-results folder of the session `session`, where Claude Code keeps an answer it
// set aside for that session.
const KEPT = /[\\/](?<session>[^\\/]+)[\\/]tool-results[\\/][^\\/]+$/u

/**
 * The text of an MCP answer as `$.mcp.call` hands it over: the answer, or, for one over Claude Code's
 * size cap, Claude Code's note to the model on where it wrote it: `Error: result (89,039 characters
 * across 1 line) exceeds maximum allowed tokens. Output has been saved to <path>.`
 */
export class ClaudeMcpText {
  readonly #text: string

  constructor(text: string) {
    this.#text = text
  }

  /**
   * The file Claude Code wrote the answer to, when this is its note on an answer it set aside for
   * the session `sessionId`. Claude Code keeps those in the session's own tool-results folder. Text
   * that names a file anywhere else is an answer that reads like the note, and its file isn't read.
   */
  setAsidePath(sessionId: string): string | undefined {
    const path = SET_ASIDE.exec(this.#text)?.groups?.['path']
    if (path === undefined) return undefined
    return KEPT.exec(path)?.groups?.['session'] === sessionId ? path : undefined
  }
}
