import type { UITrack } from '../model'

/** A project folder that has moved: a rename, or an import that relocated it. */
export interface FolderMove {
  /** The folders the project's files were under before — whichever of them the lanes know it by. */
  from: readonly string[]
  /** The folder it is under now. */
  to: string
  /** The song file before and after, for the unsplit project's `original` lane. */
  songFrom?: string | null
  songTo?: string
  /** The added tracks' files in the new folder, as the move reports them. */
  custom?: readonly { id: string; file: string }[]
}

type MovableLane = Pick<UITrack, 'id' | 'sourcePath' | 'custom'>

/** One spelling per path for comparing: separators unified, a drive letter's case folded. */
function comparable(path: string): string {
  const unified = path.replace(/\\/g, '/').replace(/\/+$/, '')
  return /^[a-z]:\//i.test(unified) ? unified.toLowerCase() : unified
}

function rebased(path: string, from: string, to: string): string | null {
  const head = comparable(from)
  if (head === '' || !comparable(path).startsWith(`${head}/`)) return null
  const rest = path.slice(from.replace(/[\\/]+$/, '').length)
  return `${to.replace(/[\\/]+$/, '')}${rest}`
}

/**
 * Where each lane's file is now, for the lanes a folder move left stale.
 *
 * A lane moved with the folder when its path is under one of the old folders —
 * the stems, the unsplit song, a track added to the project, a backing vocal a
 * split wrote there — and it is rebased onto the new folder, which is exactly
 * what a rename or an import-move did to the file. A lane that reads a file
 * the move does not cover (a track still read from where it was added from, a
 * split's result not yet in the project) is left where it is, and so is a lane
 * already at its new path. Failing the prefix, an added track that reads its
 * own project copy, and the unsplit song, are found through what the move
 * reports.
 *
 * Returns only the lanes whose path changes, by id.
 */
export function relocatedLanePaths(lanes: readonly MovableLane[], move: FolderMove): Map<string, string> {
  const moved = new Map<string, string>()
  for (const lane of lanes) {
    const current = lane.sourcePath
    if (!current) continue
    let next: string | null = null
    for (const from of move.from) {
      next = rebased(current, from, move.to)
      if (next !== null) break
    }
    if (next === null && lane.custom && lane.custom.file === current) {
      next = move.custom?.find((c) => c.id === lane.id)?.file ?? null
    }
    if (next === null && lane.id === 'original' && move.songFrom && move.songTo && current === move.songFrom) {
      next = move.songTo
    }
    if (next !== null && next !== current) moved.set(lane.id, next)
  }
  return moved
}

/**
 * The lanes with their paths moved (`sourcePath`, and an added track's own
 * `custom.file`, which is the same file), the same array when none was.
 */
export function relocateTracks(tracks: UITrack[], moved: ReadonlyMap<string, string>): UITrack[] {
  if (moved.size === 0) return tracks
  let changed = false
  const next = tracks.map((track) => {
    const path = moved.get(track.id)
    if (!path || track.sourcePath === path) return track
    changed = true
    return {
      ...track,
      sourcePath: path,
      ...(track.custom && track.custom.file === track.sourcePath ? { custom: { ...track.custom, file: path } } : {})
    }
  })
  return changed ? next : tracks
}
