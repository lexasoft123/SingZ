import type {
  DesktopPlaybackLaneMeasureRequest,
  DesktopPlaybackLaneMeasureResult
} from '../shared/types'

/**
 * A test hook: hold one lane's statistics in main until the test says so.
 *
 * The progressive open claims that a song opens and plays while a lane's
 * drawing is still being measured. The only honest way to test that against
 * the real app is to make one measure take as long as the test needs — not by
 * loading the machine, and not by a timer whose length decides the verdict.
 * `index.ts` creates this only when the app was launched with
 * SINGZ_E2E_HOOKS=1 and exposes it as `globalThis.__singzLaneMeasureHold`,
 * which a driver reaches through Playwright's `app.evaluate`.
 *
 * It holds a statistics request — never a header probe, which the open waits
 * on — that names the lane, before the core is asked, so the lane's drawing is
 * exactly as late as the test wants and not a moment more.
 */
export interface LaneMeasureHold {
  /** Hold the next statistics requests that name this lane. */
  hold(laneId: string): void
  /** Let every held request go, and hold nothing more. */
  release(): void
  /** What a driver waits on: which lane is held, and how many requests wait. */
  status(): { holding: string | null; waiting: number }
  /** Wrap the measure the lane-measure cache calls on a miss. */
  gate(
    request: DesktopPlaybackLaneMeasureRequest,
    measure: (request: DesktopPlaybackLaneMeasureRequest) => Promise<DesktopPlaybackLaneMeasureResult>
  ): Promise<DesktopPlaybackLaneMeasureResult>
}

export function createLaneMeasureHold(): LaneMeasureHold {
  let holding: string | null = null
  let waiting = 0
  let waiters: (() => void)[] = []
  return {
    hold(laneId) {
      holding = laneId
    },
    release() {
      holding = null
      const going = waiters
      waiters = []
      for (const go of going) go()
    },
    status: () => ({ holding, waiting }),
    async gate(request, measure) {
      if (holding !== null && request.statistics !== false && request.lanes.some((lane) => lane.id === holding)) {
        ++waiting
        try {
          await new Promise<void>((resolve) => waiters.push(resolve))
        } finally {
          --waiting
        }
      }
      return measure(request)
    }
  }
}
