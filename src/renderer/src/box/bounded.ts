/** Main gave no answer in time: the screen shows its own line for this, never the English message. */
export class NoAnswer extends Error {}

/** A call into main that must not be waited for forever: after `ms` without an answer it counts as failed. */
export function bounded<T>(call: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new NoAnswer('The Box did not answer in time.')), ms)
    Promise.resolve(call).then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(String(error))) }
    )
  })
}
