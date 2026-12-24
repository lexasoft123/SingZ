import fs from 'fs'
import path from 'path'
import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import { StyleSheet, Text, View } from 'react-native'
import { useNativeTheme } from '@singz/ui/native'
import {
  KitChip,
  KitField,
  KitFieldGroup,
  KitNotice,
  KitPanel,
  KitPill,
  KitProgress,
  KitRadioRow,
  KitRow,
  KitSection,
  useKitText
} from '../src/ui/TorrentKit'

function render(el: React.ReactElement): TestRenderer.ReactTestRenderer {
  let r!: TestRenderer.ReactTestRenderer
  act(() => { r = TestRenderer.create(el) })
  return r
}

describe('TorrentKit', () => {
  it('KitProgress clamps and reports its value', () => {
    const now = (value: number): number => {
      const r = render(<KitProgress value={value} label="Rail" />)
      const bar = r.root.findByProps({ accessibilityRole: 'progressbar' })
      expect(bar.props.accessibilityLabel).toBe('Rail')
      return bar.props.accessibilityValue.now
    }
    expect(now(0.426)).toBe(43)
    expect(now(-3)).toBe(0)
    expect(now(7)).toBe(100)
    expect(now(NaN)).toBe(0)
  })

  it('KitPill fires onPress, but not when busy or disabled', () => {
    const press = jest.fn()
    const fire = (p: { busy?: boolean; disabled?: boolean }): void => {
      const r = render(<KitPill label="Go" onPress={press} {...p} />)
      const b = r.root.findByProps({ accessibilityRole: 'button' })
      act(() => { if (!b.props.disabled) b.props.onPress() })
      expect(b.props.accessibilityState).toEqual({ disabled: !!p.disabled, busy: !!p.busy })
    }
    fire({})
    expect(press).toHaveBeenCalledTimes(1)
    fire({ busy: true })
    fire({ disabled: true })
    expect(press).toHaveBeenCalledTimes(1)
  })

  it('KitNotice danger is an alert and fires its action', () => {
    const act1 = jest.fn()
    const r = render(<KitNotice tone="danger" text="Expired" action={{ label: 'Retry', onPress: act1 }} />)
    expect(r.root.findAllByProps({ accessibilityRole: 'alert' }).length).toBeGreaterThan(0)
    act(() => { r.root.findByProps({ accessibilityLabel: 'Retry' }).props.onPress() })
    expect(act1).toHaveBeenCalledTimes(1)
  })

  it('KitChip keeps its label as written and reports selected', () => {
    const r = render(<KitChip label="MP3 only" selected onPress={() => undefined} />)
    const text = r.root.findByType(Text)
    expect(text.props.children).toBe('MP3 only')
    // iOS capitalises through capitalizedString, which lower-cases the rest of
    // each word: any transform here turns "MP3" into "Mp3".
    expect(StyleSheet.flatten(text.props.style).textTransform).toBeUndefined()
    expect(r.root.findByProps({ accessibilityRole: 'button' }).props.accessibilityState).toEqual({
      selected: true,
      disabled: false
    })
  })

  it('KitRadioRow reports checked', () => {
    const r = (selected: boolean) => render(<KitRadioRow title="a" selected={selected} onPress={() => undefined} />)
      .root.findByProps({ accessibilityRole: 'radio' }).props.accessibilityState
    expect(r(true).checked).toBe(true)
    expect(r(false).checked).toBe(false)
  })

  it('KitRow is a pressable row with no surface of its own: body, trailing slot, disabled and pressed', () => {
    const press = jest.fn()
    const r = render(
      <KitRow onPress={press} accessibilityLabel="Open it" trailing={<Text>trail</Text>}>
        <Text>body</Text>
      </KitRow>
    )
    const row = r.root.findByProps({ accessibilityRole: 'button' })
    expect(row.props.accessibilityLabel).toBe('Open it')
    const style = (pressed: boolean): any => StyleSheet.flatten(row.props.style({ pressed }))
    // no glass of its own: the card around it supplies the surface
    expect(style(false).backgroundColor).toBeUndefined()
    expect(style(false).borderRadius).toBeUndefined()
    expect(style(true).opacity).toBe(0.65)
    expect(r.root.findAllByType(Text).map(t => t.props.children)).toEqual(['body', 'trail'])
    act(() => { row.props.onPress() })
    expect(press).toHaveBeenCalledTimes(1)
    const off = render(<KitRow onPress={press} disabled><Text>x</Text></KitRow>).root.findByProps({ accessibilityRole: 'button' })
    expect(off.props.disabled).toBe(true)
    expect(off.props.accessibilityState).toEqual({ disabled: true })
    expect(StyleSheet.flatten(off.props.style({ pressed: false })).opacity).toBe(0.35)
  })

  it('KitField forwards submit and text', () => {
    const submit = jest.fn()
    const change = jest.fn()
    const r = render(<KitField value="" onChangeText={change} label="Artist" placeholder="Artist" onSubmit={submit} returnKeyType="next" />)
    const input = r.root.findByProps({ accessibilityLabel: 'Artist' })
    act(() => { input.props.onChangeText('x'); input.props.onSubmitEditing() })
    expect(change).toHaveBeenCalledWith('x')
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it('KitPill geometry is per tone: capsule accent, bare link, compact plain and danger', () => {
    const geo = (tone: 'plain' | 'accent' | 'link' | 'danger'): { box: any; text: any } => {
      const r = render(<KitPill label="Go" tone={tone} onPress={() => undefined} />)
      const btn = r.root.findByProps({ accessibilityRole: 'button' })
      const style = btn.props.style
      return {
        box: StyleSheet.flatten(typeof style === 'function' ? style({ pressed: false }) : style),
        text: StyleSheet.flatten(r.root.findByType(Text).props.style)
      }
    }
    const accent = geo('accent')
    expect(accent.box.borderRadius).toBe(22)
    expect(accent.text).toMatchObject({ fontSize: 14, fontWeight: '800' })
    const link = geo('link')
    expect(link.box).toMatchObject({ backgroundColor: 'transparent', borderColor: 'transparent', minHeight: 44 })
    expect(link.box.borderTopColor).toBeUndefined() // no glass rim on a bare link
    expect(link.text).toMatchObject({ fontSize: 14, fontWeight: '700' })
    for (const tone of ['plain', 'danger'] as const) {
      expect(geo(tone).box.borderRadius).toBe(15)
      expect(geo(tone).text).toMatchObject({ fontSize: 13, fontWeight: '800' })
    }
  })

  it('KitFieldGroup inset is a control-fill well, not a second glass surface', () => {
    const rootStyle = (inset: boolean): any => {
      const r = render(<KitFieldGroup inset={inset}><View /><View /></KitFieldGroup>)
      return StyleSheet.flatten((r.toJSON() as any).props.style)
    }
    const Probe = (p: { out: { current: any } }): null => {
      p.out.current = useNativeTheme()
      return null
    }
    const theme: { current: any } = { current: null }
    render(<Probe out={theme} />)
    const well = rootStyle(true)
    expect(well).toMatchObject({
      backgroundColor: theme.current.controlFill,
      borderColor: theme.current.controlLine,
      borderTopColor: theme.current.controlRim,
      borderWidth: 1,
      borderRadius: 16
    })
    const glass = rootStyle(false)
    expect(glass.backgroundColor).toBe(theme.current.glassFill)
    expect(glass.borderRadius).toBe(18)
  })

  it('KitPanel is the kit panel: 26 radius, 16 padding, 12 gap', () => {
    const r = render(<KitPanel><Text>x</Text></KitPanel>)
    expect(StyleSheet.flatten((r.toJSON() as any).props.style)).toMatchObject({ borderRadius: 26, padding: 16, gap: 12 })
  })

  it('KitSection only reserves a 44 pt row when it carries a trailing action', () => {
    const minHeight = (trailing?: React.ReactNode): unknown => {
      const r = render(<KitSection label="Queue" trailing={trailing} />)
      return StyleSheet.flatten((r.toJSON() as any).props.style).minHeight
    }
    expect(minHeight()).toBeUndefined()
    expect(minHeight(<View />)).toBe(44)
  })

  it('useKitText is the one-step-up scale: heading 18, title 16.5, no 12 pt caption', () => {
    let t: any
    const Probe = (): null => {
      t = useKitText()
      return null
    }
    render(<Probe />)
    expect(t.heading).toMatchObject({ fontSize: 18, lineHeight: 24, fontWeight: '800' })
    expect(t.title).toMatchObject({ fontSize: 16.5, lineHeight: 22, fontWeight: '800', letterSpacing: -0.2 })
    expect(t.meta).toMatchObject({ fontSize: 12.5, lineHeight: 17 })
    expect(t.hint).toMatchObject({ fontSize: 13, lineHeight: 19 })
    expect(t.caption).toBeUndefined()
  })

  it('source uses the kit theme and has no colour literal', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/ui/TorrentKit.tsx'), 'utf8')
    expect(src).toMatch(/useNativeTheme[^\n]*from '@singz\/ui\/native'/)
    expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(src).not.toMatch(/rgba?\(/)
    expect(src).not.toMatch(/white\(/)
    expect(src).not.toMatch(/import[^\n]*\bC\b[^\n]*from '\.\/bits'/)
  })
})
