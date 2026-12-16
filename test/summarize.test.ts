import { describe, expect, it } from 'vitest'
import { insightsReportSchema, type InsightsReport } from '../src/schema'
import {
  excludeIncompleteDays,
  groupByWeek,
  libraryBin,
  minorVersion,
  summarizeReports,
  weekStart,
  type DailySummary
} from '../src/summarize'

function report(overrides: Partial<InsightsReport> = {}): InsightsReport {
  return {
    schema: 1,
    id: crypto.randomUUID(),
    version: '1.4.2',
    uptime: 3600,
    os: { platform: 'linux', arch: 'x64', containerized: true, nodeVersion: '22.12.0' },
    library: { songs: 5000, musicFolders: 1, fileExtensions: { flac: 4000, mp3: 1000 } },
    users: { total: 1, listeners7d: 1 },
    usage7d: { metadataEdits: 0, editedSongs: 0, listens: 10, deletedSongs: 0, uploadedSongs: 0 },
    features: { smartPlaylists: 0, savedFilters: 0, sharedLinks: 0, scrobbleAccounts: {}, transcoding: false },
    ...overrides
  }
}

function point(day: string, instances: number) {
  return { day, summary: { instances } as DailySummary }
}

describe('insightsReportSchema', () => {
  it('accepts a report from Tagr and strips unknown keys', () => {
    const parsed = insightsReportSchema.parse({ ...report(), ip: '1.2.3.4' })
    expect(parsed).not.toHaveProperty('ip')
  })

  it('defaults deletedSongs to 0 for Tagr versions that predate the trash', () => {
    const { usage7d, ...rest } = report()
    const parsed = insightsReportSchema.parse({
      ...rest,
      usage7d: { metadataEdits: usage7d.metadataEdits, editedSongs: usage7d.editedSongs, listens: usage7d.listens }
    })
    expect(parsed.usage7d.deletedSongs).toBe(0)
  })

  it('defaults uploadedSongs to 0 for Tagr versions that predate uploads', () => {
    const { usage7d, ...rest } = report()
    const { uploadedSongs: _uploadedSongs, ...withoutUploads } = usage7d
    const parsed = insightsReportSchema.parse({ ...rest, usage7d: withoutUploads })
    expect(parsed.usage7d.uploadedSongs).toBe(0)
  })

  it('defaults transcoding to false for Tagr versions that predate it', () => {
    const { features, ...rest } = report()
    const { transcoding: _transcoding, ...withoutTranscoding } = features
    const parsed = insightsReportSchema.parse({ ...rest, features: withoutTranscoding })
    expect(parsed.features.transcoding).toBe(false)
  })

  it('rejects a report without a valid id', () => {
    expect(insightsReportSchema.safeParse({ ...report(), id: 'nope' }).success).toBe(false)
  })

  it('rejects negative counts', () => {
    const bad = report({ library: { songs: -1, musicFolders: 1, fileExtensions: {} } })
    expect(insightsReportSchema.safeParse(bad).success).toBe(false)
  })
})

describe('summarizeReports', () => {
  it('aggregates instances, versions, platforms and features', () => {
    const summary = summarizeReports([
      report({ version: '1.4.2' }),
      report({
        version: '1.3.0',
        os: { platform: 'linux', arch: 'arm64', containerized: false, nodeVersion: '22' },
        library: { songs: 60_000, musicFolders: 2, fileExtensions: { FLAC: 60_000 } },
        users: { total: 3, listeners7d: 2 },
        usage7d: { metadataEdits: 40, editedSongs: 12, listens: 0, deletedSongs: 7, uploadedSongs: 12 },
        features: {
          smartPlaylists: 2,
          savedFilters: 1,
          sharedLinks: 0,
          scrobbleAccounts: { listenbrainz: 1 },
          transcoding: true
        }
      })
    ])

    expect(summary.instances).toBe(2)
    expect(summary.versions).toEqual({ '1.4': 1, '1.3': 1 })
    expect(summary.platforms).toEqual({ 'linux/x64': 1, 'linux/arm64': 1 })
    expect(summary.containerized).toEqual({ docker: 1, bare: 1 })
    expect(summary.librarySizes['1k-10k']).toBe(1)
    expect(summary.librarySizes['50k-100k']).toBe(1)
    expect(summary.fileExtensions).toEqual({ flac: 64_000, mp3: 1000 })
    expect(summary.features).toEqual({
      smartPlaylists: 1,
      savedFilters: 1,
      sharedLinks: 0,
      scrobbling: 1,
      multiUser: 1,
      metadataEditing: 1,
      trash: 1,
      uploads: 1,
      transcoding: 1
    })
    expect(summary.totals).toEqual({
      songs: 65_000,
      users: 4,
      metadataEdits7d: 40,
      listens7d: 10,
      deletedSongs7d: 7,
      uploadedSongs7d: 12
    })
  })
})

describe('summarizeReports with stored reports', () => {
  it('counts a report stored before transcoding existed as not using it', () => {
    const stored = report()
    delete (stored.features as Partial<InsightsReport['features']>).transcoding

    expect(summarizeReports([stored]).features.transcoding).toBe(0)
  })
})

describe('helpers', () => {
  it.each([
    [0, '0'],
    [1, '1-1k'],
    [1000, '1-1k'],
    [1001, '1k-10k'],
    [250_000, '100k+']
  ])('bins %i songs as %s', (songs, label) => {
    expect(libraryBin(songs)).toBe(label)
  })

  it('reduces versions to major.minor', () => {
    expect(minorVersion('v1.10.3-beta.1')).toBe('1.10')
    expect(minorVersion('dev')).toBe('unknown')
  })

  it('finds the Monday of the week', () => {
    expect(weekStart('2026-10-08')).toBe('2026-10-05')
    expect(weekStart('2026-10-05')).toBe('2026-10-05')
    expect(weekStart('2026-10-11')).toBe('2026-10-05')
  })

  it('keeps the last day of each week', () => {
    const weeks = groupByWeek([point('2026-10-05', 1), point('2026-10-11', 3), point('2026-10-12', 4)])
    expect(weeks.map(week => [week.day, week.summary.instances])).toEqual([
      ['2026-10-05', 3],
      ['2026-10-12', 4]
    ])
  })

  it('drops trailing days that fell more than 20%', () => {
    const kept = excludeIncompleteDays([point('a', 100), point('b', 100), point('c', 50)])
    expect(kept.map(p => p.day)).toEqual(['a', 'b'])
  })

  it('keeps a normal dip', () => {
    const kept = excludeIncompleteDays([point('a', 100), point('b', 85)])
    expect(kept).toHaveLength(2)
  })
})
