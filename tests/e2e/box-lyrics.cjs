'use strict'
// Real React and Box CSS, driven by a deterministic animation clock.
const watchdog = require('../shared/watchdog.cjs').arm('box-lyrics')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { build } = require('esbuild')
const { chromium } = require('playwright-core')
const root = path.resolve(__dirname, '../..')
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'singz-box-lyrics-'))
const entry = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { PlayerLyrics } from './src/renderer/src/box/PlayerLyrics';
let now = 1000, id = 0, frames = new Map();
Object.defineProperty(performance, 'now', { value: () => now });
window.requestAnimationFrame = callback => { frames.set(++id, callback); return id };
window.cancelAnimationFrame = key => frames.delete(key);
const lines = Array.from({ length: 12 }, (_, i) => ({ start: 10 + i * 4, end: 13 + i * 4,
  text: 'Wide city fade away ' + i, words: [{ w: 'Wide city fade away ' + i, s: 10 + i * 4, e: 13 + i * 4 }] }));
const root = createRoot(document.getElementById('root'));
window.lyrics = {
  lines,
  render(position, playing = false, next = lines) { flushSync(() => root.render(createElement(PlayerLyrics, { lines: next, position, playing, rate: 1 }))) },
  step(ms) { now += ms; const callbacks = [...frames.values()]; frames.clear(); flushSync(() => callbacks.forEach(cb => cb(now))) },
};
window.lyrics.render(29.7);
`
let browser
async function run() {
  const bundle = await build({ stdin: { contents: entry, resolveDir: root, loader: 'tsx' }, bundle: true, write: false,
    platform: 'browser', format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' } })
  const font = fs.readFileSync(path.join(root, 'node_modules/@fontsource-variable/bricolage-grotesque/files/bricolage-grotesque-latin-wght-normal.woff2')).toString('base64')
  const css = fs.readFileSync(path.join(root, 'src/renderer/src/box/styles.css'), 'utf8')
  const html = path.join(scratch, 'index.html')
  fs.writeFileSync(html, `<!doctype html><style>@font-face { font-family:'Bricolage Grotesque Variable'; src:url(data:font/woff2;base64,${font}); font-weight:100 900; } ${css} #root {height:687px;display:flex;flex-direction:column}</style><div class="box-tv" style="width:1600px;height:900px"><div id="root"></div></div><script>${bundle.outputFiles[0].text}</script>`)
  const executablePath = process.env.E2E_CHROME || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined)
  browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true })
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(pathToFileURL(html).href)
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(200)
  const settle = async () => { await page.evaluate(() => { for (let i = 0; i < 24; i++) window.lyrics.step(33) }) }
  const rows = () => page.evaluate(() => [...document.querySelectorAll('[data-lyric-line]')].map(slot => {
    const el = slot.querySelector('.player-lyric-scale'), m = new DOMMatrix(getComputedStyle(el).transform)
    return { index: Number(slot.dataset.lyricLine), context: slot.dataset.context, y: m.m42, scale: m.a, opacity: Number(el.style.opacity), text: slot.querySelector('p').textContent }
  }))
  await watchdog.run('six fixed slots and line advance', 30, async () => {
    await settle()
    assert.equal(await page.locator('.player-lyrics').evaluate(el => el.clientHeight), 687)
    const before = await rows(), visible = before.filter(row => row.context === 'visible')
    assert.deepEqual(visible.map(row => row.index), [2, 3, 4, 5, 6, 7])
    const sizes = [38, 42, 60, 46, 42, 38]
    visible.forEach((row, i) => assert.ok(Math.abs(row.scale - sizes[i] / 60) < .001, JSON.stringify(visible)))
    assert.ok(visible.every((row, i) => i === 0 || row.y > visible[i - 1].y))
    const priorCurrentY = visible[2].y
    await page.evaluate(() => { window.savedWord = document.querySelector('[data-line="5"][data-lyric-word]') })
    // Advance naturally across the next boundary; the existing next row glides into the current slot.
    await page.evaluate(() => window.lyrics.render(29.7, true))
    await page.evaluate(() => window.lyrics.step(151))
    const start = (await rows()).find(row => row.index === 5).y
    await page.evaluate(() => {
      window.layoutReads = 0
      const bounds = Element.prototype.getBoundingClientRect
      Element.prototype.getBoundingClientRect = function () { window.layoutReads++; return bounds.call(this) }
      try { window.lyrics.step(275) } finally { Element.prototype.getBoundingClientRect = bounds }
    })
    assert.equal(await page.evaluate(() => window.layoutReads), 0, 'animation frames do not read layout')
    const middle = (await rows()).find(row => row.index === 5).y
    await page.evaluate(() => window.lyrics.step(275))
    const end = (await rows()).find(row => row.index === 5).y
    assert.ok(Math.abs(end - priorCurrentY) < .1, JSON.stringify({ start, middle, end, priorCurrentY }))
    assert.ok(Math.abs(start - end) > 20 && Math.abs(middle - (start + end) / 2) < 1, JSON.stringify({ start, middle, end }))
    assert.equal(await page.locator('.current').getAttribute('data-line'), '5')
    assert.equal(await page.evaluate(() => window.savedWord === document.querySelector('[data-line="5"][data-lyric-word]')), true, 'adjacent advance retains word nodes')
    await page.evaluate(() => window.lyrics.render(38.1, false))
    assert.equal(await page.locator('.current').getAttribute('data-line'), '7')
    const seek = (await rows()).find(row => row.index === 7)
    assert.ok(Math.abs(seek.y - priorCurrentY) < .1 && Math.abs(seek.scale - 1) < .001, JSON.stringify(seek))
    console.log('PASS six ordered fixed slots, smoothstep glide and immediate seek snap')
  })
  await watchdog.run('long lines shrink and clip', 30, async () => {
    const sample = async count => {
      await page.evaluate(count => { const lines = window.lyrics.lines.map(line => ({ ...line, text: 'W'.repeat(count), words: [] })); window.lyrics.render(26.1, false, lines) }, count)
      await settle()
      return page.locator('.current').evaluate(el => { const wrapper = el.closest('.player-lyric-scale'), area = el.closest('.player-lyrics'), m = new DOMMatrix(getComputedStyle(wrapper).transform); return { scale: m.a, width: el.getBoundingClientRect().width, available: area.clientWidth - 88, overflow: getComputedStyle(area).overflow, mask: getComputedStyle(area).maskImage } })
    }
    const short = await sample(8), medium = await sample(25), long = await sample(100)
    assert.ok(short.scale > medium.scale && medium.scale > .7 && medium.scale < 1, JSON.stringify({ short, medium }))
    assert.ok(Math.abs(long.scale - .7) < .001 && long.width > long.available && long.overflow === 'hidden', JSON.stringify(long))
    console.log('PASS long lines shrink to the 70% floor then clip')
  })
  await watchdog.run('empty, one line and countdown', 30, async () => {
    await page.evaluate(() => window.lyrics.render(0, false, []))
    assert.equal(await page.locator('[data-lyric-line]').count(), 0)
    await page.evaluate(() => window.lyrics.render(1, true, [window.lyrics.lines[0]]))
    await settle()
    assert.equal(await page.locator('[data-lyric-line]').count(), 1)
    assert.equal(await page.locator('.current').getAttribute('data-line'), '0')
    const countdown = await page.locator('.player-singing-countdown').evaluate(el => { const a = el.getBoundingClientRect(), b = el.closest('.player-lyric-scale').querySelector('p').getBoundingClientRect(); return { bottom: a.bottom, top: b.top, left: a.left, textLeft: b.left } })
    assert.ok(countdown.bottom <= countdown.top && Math.abs(countdown.left - countdown.textLeft) < 1, JSON.stringify(countdown))
    console.log('PASS empty and single-line viewport and countdown above its target')
  })
  await watchdog.run('shaped word highlighting', 30, async () => {
    await page.evaluate(() => window.lyrics.render(26.1, false))
    await settle()
    const word = page.locator('.current [data-lyric-word]').first()
    const initial = await word.evaluate(el => ({ pen: parseFloat(el.style.getPropertyValue('--lyric-pen')), core: getComputedStyle(el.querySelector('.lyric-ink-core')).maskImage, glow: getComputedStyle(el.querySelector('.lyric-ink-glow')).maskImage }))
    await page.evaluate(() => window.lyrics.render(26.8, false))
    const later = await word.evaluate(el => parseFloat(el.style.getPropertyValue('--lyric-pen')))
    assert.ok(initial.core.includes('linear-gradient') && initial.glow.includes('linear-gradient'))
    assert.ok(later > initial.pen, JSON.stringify({ initial, later }))
    assert.ok(await page.locator('.player-sr').textContent())
    await page.evaluate(() => { document.body.classList.add('modal-open'); window.lyrics.render(27.5, false) })
    assert.equal(await word.evaluate(el => parseFloat(el.style.getPropertyValue('--lyric-pen'))), later, 'modal suspends lyric painting')
    await page.evaluate(() => { document.body.classList.remove('modal-open') })
    await page.waitForTimeout(20) // MutationObserver resumes at the accepted position.
    assert.ok(await word.evaluate(el => parseFloat(el.style.getPropertyValue('--lyric-pen'))) > later, 'closing modal resumes at the current position')
    console.log('PASS shaped glyph masks advance and lyrics remain accessible')
  })
  await watchdog.run('wrapped word fallback', 30, async () => {
    await page.evaluate(() => {
      window.lyrics.render(26.1, false)
      const style = document.createElement('style')
      style.id = 'wrap-test'
      style.textContent = '.player-shaped-word { white-space: normal; width: 120px; overflow-wrap: anywhere }'
      document.head.appendChild(style)
      window.dispatchEvent(new Event('resize'))
    })
    await settle()
    const word = page.locator('.current [data-lyric-word]').first()
    assert.equal(await word.getAttribute('data-multiline'), 'true')
    assert.equal(await word.locator('.lyric-ink-core').evaluate(el => getComputedStyle(el).display), 'none')
    assert.equal(await word.getAttribute('data-singing'), 'false')
    await page.evaluate(() => { document.getElementById('wrap-test').remove(); window.dispatchEvent(new Event('resize')) })
    await settle()
    console.log('PASS wrapped word disables single-run highlight geometry')
  })
  await watchdog.run('occluded deferred tail measurement', 30, async () => {
    for (const occlusion of ['modal', 'hidden']) {
      await page.evaluate(() => window.lyrics.render(13.7, false))
      await settle()
      await page.evaluate(occlusion => {
        window.lyrics.render(13.86, false)
        if (occlusion === 'modal') document.body.classList.add('modal-open')
        else { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')) }
        window.lyrics.step(33); window.lyrics.step(33)
      }, occlusion)
      const tail = page.locator('[data-lyric-line="5"]')
      assert.equal(await tail.count(), 1)
      assert.equal(await tail.locator('.player-lyric-scale').evaluate(el => el.style.transform), '', `${occlusion}: tail is not measured while occluded`)
      assert.equal(await tail.locator('[data-lyric-word]').first().getAttribute('data-multiline'), null, `${occlusion}: word geometry is deferred`)
      await page.evaluate(occlusion => {
        if (occlusion === 'modal') document.body.classList.remove('modal-open')
        else { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')) }
      }, occlusion)
      await page.waitForTimeout(20)
      await settle()
      assert.notEqual(await tail.locator('.player-lyric-scale').evaluate(el => el.style.transform), '', `${occlusion}: tail is positioned on resume`)
      assert.equal(await tail.locator('[data-lyric-word]').first().getAttribute('data-multiline'), 'false')
    }
    console.log('PASS modal and hidden tails are measured after resume')
  })
  await watchdog.run('replaced row receives cached emphasis', 30, async () => {
    await page.evaluate(() => window.lyrics.render(26.1, false))
    await settle()
    const result = await page.evaluate(() => {
      const old = document.querySelector('.current').closest('[data-lyric-line]')
      const oldVisual = old.querySelector('.player-lyric-scale')
      const expected = { transform: oldVisual.style.transform, opacity: oldVisual.style.opacity }
      window.lyrics.lines[4].start += .01
      window.lyrics.render(26.1, false)
      window.dispatchEvent(new Event('resize'))
      window.lyrics.step(33); window.lyrics.step(33)
      const replacement = document.querySelector('.current').closest('[data-lyric-line]')
      const visual = replacement.querySelector('.player-lyric-scale')
      return { replaced: old !== replacement, expected, actual: { transform: visual.style.transform, opacity: visual.style.opacity } }
    })
    assert.equal(result.replaced, true)
    assert.deepEqual(result.actual, result.expected)
    console.log('PASS replacement row receives its cached emphasis')
  })
  assert.deepEqual(errors, [])
}
run().catch(error => { console.error(error); process.exitCode = 1 }).finally(async () => { if (browser) await browser.close(); fs.rmSync(scratch, { recursive: true, force: true }) })
