'use strict'
// A driverless Linux Box has no physical output presentation clock. Keep the
// audible-clock assertion whenever a projection exists; otherwise prove that
// the native producer continues rendering without inventing an audible clock.
function playbackAdvanced(before, after, platform = process.platform, driverless = process.env.SINGZ_BOX_E2E_DRIVERLESS === '1') {
  if (!before || !after || typeof before.generation !== 'string' || !before.generation || before.generation !== after.generation) return false
  if (before.audibleProjectionQuality === 'current' && after.audibleProjectionQuality === 'current') {
    return typeof before.audibleProjectFrame === 'string' && typeof after.audibleProjectFrame === 'string' &&
      BigInt(after.audibleProjectFrame) > BigInt(before.audibleProjectFrame)
  }
  return platform === 'linux' && driverless && before.audibleProjectionQuality === 'unavailable' && after.audibleProjectionQuality === 'unavailable' &&
    before.audibleProjectFrame === '0' && after.audibleProjectFrame === '0' &&
    typeof before.renderedProjectFrame === 'string' && typeof after.renderedProjectFrame === 'string' &&
    BigInt(after.renderedProjectFrame) > BigInt(before.renderedProjectFrame)
}
module.exports = { playbackAdvanced }
