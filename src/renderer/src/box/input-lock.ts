import type { BoxAPI } from '../../../shared/box-contract'

/** Everything that stops the Box from taking input on any screen. */
export type InteractionLockInputs = {
  /** The host is installing or rolling back, or the page does not know yet: nothing may start another action (keys, phone, pointer). */
  committed: 'installing' | 'rollback' | 'unknown' | null
  hydrated: boolean
  metronomePending: boolean
  applyingOutput: boolean
  pendingSwitch: boolean
  signOutConfirm: boolean
  signOutBusy: boolean
  hubLocked: boolean
}

export function interactionLockedFor(inputs: InteractionLockInputs): boolean {
  return inputs.committed !== null || !inputs.hydrated || inputs.metronomePending || inputs.applyingOutput ||
    inputs.pendingSwitch || inputs.signOutConfirm || inputs.signOutBusy || inputs.hubLocked
}

/**
 * The front gate of every phone command (select, queue-add, play, ...): the command is still wanted by the phone and the
 * screen takes no input right now. A command that fails this is answered with an error and does nothing.
 */
export async function phoneCommandMayRun(
  api: Pick<BoxAPI, 'isControllerCommandActive'>, id: string, locked: () => boolean
): Promise<boolean> {
  const activity = await api.isControllerCommandActive(id)
  return Boolean(activity?.ok && activity.value) && !locked()
}

/**
 * Runs the side effects of one phone command only when the guard lets it through; returns whether they ran. A refused
 * command does nothing at all (the caller answers the phone with a failure).
 */
export async function guardedPhoneCommand(
  api: Pick<BoxAPI, 'isControllerCommandActive'>, id: string, locked: () => boolean, perform: () => Promise<void>
): Promise<boolean> {
  if (!(await phoneCommandMayRun(api, id, locked))) return false
  await perform()
  return true
}
