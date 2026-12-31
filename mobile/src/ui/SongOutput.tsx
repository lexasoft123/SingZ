import React, { useCallback, useRef, useState, useSyncExternalStore } from 'react'
import { AppState, Platform, Pressable, StyleSheet, Switch, Text, View } from 'react-native'
import type { PlaybackBackend } from '../playback/backend'
import { voiceMonitorShown } from '../playback/voice-monitor-availability'
import {
  VOICE_MONITOR_GAIN_MAX_DB, VOICE_MONITOR_GAIN_MIN_DB, type VoiceMonitorUi, type VoiceMonitorView
} from '../playback/voice-monitor-view'
import { log } from '../log'
import { formatSongVolume, songVolumeFromDb, songVolumeToDb } from '../../../src/shared/song-volume'
import { Bar, C, SpeakerGlyph } from './bits'
import { KIT } from './tokens'
import { PeakMeter } from '@singz/ui/native/meter'
import { t } from '../i18n'

interface Reading { peakDb: number; clipped: boolean; available: boolean }
/** A small shared store keeps 20 Hz meter updates out of the lyric screen's
 * React tree. It reads five scalars, never the full playback/device status. */
export class SongOutputMonitor {
  private reading: Reading = { peakDb: -Infinity, clipped: false, available: false }
  private listeners = new Set<() => void>()
  private timer: ReturnType<typeof setInterval> | null = null
  private previousCount = 0
  private generation = 0
  private enabled = true
  constructor(private readonly backend: PlaybackBackend) {}
  get active(): boolean { return this.enabled }
  setActive(active: boolean): void {
    this.enabled = active
    if (!active) this.publish({ ...this.reading, peakDb: -Infinity, available: false })
  }
  snapshot = (): Reading => this.reading
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    if (!this.timer) this.timer = setInterval(() => this.tick(), 50)
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0 && this.timer) { clearInterval(this.timer); this.timer = null }
    }
  }
  private publish(next: Reading): void {
    if (next.peakDb === this.reading.peakDb && next.clipped === this.reading.clipped && next.available === this.reading.available) return
    this.reading = next
    this.listeners.forEach(listener => listener())
  }
  private tick(): void {
    if (!this.enabled || AppState.currentState !== 'active') return
    if (!this.backend.playing) { this.publish({ ...this.reading, peakDb: -Infinity }); return }
    const meter = this.backend.readOutputMeter()
    if (!meter.available) { this.publish({ ...this.reading, available: false }); return }
    const changed = meter.generation !== this.generation || meter.clippedBlocks !== this.previousCount
    this.generation = meter.generation
    this.previousCount = meter.clippedBlocks
    const db = songVolumeToDb(meter.peak)
    this.publish({ peakDb: Number.isFinite(db) ? Math.round(db * 10) / 10 : -Infinity,
      clipped: this.reading.clipped || (changed && meter.clippedBlocks > 0), available: true })
  }
  reset(): void {
    const meter = this.backend.readOutputMeter()
    if (meter.available) { this.previousCount = meter.clippedBlocks; this.generation = meter.generation }
    this.publish({ ...this.reading, clipped: false })
  }
}
function useReading(monitor: SongOutputMonitor): Reading {
  return useSyncExternalStore(monitor.subscribe, monitor.snapshot, monitor.snapshot)
}
export function SongOutputMeterButton({ monitor, gain, onPress }: { monitor: SongOutputMonitor; gain: number; onPress: () => void }): React.JSX.Element {
  const reading = useReading(monitor)
  return <Pressable testID="song-output-open" onPress={onPress} hitSlop={{ top: 6, bottom: 6 }} accessibilityRole="button" accessibilityLabel={`${t('phone.player.output.title')}, ${formatSongVolume(gain)}${reading.clipped ? `, ${t('phone.player.output.clip')}` : ''}`} style={s.meterButton}>
    {/* Both the live bar and held brick use peaks, keeping their gap meaningful. */}
    <PeakMeter db={reading.available ? reading.peakDb : -Infinity} peakDb={reading.available ? reading.peakDb : -Infinity} mini clipped={reading.clipped} identity={monitor} enabled={monitor.active} testID="song-output-mini-meter" />
  </Pressable>
}
export function SongOutputControls({ monitor, gain, onGain, onCommit, saveState, voiceMonitor }: {
  monitor: SongOutputMonitor; gain: number; onGain: (gain: number) => void; onCommit: (gain: number) => void
  saveState: 'saved' | 'saving' | 'failed'
  /** The "Hear my voice" controller. The row appears only with one AND when the platform's release flag is on. */
  voiceMonitor?: VoiceMonitorUi
}): React.JSX.Element {
  const reading = useReading(monitor)
  const previous = useRef(1)
  if (gain > 0) previous.current = gain
  const db = Math.max(-60, songVolumeToDb(gain))
  const value = (fraction: number): number => songVolumeFromDb(Math.round((-60 + fraction * 72) * 2) / 2)
  return <View style={s.body}>
    <Text style={s.sectionTitle}>{t('phone.player.output.title')}</Text>
    <View style={s.gainRow}>
      <Pressable testID="song-output-mute" style={s.mute} accessibilityRole="button" accessibilityLabel={t('phone.player.output.mute')} accessibilityState={{ selected: gain === 0 }} onPress={() => onCommit(gain > 0 ? 0 : previous.current)}>
        <SpeakerGlyph color={gain > 0 ? C.text : C.amber} slashed={gain === 0} />
      </Pressable>
      <Text testID="song-output-gain" style={s.gain} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.75}>{formatSongVolume(gain).replace(' dB', '')}<Text style={s.unit}> dB</Text></Text>
      <Pressable testID="song-output-reset" style={s.reset} accessibilityRole="button" onPress={() => onCommit(1)}><Text style={s.resetText}>{t('phone.player.output.reset')}</Text></Pressable>
    </View>
    <Bar value={(db + 60) / 72} onChange={v => onGain(value(v))} onCommit={v => onCommit(value(v))} color={C.amber} height={44}
      label={t('phone.player.output.title')} valueText={v => formatSongVolume(value(v))} />
    <View style={s.gainScale}>{['−∞', '−36', '−12', '0', '+12'].map((label, i) => <Text key={label} style={[s.tick,
      { left: `${[0, 33.33, 66.67, 83.33, 100][i]}%`, transform: [{ translateX: i === 0 ? 0 : i === 4 ? -24 : -8 }] }, i === 3 && { color: C.amber }]}>{label}</Text>)}</View>
    <View style={s.meterBlock}>
      <View style={s.meterHead}>
        <Text style={s.label}>{t('phone.player.output.peak')}</Text>
        <Text testID="song-output-peak" style={s.peakValue}>{reading.available ? formatSongVolume(Number.isFinite(reading.peakDb) ? 10 ** (reading.peakDb / 20) : 0).replace(' dB', '') : '—'}<Text style={s.peakUnit}> dBFS</Text></Text>
        <Pressable testID="song-output-clip" accessibilityRole="button" accessibilityState={{ selected: reading.clipped }} accessibilityLabel={t('phone.player.output.resetClip')} onPress={() => monitor.reset()} style={s.clip}>
          <View style={[s.led, reading.clipped && { backgroundColor: KIT.danger }]} /><Text style={[s.clipText, reading.clipped && { color: KIT.danger }]}>{t('phone.player.output.clip')}</Text>
        </Pressable>
      </View>
      <PeakMeter db={reading.available ? reading.peakDb : -Infinity} peakDb={reading.available ? reading.peakDb : -Infinity} identity={monitor} enabled={monitor.active} testID="song-output-full-meter" />
      <View style={s.meterScale}>{['−60', '−36', '−18', '−6', '0'].map((label, i) => <Text key={label} style={[s.scaleText, { left: `${[0, 40, 70, 90, 100][i]}%`, transform: [{ translateX: i === 0 ? 0 : i === 4 ? -6 : -10 }] }]}>{label}</Text>)}</View>
    </View>
    {reading.clipped && <Text style={s.hint}>{t('phone.player.output.clippedHint')}</Text>}
    <Text testID="song-output-save-state" style={[s.saved, saveState === 'failed' && { color: KIT.danger }]}>{saveState === 'saving' ? t('phone.player.output.saving') : saveState === 'failed' ? t('phone.player.output.saveFailed') : `✓  ${t('phone.player.output.saved')}`}</Text>
    {voiceMonitor && voiceMonitorShown(Platform.OS) && <VoiceMonitorRow ui={voiceMonitor} />}
  </View>
}

/** What the state line says, and whether it carries the Settings link. Engaged
 *  wins; then the reason (decision 10). The `never` check makes a new reason in
 *  the view type a compile error here until it has a line. */
function voiceMonitorLine(view: VoiceMonitorView): { text: string; settings: boolean } {
  if (view.engaged) {
    return { settings: false, text: view.queueMs !== null && view.queueMs > 0
      ? t('phone.player.monitor.lineEngaged', { ms: Math.round(view.queueMs) })
      : t('phone.player.monitor.lineEngagedNoDelay') }
  }
  const reason = view.reason
  switch (reason) {
    case '': return { settings: false, text: t(view.enabled ? 'phone.player.monitor.lineReady' : 'phone.player.monitor.lineOff') }
    case 'route-speaker':
    case 'device-lost': return { settings: false, text: t('phone.player.monitor.lineSpeaker') }
    case 'route-bluetooth':
    case 'route-wireless': return { settings: false, text: t('phone.player.monitor.lineWireless') }
    case 'route-car': return { settings: false, text: t('phone.player.monitor.lineCar') }
    case 'route-latency': return { settings: false, text: t('phone.player.monitor.lineLatency') }
    case 'background': return { settings: false, text: t('phone.player.monitor.lineReady') }
    case 'route-unknown': return { settings: false, text: t('phone.player.monitor.lineUnknown') }
    case 'no-input': return { settings: false, text: t('phone.player.monitor.lineNoInput') }
    case 'permission': return { settings: true, text: t('phone.player.monitor.linePermission') }
    case 'legacy-song': return { settings: false, text: t('phone.player.monitor.lineLegacySong') }
    case 'busy': return { settings: false, text: t('phone.player.monitor.lineBusy') }
    case 'error': return { settings: false, text: t('phone.player.monitor.lineError') }
    default: { const unhandled: never = reason; return unhandled }
  }
}
const formatVoiceDb = (db: number): string => `${db > 0 ? '+' : db < 0 ? '-' : ''}${Math.abs(db).toFixed(1)}`
const voiceDbFromFraction = (fraction: number): number => Math.max(VOICE_MONITOR_GAIN_MIN_DB, Math.min(VOICE_MONITOR_GAIN_MAX_DB,
  Math.round((VOICE_MONITOR_GAIN_MIN_DB + fraction * (VOICE_MONITOR_GAIN_MAX_DB - VOICE_MONITOR_GAIN_MIN_DB)) * 2) / 2))
function VoiceMonitorRow({ ui }: { ui: VoiceMonitorUi }): React.JSX.Element {
  // Call through `ui` so a controller written with ordinary methods keeps its `this`.
  const subscribe = useCallback((listener: () => void) => ui.subscribe(listener), [ui])
  const snapshot = useCallback(() => ui.snapshot(), [ui])
  const view = useSyncExternalStore(subscribe, snapshot, snapshot)
  /* While the finger is down the controller may not publish until release, so
     the knob follows the drag; the dragged value stands only as long as the
     published gain it was dragged from. */
  const [drag, setDrag] = useState<{ db: number; base: number } | null>(null)
  const db = drag && drag.base === view.gainDb ? drag.db : view.gainDb
  const line = voiceMonitorLine(view)
  const voicePeakDb = view.level !== null && view.level > 0 ? songVolumeToDb(view.level) : -Infinity
  const span = VOICE_MONITOR_GAIN_MAX_DB - VOICE_MONITOR_GAIN_MIN_DB
  return <View testID="voice-monitor-row" style={s.voice}>
    <View style={s.voiceHead}>
      <View style={s.voiceCopy}>
        <Text style={s.voiceTitle}>{t('phone.player.monitor.title')}</Text>
        <Text testID="voice-monitor-line" style={s.voiceLine}>{line.text}</Text>
        {line.settings && <Pressable testID="voice-monitor-settings" accessibilityRole="link" onPress={() => ui.openSettings()} style={s.voiceLink}>
          <Text style={s.voiceLinkText}>{t('phone.player.monitor.openSettings')}</Text>
        </Pressable>}
      </View>
      <Switch testID="voice-monitor-switch" value={view.enabled} disabled={!view.available}
        onValueChange={next => { void ui.setEnabled(next, true).catch(error => log('voice-monitor', String(error), 'error')) }}
        trackColor={{ false: '#4a4339', true: '#7c511d' }} thumbColor={view.enabled ? C.amber : '#b5aa98'}
        accessibilityLabel={t('phone.player.monitor.switchA11y')} />
    </View>
    {/* The voice as it leaves the microphone, before the level below: only while it is running. */}
    {view.engaged && <View testID="voice-monitor-meter-row" style={s.voiceMeter}>
      <PeakMeter db={voicePeakDb} peakDb={voicePeakDb} mini identity={ui} enabled testID="voice-monitor-meter" />
    </View>}
    {/* The level is a saved setting: it stays live with the switch off or the route refusing, so it can be set first. */}
    <View style={s.voiceLevelHead}>
      <Text style={s.label}>{t('phone.player.monitor.levelLabel')}</Text>
      <Text testID="voice-monitor-gain" style={s.peakValue}>{formatVoiceDb(db)}<Text style={s.peakUnit}> dB</Text></Text>
    </View>
    <Bar value={(db - VOICE_MONITOR_GAIN_MIN_DB) / span} color={C.amber} height={44} label={t('phone.player.monitor.levelLabel')}
      valueText={v => `${formatVoiceDb(voiceDbFromFraction(v))} dB`}
      onChange={v => { const next = voiceDbFromFraction(v); setDrag({ db: next, base: view.gainDb }); ui.setGain(next, false) }}
      onCommit={v => { const next = voiceDbFromFraction(v); setDrag({ db: next, base: view.gainDb }); ui.setGain(next, true) }} />
    <View style={s.gainScale}>{['−36', '0', '+24'].map((label, i) => <Text key={label} style={[s.tick,
      { left: `${[0, 60, 100][i]}%`, transform: [{ translateX: i === 0 ? 0 : i === 2 ? -24 : -4 }] }]}>{label}</Text>)}</View>
  </View>
}
const s = StyleSheet.create({
  meterButton: { flex: 1, minWidth: 44, height: 32, justifyContent: 'center', marginHorizontal: 10 },
  led: { width: 5, height: 5, borderRadius: 2, backgroundColor: C.faint },
  body: { paddingTop: 4, paddingBottom: 16, marginBottom: 12, borderBottomWidth: 1, borderBottomColor: C.hairline }, sectionTitle: { color: C.text, fontSize: 13, fontWeight: '600', marginBottom: 8 },
  gainRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 2 },
  mute: { width: 44, height: 44, borderRadius: 22, borderWidth: 1, borderColor: C.hairline, alignItems: 'center', justifyContent: 'center' },
  gain: { color: C.text, fontSize: 28, fontWeight: '400', letterSpacing: -1.5, fontVariant: ['tabular-nums'], flexShrink: 1 },
  unit: { color: C.dim, fontSize: 14, letterSpacing: 0 }, reset: { marginLeft: 'auto', minHeight: 44, flexShrink: 1, justifyContent: 'center', paddingLeft: 8 },
  resetText: { color: C.dim, fontSize: 13 }, gainScale: { height: 20, position: 'relative', marginHorizontal: 6 },
  tick: { position: 'absolute', color: C.dim, fontSize: 11 }, meterBlock: { marginTop: 4, paddingTop: 2 },
  meterHead: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 4 }, label: { color: C.dim, fontSize: 12 },
  peakValue: { marginLeft: 'auto', color: C.text, fontSize: 12, fontVariant: ['tabular-nums'] }, peakUnit: { color: C.dim, fontSize: 11 },
  clip: { minHeight: 44, minWidth: 49, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5 }, clipText: { color: C.dim, fontSize: 11 },
  meterScale: { position: 'relative', height: 14, marginTop: 8 }, scaleText: { position: 'absolute', color: C.dim, fontSize: 11 },
  hint: { color: KIT.danger, fontSize: 12, lineHeight: 18, marginTop: 8 }, saved: { color: C.dim, fontSize: 11, marginTop: 8 },
  voice: { marginTop: 14, paddingTop: 14, borderTopWidth: 1, borderTopColor: C.hairline },
  voiceHead: { flexDirection: 'row', alignItems: 'center', gap: 12 }, voiceCopy: { flex: 1 },
  voiceTitle: { color: C.text, fontSize: 13, fontWeight: '600' }, voiceLine: { color: C.dim, fontSize: 12, lineHeight: 18, marginTop: 2 },
  voiceLink: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' }, voiceLinkText: { color: C.amber, fontSize: 13 },
  voiceMeter: { marginTop: 8 }, voiceLevelHead: { flexDirection: 'row', alignItems: 'center', marginTop: 6 }
})
