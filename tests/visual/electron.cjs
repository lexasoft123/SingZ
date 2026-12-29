'use strict'
// Hidden, muted remote control of the built Electron app: the reference side of tests/visual/compare.py.
// Same request.json / receipt.json protocol as the native src/ui_tests/ui_remote.rs.
const watchdog = require('../shared/watchdog.cjs').arm('visual-electron', { totalMinutes: 240, idleMinutes: 50 })
const { _electron } = require('playwright-core')
const { quietLaunch } = require('../e2e/mac/quiet-launch.cjs')
const { scratchProfileEnv } = require('../shared/scratch-profile.cjs')
const fs = require('node:fs')
const path = require('node:path')
const root = path.resolve(__dirname, '../..')
const [dir, library, profile] = process.argv.slice(2).map(p => path.resolve(p))
// Without a real fixture library the app would fall back to the singer's own one.
if (!fs.readdirSync(library).some(name => fs.existsSync(path.join(library, name, 'project.json')))) throw new Error('no fixture library')
const lang = process.env.SINGZ_LANG || 'en'
const IDLE_LIMIT_MS = 45 * 60 * 1000
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
function receipt(action, completed, detail) {
  const temp = path.join(dir, 'receipt.tmp')
  fs.writeFileSync(temp, JSON.stringify({ action, completed, ...(completed ? { detail } : { error: String(detail) }) }))
  fs.renameSync(temp, path.join(dir, 'receipt.json'))
}
// 'cmd-shift-s' (the native spelling) to Playwright's 'Meta+Shift+S'.
const NAMED = { cmd: 'Meta', ctrl: 'Control', alt: 'Alt', shift: 'Shift', escape: 'Escape', enter: 'Enter', space: 'Space', tab: 'Tab', backspace: 'Backspace', delete: 'Delete', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown' }
const chord = key => (key.endsWith('--') ? [...key.slice(0, -2).split('-'), '-'] : key.split('-')).map(part => NAMED[part] || part).join('+')
async function main() {
  fs.mkdirSync(dir, { recursive: true })
  const scale = process.env.VISUAL_DEVICE_SCALE
  if (scale && scale !== '1' && scale !== '2') throw new Error('expected a scale of 1 or 2')
  const scaleArgs = scale ? [`--force-device-scale-factor=${scale}`] : []
  const app = await _electron.launch({
    executablePath: require('electron'), cwd: root, args: [...scaleArgs, '--force-color-profile=srgb', '-r', path.join(__dirname, 'offline.cjs'), '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1', path.join(root, 'out/main/index.js')],
    env: {
      ...process.env, ...scratchProfileEnv({ dir: profile, projectsRoot: library, settings: { language: lang } }),
      SINGZ_MUTE: '1', SINGZ_NO_SYNC: '1', SINGZ_E2E_HOOKS: '1', SINGZ_E2E_HIDDEN: '1', SINGZ_FAKE_MIC: '1',
      SINGZ_MODELS_DIR: path.join(profile, 'no-models'), SINGZ_PACK_DIR: path.join(profile, 'no-pack')
    }
  })
  try {
    // A system panel, the browser or Finder would appear on the screen of whoever is working: answer instead.
    await app.evaluate(({ dialog, shell }) => {
      const pick = () => { const path = globalThis.visualPick; globalThis.visualPick = null; return path }
      dialog.showOpenDialog = async () => { const paths = pick(); return { canceled: !paths, filePaths: paths ? [].concat(paths) : [] } }
      dialog.showSaveDialog = async () => { const path = pick(); return { canceled: !path, filePath: path || '' } }
      dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
      dialog.showErrorBox = () => {}
      shell.openExternal = async () => {}
      shell.openPath = async () => ''
      shell.showItemInFolder = () => {}
    })
    await quietLaunch(app)
    const win = await app.firstWindow()
    await win.locator('.app').waitFor({ state: 'attached' })
    let picked = null
    win.on('filechooser', chooser => { const paths = picked; picked = null; chooser.setFiles(paths ? [].concat(paths) : []).catch(() => {}) })
    const resize = (width, height) => app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h), [width, height])
    await resize(1280, 820)
    const point = async c => {
      if (!c.selector) return [c.x, c.y]
      const box = await win.locator(c.selector).first().boundingBox({ timeout: 5000 })
      if (!box) throw new Error(`nothing on screen for ${c.selector}`)
      return [box.x + box.width / 2, box.y + box.height / 2]
    }
    let last = Date.now()
    while (true) {
      const request = path.join(dir, 'request.json')
      if (!fs.existsSync(request)) {
        if (Date.now() - last > IDLE_LIMIT_MS) return
        await sleep(15)
        continue
      }
      last = Date.now()
      const c = JSON.parse(fs.readFileSync(request, 'utf8'))
      fs.unlinkSync(request)
      watchdog.step(c.action)
      try {
        let detail = {}
        if (c.action === 'quit') { receipt(c.action, true, {}); return }
        else if (c.action === 'shot') { await win.screenshot({ path: c.path, scale: 'device', animations: 'allow' }); detail = { path: c.path } }
        else if (c.action === 'click') { const [x, y] = await point(c); await win.mouse.move(x, y); await win.mouse.click(x, y, { button: c.button || 'left', clickCount: c.count || 1 }); detail = { at: [x, y] } }
        else if (c.action === 'hover') { const [x, y] = await point(c); await win.mouse.move(x, y); detail = { at: [x, y] } }
        else if (c.action === 'drag') {
          const [x, y] = await point(c)
          await win.mouse.move(x, y); await win.mouse.down(); await win.mouse.move(c.toX, c.toY, { steps: 12 })
          if (!c.hold) await win.mouse.up()
        } else if (c.action === 'release') await win.mouse.up()
        else if (c.action === 'scroll') { const [x, y] = await point(c); await win.mouse.move(x, y); await win.mouse.wheel(c.dx || 0, c.dy || 0) }
        else if (c.action === 'key') await win.keyboard.press(chord(c.key))
        else if (c.action === 'type') await win.keyboard.type(c.text)
        else if (c.action === 'pick') { picked = c.paths || c.path || null; await app.evaluate((_, paths) => { globalThis.visualPick = paths }, picked) }
        else if (c.action === 'resize') await resize(c.width, c.height)
        else if (c.action === 'release-version') {
          if (!/^\d+\.\d+\.\d+$/.test(c.version)) throw new Error('expected a release version')
          await app.evaluate(({ app }, version) => { app.getVersion = () => version }, c.version)
        } else if (c.action === 'eval') detail = await win.evaluate(c.js)
        else if (c.action === 'state') {
          detail = await win.evaluate(() => ({
            viewport: [innerWidth, innerHeight], phase: window.__test?.phase, showCatalog: window.__test?.showCatalog, duration: window.__test?.engine?.duration,
            controls: [...document.querySelectorAll('button, input, select, [role=button], [role=slider], h1, h2')].map(e => ({ e, r: e.getBoundingClientRect() }))
              .filter(({ r }) => r.width > 0 && r.bottom > 0 && r.top < innerHeight)
              .map(({ e, r }) => [e.getAttribute('aria-label') || e.title || e.textContent.trim().slice(0, 40), e.className, Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)])
          }))
        } else throw new Error(`unknown action '${c.action}'`)
        await sleep(Math.min(c.waitMs ?? (c.action === 'shot' || c.action === 'state' || c.action === 'eval' ? 0 : 150), 120000))
        receipt(c.action, true, detail)
      } catch (error) { receipt(c.action, false, error?.stack || error) }
    }
  } finally { await app.close().catch(() => {}) }
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1) })
