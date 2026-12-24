import React from 'react'
import { Alert, Text, View } from 'react-native'
import { RoundAction, useNativeTheme } from '@singz/ui/native'
import { Icon } from '@singz/ui/native/icons'
import type { TorrentJob, TorrentQueue } from '../../../src/shared/torrent'
import { torrentBackgroundKey } from '../torrent'
import { CloseGlyph, TrashGlyph } from './bits'
import { KitCard, KitPill, KitProgress, KitSection, useKitText } from './TorrentKit'
import { formatTorrentSize, jobKey, jobStatusText, torrentJobPercent } from './TorrentModel'
import { describeTorrentError, tt } from './TorrentStrings'

export default function TorrentDownloads({
  queue,
  busy,
  importingKey,
  onPause,
  onResume,
  onRemove,
  onAdd
}: {
  queue: TorrentQueue
  busy: boolean
  importingKey: string | null
  onPause: () => void
  onResume: () => void
  onRemove: (job: TorrentJob) => void
  onAdd: (job: TorrentJob) => void
}): React.JSX.Element {
  const theme = useNativeTheme(),
    text = useKitText(),
    locked = busy || importingKey !== null,
    waiting = queue.downloads.filter(j => j.state !== 'complete'),
    ready = queue.downloads.filter(j => j.state === 'complete'),
    confirmRemove = (j: TorrentJob): void =>
      Alert.alert(tt('torrent.phone.remove.title'), tt('torrent.phone.remove.body', { name: j.name }), [
        { text: tt('torrent.phone.remove.keep'), style: 'cancel' },
        { text: tt('torrent.downloads.remove'), style: 'destructive', onPress: () => onRemove(j) }
      ])
  return (
    <View style={{ gap: 12 }} accessibilityState={{ busy: importingKey !== null }}>
      {queue.downloads.length === 0 && <Text style={text.hint}>{tt('torrent.downloads.empty')}</Text>}
      {waiting.length > 0 && (
        <>
          <View style={{ gap: 4 }}>
            <KitSection
              label={tt('torrent.downloads.queueTitle', { n: waiting.length })}
              trailing={
                <RoundAction
                  size={40}
                  icon={<Icon name={queue.paused ? 'play' : 'pause'} size={18} color={theme.text} />}
                  label={tt(queue.paused ? 'torrent.downloads.resume' : 'torrent.downloads.pause')}
                  onPress={queue.paused ? onResume : onPause}
                  disabled={locked}
                />
              }
            />
            <Text style={text.hint}>{tt(torrentBackgroundKey('queue'))}</Text>
          </View>
          {waiting.map(j => (
            <KitCard
              key={jobKey(j.release, j.index)}
              trailing={
                <RoundAction
                  size={40}
                  icon={<CloseGlyph color={theme.text} />}
                  label={tt('torrent.downloads.cancelAria', { name: j.name })}
                  onPress={() => onRemove(j)}
                  disabled={locked}
                />
              }
            >
              <View style={{ flex: 1, gap: 5 }}>
                <Text numberOfLines={1} style={text.title}>
                  {j.name}
                </Text>
                <Text style={text.meta}>{jobStatusText(j)}</Text>
                {(j.state === 'downloading' || j.state === 'verifying' || j.state === 'paused') && (
                  <KitProgress
                    value={torrentJobPercent(j) / 100}
                    tone={j.state === 'paused' ? 'idle' : 'accent'}
                    label={j.name}
                  />
                )}
                {j.error ? (
                  <Text accessibilityRole="alert" style={text.danger}>
                    {describeTorrentError(j.error).text}
                  </Text>
                ) : null}
              </View>
            </KitCard>
          ))}
        </>
      )}
      {ready.length > 0 && (
        <>
          <View style={{ gap: 4 }}>
            <KitSection label={tt('torrent.phone.ready.title', { n: ready.length })} />
            <Text style={text.hint}>{tt('torrent.phone.ready.hint')}</Text>
          </View>
          {ready.map(j => {
            const copying = importingKey === jobKey(j.release, j.index)
            return (
              <KitCard key={jobKey(j.release, j.index)}>
                <View style={{ flex: 1, gap: 8 }}>
                  <Text numberOfLines={1} style={text.title}>
                    {j.name}
                  </Text>
                  <Text style={text.meta}>
                    {tt('torrent.downloads.ready', { size: formatTorrentSize(j.size) })}
                  </Text>
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'flex-end',
                      gap: 12
                    }}
                  >
                    {!copying && (
                      <RoundAction
                        size={40}
                        icon={<TrashGlyph color={theme.dim} />}
                        label={tt('torrent.downloads.removeAria', { name: j.name })}
                        onPress={() => confirmRemove(j)}
                        disabled={locked}
                      />
                    )}
                    {copying ? (
                      <KitPill tone="accent" busy label={tt('torrent.phone.ready.copying')} onPress={() => {}} />
                    ) : (
                      <KitPill
                        tone="accent"
                        label={tt('torrent.phone.ready.add')}
                        accessibilityLabel={tt('torrent.phone.ready.addAria', { name: j.name })}
                        onPress={() => onAdd(j)}
                        disabled={locked}
                      />
                    )}
                  </View>
                </View>
              </KitCard>
            )
          })}
        </>
      )}
    </View>
  )
}
