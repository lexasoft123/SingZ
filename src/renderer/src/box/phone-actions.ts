import type { BoxAPI, BoxControllerEnvelope, BoxControllerResponse, BoxQueueRef } from '../../../shared/box-contract'
import { guardedPhoneCommand } from './input-lock'
import { sanitizeControllerCommand, type BoxPhoneProjection } from './collection/phone'
import { addQueueEntry, BOX_QUEUE_LIMIT, queueRefForEntry } from './collection/queue'
import { moveQueueRefInView } from './queue-model'
import type { BoxTransport } from './transport'

type Entries = Parameters<BoxPhoneProjection['projectForId']>[0]
type Entry = NonNullable<ReturnType<BoxPhoneProjection['projectForId']>>

/** What one phone command may touch. App.tsx builds this from its own state; tests build it from spies. */
export interface PhoneActionDeps {
  api: Pick<BoxAPI, 'isControllerCommandActive' | 'respondControllerCommand'>
  /** The one global input guard (an install or rollback under way, a dialog, a switch). */
  locked: () => boolean
  transport: Pick<BoxTransport, 'getSnapshot' | 'controllerPlayPause' | 'controllerMix'>
  projection: Pick<BoxPhoneProjection, 'projectForId' | 'queueRefForId' | 'stemTarget'>
  entries: () => Entries
  refs: () => BoxQueueRef[]
  /** Opens the song's details; true when the screen now shows it. */
  openDetails: (entry: Entry) => boolean
  commitQueue: (refs: BoxQueueRef[]) => Promise<boolean>
  metronomeBlocked: () => boolean
}

/**
 * One command from the phone, answered once. The side effects live inside the guarded call: while the screen is locked
 * nothing runs and the phone gets the failure answer.
 */
export async function handlePhoneEnvelope(deps: PhoneActionDeps, envelope: BoxControllerEnvelope): Promise<void> {
  const { api, transport, projection } = deps
  let response: BoxControllerResponse = { ok: false, error: 'The command could not be completed.' }
  try {
    await guardedPhoneCommand(api, envelope.id, deps.locked, async () => {
      const command = sanitizeControllerCommand(envelope.command, transport.getSnapshot().duration)
      if (!command) return
      if (command.type === 'seek') {
        response = { ok: false, error: 'Seek is not supported by this playback backend yet.' }
      } else if (command.type === 'select') {
        const entry = projection.projectForId(deps.entries(), deps.refs(), command.projectId)
        if (entry && deps.openDetails(entry)) response = { ok: true }
      } else if (command.type === 'queue-add') {
        const entry = projection.projectForId(deps.entries(), deps.refs(), command.projectId)
        const ref = entry ? queueRefForEntry(entry) : null
        if (entry && ref && deps.refs().length < BOX_QUEUE_LIMIT) {
          response = await deps.commitQueue(addQueueEntry(deps.entries(), deps.refs(), entry)) ? { ok: true } : response
        }
      } else if (command.type === 'queue-remove' || command.type === 'queue-move') {
        const refs = deps.refs()
        const ref = projection.queueRefForId(refs, command.entryId)
        if (ref) {
          const next = command.type === 'queue-remove'
            ? refs.filter(candidate => candidate !== ref)
            : moveQueueRefInView(deps.entries(), refs, ref, command.delta)
          response = next !== refs && await deps.commitQueue(next) ? { ok: true } : response
        }
      } else if (command.type === 'play-pause') {
        if (deps.metronomeBlocked()) throw new Error('Metronome policy is unresolved.')
        await transport.controllerPlayPause()
        response = { ok: true }
      } else if (command.type === 'volume' || command.type === 'mute' || command.type === 'solo') {
        const target = projection.stemTarget(transport.getSnapshot().active?.item.dir ?? null, command.target)
        if (target) {
          await transport.controllerMix({ ...command, target })
          response = { ok: true }
        }
      }
    })
  } catch {
    response = { ok: false, error: 'The command could not be completed.' }
  }
  try {
    await api.respondControllerCommand(envelope.id, response)
  } catch {
    // Main owns expiry and does not receive a false success from this path.
  }
}
