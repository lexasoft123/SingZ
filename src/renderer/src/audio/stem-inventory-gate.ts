/** How long an analysis waits for the stems' RMS before it goes on without. */
export const INVENTORY_CEILING_MS = 45_000

/**
 * Who may read the song's stem inventory, and when.
 *
 * A progressive open (docs/DESKTOP-LANE-RESIDENCY.md) puts a guitar or piano
 * lane in the graph before its RMS is known, because only the RMS says whether
 * the lane is silent: the inventory the analyses read (`audibleIdsRef`) is
 * PROVISIONAL until that RMS arrives and the silent lane leaves it. An analysis
 * that captured the provisional inventory is calculated from a stem the app
 * then classifies as silent — and a key is stamped current and saved, so every
 * later (warm) open would adopt an answer the warm inventory would not give.
 * Playback and the ready state do not wait for this; the analyses that read
 * the inventory do.
 *
 * The gate knows one thing per song: which optional stems still owe their
 * RMS, and whether any of them never delivered it. It belongs to the newest
 * arm of the song's statistics (a stale arm ending must not open it) and a
 * song change releases every waiter, so each reaches its own `loadSeq` check.
 * A wait has a ceiling, like the prepare observer the scan itself waits on: a
 * scan stuck on a file that is still in the cloud must not hold the key for
 * ever, only the key's right to be saved (`settled` resolves `false`).
 */

interface Waiter {
  seq: number
  maxMs: number
  resolve: (exact: boolean) => void
  timer: ReturnType<typeof setTimeout> | null
}

export class StemInventoryGate {
  private seq = -1
  private owed = new Set<string>()
  private unmeasured = new Set<string>()
  private waiters: Waiter[] = []

  /**
   * The newest arm of `seq`'s statistics owes these stems' RMS. A re-arm of the
   * same song (a folder move) replaces what is owed and keeps the waiters; a
   * different song lets the previous song's waiters go.
   */
  expect(seq: number, ids: Iterable<string>): void {
    if (seq !== this.seq) this.unmeasured = new Set()
    this.seq = seq
    this.owed = new Set(ids)
    // Asked about again (a folder move re-measures what failed): worth waiting for again.
    for (const id of this.owed) this.unmeasured.delete(id)
    this.flush()
    // The scan these waiters are waiting on is the NEW one: its ceiling starts
    // now, not where the one it replaced was.
    for (const waiter of this.waiters) if (waiter.seq === seq) this.startTimer(waiter)
  }

  /** These stems' RMS arrived (`measured`) or their statistics failed (`failed`). */
  answer(seq: number, measured: Iterable<string>, failed: Iterable<string> = []): void {
    if (seq !== this.seq) return
    for (const id of measured) {
      this.owed.delete(id)
      this.unmeasured.delete(id)
    }
    for (const id of failed) {
      this.owed.delete(id)
      this.unmeasured.add(id)
    }
    this.flush()
  }

  /** The arm ended with every group answered: nothing more is owed. */
  release(seq: number): void {
    if (seq !== this.seq) return
    this.owed.clear()
    this.flush()
  }

  /** The song the arm belonged to is gone and nothing replaced the gate. */
  abandon(seq: number): void {
    if (seq !== this.seq) return
    this.owed.clear()
    this.seq = -1
    this.flush()
  }

  /** No song owns the gate any more: whoever waits on it is let go, and the next song starts clean. */
  reset(): void {
    this.owed.clear()
    this.unmeasured = new Set()
    this.seq = -1
    this.flush()
  }

  /**
   * Resolves once `seq`'s inventory is settled — at once when no optional
   * stem owes its RMS, or when `seq` is no longer the gate's song — with
   * whether the inventory is EXACT at that moment (see `exact`): the caller
   * keeps the answer with the inventory it read, because a later re-measure
   * can change it for the NEXT analysis but not for this one. It is the
   * caller's business to recheck its song afterwards. After `maxMs` it
   * resolves anyway, `false`: the stems still owed are given up on — for the
   * song and every analysis waiting on it, not for this one call — until a
   * scan answers them. A re-arm of the song starts the waiters' ceilings over.
   */
  settled(seq: number, maxMs = INVENTORY_CEILING_MS): Promise<boolean> {
    if (seq !== this.seq || this.owed.size === 0) return Promise.resolve(this.exact(seq))
    // A wait that already reached its ceiling is not started again by the next
    // analysis of the song (the beat block, then the neural mix, then the
    // combined pass's own request would add up to a ceiling each): until the
    // stems answer, everything still owed has been given up on.
    if ([...this.owed].every((id) => this.unmeasured.has(id))) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      const waiter: Waiter = { seq, maxMs, resolve, timer: null }
      this.waiters.push(waiter)
      this.startTimer(waiter)
    })
  }

  private startTimer(waiter: Waiter): void {
    if (waiter.timer !== null) clearTimeout(waiter.timer)
    waiter.timer = setTimeout(() => this.giveUp(waiter.seq), waiter.maxMs)
  }

  /**
   * A wait reached its ceiling: the song's stems still owed are given up on for
   * EVERY analysis waiting on them — one that started waiting later would
   * otherwise run on to a ceiling of its own — and for the next ones to ask.
   */
  private giveUp(seq: number): void {
    if (seq === this.seq) for (const id of this.owed) this.unmeasured.add(id)
    const going = this.waiters.filter((waiter) => waiter.seq === seq)
    this.waiters = this.waiters.filter((waiter) => waiter.seq !== seq)
    for (const waiter of going) {
      if (waiter.timer !== null) clearTimeout(waiter.timer)
      waiter.timer = null
      waiter.resolve(false)
    }
  }

  /**
   * False when an optional stem stayed unmeasured (its statistics failed): the
   * inventory is then the best known, not the settled one, and what is
   * calculated from it is shown but never stamped or saved.
   */
  exact(seq: number): boolean {
    return seq !== this.seq || this.unmeasured.size === 0
  }

  private flush(): void {
    const ready = this.waiters.filter((waiter) => waiter.seq !== this.seq || this.owed.size === 0)
    if (ready.length === 0) return
    this.waiters = this.waiters.filter((waiter) => !ready.includes(waiter))
    for (const waiter of ready) {
      if (waiter.timer !== null) clearTimeout(waiter.timer)
      waiter.resolve(this.exact(waiter.seq))
    }
  }
}
