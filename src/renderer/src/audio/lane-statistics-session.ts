import type { UITrack } from '../model'
import { measureLaneStatistics, type LaneEntry, type LaneMeasureHost, type LaneRead } from './lane-measure'
import { relocatedLanePaths, relocateTracks, type FolderMove } from './lane-relocation'
import { OPTIONAL_STEMS, patchLaneStatistics } from './lane-statistics-patch'
import { StemInventoryGate } from './stem-inventory-gate'

/** How long the open's statistics scans wait for the graph's own prepare. */
export const STATISTICS_PREPARE_WAIT_MS = 15_000

/** What the session asks of the engine. */
export interface LaneStatisticsEngine {
  nativeAheadSettled(maxMs: number): Promise<void>
  /** Resolves once the engine has ACCEPTED the solo; rejects when it could not. */
  setSoloAccepted(id: string, solo: boolean): Promise<void>
  getTrackStates(): readonly { id: string; solo: boolean }[]
  /** The file each of the engine's lanes reads — hidden ones included. */
  lanePaths(): ReadonlyMap<string, string>
  relocateLanePaths(paths: ReadonlyMap<string, string>): void
}

export interface LaneStatisticsHost {
  measure: LaneMeasureHost
  engine: LaneStatisticsEngine
  /** The open song's sequence number. */
  loadSeq(): number
  /** The lanes as they are now. */
  tracks(): UITrack[]
  setTracks(update: (tracks: UITrack[]) => UITrack[]): void
  /** These optional stems are silent: they leave the analyses' inventory. */
  dropFromInventory(ids: readonly string[]): void
  /** These lanes were left off the screen as silent. */
  onHidden(ids: string[]): void
  /** These silent lanes stayed on screen: the engine would not let go of their solo. */
  onSoloStuck(ids: string[], error: unknown): void
  warn(message: string, error: unknown): void
}

/**
 * The statistics a progressive open left owed, from arrival to hand-off.
 *
 * One session per window. It measures the lanes still on their headers once
 * the graph is prepared, and lands each group as a guarded patch; and it owns
 * the three things that landing touches, which is why they live together:
 *
 *  - the stem INVENTORY the analyses read: a silent optional stem leaves it
 *    when its RMS arrives, and `inventory.settled(seq)` lets an analysis wait
 *    until every pending optional stem has answered (StemInventoryGate);
 *  - the SOLO a hidden lane would leave behind: the engine's `anySolo` is over
 *    its own lanes, so a hidden but soloed lane silences every other lane.
 *    A soloed silent lane stays on screen — with the only control that can
 *    clear its solo — until the engine has accepted the unsolo; if the engine
 *    cannot, it stays, drawn, and the singer is told;
 *  - the PATHS of lanes whose folder moves while their statistics are pending
 *    (`relocate`): measuring a path that is gone would leave the lane on its
 *    placeholder for good.
 *
 * Every arm is guarded by the song (`loadSeq`) and by its own generation: a
 * relocation re-arms the song WITHOUT moving `loadSeq`, which would retire
 * every other in-flight analysis for nothing, and the older arm's results are
 * dropped by the generation instead.
 */
export class LaneStatisticsSession {
  readonly inventory = new StemInventoryGate()
  private generation = 0
  private hideSilent = false
  /** What the song still owes, by lane: where it is read and which group it is in. */
  private owes = new Map<string, { path: string; group: number }>()
  /** The song `owes` belongs to: another song's ledger is not this one's to re-arm. */
  private owesSeq = -1
  /** How often the singer changed each lane's solo: see `noteUserSolo`. */
  private soloRevisions = new Map<string, number>()

  constructor(
    private readonly host: LaneStatisticsHost,
    private readonly prepareWaitMs = STATISTICS_PREPARE_WAIT_MS
  ) {}

  /**
   * Measure these lanes' statistics — a group at a time, behind the graph's
   * prepare — and land them. `hideSilent` lets a silent guitar or piano leave
   * the screen and the inventory (a cold open keeps one in the graph because
   * only the RMS can say).
   */
  arm(seq: number, groups: LaneEntry[][], hideSilent: boolean): void {
    const generation = ++this.generation
    this.hideSilent = hideSilent
    // A different song's solos are not this song's (the ids of its added tracks
    // never repeat); a re-arm of the same song — a folder move — keeps them.
    if (seq !== this.owesSeq) this.soloRevisions.clear()
    this.owesSeq = seq
    this.owes = new Map(groups.flatMap((group, index) => group.map((lane) => [lane.id, { path: lane.path, group: index }] as const)))
    const wanted = new Map([...this.owes].map(([id, owed]) => [id, owed.path]))
    // Set before anything can analyse: an analysis of this song waits here.
    this.inventory.expect(seq, hideSilent ? [...wanted.keys()].filter((id) => OPTIONAL_STEMS.has(id)) : [])
    if (wanted.size === 0) return
    const current = (): boolean => this.isCurrent(seq, generation)
    void measureLaneStatistics(groups, this.host.measure, {
      after: this.host.engine.nativeAheadSettled(this.prepareWaitMs),
      isCurrent: current,
      onGroup: (reads, errors) => {
        void this.land(seq, generation, wanted, hideSilent, reads, errors)
          .catch((error: unknown) => this.host.warn('lane statistics could not be landed:', error))
      }
    })
      // Every group has answered, or the song has gone. Only the newest arm of
      // the song may open the gate; a stale one ending says nothing.
      .then(() => this.finish(seq, generation))
      .catch((error: unknown) => {
        this.host.warn('lane statistics scan failed:', error)
        this.finish(seq, generation)
      })
  }

  private finish(seq: number, generation: number): void {
    if (seq !== this.host.loadSeq()) this.inventory.abandon(seq)
    else if (generation === this.generation) this.inventory.release(seq)
  }

  /**
   * The project's folder moved under the open song: where each lane's file is
   * now, for EVERY lane the engine reads — the rows on screen and the ones it
   * no longer shows. A silent guitar or piano leaves the screen but not the
   * graph, and Play and the next prepare still read it from where it was.
   */
  follow(move: FolderMove): void {
    const onScreen = this.host.tracks()
    const shown = new Set(onScreen.map((track) => track.id))
    const hidden = [...this.host.engine.lanePaths()]
      .filter(([id]) => !shown.has(id))
      .map(([id, sourcePath]) => ({ id, sourcePath }))
    this.relocate(relocatedLanePaths([...onScreen, ...hidden], move))
  }

  /**
   * The open song is gone — deleted, or closed with nothing opened in its
   * place — and nothing will arm again to replace what it left here: the scans
   * and unsolos in flight land nowhere, the owed statistics and the singer's
   * solo revisions are dropped, and whoever waits on its inventory is let go.
   */
  retire(): void {
    this.generation++
    this.owes.clear()
    this.owesSeq = -1
    this.soloRevisions.clear()
    this.inventory.reset()
  }

  /**
   * The singer changed a lane's solo. Called synchronously by whoever takes the
   * click, before the engine has been asked: the engine's answer arrives
   * later, so `unsolo` cannot tell from the engine alone that the singer's
   * request is still queued behind its own.
   */
  noteUserSolo(id: string): void {
    this.soloRevisions.set(id, (this.soloRevisions.get(id) ?? 0) + 1)
  }

  /**
   * The project's folder moved under the open song (a rename, an import that
   * relocated it): `moved` is each lane's new path, by id — all of the engine's
   * lanes (see `follow`), of which the rows on screen and the ones still owed
   * their statistics are the parts this acts on. The lanes and the
   * engine are pointed at the new files in one step, the scans still owed are
   * dropped (they were asked about files that are gone), and what is still
   * unmeasured is asked about again at the new paths. `loadSeq` stays: the song
   * is the same song, and every analysis in flight belongs to it.
   */
  relocate(moved: ReadonlyMap<string, string>): void {
    if (moved.size === 0) return
    this.host.engine.relocateLanePaths(moved)
    this.host.setTracks((tracks) => relocateTracks(tracks, moved))
    const present = new Set(this.host.tracks().map((track) => track.id))
    const groups = new Map<number, LaneEntry[]>()
    for (const [id, owed] of this.owesSeq === this.host.loadSeq() ? this.owes : []) {
      if (!present.has(id)) continue
      const entries = groups.get(owed.group) ?? []
      entries.push({ id, path: moved.get(id) ?? owed.path })
      groups.set(owed.group, entries)
    }
    this.arm(
      this.host.loadSeq(),
      [...groups].sort(([a], [b]) => a - b).map(([, entries]) => entries),
      this.hideSilent
    )
  }

  private isCurrent(seq: number, generation: number): boolean {
    return seq === this.host.loadSeq() && generation === this.generation
  }

  private soloed(id: string): boolean {
    return (
      this.host.tracks().some((track) => track.id === id && track.solo) ||
      this.host.engine.getTrackStates().some((state) => state.id === id && state.solo)
    )
  }

  /** One group's statistics, from the scan to the screen and the inventory. */
  private async land(
    seq: number,
    generation: number,
    wanted: ReadonlyMap<string, string>,
    hideSilent: boolean,
    reads: Map<string, LaneRead>,
    errors: Map<string, unknown>
  ): Promise<void> {
    for (const [id, error] of errors) this.host.warn(`lane statistics unavailable for ${id}:`, error)
    if (!this.isCurrent(seq, generation)) return
    // Which lanes this group says are silent, from the lanes as they are now.
    const { silent } = patchLaneStatistics(this.host.tracks(), reads, wanted, hideSilent)
    // A silent lane that is soloed is not hidden yet: see `unsolo`.
    const soloed = new Set(silent.filter((id) => this.soloed(id)))
    this.host.setTracks((tracks) => patchLaneStatistics(tracks, reads, wanted, hideSilent, soloed).tracks)
    for (const id of reads.keys()) if (!soloed.has(id) && this.owes.get(id)?.path === wanted.get(id)) this.owes.delete(id)
    // The inventory follows the RMS alone, never whether the row could be
    // hidden: the analyses wait for exactly this, not for the engine's reply.
    this.host.dropFromInventory(silent)
    const optional = (ids: Iterable<string>): string[] => (hideSilent ? [...ids].filter((id) => OPTIONAL_STEMS.has(id)) : [])
    this.inventory.answer(seq, optional(reads.keys()), optional(errors.keys()))
    const hidden = silent.filter((id) => !soloed.has(id))
    if (hidden.length > 0) this.host.onHidden(hidden)
    if (soloed.size > 0) await this.unsolo(seq, generation, [...soloed], reads, wanted)
  }

  /**
   * Hide silent lanes that carry a solo — once the engine has let go of it.
   *
   * The engine's `anySolo` is over its own lanes, so a lane hidden while still
   * soloed would silence every other lane with no control left to clear it
   * (the Unsolo All button lists only the lanes on screen). So the unsolo is
   * AWAITED, and the lane is hidden only if the engine now says it is not
   * soloed — and the song, the arm and the lane's path are all still the ones
   * the statistics were measured for. A lane the engine would not release, or
   * that the singer soloed again meanwhile, stays on screen with its drawing
   * and its solo showing, where the singer can clear it.
   */
  private async unsolo(
    seq: number,
    generation: number,
    ids: string[],
    reads: Map<string, LaneRead>,
    wanted: ReadonlyMap<string, string>
  ): Promise<void> {
    // Taken before the engine is asked, in the tick that decided to ask.
    const revisions = new Map(ids.map((id) => [id, this.soloRevisions.get(id) ?? 0]))
    const results = await Promise.all(
      ids.map((id) => this.host.engine.setSoloAccepted(id, false).then(() => null, (error: unknown) => ({ error })))
    )
    // A newer arm owns these lanes now (and asks about them again).
    if (!this.isCurrent(seq, generation)) return
    const states = new Map(this.host.engine.getTrackStates().map((state) => [state.id, state.solo]))
    const released: string[] = []
    const kept: string[] = []
    const rejected: string[] = []
    // The singer changed the solo after this release began: their request may
    // still be queued behind it, so what the engine reports now is not the
    // lane's last word. Hidden, the lane could take that solo later with no
    // control left to clear it — the singer's choice stays on screen.
    const touched = new Set(ids.filter((id) => (this.soloRevisions.get(id) ?? 0) !== revisions.get(id)))
    let failure: unknown
    ids.forEach((id, index) => {
      const result = results[index]
      if (result === null && states.get(id) !== true && !touched.has(id)) released.push(id)
      else kept.push(id)
      if (result !== null) {
        rejected.push(id)
        failure ??= result.error
      }
    })
    const only = (list: string[]): Map<string, LaneRead> => new Map(list.map((id) => [id, reads.get(id)!]))
    for (const id of ids) if (this.owes.get(id)?.path === wanted.get(id)) this.owes.delete(id)
    if (released.length > 0) {
      this.host.setTracks((tracks) => patchLaneStatistics(tracks, only(released), wanted, true).tracks)
      this.host.onHidden(released)
    }
    if (kept.length > 0) {
      const stillSoloed = new Set(kept.filter((id) => states.get(id) === true && !touched.has(id)))
      this.host.setTracks((tracks) =>
        patchLaneStatistics(tracks, only(kept), wanted, false).tracks.map((track) =>
          stillSoloed.has(track.id) && !track.solo ? { ...track, solo: true } : track
        )
      )
      // Only the lanes the engine refused: one the singer soloed again is theirs.
      if (rejected.length > 0) this.host.onSoloStuck(rejected, failure)
    }
  }
}
