import { canonicalFilePath } from './file-path'
import { app } from 'electron'
import { driveProjectsRoot, isDriveProject } from './drive-storage'
import { sanitizeSongVolume } from '../shared/song-volume'
import { t } from '../shared/i18n'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readdirSync } from 'node:fs'
import { access, cp, copyFile, lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import {
  STEMS,
  STEMS_6,
  type CloudRoot,
  type CustomTrack,
  type ImportResult,
  type ProjectGraphHash,
  type ProjectGraphReadResult,
  type ProjectGraphWriteResult,
  type ProjectInfo,
  type ProjectListItem,
  type ProjectSettings,
  type StemName6
} from '../shared/types'
import {
  GRAPH_DOCUMENT_FORMAT,
  MAX_GRAPH_DOCUMENT_TEXT_BYTES,
  parseGraphDocument,
  serializeGraphDocument
} from '../shared/graph-document'
import { customTrackPath } from '../shared/custom-track-path'
import {
  MAX_LANES as WAVEFORM_MAX_LANES,
  POLICY as WAVEFORM_POLICY,
  VERSION as WAVEFORM_VERSION,
  isCurrentWaveformEnvelopeEntry,
  parseWaveformEnvelopeEntry,
  type CurrentWaveformEnvelopeEntry,
  type StoredWaveformEnvelopeEntry
} from '../shared/waveform-envelope-cache'
import { wavToFlac } from './flac'
import { log } from './log'
import { describeProject } from './project-state'
import { markLibraryDirty, markProjectDirty, withDirty } from './sync-dirty'
import { allowRoot, stemsRoot } from './media'
import { hashFile } from './separation'
import { isIssuedLead } from './vocal-separation'
import { readSettings, writeSettingsStrict } from './settings'
import { AUDIO_EXT } from './source'
import { readAudioDurationSec } from './audio-header-duration'
import { productProfileDir } from '../shared/product-identity'

function defaultProjectsRoot(): string {
  return join(app.getPath('documents'), productProfileDir(process.env.SINGZ_SURFACE))
}

function legacyProjectsRoot(): string {
  return join(app.getPath('music'), productProfileDir(process.env.SINGZ_SURFACE))
}

/**
 * User-visible project library: ~/Documents/SingZ (Desktop) or
 * ~/Documents/SingZ Box (Box), relocatable in settings.json to a cloud-synced
 * folder. Explicitly configured roots may be shared between products.
 */
export function projectsRoot(): string {
  const custom = readSettings().projectsRoot
  if (custom && existsSync(custom)) return canonicalFilePath(custom)
  return canonicalFilePath(defaultProjectsRoot())
}

/**
 * Does this project folder sit inside the library root? Copied, shared and
 * other-machine folders open fine from anywhere, but they are not ours to
 * reorganise: they save and rename where they are until the user imports them.
 */
export function inLibrary(dir: string): boolean {
  const root = canonicalFilePath(projectsRoot())
  dir = canonicalFilePath(dir)
  return dir === root || dir.startsWith(root.endsWith(sep) ? root : root + sep)
}

/** Cloud-synced folders present on this machine, with product-local proposals. */
export function listCloudRoots(): CloudRoot[] {
  const home = app.getPath('home')
  const candidates: { label: string; base: string }[] = [
    { label: 'iCloud Drive', base: join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs') },
    { label: 'iCloud Drive', base: join(home, 'iCloudDrive') },
    { label: 'OneDrive', base: process.env.OneDrive ?? join(home, 'OneDrive') },
    { label: 'Google Drive', base: 'G:/My Drive' },
    { label: 'Google Drive', base: join(home, 'Google Drive') }
  ]
  // Modern Google Drive on macOS mounts under ~/Library/CloudStorage/GoogleDrive-<account>/
  try {
    const cloudStorage = join(home, 'Library', 'CloudStorage')
    for (const entry of readdirSync(cloudStorage)) {
      if (entry.startsWith('GoogleDrive-')) {
        candidates.push({ label: 'Google Drive', base: join(cloudStorage, entry, 'My Drive') })
      }
    }
  } catch {
    // no CloudStorage dir (non-mac or none mounted)
  }
  const seen = new Set<string>()
  const out: CloudRoot[] = []
  for (const c of candidates) {
    if (!existsSync(c.base) || seen.has(c.label)) continue
    seen.add(c.label)
    out.push({ label: c.label, path: join(c.base, productProfileDir(process.env.SINGZ_SURFACE)) })
  }
  return out
}

export function getStorage(): { root: string; isDefault: boolean; cloud: CloudRoot[] } {
  const root = projectsRoot()
  return {
    root,
    isDefault: root === defaultProjectsRoot(),
    cloud: listCloudRoots()
  }
}

/**
 * Move the library to a new folder (null = back to the product's Documents folder).
 * Existing projects are copied (never deleted) so a half-synced cloud folder
 * can't lose anything; collisions keep whatever the target already has.
 */
export async function setProjectsRoot(
  path: string | null
): Promise<{ ok: true; root: string; copied: number } | { ok: false; error: string }> {
  try {
    const oldRoot = projectsRoot()
    const newRoot = path ?? defaultProjectsRoot()
    if (newRoot === oldRoot) return { ok: true, root: newRoot, copied: 0 }
    await mkdir(newRoot, { recursive: true })
    let copied = 0
    if (existsSync(oldRoot)) {
      for (const entry of await readdir(oldRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const src = join(oldRoot, entry.name)
        const dst = join(newRoot, entry.name)
        if (!(await exists(join(src, 'project.json'))) || (await exists(dst))) continue
        await cp(src, dst, { recursive: true })
        copied++
        log('app', `project copied to new library: ${entry.name}`)
      }
    }
    writeSettingsStrict({ projectsRoot: path ?? undefined }, { durable: true })
    // the sync's whole scope moved; nothing about the old marks still applies
    markLibraryDirty('library moved')
    log('app', `project library is now ${newRoot}${copied ? ` (${copied} copied over)` : ''}`)
    return { ok: true, root: newRoot, copied }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** Migrate only the active product's pre-0.2.4 library, never Desktop's into Box. */
export async function migrateProjects(): Promise<void> {
  const legacy = legacyProjectsRoot()
  if (!(await exists(legacy))) return
  try {
    if (!(await exists(projectsRoot()))) {
      await rename(legacy, projectsRoot())
      markLibraryDirty('legacy library migrated')
      log('app', `moved project library ${legacy} → ${projectsRoot()}`)
      return
    }
    // both exist: move over what doesn't collide, leave the rest in place
    for (const entry of await readdir(legacy, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dest = join(projectsRoot(), entry.name)
      if (await exists(dest)) continue
      await rename(join(legacy, entry.name), dest)
      markProjectDirty(dest, 'legacy library migrated')
      log('app', `moved project "${entry.name}" to ${projectsRoot()}`)
    }
  } catch (err) {
    log('app', `project migration failed: ${err instanceof Error ? err.message : String(err)}`, 'warn')
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/**
 * One writer at a time per project folder.
 *
 * Saving a project runs for seconds (six stems through the FLAC encoder), and
 * renaming it moves the folder out from under whatever else is mid-write. Let
 * those two interleave and the library grows a project nobody asked for: the
 * save's `mkdir` recreates the folder the rename just moved away, and the rest
 * of the save fills the ghost with a fresh copy of the stems from the splitter
 * cache. Queued rather than refused — every one of these operations is
 * something the singer asked for, and they all still happen, in order.
 */
const projectWriters = new Map<string, Promise<unknown>>()

function withProjectLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  dir = canonicalFilePath(dir)
  const queue = projectWriters.get(dir) ?? Promise.resolve()
  // the tail runs whether the one before it resolved or threw — a failed save
  // must not wedge every later write to that folder
  const run = queue.then(fn, fn)
  const tail = run.catch(() => undefined)
  projectWriters.set(dir, tail)
  void tail.then(() => {
    if (projectWriters.get(dir) === tail) projectWriters.delete(dir)
  })
  return run
}

/**
 * The folder name a project gets from its song's name. The phones mirror it
 * exactly (ProjectPaths.kt, ProjectPaths.swift), and one table holds all of
 * them: tests/shared/project-name-cases.json.
 */
export function safeName(name: string): string {
  const cleaned = name
    // strip only real audio extensions — "Mr. Crowley" must keep its second half
    .replace(/\.(mp3|wav|flac|m4a|aac|ogg|oga|opus|aif|aiff)$/i, '')
    .replace(/[/\\:*?"<>|]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    // No leading dot. Such a folder is hidden — from Finder here, and from the
    // iPhone's listing of a shared library, which skips hidden entries — and a
    // song file named "...mp3" arrives as "..", which as a folder name is not
    // in the library at all: the save wrote into the library's PARENT. Dots
    // and spaces go in one pass: dots-then-trim leaves ". . x" at ". x".
    .replace(/^[\s.]+/, '')
    .trim()
  return cleaned || 'Untitled song'
}

type StoredProjectSettings = ProjectSettings & Record<string, unknown>

export interface ProjectFile {
  [key: string]: unknown
  /** 1 = WAV stems (pre-0.7), 2 = FLAC stems (~4x smaller, cloud-friendly). */
  version: 1 | 2
  name: string
  songFile: string
  savedAt: string
  settings: StoredProjectSettings
  /** md5 of every file in stems/ — Drive sync diffs from these instead of
   *  reading stem bytes (hashing an evicted iCloud stem downloads it all). */
  stemHashes?: Record<string, StemHash>
  /** The same for lyrics.json, so this doc states every file the project is
   *  made of and the catalog needs one checksum per project, not three. */
  lyricsHash?: StemHash
  /** The same for the source track `songFile` names. It has always been
   *  uploaded by a phone's move and never stated, which is invisible while
   *  stems exist to carry the verification — and fatal for a song that has
   *  none, whose source track IS its audio. A phone claims it only when there
   *  are no stems; see filesOfProject. */
  songHash?: StemHash
  /** Fixed member graph.json. Its version is independent of project.version. */
  graphHash?: ProjectGraphHash
  /** The seek bar's envelope per lane, 96 buckets of RMS over every channel,
   *  each carrying the md5 of the stem it was measured from. Current entries
   *  carry an explicit algorithm stamp; readers still accept legacy records. */
  waveforms?: Record<string, StoredWaveformEnvelopeEntry>
}

export interface StemHash {
  md5: string
  size: number
  /** mtime closes the same-size trap (a re-split WAV is byte-for-byte the
   *  same length); iCloud eviction round-trips keep modification times. */
  mtimeMs: number
}

/**
 * Current hashes of everything in stems/, reusing `prev` entries whose size
 * and mtime still match — those files are never opened. New or changed stems
 * are hashed here, freshly written by the splitter or an import, so the read
 * is warm and local.
 */
export async function refreshStemHashes(
  dir: string,
  prev: Record<string, StemHash> | undefined
): Promise<Record<string, StemHash>> {
  const out: Record<string, StemHash> = {}
  for (const e of await readdir(join(dir, 'stems'), { withFileTypes: true })) {
    if (!e.isFile() || !AUDIO_EXT.has(extname(e.name).toLowerCase())) continue
    const path = join(dir, 'stems', e.name)
    const st = await stat(path)
    const old = prev?.[e.name]
    // Tolerance, not equality: iCloud rehydration rewrites mtime with sub-ms
    // truncation (measured ~300 ns drift on the first evict/materialize
    // round-trip; dataless files keep it exact). A real write moves mtime by
    // far more, and the size check stands on its own for length changes.
    if (old && old.size === st.size && Math.abs(old.mtimeMs - st.mtimeMs) < 2) {
      out[e.name] = old
      continue
    }
    const bytes = await readFile(path)
    out[e.name] = {
      md5: createHash('md5').update(bytes).digest('hex'),
      size: st.size,
      mtimeMs: st.mtimeMs
    }
  }
  return out
}

/**
 * The same fingerprint for one file beside the stems — lyrics.json. Reuses
 * `prev` on an unchanged size and mtime (same tolerance as the stems), and
 * answers undefined when the file is not there at all.
 */
export async function refreshFileHash(
  path: string,
  prev: StemHash | undefined
): Promise<StemHash | undefined> {
  let st
  try {
    st = await stat(path)
  } catch {
    return undefined
  }
  if (prev && prev.size === st.size && Math.abs(prev.mtimeMs - st.mtimeMs) < 2) return prev
  const bytes = await readFile(path)
  return { md5: createHash('md5').update(bytes).digest('hex'), size: st.size, mtimeMs: st.mtimeMs }
}

/** Every file in stems/, by name → size. The one disk read behind both the
 *  library listing and the open path; an unreadable folder is simply empty. */
export async function stemsPresent(dir: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  try {
    for (const e of await readdir(join(dir, 'stems'), { withFileTypes: true })) {
      if (!e.isFile()) continue
      try {
        out[e.name] = (await stat(join(dir, 'stems', e.name))).size
      } catch {
        /* vanished between the listing and the stat */
      }
    }
  } catch {
    /* no stems/ at all — a project mid-import, or one that never had them */
  }
  return out
}

/** Resolve a stem on disk: FLAC (v2) wins over WAV (v1) when both exist. */
async function stemFile(dir: string, stem: string): Promise<string | null> {
  const flac = join(dir, 'stems', `${stem}.flac`)
  if (await exists(flac)) return flac
  const wav = join(dir, 'stems', `${stem}.wav`)
  return (await exists(wav)) ? wav : null
}

/**
 * Custom tracks live in `stems/` under this prefix: that folder is what Drive
 * sync uploads and what the phones fetch, and the prefix keeps a track called
 * "vocals" from ever being mistaken for the stem of that name.
 */
const CUSTOM_PREFIX = 'custom-'

/**
 * File-name stem for a custom track. Ids come from project.json, which people
 * do hand-edit, so this both slugifies and confines the result to one path
 * segment — a `../` in there would write outside the project folder.
 */
function customBase(id: string, index: number): string {
  const slug = String(id)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^custom-/, '')
  return `${CUSTOM_PREFIX}${slug || index + 1}`
}

/**
 * project.json → memory: project-relative files become absolute paths, and
 * entries whose file is not there (pruned stems/, a half-synced cloud folder,
 * a hand-edited path pointing outside the project) are dropped rather than
 * handed to a renderer that would fail to decode them.
 */
async function resolveCustom(
  dir: string,
  list: CustomTrack[] | undefined
): Promise<CustomTrack[] | undefined> {
  if (!Array.isArray(list) || list.length === 0) return undefined
  const out: CustomTrack[] = []
  const root = canonicalFilePath(dir)
  for (const t of list) {
    if (!t || typeof t.file !== 'string' || typeof t.id !== 'string') continue
    const file = customTrackPath(t.file)
    if (!file) continue
    const abs = resolve(root, file)
    if (!abs.startsWith(root + sep)) continue
    if (!(await exists(abs))) {
      log('app', `custom track "${t.label ?? t.id}" is missing from ${dir} — dropped`, 'warn')
      continue
    }
    out.push({ id: t.id, label: t.label ?? t.id, color: t.color, file: abs })
  }
  return out.length > 0 ? out : undefined
}

/**
 * Memory → project.json: copy each custom track into the project's stems/
 * folder (files already there stay put) and return the project-relative
 * entries to store. Custom tracks keep their original format — an MP3 is
 * already small, and re-encoding someone's own recording buys nothing.
 *
 * A source file that vanished between adding and saving is dropped with a
 * warning: the rest of the project is still worth saving.
 */
async function storeCustomTracks(
  dir: string,
  list: CustomTrack[] | undefined,
  prune = true
): Promise<CustomTrack[] | undefined> {
  const entries = Array.isArray(list) ? list : []
  const stemsDir = join(dir, 'stems')
  const out: CustomTrack[] = []
  const used = new Set<string>()
  for (let i = 0; i < entries.length; i++) {
    const t = entries[i]
    if (!t || typeof t.file !== 'string') continue
    const src = canonicalFilePath(t.file)
    if (!(await exists(src))) {
      log('app', `custom track "${t.label ?? t.id}": ${src} is gone — not saved`, 'warn')
      continue
    }
    // An existing project lane may have a filename unrelated to its mixer ID.
    // Keep it stable: a save can overlap a native prepare still using this path.
    const existingName = dirname(src) === canonicalFilePath(stemsDir) && basename(src).startsWith(CUSTOM_PREFIX)
      ? basename(src) : undefined
    let name = existingName ?? `${customBase(t.id, i)}${extname(src).toLowerCase()}`
    for (let n = 2; used.has(name); n++) {
      name = `${customBase(t.id, i)}-${n}${extname(src).toLowerCase()}`
    }
    used.add(name)
    const dst = join(stemsDir, name)
    if (src !== dst) {
      await copyFile(src, dst)
      log('app', `custom track "${t.label ?? t.id}" copied into the project as stems/${name}`)
    }
    out.push({ id: t.id, label: t.label ?? t.id, color: t.color, file: `stems/${name}` })
  }
  // Tracks the singer removed leave their copy behind; it would keep syncing
  // to Drive and reappear in nobody's mix. Only our own prefix is touched,
  // and only inside this project — the file the user picked is elsewhere.
  // Native-empty recovery copies survive even when new custom audio is added.
  try {
    const keep = new Set(out.map((t) => basename(t.file)))
    for (const entry of await readdir(stemsDir, { withFileTypes: true })) {
      if (!prune || !entry.isFile() || !entry.name.startsWith(CUSTOM_PREFIX) || keep.has(entry.name)) continue
      await rm(join(stemsDir, entry.name), { force: true })
      log('app', `removed custom track file stems/${entry.name} (no longer in the project)`)
    }
  } catch {
    // no stems folder yet — nothing to prune
  }
  return out.length > 0 ? out : undefined
}

/**
 * Convert every WAV stem to FLAC; the WAVs are deleted only after each
 * conversion verified (encoder writes .part then renames), so an interrupted
 * run leaves a playable project.
 *
 * `compact` means nothing is LEFT to do, which is not the same as all-FLAC: a
 * float WAV lane is the format the lead/backing split intends and no build
 * will ever convert it, so counting it as unfinished pins the project at v1
 * for ever and fires a doomed upgrade on every single open. Only a stem that
 * failed for a fixable reason keeps a project at v1, because only that one is
 * worth retrying. `compacted` NAMES the stems whose WAV actually went away,
 * because the renderer repoints those paths from .wav to .flac and a path
 * that names a file nobody wrote fails silently — it used to rewrite all six
 * on the strength of a single boolean, which was right only while "some
 * converted" and "all converted" were the same thing.
 */
async function convertStemsToFlac(dir: string): Promise<{ compact: boolean; compacted: string[] }> {
  let failed = 0
  const compacted: string[] = []
  for (const s of STEMS_6) {
    const wav = join(dir, 'stems', `${s}.wav`)
    const flac = join(dir, 'stems', `${s}.flac`)
    if (!(await exists(wav))) continue
    // Model residuals are float WAV: quantizing can clip legitimate values
    // above 1 and break lead+backing reconstruction. v1 readers accept WAV,
    // so retain it losslessly until the project format supports float FLAC.
    const file = await open(wav, 'r')
    const header = Buffer.alloc(24)
    let read = 0
    try { read = (await file.read(header, 0, header.length, 0)).bytesRead } finally { await file.close() }
    if (read >= 24 && header.toString('ascii', 12, 16) === 'fmt ' && header.readUInt16LE(20) === 3) {
      // Deliberate, permanent, and not a failure — see above.
      continue
    }
    if (!(await exists(flac))) {
      const res = await wavToFlac(wav, flac)
      if (!res.ok) {
        log('app', `stem ${s}: FLAC conversion failed — keeping WAV (${res.error})`, 'warn')
        failed++
        continue
      }
      log('app', `stem ${s}: ${(res.bytes / 1e6).toFixed(1)} MB as FLAC`)
    }
    await rm(wav, { force: true })
    compacted.push(s)
  }
  return { compact: failed === 0, compacted }
}

/**
 * Upgrade a saved project to v2 (FLAC stems) in place. Safe to call on any
 * project: v2 and stemless projects return immediately.
 */
export async function migrateProjectToV2(
  dir: string
): Promise<{ ok: true; converted: boolean; compacted: string[] } | { ok: false; error: string }> {
  try {
    // repacking every stem takes seconds, and it runs unasked in the
    // background on open — a rename must wait for it, not move the folder
    // mid-conversion
    return await withProjectLock(dir, async () => {
      const meta = await readMeta(dir)
      if (!meta) return { ok: false as const, error: t('main.error.notProjectFolder') }
      if (meta.version >= 2) return { ok: true as const, converted: false, compacted: [] }
      // Legacy v1 migration still owns compaction; it needs a separate explicit-
      // empty migration decision before altering retained recovery media.
      const { compact, compacted } = await convertStemsToFlac(dir)
      if (!compact) return { ok: false as const, error: t('main.error.stemsNotConverted') }
      meta.version = 2
      // the WAVs it just deleted are still what stemHashes names — leave that in
      // and project.json describes files that no longer exist (and a phone
      // reading it would ask Drive for them)
      meta.stemHashes = await refreshStemHashes(dir, undefined)
      await writeMetaAtomic(dir, meta)
      // project.json changed either way, so Drive is out of date either way.
      markProjectDirty(dir, compacted.length > 0 ? 'upgraded to compact stems' : 'stamped v2')
      log('app', compacted.length > 0
        ? `project upgraded to compact stems: ${dir} (${compacted.join(', ')})`
        : `project stamped v2 with nothing left to convert: ${dir}`)
      // Only the stems that actually moved may move the renderer's paths.
      return { ok: true as const, converted: compacted.length > 0, compacted }
    })
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function readMeta(dir: string): Promise<ProjectFile | null> {
  try {
    return JSON.parse(await readFile(join(dir, 'project.json'), 'utf8')) as ProjectFile
  } catch {
    return null
  }
}

async function writeTextAtomic(path: string, text: string): Promise<void> {
  const part = `${path}.part`
  try {
    await writeFile(part, text, 'utf8')
    await rename(part, path)
  } catch (error) {
    await rm(part, { force: true }).catch(() => undefined)
    throw error
  }
}

async function writeMetaAtomic(dir: string, meta: ProjectFile): Promise<void> {
  await writeTextAtomic(join(dir, 'project.json'), JSON.stringify(meta, null, 2))
}

/** One existing-project document transaction shared by saves, explicit graph
 * edits, and Drive's hash maintenance. Callers may do expensive file checks
 * inside the callback; no other project writer can replace project.json or
 * graph.json until it returns. `replace` is crash-safe and intentionally does
 * not mark the library dirty — the caller owns that policy. */
export function withProjectDocumentTransaction<T>(
  dir: string,
  run: (meta: ProjectFile, replace: (next: ProjectFile) => Promise<void>) => Promise<T>
): Promise<T> {
  return withProjectLock(dir, async () => {
    const meta = await readMeta(dir)
    if (!meta) throw new Error(t('main.error.notReadableProjectFolder', { dir }))
    return run(meta, (next) => writeMetaAtomic(dir, next))
  })
}

/** Persist only song gain, without capturing stale mixer/analysis settings. */
export async function saveProjectSongVolume(songPath: string, value: number): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!Number.isFinite(value)) return { ok: false, error: 'Invalid song output gain.' }
  const dir = dirname(songPath)
  try {
    return await withProjectDocumentTransaction(dir, async (meta, replace) => {
      const masterVolume = sanitizeSongVolume(value)
      if (meta.settings.masterVolume === masterVolume) return { ok: true as const }
      return withDirty(dir, 'song output gain', async () => {
        await replace({ ...meta, savedAt: meta.settings.nativeEmptyTracks === true ? meta.savedAt : new Date().toISOString(),
          settings: { ...meta.settings, masterVolume } })
        return { ok: true as const }
      })
    })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * The seek bar's envelope, computed here and read by the phones.
 *
 * The phone can measure this itself, but only by decoding every sample of
 * every stem — the one cost streamed playback exists to avoid, and a
 * background pass it then has to run once per song. This desktop has already
 * decoded them to play them, so writing the answer down costs nothing here and
 * means a song arriving on a phone draws its bar before the first frame plays.
 *
 * Each entry carries the md5 of the stem it was measured from, checked against
 * `stemHashes` on the phone, so a re-split invalidates it without anything
 * having to remember to clear it. A lane whose stem this project cannot name
 * is not stored: there would be nothing to invalidate it with.
 *
 * The numbers are `laneEnvelope` in the renderer — 96 buckets of RMS over
 * every channel, unnormalized — which is the port of `summarizeLanePeaks` in
 * the core. Only finite values in [0, 1] are accepted, then paired with a hash
 * and written down.
 */
export async function saveProjectWaveforms(
  dir: string,
  envelopes: Record<string, number[]>
): Promise<{ ok: boolean; stored: number }> {
  const ids = Object.keys(envelopes)
  return withProjectDocumentTransaction(dir, async (meta, replace) => {
    const hashes = meta.stemHashes ?? {}
    const hashFor = (file: string): string | undefined => {
      const hash = hashes[file]
      return hash && typeof hash.md5 === 'string' && MD5.test(hash.md5) ? hash.md5 : undefined
    }
    // stemHashes is keyed by FILE name (`vocals.flac`); the phone keys lanes by
    // id (`vocals`). Custom IDs need not match their filenames, so their stored
    // id → file entries are authoritative. Ordinary stems retain FLAC priority.
    const byLane = new Map<string, string>()
    const stemIds = new Set<string>(STEMS_6)
    for (const file of Object.keys(hashes)) {
      const dot = file.lastIndexOf('.')
      const id = dot > 0 ? file.slice(0, dot) : file
      const md5 = hashFor(file)
      if (md5) byLane.set(id, md5)
    }
    for (const id of STEMS_6) {
      const md5 = hashFor(`${id}.flac`) ?? hashFor(`${id}.wav`)
      if (md5) byLane.set(id, md5)
    }
    const custom = meta.settings?.custom
    if (Array.isArray(custom)) {
      for (const track of custom) {
        if (!track || typeof track.id !== 'string' || stemIds.has(track.id)) continue
        const file = customTrackPath(track.file)
        if (!file) continue
        const md5 = hashFor(file.slice('stems/'.length))
        if (md5) byLane.set(track.id, md5)
      }
    }
    const currentEntry = (value: unknown, md5: string): CurrentWaveformEnvelopeEntry | null => {
      const parsed = parseWaveformEnvelopeEntry(value, md5)
      return isCurrentWaveformEnvelopeEntry(parsed) ? parsed : null
    }
    const incoming = new Map<string, CurrentWaveformEnvelopeEntry>()
    for (const id of ids) {
      if (incoming.size >= WAVEFORM_MAX_LANES) break
      const md5 = byLane.get(id)
      if (!md5) continue
      const entry = currentEntry({
        version: WAVEFORM_VERSION,
        policy: WAVEFORM_POLICY,
        md5,
        peaks: envelopes[id]
      }, md5)
      if (entry) incoming.set(id, entry)
    }
    const retained = new Map<string, CurrentWaveformEnvelopeEntry>()
    for (const [id, value] of Object.entries(meta.waveforms ?? {})) {
      if (incoming.has(id)) continue
      const md5 = byLane.get(id)
      if (!md5) continue
      const entry = currentEntry(value, md5)
      if (entry) retained.set(id, entry)
    }
    const waveforms: Record<string, CurrentWaveformEnvelopeEntry> = {}
    for (const [id, entry] of incoming) waveforms[id] = entry
    let count = incoming.size
    for (const [id, entry] of retained) {
      if (count >= WAVEFORM_MAX_LANES) break
      waveforms[id] = entry
      ++count
    }
    const stored = incoming.size
    if (stored === 0 && meta.waveforms === undefined) return { ok: true, stored: 0 }
    const next: ProjectFile = {
      ...meta,
      savedAt: new Date().toISOString(),
      waveforms
    }
    await replace(next)
    return { ok: true, stored }
  })
}

const MD5 = /^[0-9a-f]{32}$/

function validGraphHash(value: unknown): value is ProjectGraphHash {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const hash = value as Partial<ProjectGraphHash>
  return (
    Number.isSafeInteger(hash.format) && Number(hash.format) > 0 &&
    typeof hash.md5 === 'string' && MD5.test(hash.md5) &&
    Number.isSafeInteger(hash.size) && Number(hash.size) >= 0 &&
    typeof hash.mtimeMs === 'number' && Number.isFinite(hash.mtimeMs) && Number(hash.mtimeMs) >= 0
  )
}

async function readProjectGraphUnlocked(
  dir: string,
  meta: ProjectFile
): Promise<ProjectGraphReadResult> {
  if (meta.graphHash === undefined) return { ok: true, graph: null }
  if (!validGraphHash(meta.graphHash)) {
    return { ok: false, code: 'invalid-reference', error: t('main.error.invalidGraphHash') }
  }
  const expected = meta.graphHash
  if (expected.format > GRAPH_DOCUMENT_FORMAT) {
    return {
      ok: false,
      code: 'unsupported',
      error: t('main.error.graphFormatUnsupported', { have: expected.format, supported: GRAPH_DOCUMENT_FORMAT })
    }
  }
  if (expected.format !== GRAPH_DOCUMENT_FORMAT || expected.size > MAX_GRAPH_DOCUMENT_TEXT_BYTES) {
    return { ok: false, code: 'invalid-reference', error: t('main.error.invalidGraphFormatOrSize') }
  }
  let text: string
  try {
    text = await readFile(join(dir, 'graph.json'), 'utf8')
  } catch {
    return { ok: false, code: 'missing', error: t('main.error.graphMissing') }
  }
  const bytes = Buffer.from(text)
  const md5 = createHash('md5').update(bytes).digest('hex')
  if (bytes.length !== expected.size || md5 !== expected.md5) {
    return {
      ok: false,
      code: 'mismatch',
      error: t('main.error.graphMismatch')
    }
  }
  try {
    const parsed = parseGraphDocument(text)
    if (parsed.kind !== 'known' || parsed.format !== expected.format) {
      return { ok: false, code: 'unsupported', error: t('main.error.graphUnsupportedFormat') }
    }
  } catch (error) {
    return {
      ok: false,
      code: 'invalid',
      error: t('main.error.graphInvalid', { message: error instanceof Error ? error.message : String(error) })
    }
  }
  return { ok: true, graph: { hash: { ...expected }, text } }
}

/** Read only a graph whose project.json binding proves the exact bytes. A
 * stray graph.json is deliberately invisible and is never silently adopted. */
export async function readProjectGraph(songPath: string): Promise<ProjectGraphReadResult> {
  const dir = dirname(songPath)
  return withProjectLock(dir, async () => {
    const meta = await readMeta(dir)
    return meta
      ? readProjectGraphUnlocked(dir, meta)
      : { ok: false, code: 'not-project', error: t('main.error.notSavedProject') }
  })
}

/** Explicit graph edit transaction. graph.json is atomically installed and
 * hashed first; project.json publishes that identity last under the same
 * per-project writer queue and dirty interval as every other project write. */
export async function writeProjectGraph(
  songPath: string,
  source: string
): Promise<ProjectGraphWriteResult> {
  const dir = dirname(songPath)
  return withProjectLock(dir, async () => {
    const meta = await readMeta(dir)
    if (!meta) return { ok: false, code: 'not-project', error: t('main.error.notSavedProject') }
    let canonical: string
    try {
      const parsed = parseGraphDocument(source)
      if (parsed.kind !== 'known' || parsed.format !== GRAPH_DOCUMENT_FORMAT) {
        return {
          ok: false,
          code: 'unsupported',
          error: t('main.error.cannotWriteGraphFormat', { format: parsed.format })
        }
      }
      canonical = serializeGraphDocument(parsed)
    } catch (error) {
      return {
        ok: false,
        code: 'invalid',
        error: error instanceof Error ? error.message : String(error)
      }
    }
    try {
      return await withDirty(dir, 'graph edit', async () => {
        const graphPath = join(dir, 'graph.json')
        await writeTextAtomic(graphPath, canonical)
        const hash = await refreshFileHash(graphPath, undefined)
        if (!hash) throw new Error(t('main.error.graphDisappeared'))
        const graphHash: ProjectGraphHash = { format: GRAPH_DOCUMENT_FORMAT, ...hash }
        meta.graphHash = graphHash
        await writeMetaAtomic(dir, meta)
        return { ok: true as const, graph: { hash: graphHash, text: canonical } }
      })
    } catch (error) {
      return {
        ok: false,
        code: 'write-failed',
        error: error instanceof Error ? error.message : String(error)
      }
    }
  })
}

/** The project's own files (song, project.json, lyrics) — stems are counted
 *  separately from the listing stemsPresent already did. */
async function topBytes(dir: string): Promise<number> {
  let total = 0
  try {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (!e.isFile()) continue
      try {
        total += (await stat(join(dir, e.name))).size
      } catch {
        /* vanished between the listing and the stat */
      }
    }
  } catch {
    /* unreadable — the size is a courtesy, not the point */
  }
  return total
}

/** Saved projects, newest first — the in-app library the Open screen shows. */
export async function listProjects(): Promise<{ root: string; projects: ProjectListItem[] }> {
  const root = projectsRoot()
  const projects: ProjectListItem[] = []
  try {
    for (const library of [root, driveProjectsRoot()]) {
      for (const entry of await readdir(library, { withFileTypes: true }).catch(() => [])) {
        // A sync can retain a complete staging document when its final rename
        // is refused (for example a scanner holds the destination on Windows).
        // Only the published destination belongs in the playable library.
        if (!entry.isDirectory() || entry.name.startsWith('.singz-adopting-')) continue
        const dir = join(library, entry.name)
        const meta = await readMeta(dir)
        if (!meta) continue
        const songPath = join(dir, meta.songFile)
        const present = await stemsPresent(dir)
        const facts = describeProject(meta, present)
        if (!(await exists(songPath)) && !facts.playable) continue
        if (facts.damaged.length || facts.missing.length) {
          log(
            'app',
            `${entry.name}: ${[...facts.missing.map((f) => `${f} missing`), ...facts.damaged.map((f) => `${f} the wrong size`)].join(', ')}`,
            'warn'
          )
        }
        projects.push({
          dir,
          name: meta.name ?? entry.name,
          songPath,
          savedAt: meta.savedAt ?? '',
          // playable = the core four exist; guitar/piano may be silent-hidden
          hasStems: facts.playable,
          stemCount: Object.keys(facts.stems).length,
          hasLyrics: await exists(join(dir, 'lyrics.json')),
          // what deleting it would free — stats only, so an evicted iCloud stem
          // is measured, never downloaded
          bytes: Object.values(present).reduce((a, b) => a + b, 0) + (await topBytes(dir))
        })
      }
    }
  } catch {
    // no library yet
  }
  projects.sort((a, b) => (a.savedAt < b.savedAt ? 1 : -1))
  return { root, projects }
}

/** If the song sits inside a project folder, describe what that project has. */
export async function detectProject(songPath: string): Promise<ProjectInfo | null> {
  songPath = canonicalFilePath(songPath)
  const dir = dirname(songPath)
  const metaPath = join(dir, 'project.json')
  if (!(await exists(metaPath))) return null
  try {
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as ProjectFile
    if (basename(songPath) !== meta.songFile && !(await exists(songPath))) return null
    const facts = describeProject(meta, await stemsPresent(dir))
    const stems: Partial<Record<StemName6, string>> = {}
    for (const s of STEMS_6) {
      const format = facts.stems[s]
      if (format) stems[s] = join(dir, 'stems', `${s}.${format}`)
    }
    const coreThere = facts.playable
    // Header-only reads (a few KiB per stem): the catalog shows a song's time
    // without opening it in the engine. The longest lane is the song's length.
    const lengths = coreThere
      ? await Promise.all(Object.values(stems).map(path => readAudioDurationSec(path)))
      : []
    const durationSec = lengths.reduce<number>((longest, value) => value !== null && value > longest ? value : longest, 0)
    const settings = meta.settings ?? { transpose: 0, tracks: {} }
    return {
      dir,
      name: meta.name ?? basename(dir),
      sourceMissing: !(await exists(songPath)),
      formatVersion: meta.version ?? 1,
      settings: { ...settings, custom: await resolveCustom(dir, settings.custom) },
      graphHash: validGraphHash(meta.graphHash) ? { ...meta.graphHash } : undefined,
      stems: coreThere ? stems : undefined,
      durationSec: durationSec > 0 ? durationSec : undefined,
      // named here so a truncated stem is reported as itself, rather than as
      // the decoder's "Could not decode that audio file" two layers later
      damaged: facts.damaged.length ? facts.damaged : undefined,
      hasLyrics: await exists(join(dir, 'lyrics.json')),
      inLibrary: inLibrary(dir)
    }
  } catch {
    return null
  }
}

/** Project-local lyrics file, when the song lives inside a project. */
export async function projectLyricsPath(songPath: string): Promise<string | null> {
  const dir = dirname(songPath)
  return (await exists(join(dir, 'project.json'))) ? join(dir, 'lyrics.json') : null
}

const STORED_SETTING_KEYS = [
  'masterVolume',
  'transpose',
  'tempo',
  'beat',
  'melody',
  'key',
  'metronome',
  'view',
  'selection',
  'loop',
  'training',
  'custom',
  'leadVocalSeparated',
  'tracks'
] as const

/** Merge the renderer's known settings patch over the exact stored object.
 * Phone/future fields remain untouched. Known optional fields still keep the
 * old save semantics: absent clears them, except expensive stored analyses,
 * whose absence means "not loaded yet" rather than "delete". */
function mergeStoredSettings(
  previous: StoredProjectSettings | undefined,
  incoming: ProjectSettings,
  custom: CustomTrack[] | undefined
): StoredProjectSettings {
  const out: Record<string, unknown> = { ...(previous ?? {}) }
  for (const key of STORED_SETTING_KEYS) {
    const next = key === 'custom' ? custom : incoming[key]
    const keepAnalysis = key === 'beat' || key === 'melody' || key === 'key'
    if (next !== undefined && next !== null) out[key] = next
    else if (!(keepAnalysis && previous?.[key] != null)) delete out[key]
  }
  return out as StoredProjectSettings
}

/** Native records this local-only inventory when retiring audio. Legacy empty
 * documents have no baseline: timestamps alone never authorize resurrection.
 * Hash in bounded chunks; a touch changes neither size nor content. Errors
 * propagate so a save/sync cannot turn unreadable recovery media into audio. */
export async function recoveryMediaChanged(dir: string, inventory: unknown, songFile: unknown): Promise<boolean> {
  if (inventory === undefined) return false
  if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory)) throw new Error(t('main.error.notReadableProjectFolder', { dir }))
  const expected = inventory as Record<string, { size: number; sha256: string }>
  for (const value of Object.values(expected)) {
    if (!value || !Number.isSafeInteger(value.size) || value.size < 0 || !/^[a-f0-9]{64}$/.test(value.sha256)) {
      throw new Error(t('main.error.notReadableProjectFolder', { dir }))
    }
  }
  const names: string[] = []
  try {
    for (const entry of await readdir(join(dir, 'stems'), { withFileTypes: true })) {
      if (!AUDIO_EXT.has(extname(entry.name).toLowerCase())) continue
      if (!entry.isFile()) {
        if (expected[`stems/${entry.name}`]) throw new Error(t('main.error.notReadableProjectFolder', { dir }))
        continue // Foreign links/directories are not owned recovery audio.
      }
      names.push(`stems/${entry.name}`)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (typeof songFile === 'string' && songFile && basename(songFile) === songFile && !songFile.includes('\\')) {
    try {
      if (!(await lstat(join(dir, songFile))).isFile()) throw new Error(t('main.error.notReadableProjectFolder', { dir }))
      names.push(songFile)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  if (JSON.stringify(names.sort()) !== JSON.stringify(Object.keys(expected).sort())) return true
  for (const name of names) {
    const path = join(dir, name)
    const before = await stat(path)
    if (before.size !== expected[name].size) return true
    const digest = createHash('sha256')
    for await (const chunk of createReadStream(path)) digest.update(chunk)
    const after = await stat(path)
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new Error(t('main.error.notReadableProjectFolder', { dir }))
    }
    if (digest.digest('hex') !== expected[name].sha256) return true
  }
  return false
}

export async function saveProject(
  songPath: string,
  name: string,
  settings: ProjectSettings
): Promise<
  | { ok: true; dir: string; songPath: string; inLibrary: boolean; custom?: CustomTrack[] }
  | { ok: false; error: string }
> {
  // Claimed before the first await, so a save asked for first is the one that
  // runs first — and everything this save decides (does the song still exist,
  // is it already in a project) is decided INSIDE the lock, where a rename
  // cannot have moved the answer since.
  songPath = canonicalFilePath(songPath)
  const own = dirname(songPath)
  try {
    return await withProjectLock(own, async () => {
      // The song this save is of has to still be there. A save whose source
      // vanished while it waited (its project renamed, the file deleted) would
      // otherwise read as "loose song" below and fork a second copy of the
      // project into the library, built out of the splitter cache.
      const sourceExists = await exists(songPath)
      if (!sourceExists && !(await detectProject(songPath))?.stems) {
        return {
          ok: false as const,
          error: t('main.error.songMoved')
        }
      }
      // A song already inside a project folder saves in place, wherever that
      // folder lives — saving a shared or cloud project must never fork a second
      // copy into the library. Only a loose song gets a new folder made for it.
      const inPlace = await exists(join(own, 'project.json'))
      const dir = inPlace ? own : join(projectsRoot(), safeName(name))
      const saveIntoDestination = async () => withDirty(dir, 'save', async () => {
        await mkdir(join(dir, 'stems'), { recursive: true })
        const prevMeta = await readMeta(dir)
        const wasEmpty = prevMeta?.settings?.nativeEmptyTracks === true
        const recoveryChanged = wasEmpty && await recoveryMediaChanged(dir, prevMeta!.nativeRecoveryInventory, prevMeta!.songFile)
        let stemSetChanged = recoveryChanged || Boolean(settings.pendingLeadVocal)
        let changeAudio = !wasEmpty || recoveryChanged || Boolean(settings.custom?.length || settings.pendingLeadVocal)

        // in place, the opened song IS the project's song — keep its filename
        const songFile = inPlace ? basename(songPath) : `song${extname(songPath).toLowerCase()}`
        const songDest = join(dir, songFile)
        if (songDest !== songPath && !(await exists(songDest))) {
          await copyFile(songPath, songDest)
        }

        // processed stems from the hash cache (if the song has been split);
        // the six-stem split wins when both exist — it is a superset
        const hashDir = sourceExists ? join(stemsRoot(), await hashFile(songPath)) : null
        const sixDir = hashDir ? join(hashDir, 'htdemucs_6s') : ''
        const useSix = await exists(join(sixDir, 'vocals.wav'))
        const cacheDir = hashDir ? (useSix ? sixDir : join(hashDir, 'htdemucs')) : null
        for (const s of useSix ? STEMS_6 : STEMS) {
          if (!cacheDir) continue
          const src = join(cacheDir, `${s}.wav`)
          const dst = join(dir, 'stems', `${s}.wav`)
          // an existing FLAC already carries this stem — don't resurrect the WAV
          if ((await exists(src)) && !(await exists(dst)) && !(await stemFile(dir, s))) {
            // A cache timestamp is not evidence of an adopted re-split. The
            // explicit split/import path must signal adoption; settings-only
            // saves leave even a touched recovery cache alone.
            if (!changeAudio) continue
            await copyFile(src, dst)
            changeAudio = true
            stemSetChanged = true
          }
        }

        // Explicit pending vocal replacement: publish the new WAV atomically,
        // then remove the old preferred FLAC. Never leave a stale FLAC winning.
        if (settings.pendingLeadVocal) {
          if (!isIssuedLead(settings.pendingLeadVocal)) throw new Error(t('main.error.leadVocalNotIssued'))
          const vocal = join(dir, 'stems', 'vocals.wav')
          await copyFile(settings.pendingLeadVocal, vocal + '.part')
          await rename(vocal + '.part', vocal)
          await rm(join(dir, 'stems', 'vocals.flac'), { force: true })
        }

        // v2 on-disk format: stems live as FLAC (the splitter cache stays WAV)
        const { compact } = changeAudio ? await convertStemsToFlac(dir) : { compact: prevMeta!.version >= 2 }

        // The singer's own tracks land in stems/ too (Drive syncs that folder),
        // keeping whatever format they came in.
        // An empty mix retains recovery customs too; settings-only saves must
        // not compact, delete or refill that retired media from the split cache.
        // An explicit add returns the retained stem set to ordinary publication too.
        const stored = changeAudio ? await storeCustomTracks(dir, settings.custom, !wasEmpty) : []
        const keepEmpty = wasEmpty && !stored?.length && !stemSetChanged

        // lyrics from the hash cache (project-local lyrics stay as they are)
        const cachedLyrics = hashDir ? join(hashDir, 'lyrics.json') : ''
        const projLyrics = join(dir, 'lyrics.json')
        if ((await exists(cachedLyrics)) && !(await exists(projLyrics))) {
          await copyFile(cachedLyrics, projLyrics)
        }

        // Ordinary settings saves reuse hashes. An inventoried native empty
        // mix verifies recovery content before deciding whether audio returned;
        // timestamps alone cannot safely make that decision.
        // A save must never REMOVE an analysis the project already had.
        //
        // The renderer serialises `beat` and `melody` straight out of its own
        // state, and that state is null while a song is still loading or still
        // being analysed — so a save landing in that window wrote a project
        // with no grid at all and destroyed one that had taken minutes to
        // compute. It happened: Dreamer and Nothing Else Matters both lost
        // their beat block that way during a library-wide pass, and nothing in
        // the file said why.
        //
        // Nothing in the app removes a grid or a melody on purpose, so absent
        // always means "not there yet", never "the singer deleted it". The rule
        // belongs here and not in the renderer because this is the one place
        // the file is actually overwritten, so it covers every path that ever
        // reaches it, including ones not written yet.
        const storedSettings = mergeStoredSettings(prevMeta?.settings, settings, stored)
        // A melody of the old combined vocals is invalid after replacement.
        if (settings.pendingLeadVocal && !settings.melody) delete storedSettings.melody
        const meta: ProjectFile = {
          // Unknown top-level fields and future graph references belong to the
          // project, not this desktop build. A normal save updates only the
          // fields it owns and carries every other value through verbatim.
          ...(prevMeta ?? {}),
          // v2 once nothing is left to compact — a float lead/backing lane
          // stays WAV for ever, and stamping v1 for it made every open of
          // every separated project run an upgrade that could never succeed.
          // Readers take either: stemFile() prefers .flac and falls back.
          version: compact ? 2 : 1,
          name: safeName(name),
          songFile,
          // Keep the empty save's timestamp as the recovery-media boundary.
          savedAt: keepEmpty ? prevMeta!.savedAt : new Date().toISOString(),
          // project.json keeps custom tracks project-relative so the folder stays
          // portable; the renderer gets absolute paths back below.
          settings: storedSettings,
          stemHashes: keepEmpty ? {} : await refreshStemHashes(dir, prevMeta?.stemHashes),
          songHash: sourceExists ? await refreshFileHash(join(dir, songFile), prevMeta?.songHash) : prevMeta?.songHash,
          lyricsHash: await refreshFileHash(join(dir, 'lyrics.json'), prevMeta?.lyricsHash)
        }
        // Readding lanes ends the empty mix, but never reenables its retired
        // original. Merely naming the retained song is not an audio edit.
        if (stored?.length || stemSetChanged) {
          delete storedSettings.nativeEmptyTracks
          delete meta.nativeRecoveryInventory
        }
        await writeMetaAtomic(dir, meta)
        log('app', `project saved: ${dir}`)
        return {
          ok: true as const,
          dir,
          songPath: songDest,
          inLibrary: inLibrary(dir),
          custom: await resolveCustom(dir, stored)
        }
      })
      // Existing projects already hold their actual directory lock (`own`). A
      // loose song targets a name-derived library directory instead, so claim
      // that destination too: two different source folders may contain songs
      // with the same display name, but they must never share project.json.part
      // or interleave their project members.
      return inPlace || dir === own
        ? saveIntoDestination()
        : withProjectLock(dir, saveIntoDestination)
    })
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Rename a saved project: folder, metadata and (via the folder) every file
 * path in it. Only valid when the song lives inside a project folder.
 */
export async function renameProject(
  songPath: string,
  newName: string
): Promise<
  | {
      ok: true
      name: string
      dir: string
      songPath: string
      stems?: Partial<Record<StemName6, string>>
      custom?: CustomTrack[]
    }
  | { ok: false; error: string }
> {
  try {
    songPath = canonicalFilePath(songPath)
    const oldDir = dirname(songPath)
    // waits for a save of this project to finish rather than moving the folder
    // out from under it — see withProjectLock
    return await withProjectLock(oldDir, async () => {
      const meta = await readMeta(oldDir)
      if (!meta) return { ok: false as const, error: t('main.error.songNotSavedYet') }
      const name = safeName(newName)
      // rename where the project lives (for a library project that is the root
      // itself) — renaming must never double as a move out of a shared folder
      const newDir = join(dirname(oldDir), name)
      if (newDir !== oldDir && (await exists(newDir))) {
        return { ok: false as const, error: t('main.error.projectNameExists', { name }) }
      }
      if (newDir !== oldDir) await rename(oldDir, newDir)
      // the folder just moved — outside the library that lands on an unregistered
      // path, and every stem read after this would be refused
      allowRoot(newDir)
      meta.name = name
      await writeMetaAtomic(newDir, meta)
      const stems: Partial<Record<StemName6, string>> = {}
      for (const s of STEMS_6) {
        const p = await stemFile(newDir, s)
        if (p) stems[s] = p
      }
      const coreThere = STEMS.every((s) => Boolean(stems[s]))
      // both ends: the old folder is what Drive must stop carrying, the new one
      // is what it must start with
      markProjectDirty(oldDir, 'rename')
      markProjectDirty(newDir, 'rename')
      log('app', `project renamed: ${oldDir} → ${newDir}`)
      return {
        ok: true as const,
        name,
        dir: newDir,
        songPath: join(newDir, meta.songFile),
        stems: coreThere ? stems : undefined,
        custom: await resolveCustom(newDir, meta.settings?.custom)
      }
    })
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Delete a project from the library, folder and all.
 *
 * There is no undo — the confirmation in the catalog is the whole gate — so
 * this is deliberately narrow about what it will erase: a folder inside the
 * library root, that is not the root itself, that holds a project.json. A path
 * that fails any of those is a bug or a stale card, not a project, and rm -rf
 * is not the place to find out. The Drive copy is not touched here: the next
 * sync sees a project folder the library no longer has and trashes it there,
 * which is the same path a rename already takes and keeps Drive's 30-day
 * trash as the one place a deleted song can still be recovered from.
 */
export async function deleteProject(
  dir: string
): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  try {
    const target = canonicalFilePath(dir)
    if ((!inLibrary(target) && !isDriveProject(target)) || target === projectsRoot()) {
      return { ok: false, error: t('main.error.folderNotInLibrary') }
    }
    return await withProjectLock(target, async () => {
      // read the name before the folder goes: the caller says what it deleted
      const meta = await readMeta(target)
      if (!meta) return { ok: false as const, error: t('main.error.folderNotSavedProject') }
      const name = meta.name ?? basename(target)
      await rm(target, { recursive: true, force: true })
      // Drive is still carrying it — the reconcile trashes remote folders the
      // library no longer has, so the phones stop listing it too
      markProjectDirty(target, 'deleted')
      log('app', `project deleted: ${target}`)
      return { ok: true as const, name }
    })
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Bring a project opened from outside the library into it. 'copy' leaves the
 * original folder untouched (the safe default for a shared or cloud folder
 * someone else also uses); 'move' relocates it.
 */
export async function importProject(
  songPath: string,
  mode: 'copy' | 'move'
): Promise<ImportResult> {
  try {
    const src = dirname(songPath)
    // copying or moving the folder while a save is filling it would carry a
    // half-written project into the library — take a number
    return await withProjectLock(src, async () => {
      const meta = await readMeta(src)
      if (!meta) return { ok: false as const, error: t('main.error.songNotSavedYet') }
      if (inLibrary(src)) return { ok: false as const, error: t('main.error.projectAlreadyInLibrary') }

      const name = safeName(meta.name ?? basename(src))
      const dst = join(projectsRoot(), name)
      if (await exists(dst)) {
        return { ok: false as const, error: t('main.error.projectNameAlreadyInLibrary', { name }) }
      }
      await mkdir(projectsRoot(), { recursive: true })

      if (mode === 'move') {
        try {
          await rename(src, dst)
        } catch (err) {
          // iCloud, a network share or a USB stick is a different volume, where
          // rename() can't reach — copy over, then drop the original.
          if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
          await cp(src, dst, { recursive: true })
          await rm(src, { recursive: true, force: true })
        }
      } else {
        await cp(src, dst, { recursive: true })
      }

      allowRoot(dst)
      const stems: Partial<Record<StemName6, string>> = {}
      for (const s of STEMS_6) {
        const p = await stemFile(dst, s)
        if (p) stems[s] = p
      }
      const coreThere = STEMS.every((s) => Boolean(stems[s]))
      markProjectDirty(dst, 'imported into the library')
      log('app', `project ${mode === 'move' ? 'moved' : 'copied'} into the library: ${src} → ${dst}`)
      return {
        ok: true as const,
        dir: dst,
        songPath: join(dst, meta.songFile),
        stems: coreThere ? stems : undefined,
        custom: await resolveCustom(dst, meta.settings?.custom),
        moved: mode === 'move'
      }
    })
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
