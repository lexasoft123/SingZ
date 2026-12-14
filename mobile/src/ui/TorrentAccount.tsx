import React from 'react'
import { ActivityIndicator, Text, View } from 'react-native'
import { Hairline, PrimaryAction, SettingsCard, useNativeTheme } from '@singz/ui/native'
import { KIT } from './tokens'
import { KitPill, useKitText } from './TorrentKit'
import { tt } from './TorrentStrings'

export default function TorrentAccount({
  connected,
  busy,
  onSignIn,
  onSignOut
}: {
  connected: boolean
  busy: boolean
  onSignIn: () => void
  onSignOut: () => void
}): React.JSX.Element {
  const theme = useNativeTheme(),
    text = useKitText()
  if (!connected) {
    return (
      <SettingsCard>
        <View style={{ padding: 16, gap: 12 }}>
          <Text accessibilityRole="header" style={text.title}>
            {tt('torrent.account.signInTitle')}
          </Text>
          <Text style={text.hint}>{tt('torrent.phone.account.signInBody')}</Text>
          <PrimaryAction label={tt('torrent.account.signIn')} onPress={onSignIn} disabled={busy} />
          {busy && (
            <ActivityIndicator
              color={theme.accent}
              accessibilityLabel={tt('torrent.dialog.working')}
            />
          )}
        </View>
      </SettingsCard>
    )
  }
  return (
    <SettingsCard>
      <View style={{ padding: 16, gap: 12 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 9 }}>
          <View
            style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: KIT.success }}
          />
          <Text accessibilityRole="header" style={[text.title, { flexShrink: 1 }]}>
            {tt('torrent.account.connectedTitle')}
          </Text>
        </View>
        <Text style={text.hint}>{tt('torrent.account.connectedBody')}</Text>
        <Hairline />
        <View style={{ flexDirection: 'row', gap: 10, flexWrap: 'wrap' }}>
          <KitPill
            label={tt('torrent.account.signInAgain')}
            onPress={onSignIn}
            disabled={busy}
          />
          <KitPill
            label={tt('torrent.account.signOut')}
            tone="danger"
            onPress={onSignOut}
            disabled={busy}
          />
        </View>
      </View>
    </SettingsCard>
  )
}
