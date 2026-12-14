import React from 'react'
import { Keyboard, Text, View } from 'react-native'
import { GlassSurface, Hairline, PrimaryAction, StickyActionFooter, useNativeTheme } from '@singz/ui/native'
import type { TorrentViewState } from '../../../src/shared/torrent'
import { SearchGlyph } from './bits'
import { KitField, KitFieldGroup, KitRadioRow, useKitText } from './TorrentKit'
import { formatTorrentSize, jobKey } from './TorrentModel'
import { tt } from './TorrentStrings'

export function TorrentFilePicker({
  state,
  filter,
  onFilter,
  queued,
  onSelect
}: {
  state: TorrentViewState
  filter: string
  onFilter: (v: string) => void
  queued: Set<string>
  onSelect: (index: number) => void
}): React.JSX.Element {
  const theme = useNativeTheme(),
    text = useKitText(),
    listing = state.listing
  if (!listing) return <View />
  const words = filter.toLocaleLowerCase().split(/\s+/).filter(Boolean),
    files = listing.files.filter(f => {
      const hay = (f.path + ' ' + f.name).toLocaleLowerCase()
      return words.every(w => hay.includes(w))
    })
  return (
    <View style={{ gap: 12, paddingBottom: 132 }}>
      <Text style={text.caption}>
        {tt('torrent.phone.picker.meta', {
          size: formatTorrentSize(listing.total),
          n: state.release?.seeders ?? 0
        })}
      </Text>
      {listing.files.length > 8 && (
        <KitFieldGroup>
          <KitField
            value={filter}
            onChangeText={onFilter}
            label={tt('torrent.release.filterLabel')}
            placeholder={tt('torrent.release.filterLabel')}
            returnKeyType="done"
            onSubmit={Keyboard.dismiss}
            leading={<SearchGlyph color={theme.dim} />}
          />
        </KitFieldGroup>
      )}
      <GlassSurface
        radius={22}
        elevation="none"
        accessibilityRole="radiogroup"
        accessibilityLabel={tt('torrent.release.filesLabel')}
      >
        {files.map((file, i) => {
          const inQueue = !!state.release && queued.has(jobKey(state.release.id, file.index))
          return (
            <View key={file.index}>
              {i > 0 && <Hairline />}
              <KitRadioRow
                title={file.name}
                detail={inQueue ? tt('torrent.song.inDownloads') : file.path}
                meta={formatTorrentSize(file.size)}
                selected={state.selected === file.index}
                disabled={inQueue}
                onPress={() => onSelect(file.index)}
              />
            </View>
          )
        })}
      </GlassSurface>
    </View>
  )
}

export function TorrentFilePickerFooter({
  state,
  onAdd
}: {
  state: TorrentViewState
  onAdd: () => void
}): React.JSX.Element {
  const text = useKitText(),
    file = state.listing?.files.find(f => f.index === state.selected) ?? null
  return (
    <StickyActionFooter>
      <View style={{ maxWidth: 780, width: '100%', alignSelf: 'center', gap: 9 }}>
        <Text style={[text.caption, { textAlign: 'center' }]}>
          {file ? tt('torrent.phone.picker.onlyThis') : tt('torrent.release.selectPrompt')}
        </Text>
        <PrimaryAction
          label={
            file
              ? tt('torrent.release.addToQueueSize', { size: formatTorrentSize(file.size) })
              : tt('torrent.release.addToQueue')
          }
          onPress={onAdd}
          disabled={state.busy || !file}
        />
      </View>
    </StickyActionFooter>
  )
}
