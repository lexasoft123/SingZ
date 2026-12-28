import React, { useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'
import { GlassSurface, Hairline, PrimaryAction, RoundAction, useNativeTheme } from '@singz/ui/native'
import type { TorrentFormat, TorrentRelease } from '../../../src/shared/torrent'
import { groupFindMatches, type TorrentFindMatch } from '../../../src/shared/torrent-find'
import type { TorrentFindSessionState } from '../../../src/shared/torrent-find-session'
import { SearchGlyph } from './bits'
import { KIT } from './tokens'
import {
  CheckGlyph,
  KitChevron,
  KitChip,
  KitField,
  KitFieldGroup,
  KitPill,
  KitProgress,
  KitRow,
  PlusGlyph,
  useKitText
} from './TorrentKit'
import { matchTorrentError } from '../../../src/shared/torrent-errors'
import { formatTorrentSize, jobKey } from './TorrentModel'
import { tt } from './TorrentStrings'

/** Rows one release card shows before "Show all". */
export const FIND_ROWS_PER_RELEASE = 6
/** Rows the whole results list renders, whatever is expanded. */
export const FIND_ROWS_TOTAL = 200
/** How long a request may take before the screen says that RuTracker is slow. */
const SLOW_AFTER_MS = 5000

/** True once `active` has lasted SLOW_AFTER_MS without `stage` changing. */
function useSlow(active: boolean, stage: string): boolean {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    setSlow(false)
    if (!active) return undefined
    const timer = setTimeout(() => setSlow(true), SLOW_AFTER_MS)
    return () => clearTimeout(timer)
  }, [active, stage])
  return slow
}

/**
 * The search card's contents: one field, the MP3 chip, and the primary action.
 * While a batch runs its progress replaces the action in the same card.
 */
export function TorrentFindForm({
  find,
  query,
  format,
  onQuery,
  onSearch,
  onStop,
  onToggleFormat,
  formatDisabled
}: {
  find: TorrentFindSessionState
  query: string
  format: TorrentFormat
  onQuery: (v: string) => void
  onSearch: () => void
  onStop: () => void
  onToggleFormat: () => void
  formatDisabled: boolean
}): React.JSX.Element {
  const theme = useNativeTheme(),
    text = useKitText(),
    { progress, matches, searching } = find,
    checked = progress?.checked ?? 0,
    known = progress?.known ?? 0,
    reading = progress?.stage === 'files' ? progress.reading : 0,
    slow = useSlow(searching, `${progress?.stage ?? ''}:${reading}:${checked}`),
    checkedText = tt('torrent.phone.song.checked', { checked, known })
  return (
    <>
      <KitFieldGroup inset>
        <KitField
          value={query}
          onChangeText={onQuery}
          label={tt('torrent.phone.find.label')}
          placeholder={tt('torrent.phone.find.label')}
          maxLength={195}
          returnKeyType="search"
          onSubmit={onSearch}
          leading={<SearchGlyph color={theme.dim} />}
        />
      </KitFieldGroup>
      <View
        accessibilityRole="toolbar"
        accessibilityLabel={tt('torrent.search.formatLabel')}
        style={s.toolbar}
      >
        <KitChip
          label={tt('torrent.phone.format.mp3Only')}
          selected={format === 'mp3'}
          disabled={formatDisabled}
          onPress={onToggleFormat}
        />
      </View>
      {searching ? (
        <View style={s.running}>
          <Text style={text.heading}>
            {reading > 0
              ? tt('torrent.phone.find.readingFiles', { n: reading })
              : tt('torrent.phone.find.findingReleases')}
          </Text>
          {checked > 0 && (
            <>
              <KitProgress value={known ? checked / known : 0} label={checkedText} />
              <Text style={text.meta}>{checkedText}</Text>
            </>
          )}
          {slow && <Text style={text.hint}>{tt('torrent.phone.find.slowNote')}</Text>}
          <View style={s.runningRow}>
            <ActivityIndicator size="small" color={theme.accent} />
            <Text style={[text.meta, s.grow]}>
              {tt('torrent.phone.song.matches', { n: matches.length })}
            </Text>
            <KitPill
              label={progress?.stopped ? tt('torrent.song.stopping') : tt('torrent.song.stop')}
              onPress={onStop}
              disabled={!!progress?.stopped}
            />
          </View>
        </View>
      ) : (
        <PrimaryAction
          label={tt('torrent.release.search')}
          icon={<SearchGlyph color={theme.accentInk} />}
          onPress={onSearch}
          disabled={!query.trim()}
        />
      )}
      {progress === null && !searching && <Text style={text.hint}>{tt('torrent.phone.find.hint')}</Text>}
    </>
  )
}

/** One file of one release: the cleaned title, where it sits, and the "+". */
function FindRow({
  match,
  inQueue,
  adding,
  onAdd
}: {
  match: TorrentFindMatch
  inQueue: boolean
  adding: boolean
  onAdd: (match: TorrentFindMatch) => void
}): React.JSX.Element {
  const theme = useNativeTheme(),
    text = useKitText(),
    context = match.context.join(' › '),
    detail = [...match.parts, match.trackNo, formatTorrentSize(match.file.size)]
      .filter((part): part is string => !!part)
      .join(' · '),
    place = [match.album, ...match.parts].filter((part): part is string => !!part).join(' · ')
  return (
    <View style={s.fileRow}>
      <View style={s.fileBody}>
        <Text numberOfLines={2} style={text.title}>
          {match.track}
        </Text>
        {match.album !== null && (
          <Text numberOfLines={1} ellipsizeMode="tail" style={text.meta}>
            {match.album}
          </Text>
        )}
        {context !== '' && (
          <Text numberOfLines={1} ellipsizeMode="middle" style={text.meta}>
            {context}
          </Text>
        )}
        <Text style={text.meta}>{detail}</Text>
        {inQueue && <Text style={text.ok}>{tt('torrent.song.inDownloads')}</Text>}
      </View>
      {inQueue ? (
        <CheckGlyph color={KIT.success} />
      ) : adding ? (
        <ActivityIndicator color={theme.accent} />
      ) : (
        <RoundAction
          size={44}
          backgroundColor={theme.accent}
          icon={<PlusGlyph color={theme.accentInk} />}
          label={
            place
              ? tt('torrent.phone.find.addAria', { name: match.file.name, album: place })
              : tt('torrent.song.addAria', { name: match.file.name })
          }
          onPress={() => onAdd(match)}
        />
      )}
    </View>
  )
}

/** The matches under the search card: one glass card per release, then the way on. */
export function TorrentFindResults({
  find,
  onMore,
  onOpen,
  onAdd,
  queued,
  adding
}: {
  find: TorrentFindSessionState
  onMore: () => void
  /** The release header: browse the whole release. */
  onOpen: (release: TorrentRelease) => void
  onAdd: (match: TorrentFindMatch) => void
  queued: Set<string>
  /** Keys of the files being added now. */
  adding: ReadonlySet<string>
}): React.JSX.Element {
  const text = useKitText(),
    { progress, matches, searching, format } = find,
    [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  // a new search starts with every card folded again
  useEffect(() => {
    if (progress === null) setExpanded(new Set())
  }, [progress])
  const groups = useMemo(() => groupFindMatches(matches), [matches])
  let budget = FIND_ROWS_TOTAL,
    capped = false
  const cards = groups
    .map(group => {
      const want = expanded.has(group.release.id)
        ? group.matches.length
        : Math.min(FIND_ROWS_PER_RELEASE, group.matches.length)
      const take = Math.min(want, budget)
      budget -= take
      if (take < want) capped = true
      return { group, rows: group.matches.slice(0, take) }
    })
    .filter(card => card.rows.length > 0)
  const done = !searching && progress !== null,
    scope = progress?.nextScope ?? null,
    // A search that ended on an error did not finish, so the card claims nothing about what it
    // found: the banner above says why it stopped.
    failed = !!find.error,
    // When the site itself is in the way (its check, or a lapsed session) a retry can only meet
    // the same block: the banner carries the way through, and the card offers none.
    blocked = !!find.error && !!matchTorrentError(find.error)?.action
  return (
    <>
      {done && progress.known > 0 && (
        <Text style={text.hint}>
          {tt(progress.stopped ? 'torrent.phone.find.summaryStopped' : 'torrent.phone.find.summary', {
            checked: progress.checked,
            known: progress.known,
            matches: matches.length
          })}
        </Text>
      )}
      {done && progress.unreadable > 0 && (
        <Text style={text.hint}>{tt('torrent.phone.find.unreadable', { n: progress.unreadable })}</Text>
      )}
      {cards.map(({ group, rows }) => {
        const { release } = group,
          size = release.size ? formatTorrentSize(release.size) : tt('torrent.release.sizeUnknown'),
          folded = rows.length < group.matches.length && !expanded.has(release.id)
        return (
          <GlassSurface key={release.id} radius={26} style={s.card}>
            <KitRow
              onPress={() => onOpen(release)}
              accessibilityLabel={tt('torrent.phone.find.browseAria', { title: release.title })}
              trailing={<KitChevron />}
            >
              <View style={s.head}>
                <Text numberOfLines={3} style={text.title}>
                  {release.title}
                </Text>
                <Text style={text.meta}>
                  {tt('torrent.song.sizeSeeders', { size, n: release.seeders })}
                </Text>
                <Text style={text.meta}>
                  {tt('torrent.phone.find.releaseFiles', { n: group.matches.length })}
                </Text>
              </View>
            </KitRow>
            {rows.map(match => {
              const key = jobKey(match.release.id, match.file.index)
              return (
                <View key={key}>
                  <Hairline />
                  <FindRow
                    match={match}
                    inQueue={queued.has(key)}
                    adding={adding.has(key)}
                    onAdd={onAdd}
                  />
                </View>
              )
            })}
            {folded && (
              <>
                <Hairline />
                <KitPill
                  stretch
                  tone="link"
                  label={tt('torrent.phone.find.showAll', { n: group.matches.length })}
                  onPress={() => setExpanded(prev => new Set(prev).add(release.id))}
                />
              </>
            )}
          </GlassSurface>
        )
      })}
      {capped && <Text style={text.hint}>{tt('torrent.phone.find.capped', { n: FIND_ROWS_TOTAL })}</Text>}
      {done && !failed && matches.length === 0 && (
        <Text style={text.hint}>
          {progress.hasMore
            ? tt(scope ? 'torrent.phone.find.noneScope' : 'torrent.phone.find.none', {
                scope: progress.scope
              })
            : tt(
                progress.known === 0
                  ? 'torrent.phone.find.noReleases'
                  : format === 'mp3'
                    ? 'torrent.phone.find.noneDoneMp3'
                    : 'torrent.phone.find.noneDone'
              )}
        </Text>
      )}
      {done && !blocked && progress.hasMore && (
        <KitPill
          stretch
          tone="link"
          label={
            scope
              ? tt('torrent.phone.find.moreScope', { n: scope.releases, scope: scope.query })
              : tt('torrent.phone.find.more')
          }
          onPress={onMore}
        />
      )}
    </>
  )
}

const s = StyleSheet.create({
  toolbar: { flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center' },
  running: { gap: 10 },
  runningRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  grow: { flex: 1 },
  card: { overflow: 'hidden' },
  head: { gap: 4 },
  fileRow: {
    paddingTop: 12,
    paddingRight: 12,
    paddingBottom: 12,
    paddingLeft: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12
  },
  fileBody: { flex: 1, minWidth: 0, gap: 3 }
})
