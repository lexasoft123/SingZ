'use strict'

/**
 * Frame-interval verdict of the Box update drivers (box-updates H M2 2.11).
 *
 * A software-rendered run (Xvfb, CI runners) is slower and noisier than the Box, so the polled run is judged against the
 * same run's own baseline: it fails when its worst interval is more than one frame above the baseline worst, or its
 * median is more than 2 ms above the baseline median. The absolute two-frame budget (worst <= 2 frames + 2 ms) is a
 * hard check only when SINGZ_E2E_REAL_GPU=1 marks a real-GPU run; the Box session sets it. It is measured against the
 * fixed 60 Hz display interval (16.7 ms), not against the run's own median.
 */
const REAL_GPU_ENV = 'SINGZ_E2E_REAL_GPU'
/** One frame of the display the Box drives (60 Hz). The hard limit never follows how slow the measured run itself was. */
const DISPLAY_INTERVAL_MS = 16.7

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return { n: sorted.length, median: sorted[Math.floor(sorted.length / 2)] ?? NaN, max: sorted[sorted.length - 1] ?? NaN }
}

const realGpuRun = (env = process.env) => env[REAL_GPU_ENV] === '1'

/** @param {{ baseline: {median:number,max:number,n:number}, measured: {median:number,max:number,n:number}, realGpu: boolean }} input */
function frameVerdict({ baseline, measured, realGpu }) {
  const frame = baseline.median
  const failures = []
  if (!(baseline.n > 30 && measured.n > 30)) failures.push('requestAnimationFrame did not run long enough to measure')
  if (!(measured.max <= baseline.max + frame)) failures.push(`worst ${measured.max.toFixed(1)} ms is more than one frame (${frame.toFixed(1)} ms) above the baseline worst ${baseline.max.toFixed(1)} ms`)
  if (!(measured.median <= baseline.median + 2)) failures.push(`median ${measured.median.toFixed(1)} ms is more than 2 ms above the baseline median ${baseline.median.toFixed(1)} ms`)
  const hardLimit = 2 * DISPLAY_INTERVAL_MS + 2
  if (realGpu && !(measured.max <= hardLimit)) failures.push(`worst ${measured.max.toFixed(1)} ms is above the absolute two-frame budget of ${hardLimit.toFixed(1)} ms (two frames at ${DISPLAY_INTERVAL_MS} ms plus 2 ms)`)
  const mode = realGpu ? 'real GPU (absolute two-frame budget enforced)' : 'software rendering (judged against this run\'s baseline)'
  return {
    ok: failures.length === 0,
    mode,
    failures,
    message: `frame intervals ${failures.length === 0 ? 'within budget' : 'over budget'} on ${mode}: polled worst ${measured.max.toFixed(1)} ms, median ${measured.median.toFixed(1)} ms; baseline worst ${baseline.max.toFixed(1)} ms, median ${baseline.median.toFixed(1)} ms` +
      (failures.length ? ` (${failures.join('; ')})` : '')
  }
}

module.exports = { frameVerdict, summarize, realGpuRun, REAL_GPU_ENV, DISPLAY_INTERVAL_MS }
