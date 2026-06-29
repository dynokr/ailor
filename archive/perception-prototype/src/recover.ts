// Reconstruct a meta.json for a session directory whose recorder exited
// before writing one. Uses the screenshot file list as the frame index and
// joins per-frame app/window context from events.jsonl when available.
//
//   npm run recover -- sessions/<timestamp> "[optional description]"

import { readdir, readFile, stat, writeFile, access } from 'node:fs/promises'
import { join } from 'node:path'

type Event = {
  t_ms: number
  type: string
  app?: string
  window?: string
}

type Frame = {
  index: number
  t_ms: number
  file: string
  app: string
  window: string
  capture_started_ms: number
  capture_finished_ms: number
  meta_finished_ms: number
  focus_changed_during_capture: boolean
}

const FRAME_INTERVAL_MS = 1000

async function main(): Promise<void> {
  const sessionDir = process.argv[2]
  if (!sessionDir) {
    console.error('usage: tsx src/recover.ts <session-dir> [description]')
    process.exit(1)
  }
  const description = process.argv.slice(3).join(' ').trim() || '(recovered — original description unknown)'

  // Refuse to clobber an existing meta.json — the recorder's writer is
  // authoritative when present. Recovery is for the crash case only.
  try {
    await access(join(sessionDir, 'meta.json'))
    console.error(`[recover] ${sessionDir}/meta.json already exists. Refusing to overwrite.`)
    process.exit(2)
  } catch {
    // not present — good, proceed
  }

  const entries = await readdir(sessionDir)
  const frameFiles = entries
    .filter((f) => /^frame_\d{4}\.png$/.test(f))
    .sort()
  if (frameFiles.length === 0) {
    console.error(`[recover] no frame_*.png files found in ${sessionDir}`)
    process.exit(1)
  }

  // Load events.jsonl if present so we can stamp frames with the closest
  // observed app/window context.
  let events: Event[] = []
  try {
    const raw = await readFile(join(sessionDir, 'events.jsonl'), 'utf8')
    events = raw
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => {
        try {
          return JSON.parse(l) as Event
        } catch {
          return null
        }
      })
      .filter((e): e is Event => e !== null)
      .sort((a, b) => a.t_ms - b.t_ms)
    console.log(`[recover] loaded ${events.length} events from events.jsonl`)
  } catch {
    console.log('[recover] no events.jsonl — frames will lack app/window context')
  }

  // For each frame, find the latest event at or before its t_ms whose record
  // includes an app field. That gives us the most recent observed frontmost
  // app for that frame's moment. Same for window.
  function contextAt(t_ms: number): { app: string; window: string } {
    let app = 'unknown'
    let window = 'unknown'
    for (const e of events) {
      if (e.t_ms > t_ms) break
      if (e.app) app = e.app
      if (e.window !== undefined) window = e.window || 'unknown'
    }
    return { app, window }
  }

  const frames: Frame[] = []
  for (const file of frameFiles) {
    const m = file.match(/^frame_(\d{4})\.png$/)
    if (!m) continue
    const index = Number.parseInt(m[1]!, 10)
    const t_ms = index * FRAME_INTERVAL_MS
    const { app, window } = contextAt(t_ms)
    frames.push({
      index,
      t_ms,
      file,
      app,
      window,
      capture_started_ms: t_ms,
      capture_finished_ms: t_ms + 100,
      meta_finished_ms: t_ms + 200,
      focus_changed_during_capture: false,
    })
  }

  // Best-effort start/finish times from filesystem mtimes.
  let startedAt = new Date().toISOString()
  let finishedAt = new Date().toISOString()
  try {
    const first = await stat(join(sessionDir, frameFiles[0]!))
    const last = await stat(join(sessionDir, frameFiles[frameFiles.length - 1]!))
    startedAt = first.mtime.toISOString()
    finishedAt = last.mtime.toISOString()
  } catch {
    // keep "now" defaults
  }

  // Tally event types so the analyzer's preview block has counts.
  const eventCounts: Record<string, number> = Object.create(null)
  for (const e of events) {
    eventCounts[e.type] = (eventCounts[e.type] ?? 0) + 1
  }

  const meta = {
    description,
    startedAt,
    finishedAt,
    frame_interval_ms: FRAME_INTERVAL_MS,
    blocklist: [],
    features: {
      mouse: events.some((e) => e.type.startsWith('mouse_')),
      keyboard: events.some((e) => e.type.startsWith('key_')),
      ax_enrichment: events.some((e) => e.type === 'mouse_down'),
      clipboard: events.some((e) => e.type === 'clipboard_changed'),
      cursor_in_capture: true,
    },
    frames,
    skipped: [],
    event_counts: eventCounts,
    recovered: true,
  }

  await writeFile(join(sessionDir, 'meta.json'), JSON.stringify(meta, null, 2))
  console.log(
    `[recover] wrote meta.json: ${frames.length} frames, ` +
      `event_counts: ${JSON.stringify(eventCounts)}`,
  )
}

main().catch((e: unknown) => {
  console.error('[recover] fatal:', e)
  process.exit(1)
})
