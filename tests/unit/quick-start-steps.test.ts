/*
 * The desktop tour's step list: what it contains, in what order, in every
 * language, and how a step whose control is not on screen drops out. The
 * Record step points at the transport's Record button through a stable hook.
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { LOCALES } from '../../src/shared/i18n'
import { voice as voiceEn } from '../../src/shared/i18n/en/voice'
import { voice as voiceRu } from '../../src/shared/i18n/ru/voice'
import { voice as voiceEs } from '../../src/shared/i18n/es-419/voice'
import { voice as voicePt } from '../../src/shared/i18n/pt-BR/voice'
import {
  RECORD_GUIDE_TARGET,
  desktopGuideSteps,
  visibleGuideSteps
} from '../../src/shared/quick-start'
import { INITIAL_VOICE_MODEL, type VoiceController } from '../../src/renderer/src/audio/voice-take'
import { VoiceRecordButton } from '../../src/renderer/src/components/voice-record-button'

const ids = (locale: string): string[] => desktopGuideSteps(locale).map((step) => step.id)

describe('desktop tour order', () => {
  it('records yourself after the practice controls and before vocal training', () => {
    expect(ids('en')).toEqual([
      'browse',
      'saved',
      'split',
      'stems',
      'lyrics',
      'karaoke',
      'loop',
      'tempo',
      'record',
      'training',
      'sync',
      'settings'
    ])
  })
  it('keeps every pre-existing step on the control it pointed at before the list moved here', () => {
    const targets = Object.fromEntries(desktopGuideSteps('en').map((step) => [step.id, step.target]))
    expect(targets).toEqual({
      browse: '.browse',
      saved: '.lib .src-row:first-child, .lib-head',
      split: '.split-control > button.primary',
      stems: '.lane-controls',
      lyrics: '.lyrics-panel .lp-header',
      karaoke: '.transport .karaoke',
      loop: '.transport .loop',
      tempo: '.transport-right',
      record: '[data-guide="record"]',
      training: '[data-guide="training"]',
      sync: '.src-row.sub',
      settings: '[data-guide="settings"]'
    })
    // The selector does not depend on the language.
    for (const { value } of LOCALES) {
      expect(desktopGuideSteps(value).map((step) => step.target), value).toEqual(
        desktopGuideSteps('en').map((step) => step.target)
      )
    }
  })
  it('targets the Record button hook, and nothing else uses it', () => {
    const steps = desktopGuideSteps('en')
    expect(steps.find((step) => step.id === 'record')?.target).toBe('[data-guide="record"]')
    expect(RECORD_GUIDE_TARGET).toBe('[data-guide="record"]')
    expect(steps.filter((step) => step.target === RECORD_GUIDE_TARGET)).toHaveLength(1)
    expect(new Set(steps.map((step) => step.id)).size).toBe(steps.length)
  })
})

describe('Record step copy', () => {
  /** The words each language's own interface uses for the controls the step names. */
  const ui = {
    en: { dict: voiceEn, record: 'Record', takes: 'take' },
    ru: { dict: voiceRu, record: 'Запись', takes: 'дубл' },
    'es-419': { dict: voiceEs, record: 'Grabar', takes: 'toma' },
    'pt-BR': { dict: voicePt, record: 'Gravar', takes: 'take' }
  } as const
  const record = (locale: string) => desktopGuideSteps(locale).find((step) => step.id === 'record')!

  it.each(Object.keys(ui))('%s names the Voice track, the Record button, its key and the stacked takes', (locale) => {
    const { dict, record: label, takes } = ui[locale as keyof typeof ui]
    const step = record(locale)
    expect(step.title.trim()).not.toBe('')
    // The words match the real controls: the strip's name and the button's own label.
    expect(step.body).toContain(dict['player.voice.name'])
    expect(dict['player.voice.record']).toContain(label)
    expect(step.body).toContain(label)
    expect(step.body).toContain('(R)')
    expect(step.body.toLowerCase()).toContain(takes)
    // Short like its neighbours: one balloon, not a manual.
    expect(step.body.length).toBeLessThan(260)
  })
  it('is translated, not copied, for every language the tour has', () => {
    const en = record('en')
    for (const locale of ['ru', 'es-419', 'pt-BR']) {
      expect(record(locale).title).not.toBe(en.title)
      expect(record(locale).body).not.toBe(en.body)
    }
  })
  it('exists with non-empty copy for every language the app offers', () => {
    for (const { value } of LOCALES) {
      expect(ids(value), value).toEqual(ids('en'))
      for (const step of desktopGuideSteps(value)) {
        expect(step.title.trim(), `${value}/${step.id} title`).not.toBe('')
        expect(step.body.trim(), `${value}/${step.id} body`).not.toBe('')
      }
    }
  })
})

describe('steps drop out when their control is not on screen', () => {
  const steps = desktopGuideSteps('en')
  const shown = (visible: (selector: string) => boolean): string[] =>
    visibleGuideSteps(steps, visible).map((step) => step.id)

  it('without a song open (no Record button) the tour skips only the song-screen steps', () => {
    const library = new Set(['.browse', '.lib .src-row:first-child, .lib-head', '[data-guide="settings"]'])
    const list = shown((selector) => library.has(selector))
    expect(list).toEqual(['browse', 'saved', 'settings'])
    expect(list).not.toContain('record')
  })
  it('with a song open the Record step appears exactly when the Record button is there', () => {
    const song = (withRecord: boolean) => (selector: string): boolean =>
      selector !== '.browse' && selector !== '.src-row.sub' && (withRecord || selector !== RECORD_GUIDE_TARGET)
    const withButton = shown(song(true))
    const without = shown(song(false))
    expect(withButton).toContain('record')
    expect(without).not.toContain('record')
    // Dropping it changes nothing else, and the survivors keep their order.
    expect(withButton.filter((id) => id !== 'record')).toEqual(without)
    expect(withButton.indexOf('record')).toBe(withButton.indexOf('tempo') + 1)
    expect(withButton.indexOf('training')).toBe(withButton.indexOf('record') + 1)
  })
})

describe('the Record button carries the hook', () => {
  const controller = {
    subscribe: () => () => undefined,
    getSnapshot: () => INITIAL_VOICE_MODEL,
    toggleRecord: () => Promise.resolve()
  } as unknown as VoiceController
  const html = renderToStaticMarkup(createElement(VoiceRecordButton, { controller }))

  it('marks the one Record button the tour selector resolves to', () => {
    const buttons = [...html.matchAll(/<button\b[^>]*>/g)].map((match) => match[0])
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toContain('data-guide="record"')
    expect(buttons[0]).toContain('class="vs-rec-t')
    const hook = /^\[data-guide="([^"]+)"\]$/.exec(RECORD_GUIDE_TARGET)?.[1]
    expect(buttons[0]).toContain(`data-guide="${hook}"`)
  })
  it('stays on screen when no input device is found: disabled, not removed, so the step keeps its target', () => {
    const noInput = renderToStaticMarkup(
      createElement(VoiceRecordButton, {
        controller: {
          subscribe: () => () => undefined,
          getSnapshot: () => ({ ...INITIAL_VOICE_MODEL, songId: 'song', inputMissing: true }),
          toggleRecord: () => Promise.resolve()
        } as unknown as VoiceController
      })
    )
    expect(noInput).toContain('disabled=""')
    expect(noInput).toContain('aria-label="Record unavailable: no input found"')
    expect(noInput).toContain('data-guide="record"')
  })
})
