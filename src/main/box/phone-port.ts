/**
 * `SINGZ_BOX_PHONE_PORT`: the phone controller's fixed port, for a host firewall that can only allow one.
 * Unset or empty keeps the ephemeral port (0): Desktop, tests and existing drivers are unchanged.
 * An invalid value is reported once and also falls back to 0, so the phone screen still works.
 */
export function parsePhonePort(raw: string | undefined, warn: (message: string) => void = () => undefined): number {
  if (raw === undefined || raw.trim() === '') return 0
  const text = raw.trim()
  const port = /^[0-9]{1,5}$/.test(text) ? Number(text) : Number.NaN
  if (Number.isInteger(port) && port >= 1024 && port <= 65535) return port
  warn('SINGZ_BOX_PHONE_PORT must be an integer from 1024 to 65535; using an ephemeral port instead.')
  return 0
}
