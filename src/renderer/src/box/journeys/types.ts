export type JourneyPage =
  | 'home'
  | 'setup'
  | 'network'
  | 'phones'
  | 'storage'
  | 'diagnostics'
  | 'system'
  | 'privacy'

export type SafeAreaPercent = 0 | 3 | 5

export interface JourneyHubProps {
  active?: boolean
  initialPage?: JourneyPage
  onBack: () => void
  onOpenAudio: () => void
  onOpenCollection: () => void
  onSignOut?: () => Promise<boolean>
  onLibraryChanged: () => void
  /** Drive authorization may have changed outside the collection owner (factory reset). */
  onAccountChanged?: () => void
  activeProjectDir: string | null
  playbackActive: boolean
  /** A song is loaded, playing or paused: a manual install or rollback is refused while one is. */
  songLoaded?: boolean
  /** Why main would refuse a manual Install right now (not ready, playback known or unknown); null when it would accept. */
  installIssue?: string | null
  /** Main's one committed lock (an install or a rollback is running): the hub follows it and derives nothing from the phase of a cached answer. */
  committed?: 'installing' | 'rollback' | null
  onSafeAreaChange: (percent: SafeAreaPercent) => void
  /** What the hub shows that the install policy must not interrupt: a dialog, first setup, a Wi-Fi flow, or background work. */
  onActivity?: (activity: { screen: boolean; background: boolean }) => void
}

export interface JourneyHubHandle {
  back(): boolean
  open(page: JourneyPage): void
  isInteractionLocked(): boolean
}
