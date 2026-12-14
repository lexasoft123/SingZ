import { i18nSetLocale } from '../src/gen/training-lib'
import type { TorrentJob, TorrentQueue } from '../../src/shared/torrent'
import { torrent as enShared } from '../../src/shared/i18n/en/torrent'
import { formatTorrentSize, formatTorrentSpeed, jobKey, jobStatusText, queuedKeys, torrentJobPercent } from '../src/ui/TorrentModel'

const job = (over: Partial<TorrentJob>): TorrentJob => ({
  release: 'r1', index: 0, name: 'a.mp3', size: 10_000_000, done: 0, speed: 0, state: 'downloading', ...over
})

afterEach(() => i18nSetLocale('en'))

describe('torrentJobPercent', () => {
  it('is 0 for a zero-size, negative or NaN job and clamps at 100', () => {
    expect(torrentJobPercent({ size: 0, done: 0 })).toBe(0)
    expect(torrentJobPercent({ size: 0, done: 50 })).toBe(0)
    expect(torrentJobPercent({ size: NaN, done: 5 })).toBe(0)
    expect(torrentJobPercent({ size: 100, done: NaN })).toBe(0)
    expect(torrentJobPercent({ size: 100, done: 250 })).toBe(100)
    expect(torrentJobPercent({ size: 3, done: 1 })).toBe(33)
  })
})

describe('formatTorrentSize', () => {
  it('uses KB, MB and GB at the edges', () => {
    expect(formatTorrentSize(0)).toBe('1 KB')
    expect(formatTorrentSize(412_000)).toBe('412 KB')
    expect(formatTorrentSize(999_400)).toBe('999 KB')
    expect(formatTorrentSize(1_000_000)).toBe('1.0 MB')
    expect(formatTorrentSize(9_000_000)).toBe('9.0 MB')
    expect(formatTorrentSize(999_000_000)).toBe('999.0 MB')
    expect(formatTorrentSize(1_000_000_000)).toBe('1.0 GB')
    expect(formatTorrentSize(1_240_000_000)).toBe('1.2 GB')
    expect(formatTorrentSpeed(1_200_000)).toBe('1.2 MB/s')
  })
  it('follows the locale decimal separator', () => {
    i18nSetLocale('ru')
    expect(formatTorrentSize(9_500_000)).toBe('9,5 MB')
    expect(formatTorrentSpeed(1_200_000)).toBe('1,2 MB/s')
  })
})

describe('queue keys', () => {
  it('keys every queued file by release and index', () => {
    const queue: TorrentQueue = { paused: false, downloads: [job({}), job({ release: 'r2', index: 3 })] }
    expect(jobKey('r2', 3)).toBe('r2#3')
    expect([...queuedKeys(queue)].sort()).toEqual(['r1#0', 'r2#3'])
    expect(queuedKeys({ paused: false, downloads: [] }).size).toBe(0)
  })
})

describe('jobStatusText', () => {
  const size = '10.0 MB'
  const cases: Array<[Partial<TorrentJob>, string, Record<string, string | number>]> = [
    [{ state: 'queued' }, 'torrent.downloads.stateQueued', { size }],
    [{ state: 'paused', done: 5_000_000 }, 'torrent.downloads.statePaused', { percent: 50, size }],
    [{ state: 'error' }, 'torrent.downloads.stateError', { size }],
    [{ state: 'verifying' }, 'torrent.downloads.stateVerifying', { size }],
    [{ state: 'downloading', done: 2_500_000 }, 'torrent.downloads.progress', { percent: 25, size }],
    [{ state: 'downloading', done: 2_500_000, speed: 1_200_000 }, 'torrent.downloads.progressSpeed', { percent: 25, size, speed: '1.2 MB/s' }]
  ]
  it.each(cases)('maps %j to %s', (over, key, vars) => {
    const template = (enShared as Record<string, string>)[key]
    const expected = template.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]))
    expect(jobStatusText(job(over))).toBe(expected)
  })
  it('speaks Russian with the Russian decimal comma', () => {
    i18nSetLocale('ru')
    const text = jobStatusText(job({ state: 'downloading', done: 2_500_000, speed: 1_200_000 }))
    expect(text).toContain('1,2 MB/s')
    expect(text).toContain('10,0 MB')
    expect(text).not.toMatch(/[A-Za-z]{4,}/)
  })
})
