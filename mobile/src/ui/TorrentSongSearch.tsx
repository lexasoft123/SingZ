import React, { useRef } from 'react'
import { ActivityIndicator, Text, View } from 'react-native'
import type { TextInput } from 'react-native'
import { PrimaryAction, RoundAction, useNativeTheme } from '@singz/ui/native'
import type { TorrentSongSessionState } from '../../../src/shared/torrent-song-session'
import type { TorrentSongMatch } from '../../../src/shared/torrent-song-search'
import { SearchGlyph } from './bits'
import { KIT } from './tokens'
import {
  CheckGlyph,
  KitCard,
  KitField,
  KitFieldGroup,
  KitPill,
  KitProgress,
  PlusGlyph,
  useKitText
} from './TorrentKit'
import { formatTorrentSize, jobKey } from './TorrentModel'
import { tt } from './TorrentStrings'

export default function TorrentSongSearch({
  songs,
  artist,
  title,
  onArtist,
  onTitle,
  onSearch,
  onMore,
  onStop,
  queued,
  adding,
  addDisabled,
  onAdd
}: {
  songs: TorrentSongSessionState
  artist: string
  title: string
  onArtist: (v: string) => void
  onTitle: (v: string) => void
  onSearch: () => void
  onMore: () => void
  onStop: () => void
  queued: Set<string>
  adding: string | null
  addDisabled: boolean
  onAdd: (match: TorrentSongMatch) => void
}): React.JSX.Element {
  const theme = useNativeTheme(),
    text = useKitText(),
    titleRef = useRef<TextInput>(null),
    { progress, matches, searching } = songs,
    checked = progress?.checked ?? 0,
    known = progress?.known ?? 0,
    stageTitle =
      !progress || progress.stage === 'releases'
        ? tt('torrent.song.findingReleases')
        : tt('torrent.phone.song.checked', { checked, known }),
    caption = progress
      ? tt(progress.stopped ? 'torrent.song.progressStopped' : 'torrent.song.progress', {
          checked,
          known,
          matches: matches.length
        })
      : ''
  return (
    <View style={{ gap: 12 }}>
      <KitFieldGroup>
        <KitField
          value={artist}
          onChangeText={onArtist}
          label={tt('torrent.song.artistLabel')}
          placeholder={tt('torrent.song.artistLabel')}
          maxLength={195}
          returnKeyType="next"
          blurOnSubmit={false}
          onSubmit={() => titleRef.current?.focus()}
        />
        <KitField
          inputRef={titleRef}
          value={title}
          onChangeText={onTitle}
          label={tt('torrent.song.titleLabel')}
          placeholder={tt('torrent.song.titleLabel')}
          maxLength={200}
          returnKeyType="search"
          onSubmit={onSearch}
        />
      </KitFieldGroup>
      {searching ? (
        <KitCard>
          <View style={{ flex: 1, gap: 10 }}>
            <Text style={text.title}>{stageTitle}</Text>
            <KitProgress value={known ? checked / known : 0} label={stageTitle} />
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              <ActivityIndicator size="small" color={theme.accent} />
              <Text style={[text.meta, { flex: 1 }]}>
                {tt('torrent.phone.song.matches', { n: matches.length })}
              </Text>
              <KitPill
                label={progress?.stopped ? tt('torrent.song.stopping') : tt('torrent.song.stop')}
                onPress={onStop}
                disabled={!!progress?.stopped}
              />
            </View>
          </View>
        </KitCard>
      ) : (
        <PrimaryAction
          label={tt('torrent.song.find')}
          icon={<SearchGlyph color={theme.accentInk} />}
          onPress={onSearch}
          disabled={!artist.trim() || !title.trim()}
        />
      )}
      {progress === null && !searching && (
        <Text style={text.hint}>{tt('torrent.phone.song.hint')}</Text>
      )}
      {!searching && progress && <Text style={text.caption}>{caption}</Text>}
      {matches.slice(0, 100).map(match => {
        const key = jobKey(match.release.id, match.file.index),
          inQueue = queued.has(key),
          name = match.file.name
        return (
          <KitCard
            key={key}
            trailing={
              inQueue ? (
                <CheckGlyph color={KIT.success} />
              ) : adding === key ? (
                <ActivityIndicator color={theme.accent} />
              ) : (
                <RoundAction
                  size={44}
                  backgroundColor={theme.accent}
                  icon={<PlusGlyph color={theme.accentInk} />}
                  label={tt('torrent.song.addAria', { name })}
                  onPress={() => onAdd(match)}
                  disabled={addDisabled}
                />
              )
            }
          >
            <View style={{ flex: 1, gap: 3 }}>
              <Text numberOfLines={2} style={text.title}>
                {name}
              </Text>
              <Text style={text.meta}>
                {tt('torrent.song.sizeSeeders', {
                  size: formatTorrentSize(match.file.size),
                  n: match.release.seeders
                })}
              </Text>
              <Text numberOfLines={1} style={text.caption}>
                {match.release.title}
              </Text>
              {inQueue && <Text style={text.ok}>{tt('torrent.song.inDownloads')}</Text>}
            </View>
          </KitCard>
        )
      })}
      {matches.length > 100 && <Text style={text.caption}>{tt('torrent.song.capped', { n: 100 })}</Text>}
      {!searching && progress && matches.length === 0 && (
        <KitCard>
          <Text style={[text.hint, { flex: 1 }]}>
            {tt(progress.hasMore ? 'torrent.song.noMatchesMore' : 'torrent.song.noMatchesDone')}
          </Text>
        </KitCard>
      )}
      {!searching && progress?.hasMore && (
        <KitPill stretch tone="link" label={tt('torrent.song.searchMore')} onPress={onMore} />
      )}
    </View>
  )
}
