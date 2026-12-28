/**
 * `StemInventoryGate` — when an analysis may read the stem inventory.
 * The behavior is pinned without a clock: a waiter is either pending or
 * settled, and the tests only ever flush the microtask queue.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { INVENTORY_CEILING_MS, StemInventoryGate } from '../../src/renderer/src/audio/stem-inventory-gate'

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const watch = (promise: Promise<boolean>): { done: boolean; exact?: boolean } => {
  const flag: { done: boolean; exact?: boolean } = { done: false }
  void promise.then((exact) => { flag.done = true; flag.exact = exact })
  return flag
}

describe('StemInventoryGate', () => {
  it('lets an analysis through at once when no optional stem owes its RMS', async () => {
    const gate = new StemInventoryGate()
    gate.expect(1, [])
    const flag = watch(gate.settled(1))
    await tick()
    expect(flag.done).toBe(true)
    expect(gate.exact(1)).toBe(true)
  })

  it('does not hold an analysis of a song the gate was never told about', async () => {
    const gate = new StemInventoryGate()
    gate.expect(1, ['guitar'])
    const flag = watch(gate.settled(2)) // another song: its own check will stop it
    await tick()
    expect(flag.done).toBe(true)
  })

  it('holds an analysis until every owed stem has answered', async () => {
    const gate = new StemInventoryGate()
    gate.expect(4, ['guitar', 'piano'])
    const flag = watch(gate.settled(4))
    await tick()
    expect(flag.done).toBe(false)
    gate.answer(4, ['guitar'])
    await tick()
    expect(flag.done).toBe(false)
    gate.answer(4, ['piano'])
    await tick()
    expect(flag.done).toBe(true)
    expect(gate.exact(4)).toBe(true)
  })

  it('opens on a failure too, and says the inventory was not settled by measurement', async () => {
    const gate = new StemInventoryGate()
    gate.expect(4, ['guitar'])
    const flag = watch(gate.settled(4))
    gate.answer(4, [], ['guitar'])
    await tick()
    expect(flag.done).toBe(true)
    expect(gate.exact(4)).toBe(false)
    // a later re-measure that succeeds settles it for good
    gate.expect(4, ['guitar'])
    gate.answer(4, ['guitar'])
    expect(gate.exact(4)).toBe(true)
  })

  it('ignores an answer that belongs to another song', async () => {
    const gate = new StemInventoryGate()
    gate.expect(5, ['guitar'])
    const flag = watch(gate.settled(5))
    gate.answer(4, ['guitar'])
    gate.release(4)
    await tick()
    expect(flag.done).toBe(false)
  })

  it('lets the waiters of a song go when another song takes the gate', async () => {
    const gate = new StemInventoryGate()
    gate.expect(5, ['guitar'])
    const old = watch(gate.settled(5))
    gate.expect(6, ['piano'])
    await tick()
    expect(old.done).toBe(true) // it will see its own loadSeq has moved
    const fresh = watch(gate.settled(6))
    await tick()
    expect(fresh.done).toBe(false)
  })

  it('keeps the waiters of a song across a re-arm of the same song, and takes the newest owed set', async () => {
    const gate = new StemInventoryGate()
    gate.expect(5, ['guitar', 'piano'])
    const flag = watch(gate.settled(5))
    gate.answer(5, ['piano'])
    gate.expect(5, ['guitar']) // a folder move re-armed what was still unmeasured
    await tick()
    expect(flag.done).toBe(false)
    gate.answer(5, ['guitar'])
    await tick()
    expect(flag.done).toBe(true)
  })

  it('opens when the arm that owns it has finished, and when its song is gone', async () => {
    const gate = new StemInventoryGate()
    gate.expect(7, ['guitar'])
    const finished = watch(gate.settled(7))
    gate.release(7)
    await tick()
    expect(finished.done).toBe(true)

    gate.expect(8, ['guitar'])
    const gone = watch(gate.settled(8))
    gate.abandon(8)
    await tick()
    expect(gone.done).toBe(true)
  })
  it('resolves with whether the inventory it hands over is exact, sampled at that moment', async () => {
    const gate = new StemInventoryGate()
    gate.expect(2, ['guitar'])
    const measured = watch(gate.settled(2))
    gate.answer(2, ['guitar'])
    await tick()
    expect(measured.exact).toBe(true)

    gate.expect(3, ['guitar'])
    const failed = watch(gate.settled(3))
    gate.answer(3, [], ['guitar'])
    await tick()
    expect(failed.exact).toBe(false)
    // A re-measure that succeeds makes the NEXT analysis exact; the one that
    // already read the inventory keeps what it was told.
    gate.expect(3, ['guitar'])
    gate.answer(3, ['guitar'])
    expect((await gate.settled(3))).toBe(true)
    expect(failed.exact).toBe(false)
  })

  it('lets every waiter go and starts clean when no song owns it any more', async () => {
    const gate = new StemInventoryGate()
    gate.expect(5, ['guitar', 'piano'])
    gate.answer(5, [], ['piano']) // a failed measure: the song's inventory is not exact
    expect(gate.exact(5)).toBe(false)
    const waiter = watch(gate.settled(5))
    await tick()
    expect(waiter.done).toBe(false)
    gate.reset()
    await tick()
    expect(waiter.done).toBe(true)
    // nothing of the old song is carried into the next, even one that reuses the number
    gate.expect(5, [])
    expect(gate.exact(5)).toBe(true)
  })

  describe('its ceiling', () => {
    afterEach(() => { vi.useRealTimers() })

    it('lets an analysis go on without the stems\' RMS once the wait reaches it, and says the inventory is not exact', async () => {
      vi.useFakeTimers()
      const gate = new StemInventoryGate()
      gate.expect(1, ['guitar'])
      const flag = watch(gate.settled(1))
      await vi.advanceTimersByTimeAsync(INVENTORY_CEILING_MS - 1)
      expect(flag.done).toBe(false)
      await vi.advanceTimersByTimeAsync(2)
      expect(flag).toEqual({ done: true, exact: false })
      // A scan that answers afterwards settles the song for whoever asks next.
      gate.answer(1, ['guitar'])
      expect(await gate.settled(1)).toBe(true)
    })

    it('is a ceiling, not a delay: an answer in time resolves at once and leaves no timer behind', async () => {
      vi.useFakeTimers()
      const gate = new StemInventoryGate()
      gate.expect(1, ['guitar'])
      const flag = watch(gate.settled(1))
      gate.answer(1, ['guitar'])
      await vi.advanceTimersByTimeAsync(0)
      expect(flag).toEqual({ done: true, exact: true })
      expect(vi.getTimerCount()).toBe(0)
    })

    it('is the song\'s ceiling, not each call\'s: the next analysis does not wait it out again', async () => {
      vi.useFakeTimers()
      const gate = new StemInventoryGate()
      gate.expect(1, ['guitar'])
      const first = watch(gate.settled(1))
      await vi.advanceTimersByTimeAsync(INVENTORY_CEILING_MS)
      expect(first.exact).toBe(false)
      // the beat block, then the neural mix, then the pass's own request
      const later = [watch(gate.settled(1)), watch(gate.settled(1))]
      await vi.advanceTimersByTimeAsync(0)
      expect(later.map((flag) => flag.exact)).toEqual([false, false])
      expect(vi.getTimerCount()).toBe(0)
    })

    it('waits again for stems that are asked about again (a folder move re-measures them)', async () => {
      vi.useFakeTimers()
      const gate = new StemInventoryGate()
      gate.expect(1, ['guitar'])
      void gate.settled(1)
      await vi.advanceTimersByTimeAsync(INVENTORY_CEILING_MS)
      gate.expect(1, ['guitar']) // the same song, armed again at the new paths
      const flag = watch(gate.settled(1))
      await vi.advanceTimersByTimeAsync(0)
      expect(flag.done).toBe(false)
      gate.answer(1, ['guitar'])
      await vi.advanceTimersByTimeAsync(0)
      expect(flag).toEqual({ done: true, exact: true })
    })

    it('gives up on the song for every analysis waiting, whenever each began to wait', async () => {
      vi.useFakeTimers()
      const gate = new StemInventoryGate()
      gate.expect(1, ['guitar'])
      const first = watch(gate.settled(1)) // t = 0
      await vi.advanceTimersByTimeAsync(INVENTORY_CEILING_MS - 1000)
      const second = watch(gate.settled(1)) // t = 44 s: a Re-detect, say
      await vi.advanceTimersByTimeAsync(1000) // t = 45 s: the first reaches the ceiling
      expect(first).toEqual({ done: true, exact: false })
      expect(second).toEqual({ done: true, exact: false }) // not 44 s later, at its own
      expect(vi.getTimerCount()).toBe(0)
    })

    it('does not mix songs: the ceiling of one song leaves the waiters of another alone', async () => {
      vi.useFakeTimers()
      const gate = new StemInventoryGate()
      gate.expect(1, ['guitar'])
      const old = watch(gate.settled(1))
      gate.expect(2, ['guitar'])
      const fresh = watch(gate.settled(2))
      expect(old.done).toBe(false) // flushed by the song change on the next tick
      await vi.advanceTimersByTimeAsync(0)
      expect(old.done).toBe(true)
      await vi.advanceTimersByTimeAsync(INVENTORY_CEILING_MS - 1)
      expect(fresh.done).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(fresh).toEqual({ done: true, exact: false })
    })

    it('starts a waiter\'s ceiling over when a re-arm of the song replaces the scan it waits on', async () => {
      vi.useFakeTimers()
      const gate = new StemInventoryGate()
      gate.expect(1, ['guitar'])
      const waiter = watch(gate.settled(1)) // t = 0
      await vi.advanceTimersByTimeAsync(40_000)
      gate.expect(1, ['guitar']) // a folder move re-arms the song at t = 40 s
      await vi.advanceTimersByTimeAsync(5000) // t = 45 s: the OLD ceiling
      expect(waiter.done).toBe(false)
      // ...and the re-measure is not given up on behind its back:
      const later = watch(gate.settled(1))
      await vi.advanceTimersByTimeAsync(0)
      expect(later.done).toBe(false)
      gate.answer(1, ['guitar'])
      await vi.advanceTimersByTimeAsync(0)
      expect(waiter).toEqual({ done: true, exact: true })
      expect(later).toEqual({ done: true, exact: true })
      expect(vi.getTimerCount()).toBe(0)
    })

    it('takes the ceiling it is given', async () => {
      vi.useFakeTimers()
      const gate = new StemInventoryGate()
      gate.expect(1, ['guitar'])
      const flag = watch(gate.settled(1, 1000))
      await vi.advanceTimersByTimeAsync(1000)
      expect(flag.exact).toBe(false)
    })
  })
})
