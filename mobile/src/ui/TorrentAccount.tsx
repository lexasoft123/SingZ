import React from 'react'
import { ActivityIndicator, Text, View } from 'react-native'
import { GlassSurface, Hairline, PrimaryAction, useNativeTheme } from '@singz/ui/native'
import type { TorrentSiteState } from '../../../src/shared/torrent'
import { KIT } from './tokens'
import { KitPill, useKitText } from './TorrentKit'
import { tt } from './TorrentStrings'

/** The account page. Cookies say `connected`; `site` says whether a page proved it. */
export default function TorrentAccount({
  connected,
  site,
  busy,
  onSignIn,
  onSignOut,
  onCheck
}: {
  connected: boolean
  site: TorrentSiteState
  busy: boolean
  onSignIn: () => void
  onSignOut: () => void
  onCheck: () => void
}): React.JSX.Element {
  const theme = useNativeTheme(),
    text = useKitText()
  if (!connected) {
    return (
      <GlassSurface radius={26} style={{ padding: 20, gap: 12 }}>
        <Text accessibilityRole="header" style={text.heading}>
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
      </GlassSurface>
    )
  }
  // No page has proved the session (it is still being checked, a check is
  // waiting, or the page was not one RuTracker's own): say that, and keep the
  // green for a session a page confirmed.
  const unconfirmed = site === 'unknown' || site === 'challenge'
  return (
    <GlassSurface radius={26} style={{ padding: 20, gap: 12 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 9 }}>
        <View
          style={{
            width: 9,
            height: 9,
            borderRadius: 5,
            backgroundColor: site === 'signed-in' ? KIT.success : theme.dim
          }}
        />
        <Text accessibilityRole="header" style={[text.heading, { flexShrink: 1 }]}>
          {tt(unconfirmed ? 'torrent.account.unconfirmedTitle' : 'torrent.account.connectedTitle')}
        </Text>
      </View>
      <Text style={text.hint}>
        {tt(unconfirmed ? 'torrent.account.unconfirmedBody' : 'torrent.account.connectedBody')}
      </Text>
      <Hairline />
      <View style={{ flexDirection: 'row', gap: 10, flexWrap: 'wrap' }}>
        {site === 'challenge' && (
          <KitPill
            tone="accent"
            label={tt('torrent.account.openCheck')}
            onPress={onCheck}
            disabled={busy}
          />
        )}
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
    </GlassSurface>
  )
}
