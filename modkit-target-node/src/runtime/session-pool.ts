/** Keyed registry of {@link Disposable} sessions with deterministic teardown. */
export class SessionPool<Entry extends Disposable> implements Disposable {
  readonly #entries = new Map<string, Entry>()

  get(id: string): Entry | undefined {
    return this.#entries.get(id)
  }

  getOrCreate(id: string, create: () => Entry): Entry {
    // Map.prototype.getOrInsertComputed only exists from Node 26, and the emitted
    // bundle runs on whatever Node the host harness resolves.
    let entry: Entry | undefined = this.#entries.get(id)
    if (entry === undefined) {
      entry = create()
      this.#entries.set(id, entry)
    }
    return entry
  }

  values(): Entry[] {
    return this.#entries.values().toArray()
  }

  [Symbol.dispose](): void {
    for (const entry of this.#entries.values()) entry[Symbol.dispose]()
    this.#entries.clear()
  }
}
