"""UI 스킬셋 — 흔한 인터렉션 *타입*의 정석 구현 레시피 (Codex+웹리서치 합의).

목적: 에이전트가 즉흥(예: 막대 grow를 translateY로)하는 대신, *정석 기법*을 관찰된 evidence로
파라미터화해 받아서 **첫 시도에 정확**하게. 검증/수리 루프 불필요(correct-by-construction).

⚠️ 금지된 cheating과의 차이: 레시피는 인터렉션 *타입*의 일반 기법(어떤 앱에도)이지,
데모 8개 정답이 아니다. 셀렉터/값/문자열 하드코딩 0 — 전부 evidence(관찰된 요소·스타일·그림)에서.
각 레시피의 `must`(필수 기법)와 `forbid`(우리가 한 실수)가 오구현을 구조적으로 차단.
"""
from __future__ import annotations

import re
from typing import Any, Optional

# 매칭 신호(인터렉션 타입). 앱 클래스명 아님 — 의미 카테고리.
_RISE = re.compile(r"올라오|올라가|올려|위로\s*(자라|커지|솟|차오)|그래프.*올라|막대.*(올라|커)|grow|rise")
_FLY = re.compile(r"날아가|날라가|슝|장바구니|담기.*(날|슝|이동)|fly.*cart|to\s*cart")
_FLOAT = re.compile(r"떠오|작게.*나와|위로\s*올라가게|float|pop\s*up|뿅")
_SLIDE = re.compile(r"넘어가|슬라이[딩드]|미끄러|탭.*이동|세그먼트|slide|tab|segment")
_FILL = re.compile(r"채워|차오르|fill|progress|게이지|바.*채")
_SUPPRESS = re.compile(r"안\s*(변|바뀌|바꾸)|변하지\s*않|바뀌지\s*않|유지|그대로|없게|않게|no\s*hover")
_MODAL = re.compile(r"만들|생성|모달|다이얼로그|팝업|창|예시|연결해|modal|dialog|popup|connect|create")
# 확장 매칭(의미 카테고리)
_EXT = [
    (r"토스트|스낵바|알림\s*메시지|확인\s*메시지|toast|snackbar", "feedback.toast"),
    (r"툴팁|설명\s*풍선|tooltip", "hover.tooltip"),
    (r"아코디언|펼치|접히|펼쳐|accordion|collapse|expand", "disclosure.accordion"),
    (r"탭\s*(전환|클릭|이동)|tab", "nav.tabs_switch"),
    (r"드롭다운|드랍다운|메뉴\s*(열|펼)|dropdown", "menu.dropdown"),
    (r"물결|리플|ripple", "click.ripple"),
    (r"스켈레톤|로딩\s*자리|skeleton|placeholder", "loading.skeleton"),
    (r"토글|스위치\s*(켜|끄|온|오프)|toggle|switch", "toggle.switch"),
    (r"복사|클립보드|copy|clipboard", "click.copy_feedback"),
    (r"좋아요|하트|찜|like|heart", "click.like_burst"),
    (r"숫자.*(올라|세|카운트)|카운트업|count\s*up", "value.count_up"),
    (r"흔들|진동|쉐이크|shake", "feedback.shake_error"),
    (r"성공.*체크|체크.*(나타|그려)|성공\s*표시|checkmark|success", "feedback.success_check"),
    (r"컨페티|폭죽|축하.*(터|효과)|confetti", "celebrate.confetti"),
    (r"드로어|서랍|사이드\s*패널|drawer", "panel.drawer_slide"),
    (r"카드.*(떠오|뜨|들리)|호버.*(떠오|뜨)|lift", "hover.card_lift"),
    (r"스크롤.*(나타|페이드|등장)|scroll.*reveal|fade\s*in", "scroll.reveal"),
    (r"진행률|프로그레스|로딩\s*바|progress", "progress.bar"),
]
_EXT = [(re.compile(p), s) for p, s in _EXT]


# ── 7 정석 레시피 ──────────────────────────────────────────────
_SKILLS: dict[str, dict] = {
    "hover.grow_from_anchor": {
        "trigger": "hover", "visual": "막대/요소가 바닥에서 위로 자람",
        "must": [
            "transform-origin: bottom (또는 해당 baseline)",
            "transform: scaleY(1 → 목표비율) 로 *성장* (CSS transition 또는 WAAPI)",
            "바닥 모서리 위치는 고정(성장만, 이동 아님)",
        ],
        "forbid": ["translateY 로 띄우기(공중부양 — 자라는 게 아님)", "top/margin 으로 이동"],
        "params": ["target_element(자라는 그 막대)", "trigger(보통 target/부모 호버)", "before=scaleY(1)", "after=hover 비율(예 1.12)"],
    },
    "fly.to_live_destination": {
        "trigger": "click", "visual": "요소가 목적지(장바구니)로 경로 따라 날아감",
        "must": [
            "원본을 clone (또는 시각 프록시) — 실제 레이아웃 요소를 빼지 말 것",
            "clone 은 position:fixed; left:0; top:0; pointer-events:none",
            "클릭 시점에 getBoundingClientRect()로 *출발*과 *라이브 목적지* rect 측정",
            "그림 path_samples 있으면 그 경로를 따라(없으면 베지어), 도착 시 scale·opacity 페이드",
            "끝나면 clone 제거",
        ],
        "forbid": ["정지/하드코딩 목적지 좌표", "그림 있는데 직선 보간", "실제 요소를 document flow 밖으로"],
        "params": ["source_element", "trigger(담기 버튼)", "destination_element(라이브 카트)", "path_samples", "scale_end=0", "opacity_end=0"],
    },
    "click.float_up_fade": {
        "trigger": "click", "visual": "작은 배지/이모지가 위로 떠올라 사라짐",
        "must": [
            "트리거(클릭) 요소 중심 좌표에서 transient 노드 생성(fixed/absolute overlay)",
            "transform: translateY(위로) + opacity 1→0 (top 아님)",
            "끝나면 노드 제거, aria-hidden",
        ],
        "forbid": ["엉뚱한 요소에 연결(예: + 요청인데 하트)", "노드 안 지우고 남김", "stale 좌표"],
        "params": ["trigger_element(본문이 말한 그 버튼)", "spawn_origin=클릭점/요소중심", "content=관찰된 이모지/배지", "rise_distance"],
    },
    "control.sliding_indicator": {
        "trigger": "click", "visual": "세그먼트/탭 인디케이터가 선택된 칸으로 미끄러짐",
        "must": [
            "indicator 위치 = (선택 segment rect - 컨테이너 rect) 로 계산",
            "transform: translateX/Y(그 오프셋) + width=segment 라이브 폭, CSS transition",
            "**클릭으로** 선택 변경(드래그 전용 금지) + 기존 클릭/active 상태 유지",
        ],
        "forbid": ["인덱스 % 로 이동(라벨 폭 가변)", "드래그에만 반응(클릭 무시)", "viewport 기준 위치"],
        "params": ["container(세그먼트 그룹)", "segments", "clicked_segment", "indicator(기존/생성)"],
    },
    "range.progress_fill": {
        "trigger": "drag/click", "visual": "값에 따라 fill 이 차오름(클릭 시에도)",
        "must": [
            "ratio = (value-min)/(max-min) clamp 0..1",
            "fill 은 **눈에 보이는 색**(불투명 background, 예: var(--primary))이고, 네이티브 input 위/앞에 보이게 레이어링(네이티브가 가리면 안 됨 — 네이티브 트랙 투명화하거나 fill 의 z-index 를 올려라)",
            "수평이면 transform: scaleX(ratio) + transform-origin:left, **transition 은 animate 하는 그 속성(transform)에** (width 에 transition 걸고 transform 바꾸면 애니 안 됨)",
            "⚠️**조건부**: matched_css 에 이 fill 의 *기존 규칙*(background/transition 을 거는 base `.fill` 등)이 보이면, 네 override 가 그걸 *이기게* specificity 를 더 높여라(부모 클래스 추가 `.parent .fill` 등). 같은 specificity 는 로드 순서에 져서 무력화됨. (충돌이 없으면 굳이 올리지 말 것 — 막 떡칠 금지.)",
            "**클릭 시 포인터 x → 트랙 rect 내 좌표 → value 매핑** 후 transition 으로 부드럽게 채움",
            "native input value/ARIA 동기화",
        ],
        "forbid": ["fill 이 투명(background:transparent)이라 안 보임", "transform 을 바꾸는데 transition 은 width 에 거는 불일치(즉시 점프)",
                   "기존 앱 .fill 규칙이 있는데 *같은 specificity*로 덮어 cascade 순서에 짐(투명/즉시점프 잔존)",
                   "네이티브 range 가 위를 덮어 커스텀 클릭/fill 이 안 보임", "트랙 측정 없는 raw px", "input 이벤트에만 반응(클릭 무시)"],
        "params": ["track_element", "fill_element", "min/max/value", "orientation"],
    },
    "hover.suppress_changed_style": {
        "trigger": "hover", "visual": "호버해도 시각 속성이 *안* 바뀜",
        "must": [
            "normal vs hover computed style 비교로 **실제 바뀌는 속성** 검출(예: background-color)",
            "그 속성만 rest 값으로 override, 셀렉터 specificity ≥ 원본 호버 규칙",
            "공용 클래스(.btn--secondary 등) 호버도 이 요소에서 덮어쓰기",
        ],
        "forbid": ["바뀌는 게 background인데 color만 고정", "낮은 specificity(안 먹음)", "*:hover 전역 제거"],
        "params": ["target_element", "changed_properties(검출)", "normal_values", "selector_anchor"],
    },
    "button.opens_modal": {
        "trigger": "click", "visual": "버튼 클릭 시 예시 모달/창 열림·닫힘",
        "must": [
            "<dialog> + showModal() 우선(아니면 role=dialog+aria-modal+focus trap)",
            "버튼 click → open 배선, 닫기(X/배경/Esc), 닫으면 트리거로 focus 복귀",
            "중복 모달/리스너 방지",
        ],
        "forbid": ["모달 마크업만 만들고 버튼 미배선", "닫기 경로 없음", "중복 생성"],
        "params": ["trigger_button", "modal_content(본문/근처 예시)", "close_controls"],
    },
    # ── 확장 스킬셋(웹리서치 기반 흔한 인터렉션 정석) ──
    "feedback.toast": {
        "trigger": "event", "visual": "동작 후 토스트/스낵바가 떠서 잠시 후 사라짐",
        "must": ["fixed/portal 컨테이너에 transient 노드(레이아웃 흐름에 안 넣음)", "slide-in+fade 진입, **setTimeout 자동 dismiss**(끝나면 제거)", "role=status / aria-live=polite"],
        "forbid": ["레이아웃 흐름 삽입(점프)", "안 사라짐(누적)", "aria 없음"],
        "params": ["trigger/event", "message", "duration", "position"],
    },
    "hover.tooltip": {
        "trigger": "hover", "visual": "호버/포커스 시 설명 툴팁",
        "must": ["role=tooltip + aria-describedby 연결", "**hover AND focus 둘 다**(키보드 접근)", "앵커 rect 기준 위치(화면 밖이면 flip), 약간의 delay"],
        "forbid": ["hover 만(키보드 무시)", "title 속성만(스타일 불가)", "화면 밖 넘침"],
        "params": ["anchor", "content", "placement"],
    },
    "disclosure.accordion": {
        "trigger": "click", "visual": "헤더 클릭 시 패널 펼침/접힘 애니",
        "must": ["**height:auto 는 transition 불가 → `grid-template-rows: 0fr→1fr`(또는 max-height=scrollHeight)** 로 펼침", "button aria-expanded 토글, 패널 role=region", "여러 개면 형제 상태 독립"],
        "forbid": ["height:auto 에 transition(애니 안 됨)", "display:none 토글(애니 없음)"],
        "params": ["header_button", "panel", "multi/single"],
    },
    "nav.tabs_switch": {
        "trigger": "click", "visual": "탭 클릭 시 해당 패널만 표시 + 인디케이터 이동",
        "must": ["클릭 탭 패널만 표시(나머지 hidden), role=tab/tabpanel + aria-selected", "인디케이터는 **측정 translateX**(선택 탭 rect − 컨테이너 rect)", "좌우 화살표 키보드"],
        "forbid": ["인덱스 % 인디케이터(라벨 가변)", "모든 패널 항상 보임"],
        "params": ["tablist", "tabs", "panels", "active"],
    },
    "menu.dropdown": {
        "trigger": "click", "visual": "버튼 클릭 시 드롭다운 메뉴 열림",
        "must": ["버튼 aria-haspopup/aria-expanded, 클릭 토글", "**바깥 클릭·Esc 닫기**(document 리스너, 닫을 때 해제)", "첫 항목 포커스, 앵커 기준 위치(화면밖 flip)"],
        "forbid": ["바깥클릭 안 닫힘", "hover 로만 열기(터치 불가)", "aria 없음"],
        "params": ["trigger_button", "menu_items"],
    },
    "click.ripple": {
        "trigger": "click", "visual": "클릭 지점에서 물결 퍼짐",
        "must": ["클릭 좌표에 span 생성, 부모 position:relative + overflow:hidden", "**transform scale(0→큼) + opacity(0.4→0)** 애니", "끝나면 제거"],
        "forbid": ["부모 overflow visible(밖으로 샘)", "노드 안 지움"],
        "params": ["target", "click_point", "color"],
    },
    "loading.skeleton": {
        "trigger": "programmatic", "visual": "로딩 중 회색 플레이스홀더 + shimmer",
        "must": ["실제 컨텐츠 크기의 placeholder(레이아웃 점프 방지)", "**shimmer = background-position 이동 keyframe**", "데이터 오면 교체, aria-busy"],
        "forbid": ["스피너만(레이아웃 점프)", "무한 깜빡임만"],
        "params": ["container", "shape", "loading_state"],
    },
    "toggle.switch": {
        "trigger": "click", "visual": "토글 스위치 on/off",
        "must": ["**knob 을 transform: translateX 로 이동 + transition**, 트랙 색 전환", "role=switch + aria-checked, 클릭/Space/Enter 토글"],
        "forbid": ["즉시 점프(transition 없음)", "체크박스 시각만(aria 없음)"],
        "params": ["track", "knob", "checked"],
    },
    "click.copy_feedback": {
        "trigger": "click", "visual": "클릭 시 클립보드 복사 + '복사됨' 피드백",
        "must": ["navigator.clipboard.writeText", "**클릭 후 transient '복사됨' 피드백**(체크 아이콘/툴팁), ~1.5s 후 원복", "aria-live 안내"],
        "forbid": ["execCommand(deprecated)", "피드백 없음(됐는지 모름)"],
        "params": ["trigger", "copy_value"],
    },
    "click.like_burst": {
        "trigger": "click", "visual": "좋아요/하트 클릭 시 팝+버스트",
        "must": ["하트 **scale pop(1→1.3→1) + 색 전환**, 선택적 파티클 버스트(끝나면 제거)", "aria-pressed 토글"],
        "forbid": ["즉시 색만(피드백 약함)", "파티클 누적"],
        "params": ["like_button", "liked_state"],
    },
    "value.count_up": {
        "trigger": "programmatic", "visual": "숫자가 0→목표로 카운트업",
        "must": ["**requestAnimationFrame 로 숫자 보간**(start→end, easing), 끝값 정확 도달", "CSS 로는 숫자 못 함"],
        "forbid": ["CSS transition 으로 숫자(불가능)", "setInterval(프레임드랍)"],
        "params": ["element", "start", "end", "duration"],
    },
    "feedback.shake_error": {
        "trigger": "event", "visual": "에러 시 좌우로 흔들림",
        "must": ["**keyframe translateX 감쇠 흔들림 1회**(±Npx → 0)", "aria-invalid + 에러메시지 연결"],
        "forbid": ["무한 흔들림", "색만(움직임 없음)"],
        "params": ["field", "error_state"],
    },
    "feedback.success_check": {
        "trigger": "event", "visual": "성공 시 체크마크 그려짐",
        "must": ["**SVG path stroke-dasharray/dashoffset 애니로 체크가 그려짐**(또는 scale pop)", "role=status 안내"],
        "forbid": ["정적 체크(애니 없음, 피드백 약함)"],
        "params": ["container", "success_state"],
    },
    "celebrate.confetti": {
        "trigger": "event", "visual": "축하 컨페티 버스트",
        "must": ["일회성 파티클(다수 노드 또는 canvas), 위→낙하/버스트", "**끝나면 전부 제거**, pointer-events:none"],
        "forbid": ["안 지워 누적", "레이아웃 영향"],
        "params": ["origin", "trigger"],
    },
    "panel.drawer_slide": {
        "trigger": "click", "visual": "사이드 드로어가 옆에서 슬라이드",
        "must": ["**transform: translateX(off→0) + transition**(left/width 아님)", "오버레이 + 바깥클릭/Esc 닫기, 포커스 트랩"],
        "forbid": ["left/width 애니(리플로우)", "오버레이 없음"],
        "params": ["drawer", "trigger", "side"],
    },
    "hover.card_lift": {
        "trigger": "hover", "visual": "호버 시 카드가 살짝 떠오름",
        "must": ["호버 시 **transform: translateY(-Npx) + box-shadow 강화 + transition**", "부모 overflow 잘림 주의"],
        "forbid": ["top/margin 이동(리플로우)", "transition 없음(즉시)"],
        "params": ["card", "lift_px"],
    },
    "scroll.reveal": {
        "trigger": "scroll", "visual": "스크롤로 들어오면 페이드+상승",
        "must": ["**IntersectionObserver 로 뷰포트 진입 감지 → opacity 0→1 + translateY 1회**", "prefers-reduced-motion 가드, 한 번만"],
        "forbid": ["scroll 이벤트 폴링(성능)", "매번 재생/깜빡임"],
        "params": ["targets", "threshold"],
    },
    "progress.bar": {
        "trigger": "programmatic", "visual": "진행률 바가 퍼센트만큼 참",
        "must": ["percentage → **transform: scaleX(p) + transform-origin:left + transition**(또는 width)", "role=progressbar + aria-valuenow/min/max"],
        "forbid": ["트랙 측정 없는 px", "aria 없음"],
        "params": ["track", "fill", "percent"],
    },
}


def match_skill(c: Any, kind: str) -> Optional[str]:
    """티켓 → skill_id (의미 카테고리 매칭). 없으면 None(=LLM fallback)."""
    body = (c.get("body") if isinstance(c, dict) else getattr(c, "body", "")) or ""
    if kind == "delete":
        return None  # 삭제는 모션 스킬 아님(별도 처리)
    if _SUPPRESS.search(body):
        return "hover.suppress_changed_style"
    if _MODAL.search(body) and kind == "behavior":
        return "button.opens_modal"
    if _FLY.search(body):
        return "fly.to_live_destination"
    if _FLOAT.search(body):
        return "click.float_up_fade"
    if _SLIDE.search(body):
        return "control.sliding_indicator"
    if _FILL.search(body):
        return "range.progress_fill"
    if _RISE.search(body):
        return "hover.grow_from_anchor"
    # 확장 스킬 매칭(원래 7종에 안 걸린 것)
    for rx, sid in _EXT:
        if rx.search(body):
            return sid
    return None


def skill_brief(skill_id: str, ev: dict) -> Optional[dict]:
    """레시피 + evidence 로 바인딩한 파라미터를 에이전트용으로 요약."""
    sk = _SKILLS.get(skill_id)
    if not sk:
        return None
    draw = ev.get("drawing") or {}
    bound = {}
    anchor = ev.get("anchor") or {}
    if anchor.get("label"):
        bound["target/trigger 요소"] = anchor["label"]
    if draw.get("path_samples"):
        bound["그림 경로 samples"] = f"{len(draw['path_samples'])}점({'곡선' if draw.get('path_curved') else '직선'})"
    if draw.get("destination"):
        bound["도착(그림)"] = draw["destination"]
    return {"skill_id": skill_id, "trigger": sk["trigger"], "효과": sk["visual"],
            "필수기법(must)": sk["must"], "금지(forbid)": sk["forbid"],
            "필요_파라미터": sk["params"], "evidence_바인딩": bound}
