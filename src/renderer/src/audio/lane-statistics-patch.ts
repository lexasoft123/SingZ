import type { UITrack } from '../model'
import { SILENT_LANE_RMS, type LaneRead } from './lane-measure'

/** Stems the song only shows when they are not silent. */
export const OPTIONAL_STEMS: ReadonlySet<string> = new Set(['guitar', 'piano'])

export interface LaneStatisticsPatch {
  tracks: UITrack[]
  /** Optional stems the late RMS says are silent — gone from `tracks`. */
  silent: string[]
}

/**
 * What a group of late lane statistics does to the lanes on screen.
 *
 * A progressive open puts a lane up on its header (`measuring`: a flat line,
 * no envelope) and the drawing lands seconds later. This is the whole of what
 * landing means, kept pure so each guard can be pinned without a renderer:
 *
 *  - a lane is touched only if it is still `measuring` AND still at the path
 *    the statistics were measured at (`wanted`) — a lane that has been
 *    replaced, re-anchored or already filled in is left exactly as it is;
 *  - only `peaks`, `scale` and `envelope` move, and `measuring` clears: never
 *    a duration, an id or the lane list, which the prepared graph was adopted
 *    by and which the singer's mix hangs on;
 *  - with `hideSilent`, an optional stem (guitar, piano) whose RMS is under
 *    the silence threshold leaves the screen — a cold open kept it in the
 *    graph because only the RMS can say, and a warm one leaves it out up front;
 *  - a lane whose statistics failed (absent from `reads`) stays as it is.
 *
 * Returns the same `tracks` array when nothing changed, so a late group that
 * matches no lane costs no render.
 */
export function patchLaneStatistics(
  tracks: UITrack[],
  reads: ReadonlyMap<string, LaneRead>,
  wanted: ReadonlyMap<string, string>,
  hideSilent: boolean
): LaneStatisticsPatch {
  const silent: string[] = []
  let changed = false
  const next = tracks.flatMap((track) => {
    const read = track.measuring && track.sourcePath === wanted.get(track.id) ? reads.get(track.id) : undefined
    if (!read) return [track]
    changed = true
    if (hideSilent && OPTIONAL_STEMS.has(track.id) && read.rms < SILENT_LANE_RMS) {
      silent.push(track.id)
      return []
    }
    return [{ ...track, peaks: read.peaks, scale: read.scale, envelope: read.envelope, measuring: undefined }]
  })
  return { tracks: changed ? next : tracks, silent }
}

/**
 * Let go of the solo a lane leaves with.
 *
 * A cold open keeps a still-measuring guitar or piano in the graph, so the
 * singer can solo it before its RMS says it is silent. Hiding it removes it
 * from the screen — and with it the only control that could clear that solo —
 * while the engine still holds the lane, and the engine's `anySolo` is over
 * ITS lanes: every other lane would stay inaudible until the next open.
 * Only a soloed lane is touched: `setSolo` re-arms the prepare-ahead, and a
 * lane nobody soloed has nothing to release.
 *
 * Returns the lanes it released.
 */
export function releaseHiddenSolos(
  engine: { setSolo(id: string, solo: boolean): void },
  tracks: readonly Pick<UITrack, 'id' | 'solo'>[],
  hidden: readonly string[]
): string[] {
  const released = hidden.filter((id) => tracks.some((track) => track.id === id && track.solo))
  for (const id of released) engine.setSolo(id, false)
  return released
}
