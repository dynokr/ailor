import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createWriteStream, type WriteStream } from 'node:fs'
import { mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  UiohookKey,
  uIOhook,
  type UiohookKeyboardEvent,
  type UiohookMouseEvent,
  type UiohookWheelEvent,
} from 'uiohook-napi'

const FRAME_INTERVAL_MS = 1000
const OSASCRIPT_TIMEOUT_MS = 1000
const CAPTURE_TIMEOUT_MS = 4000
const MOUSE_MOVE_MIN_MS = 200
const MOUSE_MOVE_MIN_PX = 20
const AX_REQUEST_TIMEOUT_MS = 600
const AX_PENDING_MAX_AGE_MS = 800
const FLUSH_TICK_MS = 50
const SHUTDOWN_DRAIN_MS = 2000

process.umask(0o077)

// Bundle IDs are stable across locales — primary key for blocking. App-name
// matching is a fallback when bundle ID isn't available (osascript probe).
const SENSITIVE_BUNDLE_ID_PREFIXES: readonly string[] = [
  'com.agilebits.onepassword',
  'com.1password',
  'com.apple.keychainaccess',
  'com.apple.systempreferences',
  'com.apple.SecurityAgent',
  'com.bitwarden.desktop',
  'com.dashlane',
  'com.lastpass',
  'io.enpass',
  'com.nordpass',
  'org.keepassxc',
  'com.authy.authy',
  'com.apple.configurator',
]

const SENSITIVE_APP_BLOCKLIST: readonly string[] = [
  '1Password',
  '1Password 7 - Password Manager',
  '1Password 8',
  'Keychain Access',
  'System Settings',
  'System Preferences',
  'Bitwarden',
  'Dashlane',
  'LastPass',
  'Enpass',
  'NordPass',
  'KeePassXC',
  'Authy Desktop',
  'Authenticator',
  'Apple Configurator 2',
  'SecurityAgent',
]

type Frame = {
  index: number
  t_ms: number
  file: string
  app: string
  window: string
  focused?: AxBlock
  capture_started_ms: number
  capture_finished_ms: number
  meta_finished_ms: number
  focus_changed_during_capture: boolean
}

type SkippedFrame = {
  index: number
  t_ms: number
  reason:
    | 'sensitive_app'
    | 'sensitive_app_post_capture'
    | 'capture_failed'
    | 'aborted'
    | 'unknown_focus_pre'
    | 'unknown_focus_post'
  app?: string
  window?: string
  detail?: string
}

type AxBlock = {
  role?: string
  subrole?: string
  title?: string
  value?: string
  placeholder?: string
  is_secure?: boolean
}

type EventRecord = {
  seq: number
  t_ms: number
  type: string
  app?: string
  window?: string
  // mouse fields
  x?: number
  y?: number
  button?: string
  clicks?: number
  modifiers?: string[]
  ax?: AxBlock
  ax_pending?: boolean
  ax_error?: string
  // key fields
  keycode?: number
  key?: string
  // wheel fields
  rotation?: number
  direction?: number
  // misc
  reason?: string
  preview?: string
  change_count?: number
  length?: number
  bundle_id?: string
  detail?: string
}

type SessionMeta = {
  description: string
  startedAt: string
  finishedAt?: string
  frame_interval_ms: number
  blocklist: readonly string[]
  features: {
    mouse: boolean
    keyboard: boolean
    ax_enrichment: boolean
    clipboard: boolean
    cursor_in_capture: boolean
  }
  frames: Frame[]
  skipped: SkippedFrame[]
  event_counts?: Record<string, number>
}

type FocusResult =
  | { ok: true; app: string; bundle_id: string; window: string }
  | { ok: false; reason: string }

function getActiveWindow(): FocusResult {
  let app: string
  try {
    app = execFileSync(
      'osascript',
      ['-e', 'tell application "System Events" to name of first application process whose frontmost is true'],
      { encoding: 'utf8', timeout: OSASCRIPT_TIMEOUT_MS },
    ).trim()
  } catch (e) {
    return { ok: false, reason: `frontmost-app query failed: ${(e as Error).message}` }
  }
  if (!app || app.length === 0) {
    return { ok: false, reason: 'frontmost-app query returned empty' }
  }
  // bundle_id query is best-effort — used by isBlocked() as the primary key.
  // If it fails we fall back to name matching, which the existing blocklist
  // also still supports.
  let bundleId = ''
  try {
    bundleId = execFileSync(
      'osascript',
      [
        '-e',
        'tell application "System Events" to bundle identifier of first application process whose frontmost is true',
      ],
      { encoding: 'utf8', timeout: OSASCRIPT_TIMEOUT_MS },
    ).trim()
  } catch {
    bundleId = ''
  }
  let window = ''
  try {
    window = execFileSync(
      'osascript',
      [
        '-e',
        'tell application "System Events" to tell (first application process whose frontmost is true) to if (count windows) > 0 then return name of front window',
      ],
      { encoding: 'utf8', timeout: OSASCRIPT_TIMEOUT_MS },
    ).trim()
  } catch {
    window = ''
  }
  return { ok: true, app, bundle_id: bundleId, window }
}

function isBlocked(app: string, bundleId?: string): boolean {
  if (bundleId && bundleId.length > 0) {
    if (SENSITIVE_BUNDLE_ID_PREFIXES.some((b) => bundleId.startsWith(b))) return true
  }
  return SENSITIVE_APP_BLOCKLIST.some((b) => app === b || app.startsWith(b))
}

function looksLikeAccessibilityDenial(reason: string): boolean {
  const r = reason.toLowerCase()
  return (
    r.includes('보조 접근') ||
    r.includes('assistive access') ||
    r.includes('1719') ||
    r.includes('not allowed') ||
    r.includes('not authorized')
  )
}

const KEYCODE_TO_NAME = new Map<number, string>()
for (const [name, code] of Object.entries(UiohookKey)) {
  if (typeof code === 'number') KEYCODE_TO_NAME.set(code, name)
}

// ──────────────────────────────────────────────────────────────────────────
// AX coprocess client. Multi-op JSONL protocol; also receives push events.
// ──────────────────────────────────────────────────────────────────────────

type AxResponse = {
  ok?: boolean
  error?: string
  role?: string
  subrole?: string
  title?: string
  value?: string
  placeholder?: string
  is_secure?: boolean
}

type PushEvent =
  | { push: 'app_activated'; app: string; bundle_id?: string }
  | { push: 'window_changed'; app: string; bundle_id?: string; window: string }
  | {
      push: 'clipboard_changed'
      change_count: number
      length: number
      preview: string
      app_at_change?: string
      bundle_id_at_change?: string
      source_uncertain?: boolean
    }

class AxHelper {
  private proc: ChildProcess | null = null
  private buffer = ''
  private pending = new Map<string, (info: AxResponse) => void>()
  private nextId = 0
  private pushHandler: ((evt: PushEvent) => void) | null = null
  private inFlight = 0

  // Spawn the helper, wire up handlers, and verify it's actually responsive
  // before declaring success. spawn() can return synchronously even when the
  // child can't run (missing arch, tcc denial, dyld failure) — those land as
  // async 'error' or 'exit'. A health-check round-trip catches all of those.
  async start(binPath: string, onPush: (evt: PushEvent) => void): Promise<{ ok: true } | { ok: false; reason: string }> {
    let proc: ChildProcess
    try {
      proc = spawn(binPath, [], { stdio: ['pipe', 'pipe', 'inherit'] })
    } catch (e) {
      return { ok: false, reason: `spawn threw: ${(e as Error).message}` }
    }
    if (!proc.stdout || !proc.stdin) {
      return { ok: false, reason: 'helper has no stdio pipes' }
    }
    this.proc = proc
    this.pushHandler = onPush
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk: string) => this.onData(chunk))
    proc.on('exit', () => {
      this.proc = null
      for (const [, resolve] of this.pending) resolve({ error: 'helper_exited' })
      this.pending.clear()
      this.inFlight = 0
    })

    return await new Promise((resolve) => {
      let settled = false
      const settle = (result: { ok: true } | { ok: false; reason: string }): void => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        proc.removeListener('error', onError)
        proc.removeListener('exit', onExit)
        resolve(result)
      }
      const onError = (e: Error): void => settle({ ok: false, reason: `child error: ${e.message}` })
      const onExit = (): void => settle({ ok: false, reason: 'helper exited during startup' })
      const timeout = setTimeout(() => settle({ ok: false, reason: 'health check timed out' }), 1500)
      proc.once('error', onError)
      proc.once('exit', onExit)

      // Capability check uses AXIsProcessTrusted, which is unambiguous —
      // permission denied is a fail, anything else is alive AND has AX. A
      // focus query alone wasn't enough: 'no_focused_app' could mean
      // 'permission denied at the AX layer' just as easily as 'user has
      // nothing focused', and we'd accept the former as healthy.
      void this.capabilityCheck().then((res) => {
        if (res.ok) {
          settle({ ok: true })
        } else if (res.error === 'ax_permission_denied') {
          settle({ ok: false, reason: 'AX permission denied for ax-helper process' })
        } else if (res.error === 'helper_exited') {
          settle({ ok: false, reason: 'helper exited before answering health check' })
        } else if (res.error === 'helper_unavailable') {
          settle({ ok: false, reason: 'helper became unavailable during health check' })
        } else if (res.error === 'timeout') {
          settle({ ok: false, reason: 'helper did not answer health check' })
        } else if (res.error === 'unknown_op') {
          // Old helper binary that doesn't know ax_capability_check yet.
          // Distinguish this from real failures so the user gets pointed at
          // a rebuild instead of a generic 'health check failed' message.
          settle({
            ok: false,
            reason:
              'helper binary is out of date (missing ax_capability_check op). ' +
              'Rebuild with `npm run build:ax`.',
          })
        } else {
          settle({ ok: false, reason: `unexpected health check failure: ${res.error}` })
        }
      })
    })
  }

  available(): boolean {
    return this.proc !== null && this.proc.stdin !== null && !this.proc.stdin.destroyed
  }

  pendingCount(): number {
    return this.inFlight
  }

  axAt(x: number, y: number): Promise<AxResponse> {
    return this.send({ op: 'ax_at', x, y })
  }

  focusedElement(): Promise<AxResponse> {
    return this.send({ op: 'focus' })
  }

  capabilityCheck(): Promise<AxResponse> {
    return this.send({ op: 'ax_capability_check' })
  }

  private send(payload: Record<string, unknown>): Promise<AxResponse> {
    if (!this.available()) return Promise.resolve({ error: 'helper_unavailable' })
    const id = String(++this.nextId)
    this.inFlight++
    return new Promise<AxResponse>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          this.inFlight = Math.max(0, this.inFlight - 1)
          resolve({ error: 'timeout' })
        }
      }, AX_REQUEST_TIMEOUT_MS)
      this.pending.set(id, (info) => {
        clearTimeout(timer)
        this.inFlight = Math.max(0, this.inFlight - 1)
        resolve(info)
      })
      this.proc!.stdin!.write(JSON.stringify({ id, ...payload }) + '\n')
    })
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let idx: number
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (!line) continue
      try {
        const obj = JSON.parse(line) as (AxResponse & { id?: string }) | PushEvent
        if ('push' in obj) {
          this.pushHandler?.(obj)
        } else if (obj.id) {
          const handler = this.pending.get(obj.id)
          if (handler) {
            this.pending.delete(obj.id)
            handler(obj)
          }
        }
      } catch {
        // ignore malformed line
      }
    }
  }

  stop(): void {
    if (this.proc) {
      try {
        this.proc.kill('SIGTERM')
      } catch {
        // ignore
      }
      this.proc = null
    }
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Capture
// ──────────────────────────────────────────────────────────────────────────

type CaptureCtx = { currentChild: ChildProcess | null }

function captureToPath(ctx: CaptureCtx, dst: string): Promise<'ok' | 'failed' | 'aborted'> {
  return new Promise((resolve) => {
    // -C includes the cursor, -x silences the shutter sound, -t selects format.
    const child = spawn('screencapture', ['-x', '-C', '-t', 'png', dst], { stdio: 'ignore' })
    ctx.currentChild = child
    const timeout = setTimeout(() => child.kill('SIGKILL'), CAPTURE_TIMEOUT_MS)
    let aborted = false
    ;(child as ChildProcess & { __abort?: () => void }).__abort = () => {
      aborted = true
      child.kill('SIGTERM')
    }
    child.once('error', () => {
      clearTimeout(timeout)
      ctx.currentChild = null
      resolve('failed')
    })
    child.once('exit', (code, signal) => {
      clearTimeout(timeout)
      ctx.currentChild = null
      if (aborted || signal !== null) resolve('aborted')
      else if (code === 0) resolve('ok')
      else resolve('failed')
    })
  })
}

async function deletePathStrict(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    if (err.code === 'ENOENT') return
    throw new Error(`failed to delete sensitive capture at ${path}: ${err.message}`)
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Main
// ──────────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const description = process.argv.slice(2).join(' ').trim() || 'unspecified task'

  const probe = getActiveWindow()
  if (!probe.ok) {
    const accessibilityIssue = looksLikeAccessibilityDenial(probe.reason)
    console.error('\n[recorder] cannot read frontmost app/window — refusing to start.')
    console.error(`[recorder] probe error: ${probe.reason}\n`)
    if (accessibilityIssue) {
      console.error('Accessibility(손쉬운 사용) 권한 누락이 거의 확실합니다.')
      console.error('  1. 시스템 설정 → 개인정보 보호 및 보안 → 손쉬운 사용')
      console.error('  2. 본인 터미널 앱 토글 ON')
      console.error('  3. 터미널 Cmd+Q 후 재실행')
    } else {
      console.error('osascript 실행 실패. 수동 점검:')
      console.error(`  osascript -e 'tell application "System Events" to name of first application process whose frontmost is true'`)
    }
    process.exit(1)
  }

  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  const sessionDir = join(process.cwd(), 'sessions', ts)
  await mkdir(sessionDir, { recursive: true, mode: 0o700 })
  const stagingDir = join(tmpdir(), `ailor-${ts}-${randomBytes(6).toString('hex')}`)
  await mkdir(stagingDir, { recursive: true, mode: 0o700 })

  // ── frontmost cache (event-driven via AX helper push) ─────────────────
  // currentApp / currentBundleId / currentWindow are kept near-realtime by
  // Swift helper push events: app_activated (NSWorkspace notification) and
  // window_changed (AX-polled @ 200ms in the helper). Bundle ID is the
  // primary blocklist key — locale-stable. Sync it with currentApp at every
  // update site so isBlocked() never sees a stale empty bundle ID while
  // currentApp has moved on to a new (possibly translated-name) app.
  let currentApp = probe.app
  let currentBundleId = probe.bundle_id
  let currentWindow = probe.window

  // ── events queue: FIFO flush, in-place AX enrichment ──────────────────
  // Events are appended at receipt time. Async AX queries mutate the same
  // record before flush. The flush task pops from the head while the head is
  // not pending (or has aged out), so file order matches t_ms order.
  const queue: EventRecord[] = []
  let nextSeq = 0
  let inFlightEnrich = 0
  const eventsPath = join(sessionDir, 'events.jsonl')
  const eventsStream: WriteStream = createWriteStream(eventsPath, { mode: 0o600 })
  const eventCounts: Record<string, number> = Object.create(null)

  function recordEvent(partial: Partial<EventRecord> & { type: string; t_ms: number }): EventRecord {
    const e: EventRecord = {
      seq: nextSeq++,
      app: currentApp,
      window: currentWindow || undefined,
      ...partial,
    }
    queue.push(e)
    return e
  }

  function flushReady(force: boolean): void {
    while (queue.length > 0) {
      const head = queue[0]!
      if (head.ax_pending && !force) {
        const age = elapsedMs() - head.t_ms
        if (age < AX_PENDING_MAX_AGE_MS) break
        // Aged out — flush without AX. Mark explicitly so analyzer can tell.
        head.ax_pending = false
        head.ax_error = head.ax_error ?? 'pending_max_age'
      }
      queue.shift()
      eventCounts[head.type] = (eventCounts[head.type] ?? 0) + 1
      eventsStream.write(JSON.stringify(head) + '\n')
    }
  }

  const flushTimer = setInterval(() => flushReady(false), FLUSH_TICK_MS)

  // ── AX helper ─────────────────────────────────────────────────────────
  const axHelper = new AxHelper()
  const axBin = join(process.cwd(), 'bin', 'ax-helper')
  const helperPresent = await fileExists(axBin)
  const startResult = helperPresent
    ? await axHelper.start(axBin, (evt) => {
        if (evt.push === 'app_activated') {
          currentApp = evt.app
          currentBundleId = evt.bundle_id ?? ''
          // Window must NOT carry over from the previous app — otherwise
          // events between this push and the next window_changed get tagged
          // with a window title that belongs to the app we just left. Clear
          // it explicitly; the next 200ms helper poll will fill it in.
          currentWindow = ''
        } else if (evt.push === 'window_changed') {
          if (evt.app) currentApp = evt.app
          if (evt.bundle_id !== undefined) currentBundleId = evt.bundle_id
          currentWindow = evt.window
        } else if (evt.push === 'clipboard_changed') {
          // Three-state redaction:
          //   1. source_uncertain (frontmost just shifted): redact.
          //   2. app_at_change is on a sensitive blocklist: redact.
          //   3. otherwise: log preview.
          // Bundle ID is the primary key — locale-stable. app_at_change is
          // fallback for the human-readable label only.
          const appAtChange = evt.app_at_change ?? currentApp
          const bundleAtChange = evt.bundle_id_at_change ?? ''
          const uncertain = evt.source_uncertain === true
          const sensitive = isBlocked(appAtChange, bundleAtChange)
          let reason: string | undefined
          if (uncertain) reason = 'redacted_source_uncertain'
          else if (sensitive) reason = 'redacted_sensitive_app'
          recordEvent({
            type: 'clipboard_changed',
            t_ms: elapsedMs(),
            change_count: evt.change_count,
            app: appAtChange,
            bundle_id: bundleAtChange || undefined,
            ...(reason
              ? { reason, length: evt.length }
              : { preview: evt.preview, length: evt.length }),
          })
        }
      })
    : { ok: false, reason: 'binary not built' }
  const axStarted = startResult.ok
  if (!axStarted) {
    // The field-level secure-text-field check lives in the helper. Without
    // it the "plaintext key never reaches disk without a not-secure
    // confirmation" invariant cannot hold. start() runs a health-check
    // round-trip so we know the helper is not just spawned but actually
    // responsive — environment-only dependencies cannot silently degrade
    // the security contract.
    const reason = (startResult as { ok: false; reason: string }).reason
    console.error()
    console.error('[recorder] AX helper 미가용 — 녹화 시작 거부.')
    console.error(`[recorder] reason: ${reason}`)
    console.error(`[recorder] expected binary: ${axBin}`)
    console.error()
    if (!helperPresent) {
      console.error('빌드되지 않은 상태입니다. 먼저 다음을 실행:')
      console.error('  ./scripts/build-ax-helper.sh')
      console.error('또는')
      console.error('  npm run build:ax')
    } else {
      console.error('헬퍼 바이너리는 존재하지만 health check 실패.')
      console.error('직접 실행해 stderr 확인: ./bin/ax-helper')
      console.error('Accessibility 권한이 헬퍼에도 필요할 수 있습니다.')
    }
    console.error()
    console.error('AX 헬퍼 없이는 키 입력의 secure-text-field 보호가 동작하지 않아')
    console.error('보안 invariant("평문 키 → 디스크 절대 ❌")를 보장할 수 없습니다.')
    process.exit(1)
  }

  // Clipboard tracking is fully delegated to the AX helper via push events;
  // see the push handler above. No Node-side polling, no startup leak, and
  // dedupe uses NSPasteboard.changeCount which is robust to equal-length /
  // equal-prefix replacements.

  const meta: SessionMeta = {
    description,
    startedAt: new Date().toISOString(),
    frame_interval_ms: FRAME_INTERVAL_MS,
    blocklist: SENSITIVE_APP_BLOCKLIST,
    features: {
      mouse: true,
      keyboard: true,
      ax_enrichment: axStarted,
      clipboard: true,
      cursor_in_capture: true,
    },
    frames: [],
    skipped: [],
  }

  // Incremental meta.json writer. The recorder used to write meta.json only
  // in finally — if the process died unexpectedly (uiohook native crash, OOM,
  // SIGKILL, anything that bypasses the JS error path), the entire session
  // index was lost even though all frames + events were on disk. Writing
  // every few frames bounds the data loss to the last interval.
  let metaDirty = false
  function snapshotMetaSync(): string {
    return JSON.stringify(
      {
        ...meta,
        finishedAt: meta.finishedAt ?? new Date().toISOString(),
        event_counts: { ...eventCounts },
        in_progress: meta.finishedAt == null,
      },
      null,
      2,
    )
  }
  async function persistMeta(): Promise<void> {
    metaDirty = false
    try {
      await writeFile(join(sessionDir, 'meta.json'), snapshotMetaSync())
    } catch (e) {
      console.error(`[recorder] meta.json write failed: ${(e as Error).message}`)
    }
  }
  // Last-resort sync write for uncaughtException / unhandledRejection. We
  // can't await async fs in a bare throw path, but writeFileSync can run.
  function persistMetaSyncBestEffort(): void {
    try {
      const fs = require('node:fs') as typeof import('node:fs')
      fs.writeFileSync(join(sessionDir, 'meta.json'), snapshotMetaSync())
    } catch {
      // nothing left to try
    }
  }
  process.on('uncaughtException', (err) => {
    console.error('[recorder] uncaught exception — saving meta and exiting')
    console.error(err)
    persistMetaSyncBestEffort()
    process.exit(1)
  })
  process.on('unhandledRejection', (reason) => {
    console.error('[recorder] unhandled rejection — saving meta and exiting')
    console.error(reason)
    persistMetaSyncBestEffort()
    process.exit(1)
  })

  console.log(`[recorder] session: ${sessionDir}`)
  console.log(`[recorder] description: ${description}`)
  console.log(
    `[recorder] frame: ${FRAME_INTERVAL_MS}ms, channels: screen+cursor / mouse / keyboard / ${axStarted ? 'AX' : 'no-AX'} / clipboard`,
  )
  console.log(`[recorder] sensitive blocklist: ${SENSITIVE_APP_BLOCKLIST.length} apps`)
  console.log(`[recorder] press Ctrl+C to stop\n`)

  const startNs = process.hrtime.bigint()
  function elapsedMs(): number {
    return Number((process.hrtime.bigint() - startNs) / 1_000_000n)
  }

  // ── input event handlers ─────────────────────────────────────────────
  let lastMoveT = 0
  let lastMoveX = 0
  let lastMoveY = 0

  function buttonName(b: unknown): string {
    const n = typeof b === 'number' ? b : Number(b)
    if (n === 1) return 'left'
    if (n === 2) return 'right'
    if (n === 3) return 'middle'
    return `b${n}`
  }
  function modifierList(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): string[] {
    const m: string[] = []
    if (e.ctrlKey) m.push('ctrl')
    if (e.altKey) m.push('alt')
    if (e.shiftKey) m.push('shift')
    if (e.metaKey) m.push('meta')
    return m
  }

  uIOhook.on('mousemove', (e: UiohookMouseEvent) => {
    const t = elapsedMs()
    const dx = e.x - lastMoveX
    const dy = e.y - lastMoveY
    if (t - lastMoveT < MOUSE_MOVE_MIN_MS && Math.hypot(dx, dy) < MOUSE_MOVE_MIN_PX) return
    lastMoveT = t
    lastMoveX = e.x
    lastMoveY = e.y
    recordEvent({ type: 'mouse_move', t_ms: t, x: e.x, y: e.y })
  })

  uIOhook.on('mousedown', (e: UiohookMouseEvent) => {
    const t = elapsedMs()
    const event = recordEvent({
      type: 'mouse_down',
      t_ms: t,
      x: e.x,
      y: e.y,
      button: buttonName(e.button),
      clicks: e.clicks,
      modifiers: modifierList(e),
      ax_pending: axStarted,
    })
    if (axStarted) {
      inFlightEnrich++
      void (async () => {
        const ax = await axHelper.axAt(e.x, e.y)
        if (ax.ok) {
          event.ax = {
            role: ax.role || undefined,
            subrole: ax.subrole || undefined,
            title: ax.title || undefined,
            value: ax.value || undefined,
            placeholder: ax.placeholder || undefined,
            is_secure: ax.is_secure || undefined,
          }
        } else {
          event.ax_error = ax.error ?? 'unknown'
        }
        event.ax_pending = false
        inFlightEnrich--
      })()
    }
  })

  uIOhook.on('mouseup', (e: UiohookMouseEvent) => {
    recordEvent({
      type: 'mouse_up',
      t_ms: elapsedMs(),
      x: e.x,
      y: e.y,
      button: buttonName(e.button),
    })
  })

  uIOhook.on('wheel', (e: UiohookWheelEvent) => {
    recordEvent({
      type: 'mouse_wheel',
      t_ms: elapsedMs(),
      x: e.x,
      y: e.y,
      rotation: e.rotation,
      direction: e.direction,
    })
  })

  function handleKey(e: UiohookKeyboardEvent, type: 'key_down' | 'key_up'): void {
    const t = elapsedMs()
    // Real-time fail-closed: app-level redact if cached frontmost is sensitive.
    // The cache is event-driven via NSWorkspace push (a few ms stale at most).
    if (isBlocked(currentApp, currentBundleId)) {
      recordEvent({
        type: 'key_redacted_sensitive_app',
        t_ms: t,
        app: currentApp,
        bundle_id: currentBundleId || undefined,
        reason: 'frontmost_app_sensitive',
      })
      return
    }

    // axStarted is enforced at recorder start — if we got here, the helper
    // is alive (or was at start). Field-level fail-closed: enqueue the event
    // default-redacted with
    // ax_pending=true. The flush head waits until AX answers (or ages out).
    // If the focused element is NOT a secure text field, restore the real
    // key data before flush. If it IS secure, or AX times out, the event
    // stays redacted — plaintext keys never reach disk.
    const event = recordEvent({
      type: `${type}_pending`,
      t_ms: t,
      ax_pending: true,
      reason: 'awaiting_secure_field_check',
    })
    const realKey = KEYCODE_TO_NAME.get(e.keycode) ?? `kc${e.keycode}`
    const realMods = modifierList(e)

    inFlightEnrich++
    void axHelper.focusedElement().then((res) => {
      if (res.ok && !res.is_secure) {
        event.type = type
        event.keycode = e.keycode
        event.key = realKey
        event.modifiers = realMods
        delete event.reason
      } else if (res.ok && res.is_secure) {
        event.type = 'key_redacted_focused_secure_field'
        event.reason = 'focused_secure_field'
      } else {
        // AX said no (no_focused_app, no_focused, timeout, helper_exited).
        // We don't know — keep redacted. Distinguish for analyzer.
        event.type = 'key_redacted_unknown_focus'
        event.reason = res.error ?? 'ax_unavailable'
      }
      event.ax_pending = false
      inFlightEnrich--
    })
  }

  uIOhook.on('keydown', (e: UiohookKeyboardEvent) => handleKey(e, 'key_down'))
  uIOhook.on('keyup', (e: UiohookKeyboardEvent) => handleKey(e, 'key_up'))

  let uioStarted = false
  try {
    uIOhook.start()
    uioStarted = true
  } catch (e) {
    console.error(
      `[recorder] uiohook 시작 실패 — 마우스/키보드 캡처 안 됨: ${(e as Error).message}`,
    )
    console.error('Input Monitoring 권한 점검: 시스템 설정 → 개인정보 보호 및 보안 → 입력 모니터링')
  }

  // ── screen capture loop ──────────────────────────────────────────────
  const ctx: CaptureCtx = { currentChild: null }
  let stopped = false
  let fatal: Error | null = null
  const stop = (): void => {
    if (stopped) return
    stopped = true
    if (ctx.currentChild) {
      const child = ctx.currentChild as ChildProcess & { __abort?: () => void }
      child.__abort?.()
    }
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)

  let i = 0
  try {
    while (!stopped) {
      const tickStartMs = elapsedMs()
      const file = `frame_${String(i).padStart(4, '0')}.png`
      const stagingPath = join(stagingDir, file)
      const finalPath = join(sessionDir, file)

      const preFocus = getActiveWindow()
      if (!preFocus.ok) {
        meta.skipped.push({
          index: i,
          t_ms: tickStartMs,
          reason: 'unknown_focus_pre',
          detail: preFocus.reason,
        })
        process.stdout.write(`\r[recorder] frame ${i} | SKIPPED (focus unknown)                              `)
      } else if (preFocus.bundle_id.length === 0) {
        // Fail-closed: a snapshot without a bundle ID forces the blocklist
        // to fall back to English name matching, which silently misses
        // localized sensitive apps (e.g. '시스템 설정' won't match
        // 'System Settings'). Skip the frame rather than risk it.
        meta.skipped.push({
          index: i,
          t_ms: tickStartMs,
          reason: 'unknown_focus_pre',
          app: preFocus.app,
          window: preFocus.window,
          detail: 'bundle_id query returned empty — refusing to capture without locale-stable identity',
        })
        process.stdout.write(`\r[recorder] frame ${i} | SKIPPED (no bundle id for ${preFocus.app})                `)
      } else {
        currentApp = preFocus.app
        currentBundleId = preFocus.bundle_id
        currentWindow = preFocus.window
        if (isBlocked(preFocus.app, preFocus.bundle_id)) {
          meta.skipped.push({
            index: i,
            t_ms: tickStartMs,
            reason: 'sensitive_app',
            app: preFocus.app,
            window: preFocus.window,
          })
          process.stdout.write(`\r[recorder] frame ${i} | SKIPPED (sensitive: ${preFocus.app})                     `)
        } else {
          const captureStartMs = elapsedMs()
          const result = await captureToPath(ctx, stagingPath)
          const captureFinishedMs = elapsedMs()
          if (stopped || result === 'aborted') {
            if (await fileExists(stagingPath)) await deletePathStrict(stagingPath)
            meta.skipped.push({ index: i, t_ms: tickStartMs, reason: 'aborted' })
            break
          }
          if (result === 'failed') {
            if (await fileExists(stagingPath)) await deletePathStrict(stagingPath)
            meta.skipped.push({ index: i, t_ms: tickStartMs, reason: 'capture_failed' })
            console.error(`\n[recorder] capture failed at frame ${i} — check Screen Recording permission`)
          } else {
            const postFocus = getActiveWindow()
            const metaFinishedMs = elapsedMs()
            if (!postFocus.ok) {
              await deletePathStrict(stagingPath)
              meta.skipped.push({
                index: i,
                t_ms: tickStartMs,
                reason: 'unknown_focus_post',
                detail: postFocus.reason,
              })
              process.stdout.write(`\r[recorder] frame ${i} | DROPPED (post-focus unknown)                          `)
            } else if (postFocus.bundle_id.length === 0) {
              // Same fail-closed reasoning as pre-focus: bundle ID is the
              // locale-stable blocklist key; without it we can't trust the
              // judgment. Drop the staging file and skip.
              await deletePathStrict(stagingPath)
              meta.skipped.push({
                index: i,
                t_ms: tickStartMs,
                reason: 'unknown_focus_post',
                app: postFocus.app,
                window: postFocus.window,
                detail: 'bundle_id query returned empty post-capture',
              })
              process.stdout.write(`\r[recorder] frame ${i} | DROPPED (no post bundle id)                            `)
            } else if (isBlocked(postFocus.app, postFocus.bundle_id)) {
              await deletePathStrict(stagingPath)
              currentApp = postFocus.app
              currentBundleId = postFocus.bundle_id
              currentWindow = postFocus.window
              meta.skipped.push({
                index: i,
                t_ms: tickStartMs,
                reason: 'sensitive_app_post_capture',
                app: postFocus.app,
                window: postFocus.window,
              })
              process.stdout.write(`\r[recorder] frame ${i} | DROPPED (focus → ${postFocus.app})                       `)
            } else {
              await rename(stagingPath, finalPath)
              currentApp = postFocus.app
              currentBundleId = postFocus.bundle_id
              currentWindow = postFocus.window
              const focusChanged = preFocus.app !== postFocus.app || preFocus.window !== postFocus.window
              const frame: Frame = {
                index: i,
                t_ms: tickStartMs,
                file,
                app: postFocus.app,
                window: postFocus.window,
                capture_started_ms: captureStartMs,
                capture_finished_ms: captureFinishedMs,
                meta_finished_ms: metaFinishedMs,
                focus_changed_during_capture: focusChanged,
              }
              if (axStarted) {
                const focusedRes = await axHelper.focusedElement()
                if (focusedRes.ok) {
                  frame.focused = {
                    role: focusedRes.role || undefined,
                    subrole: focusedRes.subrole || undefined,
                    title: focusedRes.title || undefined,
                    value: focusedRes.value || undefined,
                    placeholder: focusedRes.placeholder || undefined,
                    is_secure: focusedRes.is_secure || undefined,
                  }
                }
              }
              meta.frames.push(frame)
              metaDirty = true
              const winLabel = (postFocus.window || '(none)').slice(0, 28)
              const flag = focusChanged ? ' ⚠' : ''
              const ec = Object.entries(eventCounts)
                .filter(([k]) => !k.startsWith('mouse_move'))
                .map(([k, v]) => `${k.replace(/^(mouse_|key_)/, '')}=${v}`)
                .join(' ')
              process.stdout.write(
                `\r[recorder] frame ${i} | ${postFocus.app} | ${winLabel}${flag} | ${ec || '(no events)'}            `,
              )
              // Persist every ~5s of recording so a crash never loses the
              // session index. This is fire-and-forget; failure is logged
              // but doesn't interrupt capture.
              if (i % 5 === 0 && metaDirty) void persistMeta()
            }
          }
        }
      }

      i++
      const sleepStart = Date.now()
      while (!stopped && Date.now() - sleepStart < FRAME_INTERVAL_MS) {
        await new Promise((r) => setTimeout(r, 50))
      }
    }
  } catch (e) {
    fatal = e as Error
  } finally {
    // ── teardown ──────────────────────────────────────────────────────
    // Each step is bounded: the recorder MUST exit cleanly even if uiohook,
    // the AX helper, or the events stream hangs. The summary lines and
    // meta.json are non-negotiable — without them the user can't analyze
    // the session and would lose all captured data.
    process.stdout.write('\n[recorder] stopping...\n')

    // Hard wall: if we're not done in 5s, finalize meta.json and exit even
    // if some teardown step is still blocked. Mid-cleanup hangs (commonly
    // uIOhook.stop on macOS) used to leave the process wedged with no
    // summary printed and meta.json not written.
    const overall = setTimeout(() => {
      console.error('[recorder] teardown took too long, forcing exit')
      writeFinalMeta(true).finally(() => process.exit(1))
    }, 5000)
    overall.unref()

    async function withTimeout<T>(label: string, ms: number, p: Promise<T>): Promise<T | null> {
      let timer: NodeJS.Timeout | undefined
      const timeoutP = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          console.error(`[recorder] step "${label}" timed out after ${ms}ms — moving on`)
          resolve(null)
        }, ms)
      })
      try {
        return (await Promise.race([p, timeoutP])) as T | null
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    async function writeFinalMeta(forced: boolean): Promise<void> {
      meta.finishedAt = new Date().toISOString()
      meta.event_counts = eventCounts
      try {
        await writeFile(
          join(sessionDir, 'meta.json'),
          JSON.stringify({ ...meta, in_progress: false }, null, 2),
        )
      } catch (e) {
        console.error(`[recorder] could not write meta.json: ${(e as Error).message}`)
      }
      const counts = {
        sensitive_pre: meta.skipped.filter((s) => s.reason === 'sensitive_app').length,
        sensitive_post: meta.skipped.filter((s) => s.reason === 'sensitive_app_post_capture').length,
        unknown_focus_pre: meta.skipped.filter((s) => s.reason === 'unknown_focus_pre').length,
        unknown_focus_post: meta.skipped.filter((s) => s.reason === 'unknown_focus_post').length,
        failed: meta.skipped.filter((s) => s.reason === 'capture_failed').length,
        aborted: meta.skipped.filter((s) => s.reason === 'aborted').length,
      }
      const totalEvents = Object.values(eventCounts).reduce((a, b) => a + b, 0)
      console.log(
        `[recorder] saved ${meta.frames.length} frames + ${totalEvents} events${forced ? ' (forced exit)' : ''}; skipped frames: ` +
          Object.entries(counts)
            .filter(([, v]) => v > 0)
            .map(([k, v]) => `${k}=${v}`)
            .join(', ') +
          ` — ${sessionDir}`,
      )
      console.log(`[recorder] event breakdown: ${JSON.stringify(eventCounts)}`)
    }

    // 1. Stop input hooks. uIOhook.stop() can hang on macOS in the wild.
    if (uioStarted) {
      await withTimeout(
        'uIOhook.stop',
        1500,
        new Promise<void>((resolve) => {
          try {
            uIOhook.stop()
          } catch {
            // ignore
          }
          resolve()
        }),
      )
    }

    // 2. Drain in-flight AX queries (bounded) so late click results aren't
    //    lost — but cap the wait so a wedged helper can't pin us forever.
    await withTimeout(
      'drain in-flight AX',
      SHUTDOWN_DRAIN_MS,
      (async () => {
        const drainStart = Date.now()
        while (Date.now() - drainStart < SHUTDOWN_DRAIN_MS) {
          if (inFlightEnrich === 0 && axHelper.pendingCount() === 0) break
          await new Promise((r) => setTimeout(r, 25))
        }
      })(),
    )

    // 3. Flush whatever is queued and stop the writer interval.
    flushReady(true)
    clearInterval(flushTimer)

    // 4. Kill the helper process (idempotent).
    axHelper.stop()

    // 5. Close the events stream. Wait briefly — if it doesn't close, we
    //    proceed anyway and rely on Node's exit-time fd flushing.
    await withTimeout(
      'eventsStream.end',
      1000,
      new Promise<void>((resolve) => {
        eventsStream.end()
        eventsStream.once('close', () => resolve())
      }),
    )

    // 6. Best-effort staging cleanup.
    try {
      const { readdir, rmdir } = await import('node:fs/promises')
      const leftover = await readdir(stagingDir).catch(() => [] as string[])
      for (const f of leftover) {
        try {
          await unlink(join(stagingDir, f))
        } catch (e) {
          console.error(`[recorder] warning: could not remove staging file ${f}: ${(e as Error).message}`)
        }
      }
      try {
        await rmdir(stagingDir)
      } catch {
        // ignore
      }
    } catch {
      // best-effort
    }

    // 7. Final meta + summary lines. This is the contract with the analyzer.
    clearTimeout(overall)
    await writeFinalMeta(false)
    if (fatal) {
      console.error(`[recorder] session aborted due to fatal: ${fatal.message}`)
      process.exit(1)
    }
  }
}

main().catch((e: unknown) => {
  console.error('[recorder] fatal:', e)
  process.exit(1)
})
