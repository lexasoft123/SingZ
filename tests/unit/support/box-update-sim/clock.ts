import { setImmediate as turn } from 'node:timers/promises'

type Job = { at: number; tie: number; run: () => void; period: number; unref(): void }

/** One simulated event per task. Drain real promise continuations before picking the next
 * event. Equal deadlines race by seed. Clearing jobs models losing the entire app process. */
export class Clock {
  time = 0
  task = 0
  private jobs = new Set<Job>()
  constructor(private readonly int: (a: number, b: number) => number) {}
  now = () => this.time
  clear = () => this.jobs.clear()
  cancel = (job: Job) => { this.jobs.delete(job) }
  after = (delay: number, run: () => void, period = 0): Job => {
    const job = { at: this.time + delay, tie: this.int(0, 0x7fff_ffff), run, period, unref() {} }
    this.jobs.add(job)
    return job
  }
  wait = (ms: number) => new Promise<void>(resolve => { this.after(ms, resolve) })

  async run(until: number, inspect: () => void): Promise<void> {
    await turn()
    for (;;) {
      if (++this.task > 15_000) throw Error('simulation did not converge')
      let next: Job | undefined
      for (const job of this.jobs) {
        if (!next || job.at < next.at || (job.at === next.at && job.tie < next.tie)) next = job
      }
      this.time = Math.min(until, next?.at ?? Infinity)
      inspect()
      if (!next || next.at > until) return
      if (next.period) next.at += next.period
      else this.jobs.delete(next)
      next.run()
      await turn()
    }
  }
}
