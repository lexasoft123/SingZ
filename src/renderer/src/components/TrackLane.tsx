import { useEffect, useRef, useState } from 'react'
import { laneLabel, type UITrack } from '../model'
import Waveform from './Waveform'
import { t } from '../i18n'

interface Props {
  track: UITrack
  /** This lane's decoded audio, for sample-accurate drawing past the zoom
   *  threshold — null once the native graph has taken it (see UITrack). */
  buffer: AudioBuffer | null
  dimmed: boolean
  /** Vocal training is currently silencing this stem — the singer has it. */
  ducked: boolean
  onMute: (id: string, muted: boolean) => void
  onSolo: (id: string, solo: boolean) => void
  onVolume: (id: string, volume: number) => void
  /** Set for lanes the singer added themselves — stems can't be removed. */
  onRemove?: (id: string) => void
  /** Likewise for renaming: a stem is called what it is. */
  onRename?: (id: string, label: string) => void
  showSolo: boolean
  index: number
  viewStart: number
  viewEnd: number
}

export default function TrackLane({
  track,
  buffer,
  dimmed,
  ducked,
  onMute,
  onSolo,
  onVolume,
  onRemove,
  onRename,
  showSolo,
  index,
  viewStart,
  viewEnd
}: Props): React.JSX.Element {
  const off = track.muted || dimmed
  /** Non-null while this lane's name is being edited (added lanes only). */
  const [draft, setDraft] = useState<string | null>(null)
  const editing = draft !== null
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (editing) inputRef.current?.select()
  }, [editing])

  const commit = (): void => {
    const name = (draft ?? '').trim()
    setDraft(null)
    // An emptied name means "never mind" — a nameless lane helps nobody.
    if (name && name !== laneLabel(track)) onRename?.(track.id, name)
  }
  // Explicit grid rows: the scrub overlay is definitely-placed and would
  // otherwise push auto-placed lanes into implicit rows below it.
  const row = index + 2
  // --stem goes on BOTH cells: they are grid siblings with no lane element
  // around them, and the kit's waveform halo reads it from inside .lane-wave —
  // set on the controls alone, every lane's halo fell back to white.
  return (
    <>
      <div
        className={`lane-controls${off ? ' is-off' : ''}${ducked ? ' is-ducked' : ''}`}
        style={{ gridRow: row, ['--stem' as string]: track.color, ['--i' as string]: index }}
      >
        <div className="lane-title">
          <span className="lane-dot" />
          {editing ? (
            <input
              ref={inputRef}
              className="lane-name-input"
              value={draft}
              spellCheck={false}
              aria-label={t('player.lane.nameOf', { track: laneLabel(track) })}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commit()
                else if (e.key === 'Escape') setDraft(null)
              }}
              onBlur={commit}
            />
          ) : (
            <span
              className={`lane-name${onRename ? ' renamable' : ''}`}
              title={onRename ? t('player.lane.renameTitle') : undefined}
              onDoubleClick={onRename ? () => setDraft(laneLabel(track)) : undefined}
            >
              {laneLabel(track)}
            </span>
          )}
          {ducked && !editing && <span className="lane-you">{t('player.lane.yourTurn')}</span>}
          {onRename && !editing && (
            <button
              type="button"
              className="lane-edit"
              title={t('player.lane.rename', { track: laneLabel(track) })}
              onClick={() => setDraft(laneLabel(track))}
            >
              ✎
            </button>
          )}
          {onRemove && !editing && (
            <button
              type="button"
              className="lane-remove"
              title={t('player.lane.remove', { track: laneLabel(track) })}
              onClick={() => onRemove(track.id)}
            >
              ✕
            </button>
          )}
        </div>
        <div className="lane-buttons">
          <button
            type="button"
            className={`chip mute${track.muted ? ' active' : ''}`}
            aria-pressed={track.muted}
            title={track.muted ? t('player.lane.unmute') : t('player.lane.mute')}
            onClick={() => onMute(track.id, !track.muted)}
          >
            M
          </button>
          {showSolo && (
            <button
              type="button"
              className={`chip solo${track.solo ? ' active' : ''}`}
              aria-pressed={track.solo}
              title={track.solo ? t('player.lane.unsolo') : t('player.lane.solo')}
              onClick={() => onSolo(track.id, !track.solo)}
            >
              S
            </button>
          )}
          <input
            className="vol"
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={track.volume}
            title={t('player.lane.volume')}
            onChange={(e) => onVolume(track.id, Number(e.target.value))}
          />
        </div>
      </div>
      <div
        className={`lane-wave${off ? ' is-off' : ''}${ducked ? ' is-ducked' : ''}${track.measuring ? ' is-measuring' : ''}`}
        style={{ gridRow: row, ['--stem' as string]: track.color, ['--i' as string]: index }}
      >
        <Waveform
          peaks={track.peaks}
          buffer={buffer}
          scale={track.scale}
          color={track.color}
          viewStart={viewStart}
          viewEnd={viewEnd}
        />
      </div>
    </>
  )
}
