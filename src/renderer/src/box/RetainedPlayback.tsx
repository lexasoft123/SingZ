import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button, Modal, ModalActions } from '@singz/ui'
import { RetainedPlaybackController, type RetainedRestore } from './retained-playback'
import { moveSpatialFocus } from './focus'
import { t } from './i18n'

/** Restores verified retained playback when offered, with an explicit Stop fallback. */
export function RetainedPlayback({ onRestore, onStopped, onShown }: { onRestore?: RetainedRestore; onStopped?: () => void; onShown?: (shown: boolean) => void }): React.JSX.Element | null {
  const [controller] = useState(() => new RetainedPlaybackController(window.singz))
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  useEffect(() => {
    controller.resume()
    const timer = setInterval(() => { void controller.poll() }, 1000)
    return () => { clearInterval(timer); controller.dispose() }
  }, [controller])
  useEffect(() => {
    controller.setRestoreCallback(onRestore)
    void controller.poll()
  }, [controller, onRestore])
  // The dialog is a modal the install policy must not interrupt (interface F.1: a dialog on screen); tell the screen while it shows.
  const shown = state.restoring || Boolean(state.generation) || Boolean(state.error)
  useEffect(() => {
    onShown?.(shown)
    return () => onShown?.(false)
  }, [shown, onShown])
  const scopeRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const scope = scopeRef.current
    if (scope && (!scope.contains(document.activeElement) || document.activeElement?.matches(':disabled'))) {
      moveSpatialFocus(scope, 'ArrowRight')
    }
  }, [state.busy, state.generation, state.restoring, state.error])
  if (state.restoring) return <Modal persistent onClose={() => {}} cardClassName="box-switch-card" aria-label={t('box.retained.restoringTitle')}>
    <div data-surface="retained-playback" data-restoring>
      <h2>{t('box.retained.restoringTitle')}</h2>
      <p role="status">{t('box.retained.restoringBody')}</p>
    </div>
  </Modal>
  if (!state.generation && !state.error) return null
  const title = state.generation
    ? state.playing ? t('box.retained.playingTitle') : t('box.retained.loadedTitle')
    : t('box.retained.unavailableTitle')
  return <Modal persistent onClose={() => {}} cardClassName="box-switch-card" aria-label={t('box.retained.dialogLabel')}>
    <div ref={scopeRef} data-surface="retained-playback" data-remote-horizontal="ordered">
      <h2>{title}</h2>
      <p>{t('box.retained.body')}</p>
      {state.error && <p role="alert">{state.error}</p>}
      <ModalActions>
        <Button data-retained-refresh autoFocus disabled={state.busy} onClick={() => { void controller.refresh() }}>{t('box.retained.refresh')}</Button>
        <Button data-retained-stop disabled={state.busy || !state.generation} onClick={() => { void controller.stop().then(() => {
          const after = controller.getSnapshot()
          if (!after.generation && !after.error) onStopped?.()
        }) }}>{t('box.retained.stop')}</Button>
      </ModalActions>
    </div>
  </Modal>
}
