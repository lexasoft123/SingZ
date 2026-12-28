/*
 * Gap-filling parts for the torrent screens. Built from the @singz/ui native
 * theme, glass recipe and tokens, with the kit's own geometry (pressed 0.65,
 * disabled 0.35, 1 px glass rims, utility label). Each part is a candidate for
 * upstreaming into @singz/ui (see the torrent redesign spec, section 5.3).
 * This is the only torrent file allowed to import Pressable / TextInput.
 */
import React, { Children, Fragment, useMemo } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type { TextStyle } from 'react-native'
import { GlassSurface, Hairline, useNativeTheme } from '@singz/ui/native'
import { KIT } from './tokens'
import { CloseGlyph } from './bits'
import { useLocale } from '../i18n'

const PRESSED = 0.65
const DISABLED = 0.35

/**
 * Kit candidate: the kit's reference panel, one glass card grouping a screen's
 * controls (the kit's referencePanel: 26 radius, 16 padding, 12 gap, default
 * elevation).
 */
export function KitPanel(p: { children: React.ReactNode }): React.JSX.Element {
  return <GlassSurface radius={26} style={k.panel}>{p.children}</GlassSurface>
}

/**
 * Kit candidate: native field group (grouped glass surface with hairlines).
 * `inset` is the in-card well (control fill and lines, as the app's selector
 * wells) for a group that already sits on a glass card: glass inside glass
 * would stack two translucent fills.
 */
export function KitFieldGroup(p: { children: React.ReactNode; inset?: boolean }): React.JSX.Element {
  const theme = useNativeTheme()
  const items = Children.toArray(p.children)
  const rows = items.map((child, i) => (
    <Fragment key={i}>
      {i > 0 && <Hairline />}
      {child}
    </Fragment>
  ))
  if (p.inset)
    return (
      <View
        style={[
          k.well,
          { backgroundColor: theme.controlFill, borderColor: theme.controlLine, borderTopColor: theme.controlRim }
        ]}
      >
        {rows}
      </View>
    )
  return (
    <GlassSurface radius={18} elevation="none" style={{ overflow: 'hidden' }}>
      {rows}
    </GlassSurface>
  )
}

/** Kit candidate: native text field row. */
export function KitField(p: {
  value: string
  onChangeText: (v: string) => void
  label: string
  placeholder: string
  onSubmit?: () => void
  returnKeyType?: 'next' | 'search' | 'done'
  maxLength?: number
  leading?: React.ReactNode
  inputRef?: React.Ref<TextInput>
  blurOnSubmit?: boolean
}): React.JSX.Element {
  const theme = useNativeTheme()
  return (
    <View style={k.fieldRow}>
      {p.leading}
      <TextInput
        ref={p.inputRef}
        value={p.value}
        onChangeText={p.onChangeText}
        accessibilityLabel={p.label}
        placeholder={p.placeholder}
        placeholderTextColor={theme.dim}
        selectionColor={theme.accent}
        onSubmitEditing={p.onSubmit}
        returnKeyType={p.returnKeyType}
        maxLength={p.maxLength}
        blurOnSubmit={p.blurOnSubmit}
        autoCorrect={false}
        autoCapitalize="none"
        style={[k.fieldInput, { color: theme.text }]}
      />
    </View>
  )
}

/**
 * Kit candidate: the kit's ChoiceChip, keeping its label's case.
 *
 * ChoiceChip sets `textTransform: 'capitalize'`, and iOS capitalises through
 * NSString's capitalizedString, which also lower-cases the rest of every word:
 * "MP3 only" came out "Mp3 Only", "Только MP3" "Только Mp3", and multi-word
 * translations got title-cased ("Bài Hát", "Mga Kanta"). Same geometry,
 * colours, states and opacities as ChoiceChip otherwise; retire this once the
 * kit lets a host opt out of the transform.
 */
export function KitChip(p: {
  label: string
  selected?: boolean
  disabled?: boolean
  onPress: () => void
}): React.JSX.Element {
  const theme = useNativeTheme()
  const selected = !!p.selected
  const disabled = !!p.disabled
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={p.onPress}
      style={({ pressed }) => [
        k.chip,
        { backgroundColor: theme.controlFill, borderColor: theme.controlLine, borderTopColor: theme.controlRim },
        selected && { borderColor: theme.accent, borderTopColor: theme.accent, backgroundColor: theme.accentSoft },
        disabled && { opacity: DISABLED },
        pressed && { opacity: PRESSED }
      ]}
    >
      <Text style={[k.chipText, { color: selected ? theme.accent : theme.dim }]}>{p.label}</Text>
    </Pressable>
  )
}

/** Kit candidate: compact labelled button with tones. */
export function KitPill(p: {
  label: string
  onPress: () => void
  tone?: 'plain' | 'accent' | 'link' | 'danger'
  disabled?: boolean
  busy?: boolean
  stretch?: boolean
  accessibilityLabel?: string
}): React.JSX.Element {
  const theme = useNativeTheme()
  const tone = p.tone ?? 'plain'
  const disabled = !!p.disabled
  const busy = !!p.busy
  const textColor = tone === 'accent' ? theme.accentInk : tone === 'link' ? theme.accent : tone === 'danger' ? theme.danger : theme.text
  // accent is the capsule (Quick start's "Take a tour"); link is a bare text
  // link (Train's "See all"); plain and danger keep the compact control
  const surface =
    tone === 'accent'
      ? { backgroundColor: theme.accent, borderColor: theme.accent, borderRadius: 22 }
      : tone === 'link'
        ? { backgroundColor: 'transparent', borderColor: 'transparent' }
        : { backgroundColor: theme.controlFill, borderColor: theme.controlLine, borderTopColor: theme.controlRim }
  const label = tone === 'accent' ? k.pillTextAccent : tone === 'link' ? k.pillTextLink : k.pillText
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={p.accessibilityLabel ?? p.label}
      accessibilityState={{ disabled, busy }}
      disabled={disabled || busy}
      onPress={p.onPress}
      style={({ pressed }) => [k.pill, surface, p.stretch && k.stretch, disabled && { opacity: DISABLED }, pressed && { opacity: PRESSED }]}
    >
      {busy && <ActivityIndicator size="small" color={textColor} />}
      <Text numberOfLines={1} style={[label, { color: textColor }]}>{p.label}</Text>
    </Pressable>
  )
}

/** Kit candidate: native banner with an optional action (the kit Banner is web-only). */
export function KitNotice(p: {
  tone: 'danger' | 'info'
  text: string
  action?: { label: string; onPress: () => void; disabled?: boolean }
  onDismiss?: () => void
  dismissLabel?: string
}): React.JSX.Element {
  const theme = useNativeTheme()
  const danger = p.tone === 'danger'
  return (
    <View
      accessibilityRole={danger ? 'alert' : undefined}
      accessibilityLiveRegion={danger ? undefined : 'polite'}
      style={[
        k.notice,
        danger
          ? { backgroundColor: KIT.dangerSurface, borderColor: KIT.dangerSurfaceLine }
          : { backgroundColor: theme.controlFill, borderColor: theme.controlLine }
      ]}
    >
      <Text style={[k.noticeText, { color: danger ? KIT.dangerSurfaceText : theme.text }]}>{p.text}</Text>
      {p.action && <KitPill tone="accent" label={p.action.label} onPress={p.action.onPress} disabled={p.action.disabled} />}
      {p.onDismiss && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={p.dismissLabel}
          onPress={p.onDismiss}
          style={({ pressed }) => [k.dismiss, pressed && { opacity: PRESSED }]}
        >
          <CloseGlyph color={danger ? KIT.dangerSurfaceText : theme.dim} />
        </Pressable>
      )}
    </View>
  )
}

/** Kit candidate: progress rail. */
export function KitProgress(p: { value: number; label: string; tone?: 'accent' | 'idle' }): React.JSX.Element {
  const theme = useNativeTheme()
  const v = Number.isFinite(p.value) ? Math.min(1, Math.max(0, p.value)) : 0
  const now = Math.round(v * 100)
  return (
    <View
      accessibilityRole="progressbar"
      accessibilityLabel={p.label}
      accessibilityValue={{ min: 0, max: 100, now }}
      style={[k.rail, { backgroundColor: theme.controlLine }]}
    >
      <View style={[k.railFill, { width: `${now}%`, backgroundColor: p.tone === 'idle' ? theme.dim : theme.accent }]} />
    </View>
  )
}

/** Kit candidate: compact list card (ListEntry lacks line clamp and compact title). */
export function KitCard(p: {
  children: React.ReactNode
  trailing?: React.ReactNode
  onPress?: () => void
  disabled?: boolean
  /** Spoken name of a pressable card; a plain card is read from its text. */
  accessibilityLabel?: string
}): React.JSX.Element {
  const body = (
    <>
      <View style={k.cardBody}>{p.children}</View>
      {p.trailing}
    </>
  )
  if (!p.onPress) {
    return <GlassSurface radius={22} elevation="none" style={k.card}>{body}</GlassSurface>
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={p.accessibilityLabel}
      accessibilityState={{ disabled: !!p.disabled }}
      disabled={p.disabled}
      onPress={p.onPress}
    >
      {({ pressed }) => (
        <GlassSurface radius={22} elevation="none" style={[k.card, p.disabled && { opacity: DISABLED }, pressed && { opacity: PRESSED }]}>
          {body}
        </GlassSurface>
      )}
    </Pressable>
  )
}

/**
 * Kit candidate: a pressable row with no surface of its own, for the header of a
 * card that holds more rows (KitCard is a whole card, and only this file may
 * import Pressable). Same body, trailing slot and pressed/disabled opacities.
 */
export function KitRow(p: {
  children: React.ReactNode
  trailing?: React.ReactNode
  onPress: () => void
  disabled?: boolean
  accessibilityLabel?: string
}): React.JSX.Element {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={p.accessibilityLabel}
      accessibilityState={{ disabled: !!p.disabled }}
      disabled={p.disabled}
      onPress={p.onPress}
      style={({ pressed }) => [k.row, p.disabled && { opacity: DISABLED }, pressed && { opacity: PRESSED }]}
    >
      <View style={k.cardBody}>{p.children}</View>
      {p.trailing}
    </Pressable>
  )
}

/** Kit candidate: the kit's list chevron (ListEntry's trailing glyph), decorative. */
export function KitChevron(): React.JSX.Element {
  const theme = useNativeTheme()
  return (
    <Text accessible={false} importantForAccessibility="no" maxFontSizeMultiplier={1.3} style={[k.chevron, { color: theme.accent }]}>›</Text>
  )
}

/** Kit candidate: radio row / radio group member. */
export function KitRadioRow(p: {
  title: string
  detail?: string
  meta?: string
  selected: boolean
  disabled?: boolean
  onPress: () => void
}): React.JSX.Element {
  const theme = useNativeTheme()
  const text = useKitText()
  const ring = p.selected ? theme.accent : theme.dim
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: p.selected, disabled: !!p.disabled }}
      disabled={p.disabled}
      onPress={p.onPress}
      style={({ pressed }) => [k.radioRow, p.disabled && { opacity: DISABLED }, pressed && { opacity: PRESSED }]}
    >
      <View style={[k.ring, { borderColor: ring }]}>
        {p.selected && <View style={[k.dot, { backgroundColor: theme.accent }]} />}
      </View>
      <View style={k.cardBody}>
        <Text numberOfLines={1} style={[text.title, p.selected && { color: theme.accent }]}>{p.title}</Text>
        {p.detail != null && <Text numberOfLines={1} style={text.meta}>{p.detail}</Text>}
      </View>
      {p.meta != null && <Text style={text.meta}>{p.meta}</Text>}
    </Pressable>
  )
}

/** Kit candidate: section label (the kit's utilityLabel style is private). */
export function KitSection(p: { label: string; trailing?: React.ReactNode }): React.JSX.Element {
  const theme = useNativeTheme()
  // the app's language, not the device's: a Turkish SingZ on an English
  // phone still writes "İNDİR", not "INDIR"
  const locale = useLocale()
  return (
    <View style={[k.section, !!p.trailing && k.sectionTall]}>
      <Text accessibilityRole="header" style={[k.sectionLabel, { color: theme.dim }]}>{p.label.toLocaleUpperCase(locale)}</Text>
      {p.trailing}
    </View>
  )
}

/** Kit candidate: shared text styles for the torrent screens. */
export function useKitText(): { heading: TextStyle; title: TextStyle; meta: TextStyle; hint: TextStyle; ok: TextStyle; danger: TextStyle } {
  const theme = useNativeTheme()
  return useMemo(() => {
    const meta: TextStyle = { fontSize: 12.5, lineHeight: 17, color: theme.dim, fontVariant: ['tabular-nums'] }
    return {
      heading: { fontSize: 18, lineHeight: 24, fontWeight: '800', color: theme.text },
      title: { fontSize: 16.5, lineHeight: 22, fontWeight: '800', letterSpacing: -0.2, color: theme.text },
      meta,
      hint: { fontSize: 13, lineHeight: 19, color: theme.dim },
      ok: { ...meta, color: KIT.success, fontWeight: '700' },
      danger: { ...meta, color: theme.danger }
    }
  }, [theme])
}

/** Kit candidate icon: account (person), drawn from Views. */
export function PersonGlyph(p: { color: string }): React.JSX.Element {
  return (
    <View style={k.person}>
      <View style={[k.personHead, { borderColor: p.color }]} />
      <View style={[k.personBody, { borderColor: p.color }]} />
    </View>
  )
}

/** Kit candidate icon: plus. */
export function PlusGlyph(p: { color: string }): React.JSX.Element {
  return (
    <View style={k.plus}>
      <View style={[k.plusBar, { width: 18, height: 2.5, backgroundColor: p.color }]} />
      <View style={[k.plusBar, { width: 2.5, height: 18, backgroundColor: p.color }]} />
    </View>
  )
}

/** Kit candidate icon: check mark (default colour: success). */
export function CheckGlyph(p: { color?: string }): React.JSX.Element {
  const color = p.color ?? KIT.success
  return (
    <View style={k.check}>
      <View style={[k.checkMark, { borderColor: color }]} />
    </View>
  )
}

const k = StyleSheet.create({
  panel: { padding: 16, gap: 12 },
  well: { borderWidth: 1, borderRadius: 16, borderCurve: 'continuous', overflow: 'hidden' },
  fieldRow: { minHeight: 52, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center', gap: 10 },
  fieldInput: { flex: 1, minHeight: 52, fontSize: 16, paddingVertical: 0 },
  pill: { minHeight: 44, paddingHorizontal: 15, borderRadius: 15, borderCurve: 'continuous', borderWidth: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  stretch: { alignSelf: 'stretch' },
  pillText: { fontSize: 13, fontWeight: '800' },
  pillTextAccent: { fontSize: 14, fontWeight: '800' },
  pillTextLink: { fontSize: 14, fontWeight: '700' },
  // ChoiceChip's own geometry and type, minus its textTransform
  chip: { minHeight: 42, minWidth: 42, paddingHorizontal: 13, borderRadius: 15, borderCurve: 'continuous', borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  chipText: { fontSize: 13, fontWeight: '700' },
  notice: { borderRadius: 18, borderCurve: 'continuous', borderWidth: 1, paddingVertical: 10, paddingLeft: 14, paddingRight: 10, flexDirection: 'row', alignItems: 'center', gap: 12 },
  noticeText: { flex: 1, fontSize: 13, lineHeight: 19 },
  dismiss: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  rail: { height: 6, borderRadius: 3, overflow: 'hidden' },
  railFill: { height: '100%', borderRadius: 3 },
  card: { paddingTop: 14, paddingRight: 12, paddingBottom: 14, paddingLeft: 16, flexDirection: 'row', alignItems: 'center', gap: 12 },
  cardBody: { flex: 1, minWidth: 0 },
  row: { paddingTop: 14, paddingRight: 12, paddingBottom: 14, paddingLeft: 16, flexDirection: 'row', alignItems: 'center', gap: 12 },
  // the kit's listChevron
  chevron: { fontSize: 32 },
  radioRow: { minHeight: 58, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center', gap: 12 },
  ring: { width: 22, height: 22, borderRadius: 11, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  dot: { width: 10, height: 10, borderRadius: 5 },
  section: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sectionTall: { minHeight: 44 },
  sectionLabel: { fontSize: 12, lineHeight: 16, fontWeight: '900', letterSpacing: 1.2 },
  person: { width: 22, height: 22, alignItems: 'center' },
  personHead: { width: 9, height: 9, borderRadius: 5, borderWidth: 1.8, marginTop: 1 },
  personBody: { width: 16, height: 8, marginTop: 2, borderWidth: 1.8, borderTopLeftRadius: 8, borderTopRightRadius: 8, borderBottomWidth: 0 },
  plus: { width: 18, height: 18, alignItems: 'center', justifyContent: 'center' },
  plusBar: { position: 'absolute', borderRadius: 1.5 },
  check: { width: 20, height: 20, alignItems: 'center', justifyContent: 'center' },
  checkMark: { width: 7, height: 12, borderRightWidth: 2.5, borderBottomWidth: 2.5, transform: [{ rotate: '45deg' }], marginTop: -2 }
})
