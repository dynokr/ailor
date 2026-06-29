// Ailor 위젯 API 클라이언트 — theus의 lib/api.ts에서 comment/QA 메서드만 추려 독립화.
// 어떤 호스트 앱에든 끼울 수 있게 apiBase(백엔드 주소) + project(식별자)를 주입받는 팩토리.
//   const api = createApi('http://127.0.0.1:8400', 'demo')
// 서버 계약은 server/app.py 의 _cdto / _bdto 와 1:1 대응.

export type Rect = { x: number; y: number; w: number; h: number }

export type CommentStatus = 'open' | 'addressed' | 'verified' | 'failed' | 'reopened' | 'needs_info'
export type BatchStatus = 'requested' | 'processing' | 'in_review' | 'done'

export type DevComment = {
  id: number
  parent_id: number | null
  project: string
  route: string
  anchor_selector: string | null
  anchor_id: string | null
  component_hint: string | null
  ancestor_hints: string[]
  anchor_label: string | null
  anchor_tag: string | null
  rel_x: number
  rel_y: number
  vp_x: number
  vp_y: number
  author: string
  body: string
  resolved: boolean
  status: CommentStatus
  dev_note: string | null
  /** 에이전트가 모호하다고 판단해 띄운 되묻기(딱 1개). status==='needs_info'일 때 채워짐. 답하면 비워짐. */
  clarification: string | null
  batch_id: number | null
  kind: string
  priority: string
  fix_evidence: { changed_files?: string[]; rationale?: string } | null
  element_rect: Rect | null
  area_rect: Rect | null
  /** 코멘트 남긴 순간 React dev fiber에서 뽑은 정확한 소스 위치(file:line). 에이전트가 grep 없이 직행. */
  source: {
    file: string | null
    line: number | null
    col: number | null
    component: string | null
    chain: string[]
    confidence: 'exact' | 'approx' | 'none'
  } | null
  /** 코멘트 시점 요소의 기준 상태 — 자가 검증(after와 비교)·의도 정량화 baseline. fp=same-element 지문. */
  before: {
    fp: string; rect: Rect; style: Record<string, string>; parent_style: Record<string, string>
    text: string; role: string | null
    parent_rect: Rect | null; prev_rect: Rect | null; next_rect: Rect | null
    viewport: { w: number; h: number }; scroll: { x: number; y: number }; captured_at: string
  } | null
  /** 휴리스틱 의도 분류 — 모호한 코멘트를 typed spec으로(에이전트는 raw body도 함께 받음). */
  intent: {
    type: string; magnitude: 'up' | 'down' | null
    direction: 'left' | 'right' | 'up' | 'down' | 'center' | null
    value: string | null; reference: boolean
    trigger?: 'hover' | 'click' | 'drag' | 'load' | null
    confidence: number; needs_clarification: boolean
  } | null
  has_screenshot: boolean
  /** 쓰기 전용 — 합성 PNG(data URL) PATCH용. 읽을 땐 has_screenshot 사용. */
  screenshot?: string
  /** 이 코멘트에 귀속된 손그림(빨간펜). 창 열릴 때만 렌더. 획마다 가리킨 DOM 요소(targets) 포함. */
  drawing: {
    strokes: Array<{
      style: string
      pts: Array<{ x: number; y: number }>
      /** 획이 가리킨 DOM 요소들. role=start/mid/end(획 위 위치), nth=같은-클래스 형제 중 순번. */
      targets?: Array<{ role?: 'start' | 'mid' | 'end'; selector: string | null; label: string; tag: string; hint: string | null; nth?: number; rect: { x: number; y: number; w: number; h: number } }>
      /** 손그림 제스처 분류 — arrow=이동(delta), circle=지목, cross=삭제, line=정렬/구분. */
      gesture?: { shape: string; delta: { x: number; y: number } | null }
    }>
    vw: number; vh: number; route?: string
    /** 획별 자연어 해석(주체→도착). completeDraw에서 DOM 맥락으로 생성. 에이전트가 주체 오해 안 하게. */
    interpretation?: string
  } | null
  created_at: string | null
}

export type QACounts = {
  total: number
  open: number
  addressed: number
  verified: number
  failed: number
  reopened: number
}

export type QABatch = {
  id: number
  project: string
  title: string
  status: BatchStatus
  summary: string | null
  claimed_by: string | null
  requested_at: string | null
  processed_at: string | null
  counts: QACounts
  comments: DevComment[] | null
}

export type QASummary = {
  batches: Array<{ id: number; status: BatchStatus; counts: { total: number; verified: number; addressed: number }; updated_at: string | null }>
  in_review: number
}

// 위젯이 만들어 보내는 코멘트 페이로드(project/author/body + 앵커). project 는 팩토리가 덮어씀.
export type CommentInput = Partial<DevComment> & { body: string }

export type AilorApi = ReturnType<typeof createApi>

export function createApi(apiBase: string, project: string) {
  const base = apiBase.replace(/\/$/, '')

  async function req<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(base + path, {
      headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
      ...init,
    })
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} — ${path}`)
    if (res.status === 204) return undefined as T
    return res.json() as Promise<T>
  }

  const q = (params: Record<string, string | undefined>) => {
    const usp = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') usp.set(k, v)
    const s = usp.toString()
    return s ? `?${s}` : ''
  }

  return {
    project,
    apiBase: base,

    // ── 코멘트 ──
    comments(route?: string): Promise<DevComment[]> {
      return req(`/api/comments${q({ project, route })}`)
    },
    createComment(input: CommentInput): Promise<DevComment> {
      return req('/api/comments', { method: 'POST', body: JSON.stringify({ ...input, project }) })
    },
    patchComment(id: number, patch: Partial<DevComment>): Promise<DevComment> {
      return req(`/api/comments/${id}`, { method: 'PATCH', body: JSON.stringify(patch) })
    },
    deleteComment(id: number): Promise<{ ok: boolean }> {
      return req(`/api/comments/${id}`, { method: 'DELETE' })
    },
    similarComments(route: string, component_hint: string, body: string): Promise<DevComment[]> {
      return req(`/api/comments/similar${q({ project, route, component_hint, body })}`)
    },

    // ── QA 배치 ──
    qaBatches(): Promise<QABatch[]> {
      return req(`/api/qa/batches${q({ project })}`)
    },
    qaSummary(): Promise<QASummary> {
      return req(`/api/qa/summary${q({ project })}`)
    },
    createBatch(opts?: { route?: string; title?: string }): Promise<QABatch> {
      return req('/api/qa/batches', { method: 'POST', body: JSON.stringify({ project, ...opts }) })
    },
    verifyComment(batchId: number, commentId: number, passed: boolean, note?: string, failReason?: string): Promise<QABatch> {
      return req(`/api/qa/batches/${batchId}/verify`, {
        method: 'POST',
        body: JSON.stringify({ comment_id: commentId, passed, note, fail_reason: failReason }),
      })
    },

    // Phase C — 에이전트 자가 검증: 수정 후 after 스냅샷으로 합격 단언 평가(통과해야 address 가능)
    selfCheckComment(commentId: number, after: unknown, changedFiles: string[] = []): Promise<{ passed: boolean | null; checks: Array<{ name: string; passed: boolean | null; detail: string }>; attempt: number }> {
      return req(`/api/comments/${commentId}/self-check`, {
        method: 'POST',
        body: JSON.stringify({ after, changed_files: changedFiles }),
      })
    },
    // 사람이 상세창 ✓로 직접 통과/종결(수동 검증) — raw PATCH verified 우회 차단과 별개의 사람 결정용
    resolveComment(commentId: number): Promise<DevComment> {
      return req(`/api/comments/${commentId}/resolve`, { method: 'POST' })
    },
    addressComment(commentId: number, changedFiles: string[], rationale: string, devNote?: string): Promise<DevComment> {
      return req(`/api/comments/${commentId}/address`, {
        method: 'POST',
        body: JSON.stringify({ changed_files: changedFiles, rationale, dev_note: devNote }),
      })
    },
    // 되묻기(needs_info)에 사용자가 답함 → 답이 기록되고 다시 open이 되어 에이전트가 그 답으로 구현 재개
    answerComment(commentId: number, answer: string): Promise<DevComment> {
      return req(`/api/comments/${commentId}/answer`, {
        method: 'POST',
        body: JSON.stringify({ answer }),
      })
    },

    // ── 정적 리소스 URL(이미지/내보내기 등 fetch 외 용도) ──
    screenshotUrl(id: number): string {
      return `${base}/api/comments/${id}/screenshot`
    },
    batchExportUrl(id: number): string {
      return `${base}/api/qa/batches/${id}/export`
    },
  }
}
