import type { PostponeStorage } from '../../../../src/main/box/update-agent'
import { A, B, DAY, EPOCH } from './host'
import type { Clock } from './clock'
import type { Plan } from './schedule'

export const never = new Promise<never>(() => {})
const canonical = 'update-postpone.json'
const name = (path: string) => path.split(/[\\/]/).pop()!
const ioError = (code: string) => Object.assign(Error(code), { code })

/** A persistent directory. The kernel can expose a prefix before the write promise settles.
 * Resetting the scheduler loses outstanding syscalls, but preserves these bytes on restart. */
export class Disk {
  files = new Map<string, string>()
  unread = true
  invalid = false
  dirty = false
  inFlight = 0
  healthy = false
  private failures = 0
  private stalled = false
  readonly operations = new Set<string>()
  constructor(readonly p: Plan, readonly clock: Clock, readonly edge: (op: string) => void,
    readonly committed: (version: string) => void) {
    const hold = { version: A, until: EPOCH + DAY, pending: true }
    const legacy = { version: A, until: EPOCH + DAY }
    const encode = (...holds: object[]) => JSON.stringify({ holds })
    const variants: Record<string, string> = {
      truncated: encode(hold).slice(0, -3), type: encode({ ...hold, until: 'tomorrow' }),
      control: encode({ ...hold, version: A + String.fromCharCode(p.int(1, 31)) }),
      duplicate: encode({ ...hold, pending: false, until: EPOCH + 1500 }, hold),
      negative: encode({ ...hold, until: -1, pending: false }),
      fraction: encode({ ...hold, until: EPOCH + 0.5, pending: false }),
      legacy: JSON.stringify(legacy), 'legacy-invalid': JSON.stringify({ ...legacy, version: 'x\u007f' }),
      empty: '', 'wrong-flag': encode({ ...hold, pending: 0 })
    }
    if (p.kind === 'invalid') {
      this.files.set(canonical, variants[p.primary])
      this.invalid = p.primary !== 'legacy'
    }
    if (p.kind === 'orphan') {
      this.files.set(canonical + '.100.1.tmp', p.primary === 'partial' ? '{"hol' : encode(hold))
      if (p.primary === 'over-old') this.files.set(canonical, encode({ ...hold, version: B }))
      this.invalid = true
    }
    if (p.kind === 'io' && p.primary === 'read') this.files.set(canonical, encode(hold))
  }

  restart(): void {
    this.healthy = this.unread = true
    this.inFlight = 0
    this.dirty = false
    this.invalid = [...this.files.keys()].some(k => k.startsWith(canonical + '.') && k.endsWith('.tmp'))
  }

  private async operation(op: string): Promise<void> {
    this.operations.add(op)
    this.edge(op)
    const p = this.p
    if (!this.healthy) {
      if (op === 'read' && p.get('read')) {
        if (p.get('read') === 'hung') return never
        await this.clock.wait(p.int(122_000, 635_000))
      }
      if (p.get('mutation') === op && !this.stalled) {
        this.stalled = true
        if (p.int(0, 1)) return never
        await this.clock.wait(p.int(605_000, 635_000))
      }
      if (p.get('io') === op && (p.persistent || this.failures++ === 0)) throw ioError(p.errno)
    }
    // The owner can choose Later on an already painted page while startup I/O is outstanding.
    if (!this.healthy && op === 'read' && ['loss', 'quit'].includes(p.kind) && p.primary === 'read') {
      await this.clock.wait(p.paintAt + 500)
    }
    await this.clock.wait(p.ioMs)
  }

  private async mutate(op: string, commit: () => void): Promise<void> {
    this.inFlight++
    this.dirty = true
    try {
      await this.operation(op)
      commit()
      if (op === 'rename' || op === 'unlink') this.dirty = false
    } finally { this.inFlight-- }
  }

  // Also expose directory enumeration so a recovery implementation can inspect interrupted saves.
  storage: PostponeStorage & { list: () => Promise<string[]> } = {
    list: async () => [...this.files.keys()],
    read: async path => {
      await this.operation('read')
      if (name(path) === canonical) this.unread = false
      const value = this.files.get(name(path))
      if (value === undefined) throw ioError('ENOENT')
      return value
    },
    mkdir: () => this.mutate('mkdir', () => {}),
    write: (path, data) => {
      this.files.set(name(path), data.slice(0, this.p.int(1, data.length - 1)))
      return this.mutate('write', () => { this.files.set(name(path), data) })
    },
    rename: (from, to) => this.mutate('rename', () => {
      const value = this.files.get(name(from))
      if (value === undefined) throw ioError('ENOENT')
      this.files.set(name(to), value)
      this.files.delete(name(from))
      // Observe the completed rename, never an unfinished temp write. Later file
      // changes cannot revoke a commitment the owner already had.
      if (name(to) === canonical) {
        const record = JSON.parse(value)
        for (const hold of record.holds ?? [record]) this.committed(hold.version)
      }
    }),
    remove: async path => {
      if (name(path) !== canonical) { this.files.delete(name(path)); return }
      await this.mutate('unlink', () => { this.files.delete(canonical) })
    }
  }
}
