/**
 * Seeded Box update simulation. No Electron process, real updater socket, disk or wall-clock sleeps.
 * npx vitest run tests/unit/box-update-sim.test.ts
 * SIM_SEEDS=1000 extends the fixed ranges. SIM_REPLAY=single:17 selects one schedule.
 *
 * Point of no return (coordinator decision): the renderer's answer to the final quiet query.
 * The socket must already be connected. Receipt, final gate and write share one simulated task.
 * An input before the answer counts even when main receives its report later. Host refusals
 * are counted separately from starts. Only single-fault outcomes gate the build.
 *
 * O3 boundary (coordinator decision, 2026-12-23): a Later becomes durable at the earlier
 * of completing its on-disk rename and host acceptance (postponedUntil recorded).
 * A process loss before both with no evidence may lead to a fresh full notice. Surviving
 * temp or malformed records still require fail-closed recovery. O1 always applies.
 *
 * Cell       Generator knob             Injection site
 * F1/F3      read, mutation             first read, mkdir/write/rename/unlink, slow or hung
 * F2         invalid, orphan            current/legacy records, types, controls, dates, duplicates, temp files
 * F4         io                         each operation, one-shot/persistent EIO and ENOSPC
 * F5         quit, loss                 dispose or lose process at disk, socket, audio or witness awaits
 * F6         newer                      independent report at connect, changed host state, refusal with/without snapshot
 * F7/F8      poll, discovery, reply, view  delayed/reordered, invalid, refused and silent host or screen answers
 * F9         paint, reload, input, activity  paint/ack delay, page lifetime, keys/phone and busy activity near expiry
 * F10        stale                      old notice button against a newly staged version
 * F11        beacon                     first ready/alive hung, null or refused
 * F14        wire                       nonfinite final idle measurement
 * F15        live                       unknown, busy or throwing live providers at write
 * F17        multi                      competing Later requests and version mismatch
 * O5         progress                   positive controls for manual, retry, replacement and ordinary auto install
 */
import { it, vi } from 'vitest'
import { generate, families } from './support/box-update-sim/schedule'
import { Simulation } from './support/box-update-sim/simulation'

let active: Simulation
vi.mock('node:net', async original => ({
  ...await original<typeof import('node:net')>(), createConnection: () => active.socket()
}))
// The unrelated "updated to" marker is private to the simulated process as well.
vi.mock('node:fs/promises', async original => ({
  ...await original<typeof import('node:fs/promises')>(),
  readFile: async () => { throw Object.assign(Error('no marker'), { code: 'ENOENT' }) },
  writeFile: async () => {}, mkdir: async () => {}, rename: async () => {}
}))

const single = Array.from({ length: 528 }, (_, seed) => seed)
const double = Array.from({ length: 264 }, (_, seed) => seed)
const replay = process.env.SIM_REPLAY
const count = Number(process.env.SIM_SEEDS ?? 0)
if (!Number.isSafeInteger(count) || count < 0 || (replay && !/^(single|double):\d+$/.test(replay))) throw Error('Bad SIM_SEEDS or SIM_REPLAY')

for (const mode of ['single', 'double'] as const) {
  if (replay && !replay.startsWith(mode)) continue
  const fixed = mode === 'single' ? single : double
  const seeds = replay ? [Number(replay.split(':')[1])] :
    count > fixed.length ? Array.from({ length: count }, (_, i) => i) : fixed

  it(`Box updates · ${mode} · ${seeds.length} schedules`, async () => {
    const failures: string[] = []
    const diagnostics: string[] = []
    const failingSeeds: number[] = []
    const hits: Record<string, number> = {}
    const refused: Record<string, number> = {}
    const covered = new Set<string>()
    const byCheck: Record<string, number> = { O1: 0, O2: 0, O3: 0, O4: 0, O5: 0 }
    const timer = (repeat: boolean) => (fn: () => void, delay = 0) => active.clock.after(delay, fn, repeat ? delay : 0)
    const cancel = (job: ReturnType<Simulation['clock']['after']>) => active.clock.cancel(job)
    try {
      vi.stubGlobal('setTimeout', timer(false))
      vi.stubGlobal('setInterval', timer(true))
      vi.stubGlobal('clearTimeout', cancel)
      vi.stubGlobal('clearInterval', cancel)
      for (const seed of seeds) {
        const plan = generate(seed, mode === 'double')
        const sim = active = new Simulation(plan)
        const label = mode + ':' + seed + ' ' + plan.faults.map(f => f.kind + '=' + f.value).join('+') +
          (plan.kind === 'io' ? ':' + plan.errno + (plan.persistent ? ':persistent' : ':once') : '')
        covered.add(plan.kind)
        try { await sim.run() } catch (error) {
          throw Error(label + ' ' + sim.trace.slice(-14).join(', '), { cause: error })
        }
        for (const code of sim.refusals) refused[code] = (refused[code] ?? 0) + 1
        for (const check of new Set(sim.issues.values())) byCheck[check]++
        for (const [why] of sim.issues) hits[why] = (hits[why] ?? 0) + 1
        if (sim.issues.size || sim.refusals.length) {
          const details = [...sim.issues].map(([why, check]) => check + '/' + why).join(', ')
          const line = 'SIM_REPLAY=' + label + ' | ' + details + ' | refused=' + sim.refusals.join(',') + ' | ' + sim.trace.slice(-16).join(', ')
          if (sim.issues.size) { failures.push(line); failingSeeds.push(seed) }
          if (process.env.SIM_VERBOSE || replay) diagnostics.push(line)
        }
      }
    } finally { vi.unstubAllGlobals() }
    if (diagnostics.length) console.info(diagnostics.join('\n'))
    console.info('SIM ' + mode + ' ' + JSON.stringify({ schedules: seeds.length, failed: failures.length, byCheck, hits, refused }))
    if (!replay && families.some(k => !(mode === 'double' && k === 'progress') && !covered.has(k))) throw Error('Incomplete fault generator')
    if (failures.length) {
      const excerpt = mode + ' seeds ' + failingSeeds.join(',') + '\n' + failures.slice(0, 10).join('\n')
      if (mode === 'single') throw Error(failures.length + ' failing seeds. SIM_VERBOSE=1 prints all.\n' + excerpt)
      console.warn('Double faults (diagnostic only)\n' + excerpt)
    }
  }, Math.max(90_000, seeds.length * 150))
}
