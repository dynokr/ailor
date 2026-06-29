import Anthropic from '@anthropic-ai/sdk'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { requireAnthropicApiKey } from './config.js'

const TARGET_LONG_EDGE_PX = 1280
const MODEL: Anthropic.Model = 'claude-opus-4-7'

const SAMPLING = {
  perSecondHint: 1 / 30,
  minFrames: 6,
  maxFrames: 24,
}

const PRICE = {
  inputPerMTok: 5.0,
  outputPerMTok: 25.0,
}

const ROUGH_TOKENS_PER_IMAGE = 1500
const MAX_EVENT_LINES_PER_WINDOW = 30

type AxBlock = {
  role?: string
  subrole?: string
  title?: string
  value?: string
  placeholder?: string
  is_secure?: boolean
}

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
  reason: string
  app?: string
  window?: string
  detail?: string
}

type SessionMeta = {
  description: string
  startedAt: string
  finishedAt?: string
  frame_interval_ms?: number
  interval_ms?: number
  blocklist?: readonly string[]
  features?: {
    mouse: boolean
    keyboard: boolean
    ax_enrichment: boolean
    clipboard?: boolean
    cursor_in_capture?: boolean
  }
  frames: Frame[]
  skipped?: SkippedFrame[]
  event_counts?: Record<string, number>
}

type InputEvent = {
  seq?: number
  type: string
  t_ms: number
  app?: string
  window?: string
  x?: number
  y?: number
  button?: string
  clicks?: number
  modifiers?: string[]
  ax?: AxBlock
  ax_pending?: boolean
  ax_error?: string
  keycode?: number
  key?: string
  rotation?: number
  direction?: number
  preview?: string
  change_count?: number
  reason?: string
  bundle_id?: string
}

function chooseFrameBudget(meta: SessionMeta): number {
  const last = meta.frames[meta.frames.length - 1]
  const sessionSec = last ? last.t_ms / 1000 : 0
  const target = Math.round(sessionSec * SAMPLING.perSecondHint) || SAMPLING.minFrames
  return Math.max(SAMPLING.minFrames, Math.min(SAMPLING.maxFrames, target))
}

function sampleFrames(frames: Frame[], budget: number): Frame[] {
  if (frames.length <= budget) return frames
  const step = (frames.length - 1) / (budget - 1)
  const picked: Frame[] = []
  for (let i = 0; i < budget; i++) {
    const idx = Math.round(i * step)
    const f = frames[idx]
    if (f && (picked.length === 0 || picked[picked.length - 1] !== f)) picked.push(f)
  }
  return picked
}

async function downscaleToJpeg(srcPath: string): Promise<string> {
  const dst = join(tmpdir(), `ailor_${randomBytes(8).toString('hex')}.jpg`)
  execFileSync(
    'sips',
    ['-Z', String(TARGET_LONG_EDGE_PX), '-s', 'format', 'jpeg', srcPath, '--out', dst],
    { stdio: ['ignore', 'ignore', 'ignore'] },
  )
  const buf = await readFile(dst)
  await unlink(dst).catch(() => {})
  return buf.toString('base64')
}

async function readEventsLog(sessionDir: string): Promise<InputEvent[]> {
  const path = join(sessionDir, 'events.jsonl')
  if (!existsSync(path)) return []
  const raw = await readFile(path, 'utf8')
  const lines = raw.split('\n').filter((l) => l.trim().length > 0)
  const out: InputEvent[] = []
  for (const line of lines) {
    try {
      out.push(JSON.parse(line) as InputEvent)
    } catch {
      // skip malformed
    }
  }
  // Stable sort by t_ms — file order is FIFO-flushed and should already be
  // monotonic, but the recorder's queue may settle records out of order if
  // a slow AX query holds a head record. Sorting here defends the analyzer
  // from causality-breaking edge cases.
  out.sort((a, b) => a.t_ms - b.t_ms || (a.seq ?? 0) - (b.seq ?? 0))
  return out
}

function formatTime(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`
}

function formatAx(ax?: AxBlock): string {
  if (!ax) return ''
  const role = ax.role ?? ''
  const label = ax.title || ax.placeholder || ''
  const value = ax.value ? ` value="${ax.value}"` : ''
  const secure = ax.is_secure ? ' [SECURE]' : ''
  return `${role}${label ? ` "${label}"` : ''}${value}${secure}`
}

function formatEventLine(e: InputEvent): string | null {
  const t = formatTime(e.t_ms)
  const ctx = e.app ? `[${e.app}${e.window ? ` / ${e.window.slice(0, 30)}` : ''}]` : ''
  switch (e.type) {
    case 'mouse_down': {
      let axStr = ''
      if (e.ax) {
        const fmt = formatAx(e.ax)
        axStr = fmt ? ` → ${fmt}` : ''
      } else if (e.ax_error) {
        axStr = ` (AX: ${e.ax_error})`
      } else if (e.ax_pending) {
        axStr = ' (AX: pending)'
      }
      const mods = e.modifiers ?? []
      const modStr = mods.length ? `+${mods.join('+')}` : ''
      return `${t} ${ctx} click ${e.button}${modStr} @ (${e.x}, ${e.y})${axStr}`
    }
    case 'key_down': {
      const mods = e.modifiers ?? []
      const combo = mods.length ? `${mods.join('+')}+${e.key}` : `${e.key}`
      return `${t} ${ctx} key ${combo}`
    }
    case 'mouse_wheel':
      return `${t} ${ctx} wheel rot=${e.rotation} dir=${e.direction}`
    case 'key_redacted_sensitive_app':
      return `${t} key [redacted: ${e.app}]`
    case 'key_redacted_focused_secure_field':
      return `${t} key [redacted: focused secure text field]`
    case 'key_redacted_unknown_focus':
      return `${t} key [redacted: focus unknown — ${e.reason ?? 'ax unavailable'}]`
    case 'key_down_pending':
    case 'key_up_pending':
      // AX age-out — secure-field check didn't complete in time, so the key
      // is held redacted by fail-closed contract.
      return `${t} key [redacted: secure-field check timed out]`
    case 'clipboard_changed': {
      if (e.reason === 'redacted_sensitive_app') return `${t} clipboard changed [redacted: sensitive app]`
      const len = e.change_count ?? (e.preview?.length ?? 0)
      const preview = e.preview ? `: "${e.preview.slice(0, 80).replace(/\n/g, '⏎')}"` : ''
      return `${t} clipboard changed (len=${len})${preview}`
    }
    default:
      return null
  }
}

function summarizeWindow(events: InputEvent[], fromMs: number, toMs: number): string {
  const inWindow = events.filter((e) => e.t_ms >= fromMs && e.t_ms < toMs)
  if (inWindow.length === 0) return '(no events)'
  const mouseMoves = inWindow.filter((e) => e.type === 'mouse_move')
  const significant = inWindow.filter((e) => e.type !== 'mouse_move' && e.type !== 'mouse_up')

  const lines: string[] = []
  for (const e of significant.slice(0, MAX_EVENT_LINES_PER_WINDOW)) {
    const line = formatEventLine(e)
    if (line) lines.push(`  ${line}`)
  }
  if (significant.length > MAX_EVENT_LINES_PER_WINDOW) {
    lines.push(`  ... +${significant.length - MAX_EVENT_LINES_PER_WINDOW} more events truncated`)
  }
  if (mouseMoves.length > 0) {
    let totalDist = 0
    for (let i = 1; i < mouseMoves.length; i++) {
      const a = mouseMoves[i - 1]!
      const b = mouseMoves[i]!
      const dx = (b.x ?? 0) - (a.x ?? 0)
      const dy = (b.y ?? 0) - (a.y ?? 0)
      totalDist += Math.hypot(dx, dy)
    }
    lines.push(`  mouse moves: ${mouseMoves.length} samples, ~${Math.round(totalDist)}px total`)
  }
  return lines.length ? lines.join('\n') : '(no significant events)'
}

function buildAnalysisPrompt(meta: SessionMeta, sampled: Frame[]): string {
  const skipped = meta.skipped ?? []
  const sensitiveSkips = skipped.filter((s) => s.reason === 'sensitive_app').length
  const totalSec = ((sampled[sampled.length - 1]?.t_ms ?? 0) / 1000).toFixed(1)
  const intervalMs = meta.frame_interval_ms ?? meta.interval_ms ?? 1000
  const features = meta.features ?? { mouse: false, keyboard: false, ax_enrichment: false }
  const channels = [
    `screen+cursor`,
    `mouse ${features.mouse ? '✓' : '✗'}`,
    `keyboard ${features.keyboard ? '✓' : '✗'}`,
    `AX ${features.ax_enrichment ? '✓' : '✗'}`,
    `clipboard ${features.clipboard ? '✓' : '✗'}`,
  ].join(', ')
  return [
    `사용자 작업 설명: "${meta.description}"`,
    `세션 시작: ${meta.startedAt}`,
    meta.finishedAt ? `세션 종료: ${meta.finishedAt}` : '',
    `채널: ${channels}.`,
    `총 캡처 프레임 ${meta.frames.length}개 중 ${sampled.length}개를 시간 순서로 보여드립니다 (약 ${totalSec}초 구간).`,
    sensitiveSkips > 0
      ? `참고: 민감 앱(비밀번호 매니저 등) 활성 시점 ${sensitiveSkips}회 캡처 생략됨. 그 시간엔 행동을 추정하지 마세요.`
      : '',
    `프레임 간격: 약 ${intervalMs}ms.`,
    '',
    '각 프레임 직전에 "이전 프레임 ~ 이 프레임 사이의 입력 이벤트" 요약이 들어갑니다.',
    '각 프레임 직후 활성 앱/윈도우와 focused element AX 정보가 보입니다.',
    '',
    '[해석 가이드]',
    '- 클릭의 AX 라벨은 macOS Accessibility 트리에서 가져온 사실 — 라벨이 있으면 사용자가 "무엇을" 클릭했는지 거의 확정.',
    '- focused element 정보는 그 시점에 키 입력이 어디로 들어가고 있었는지 알려줍니다.',
    '- 클립보드 변경 이벤트는 사용자가 복사·잘라내기·붙여넣기 했음을 직접 입증합니다 (preview에 실제 클립보드 텍스트).',
    '- 키 이벤트는 raw 키보드 코드라 한글 IME 사용 시 영문 layout 키로 보입니다 (예: "토" = T+H 등). 화면에서 한글이 보이면 IME 입력 중인 것.',
    '- "redacted" 이벤트는 민감 앱 또는 focused secure-text-field 보호로 키 내용이 빠진 것 — 그 시간 입력은 추정 금지.',
    '',
    '[출력 계약]',
    '1) 화면 + 입력 이벤트 + AX + 클립보드 중 최소 하나로 직접 입증되는 것만 단언. 입증 안 된 행동은 "보이지 않음".',
    '2) 클릭 결과는 AX 라벨을 인용하세요. 좌표만 적지 말 것.',
    '3) 텍스트 입력은 focused element + 키 시퀀스 + 화면을 모두 합쳐 결론 내리되, 한글 IME일 때는 화면이 더 신뢰할 만함.',
    '4) 환각 의심되면 차라리 비워두세요.',
    '',
    '## 1. 추정한 사용자 목표',
    '한 문장. 사용자 설명과 화면이 충돌하면 둘 다 적고 의문 표시.',
    '',
    '## 2. 액션 시퀀스',
    '시간 순서. 각 줄 형식: "T=Xs ([앱]): [구체 행동, 가능하면 AX 라벨/클립보드 텍스트 인용]".',
    '추정엔 (추정) 표시. 화면 + 이벤트 둘 다 비는 구간은 "보이지 않음".',
    '',
    '## 3. 결정 지점',
    '실제 사용자 선택을 화면 + AX/클립보드 둘 이상으로 확인한 경우만. 0개여도 OK.',
    '형식: "T=Xs 근처에서 [무엇을 선택]. 사용자에게 물을 질문: [한 줄]"',
    '',
    '## 4. 인지 한계',
    `프레임 간격(${intervalMs}ms)·이벤트 누락·AX 응답 실패로 놓쳤을 행동.`,
    'focus-shift, redacted, AX timeout 구간의 신뢰도.',
    '환각 가능성 자체 평가 (낮음/중간/높음) + 근거.',
  ]
    .filter(Boolean)
    .join('\n')
}

async function previewAndConfirm(
  meta: SessionMeta,
  sampled: Frame[],
  events: InputEvent[],
): Promise<boolean> {
  console.log('\n=== 분석 전 검토 ===')
  console.log(`작업 설명: ${meta.description}`)
  console.log(`총 캡처: ${meta.frames.length}프레임 (생략 ${meta.skipped?.length ?? 0}프레임)`)
  console.log(`전송할 프레임: ${sampled.length}개`)
  if (meta.event_counts) {
    const ec = Object.entries(meta.event_counts)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ')
    console.log(`입력 이벤트 (전체): ${ec || '(none)'}`)
  }
  const f = meta.features
  console.log(
    `채널: 마우스 ${f?.mouse ? '✓' : '✗'}, 키보드 ${f?.keyboard ? '✓' : '✗'}, ` +
      `AX ${f?.ax_enrichment ? '✓' : '✗'}, 클립보드 ${f?.clipboard ? '✓' : '✗'}, 커서 ${f?.cursor_in_capture ? '✓' : '✗'}`,
  )
  console.log('샘플 미리보기 (앱 / 윈도우 / focused element):')
  for (const frame of sampled) {
    const flag = frame.focus_changed_during_capture ? ' ⚠' : ''
    const focus = frame.focused ? ` | focus=${formatAx(frame.focused)}` : ''
    console.log(`  t=${(frame.t_ms / 1000).toFixed(1)}s | ${frame.app} | ${(frame.window || '(none)').slice(0, 36)}${flag}${focus}`)
  }
  const sensitiveSkips = (meta.skipped ?? []).filter((s) => s.reason === 'sensitive_app')
  if (sensitiveSkips.length > 0) {
    console.log(`민감 앱 생략 (${sensitiveSkips.length}회):`)
    for (const s of sensitiveSkips.slice(0, 5)) {
      console.log(`  t=${(s.t_ms / 1000).toFixed(1)}s | ${s.app}`)
    }
    if (sensitiveSkips.length > 5) console.log(`  ...외 ${sensitiveSkips.length - 5}회`)
  }
  const significantEvents = events.filter((e) => e.type !== 'mouse_move').length
  const estInputTok = sampled.length * ROUGH_TOKENS_PER_IMAGE + 2000 + significantEvents * 30
  const estOutputTok = 2500
  const estCost =
    (estInputTok / 1_000_000) * PRICE.inputPerMTok + (estOutputTok / 1_000_000) * PRICE.outputPerMTok
  console.log(
    `\n추정 비용 (Opus 4.7, 정확치 아님):` +
      ` 입력 ~${estInputTok.toLocaleString()}토큰, 출력 ~${estOutputTok.toLocaleString()}토큰` +
      ` → 약 $${estCost.toFixed(3)}`,
  )
  console.log('이 프레임들이 base64 인코딩되어 Anthropic API로 전송됩니다.')

  const rl = createInterface({ input, output })
  try {
    const ans = (await rl.question('\n계속하시겠습니까? [y/N]: ')).trim().toLowerCase()
    return ans === 'y' || ans === 'yes'
  } finally {
    rl.close()
  }
}

async function main(): Promise<void> {
  const sessionDir = process.argv[2]
  if (!sessionDir) {
    console.error('usage: tsx src/analyzer.ts <session-dir>')
    process.exit(1)
  }

  let apiKey: string
  try {
    apiKey = requireAnthropicApiKey()
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }

  const metaRaw = await readFile(join(sessionDir, 'meta.json'), 'utf8')
  const meta = JSON.parse(metaRaw) as SessionMeta
  if (!meta.frames || meta.frames.length === 0) {
    console.error('error: session has no frames (check sensitive-app blocklist or capture permission)')
    process.exit(1)
  }

  const events = await readEventsLog(sessionDir)
  const budget = chooseFrameBudget(meta)
  const sampled = sampleFrames(meta.frames, budget)

  console.log(`[analyzer] session: ${sessionDir}`)
  console.log(`[analyzer] description: ${meta.description}`)
  console.log(
    `[analyzer] sampling: ${sampled.length}/${meta.frames.length} frames, ` +
      `events: ${events.length}` +
      (meta.event_counts
        ? ` (${Object.entries(meta.event_counts).map(([k, v]) => `${k}=${v}`).join(' ')})`
        : ''),
  )
  console.log(`[analyzer] model: ${MODEL}`)

  const proceed = await previewAndConfirm(meta, sampled, events)
  if (!proceed) {
    console.log('[analyzer] 취소됨. 전송 안 함.')
    return
  }

  const content: Anthropic.ContentBlockParam[] = [
    { type: 'text', text: buildAnalysisPrompt(meta, sampled) },
  ]

  let prevMs = 0
  for (const f of sampled) {
    const winSummary = summarizeWindow(events, prevMs, f.t_ms)
    content.push({
      type: 'text',
      text: `\n--- T=${prevMs}~${f.t_ms}ms 사이 입력 이벤트 ---\n${winSummary}`,
    })

    const imgPath = join(sessionDir, f.file)
    const imgB64 = await downscaleToJpeg(imgPath)
    const focusStr = f.focused ? ` | focused=${formatAx(f.focused)}` : ''
    content.push({
      type: 'text',
      text:
        `[t=${f.t_ms}ms] app=${f.app} window=${f.window || '(none)'} ` +
        `focus-shift=${f.focus_changed_during_capture}${focusStr}`,
    })
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: imgB64 },
    })
    prevMs = f.t_ms
  }

  const client = new Anthropic({ apiKey })
  const stream = client.messages.stream({
    model: MODEL,
    max_tokens: 8192,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high' },
    system:
      '당신은 사용자가 macOS에서 한 작업 세션을 시간 순서 스크린샷 + 입력 이벤트 + AX + 클립보드로 분석하는 전문가입니다. ' +
      '핵심 원칙: 직접 입증되는 것만 사실로 단언, 추측은 (추정) 표시, 증거 없는 구간은 "보이지 않음". ' +
      'AX 라벨이 있는 클릭과 클립보드 텍스트는 거의 확정적이라 적극 인용하세요. ' +
      '풍부한 서사보다 정확한 인지가 목표입니다.',
    messages: [{ role: 'user', content }],
  })

  console.log('\n--- 분석 결과 ---\n')
  stream.on('text', (delta) => process.stdout.write(delta))

  const finalMessage = await stream.finalMessage()
  const usage = finalMessage.usage
  const realCost =
    (usage.input_tokens / 1_000_000) * PRICE.inputPerMTok +
    (usage.output_tokens / 1_000_000) * PRICE.outputPerMTok
  console.log('\n\n---')
  console.log(
    `[analyzer] usage: input=${usage.input_tokens} output=${usage.output_tokens}` +
      (usage.cache_read_input_tokens ? ` cache_read=${usage.cache_read_input_tokens}` : '') +
      (usage.cache_creation_input_tokens ? ` cache_write=${usage.cache_creation_input_tokens}` : '') +
      ` → 실제 비용 ~$${realCost.toFixed(3)}`,
  )
  console.log(`[analyzer] stop_reason: ${finalMessage.stop_reason}`)
}

main().catch((e: unknown) => {
  if (e instanceof Anthropic.APIError) {
    console.error(`[analyzer] API error ${e.status}:`, e.message)
  } else {
    console.error('[analyzer] fatal:', e)
  }
  process.exit(1)
})
