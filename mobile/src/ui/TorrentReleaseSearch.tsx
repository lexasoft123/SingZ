import React from 'react'
import { ActivityIndicator, Text, View } from 'react-native'
import { PrimaryAction, useNativeTheme } from '@singz/ui/native'
import type { TorrentRelease, TorrentViewState } from '../../../src/shared/torrent'
import { SearchGlyph } from './bits'
import { KitCard, KitField, KitFieldGroup, KitPill, useKitText } from './TorrentKit'
import { formatTorrentSize } from './TorrentModel'
import { tt } from './TorrentStrings'

export default function TorrentReleaseSearch({
  state,
  query,
  onQuery,
  onSearch,
  onMore,
  onChoose
}: {
  state: TorrentViewState
  query: string
  onQuery: (v: string) => void
  onSearch: () => void
  onMore: () => void
  onChoose: (release: TorrentRelease) => void
}): React.JSX.Element {
  const theme = useNativeTheme(),
    text = useKitText()
  return (
    <View style={{ gap: 12 }}>
      <KitFieldGroup>
        <KitField
          value={query}
          onChangeText={onQuery}
          label={tt('torrent.release.queryRelease')}
          placeholder={tt('torrent.release.queryRelease')}
          maxLength={200}
          returnKeyType="search"
          onSubmit={onSearch}
        />
      </KitFieldGroup>
      <PrimaryAction
        label={tt('torrent.release.search')}
        icon={<SearchGlyph color={theme.accentInk} />}
        onPress={onSearch}
        disabled={state.busy || !query.trim()}
      />
      {state.busy && (
        <ActivityIndicator color={theme.accent} accessibilityLabel={tt('torrent.dialog.working')} />
      )}
      {state.query === '' && <Text style={text.hint}>{tt('torrent.release.searchPrompt')}</Text>}
      {state.query !== '' && state.releases.length > 0 && (
        <Text style={text.caption}>
          {tt('torrent.phone.release.summary', { n: state.releases.length })}
        </Text>
      )}
      {state.releases.map(release => {
        const size = release.size ? formatTorrentSize(release.size) : tt('torrent.release.sizeUnknown')
        return (
          <KitCard
            key={release.id}
            onPress={() => onChoose(release)}
            disabled={state.busy}
            accessibilityLabel={
              release.title +
              ', ' +
              tt('torrent.song.sizeSeeders', { size, n: release.seeders })
            }
            trailing={
              <View style={{ alignItems: 'center', minWidth: 48 }}>
                <Text
                  style={{
                    color: theme.accent,
                    fontSize: 18,
                    fontWeight: '800',
                    fontVariant: ['tabular-nums']
                  }}
                >
                  {release.seeders}
                </Text>
                <Text style={text.caption}>{tt('torrent.release.seeders')}</Text>
              </View>
            }
          >
            <View style={{ flex: 1, gap: 4 }}>
              <Text numberOfLines={3} style={text.title}>
                {release.title}
              </Text>
              <Text style={text.meta}>{size}</Text>
            </View>
          </KitCard>
        )
      })}
      {state.query !== '' && !state.busy && state.releases.length === 0 && (
        <Text style={text.hint}>{tt('torrent.release.noResults')}</Text>
      )}
      {state.hasMore && (
        <KitPill
          stretch
          tone="link"
          label={tt('torrent.release.more')}
          onPress={onMore}
          disabled={state.busy}
        />
      )}
    </View>
  )
}
