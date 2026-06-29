import { createInterface, type Interface as ReadlineInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { INTEGRATIONS, deleteSecret, setSecret, statusAll, type IntegrationId } from './config.js'

async function ask(rl: ReadlineInterface, q: string): Promise<string> {
  const v = await rl.question(q)
  return v.trim()
}

function statusLabel(state: 'configured' | 'not_configured' | 'invalid_entry' | 'backend_unavailable'): string {
  switch (state) {
    case 'configured':
      return '설정됨'
    case 'not_configured':
      return '미설정'
    case 'invalid_entry':
      return '값 손상 (재설정/삭제로 복구 가능)'
    case 'backend_unavailable':
      return '키체인 미가용'
  }
}

function printMenu(): void {
  console.log('\n=== Ailor 설정 ===')
  console.log('Settings 창의 CLI 버전. 입력한 키는 macOS 키체인 (service=ailor)에 저장됩니다.\n')
  const statuses = statusAll()
  let backendIssue: string | null = null
  let invalidIssue: string | null = null
  statuses.forEach((s, i) => {
    const mark =
      s.state === 'configured'
        ? '●'
        : s.state === 'not_configured'
          ? '○'
          : s.state === 'invalid_entry'
            ? '!'
            : '⚠'
    console.log(`  ${i + 1}. ${mark} ${s.label} — ${statusLabel(s.state)}`)
    console.log(`       ${s.description}`)
    if (s.state === 'backend_unavailable' && s.backendError) {
      backendIssue = s.backendError
    }
    if (s.state === 'invalid_entry' && s.invalidReason) {
      invalidIssue = s.invalidReason
    }
  })
  if (invalidIssue) {
    console.log(`\n! 손상된 엔트리: ${invalidIssue}`)
    console.log('   해당 항목 번호로 들어가 [1] 키 입력/변경 또는 [2] 키 삭제로 복구하세요.')
  }
  if (backendIssue) {
    console.log(`\n⚠ macOS 키체인 네이티브 바인딩 로드 실패: ${backendIssue}`)
    console.log('   키 저장/삭제는 동작하지 않습니다. 복구 방법:')
    console.log('     1) 키체인 binding 자체를 고치기 (아키텍처 / 재설치 / sandbox 점검)')
    console.log('     2) ANTHROPIC_API_KEY 와 AILOR_ALLOW_ENV_FALLBACK=1 을 함께 export 해서 env 사용')
    console.log('   환경변수만 export 하는 것으로는 동작하지 않습니다 (BYOK identity 보호).')
  }
  console.log('  q. 종료')
}

async function editIntegration(rl: ReadlineInterface, id: IntegrationId): Promise<void> {
  const def = INTEGRATIONS[id]
  console.log(`\n[${def.label}]`)
  console.log(`  1. 키 입력/변경  (입력은 화면에 보입니다 — 외부 시선 주의)`)
  console.log(`  2. 키 삭제`)
  console.log(`  3. 돌아가기`)
  const action = await ask(rl, '선택: ')
  if (action === '1') {
    const value = await ask(rl, `${def.label} 키 입력: `)
    if (value.length === 0) {
      console.log('빈 값. 변경 안 함.')
      return
    }
    try {
      setSecret(id, value)
      console.log(`✓ macOS 키체인에 저장됨 (service=ailor, account=${def.account})`)
    } catch (e) {
      console.error(`✗ 저장 실패: ${(e as Error).message}`)
    }
  } else if (action === '2') {
    const confirm = await ask(rl, `정말 삭제할까요? [y/N]: `)
    if (confirm.toLowerCase() === 'y') {
      try {
        const { deleted } = deleteSecret(id)
        console.log(deleted ? '✓ 삭제됨' : '… 삭제할 항목이 없었습니다 (이미 미설정 상태)')
      } catch (e) {
        console.error(`✗ 삭제 실패 (키가 그대로 남아 있을 수 있습니다): ${(e as Error).message}`)
      }
    } else {
      console.log('취소.')
    }
  }
}

async function main(): Promise<void> {
  const rl = createInterface({ input: stdin, output: stdout })
  try {
    while (true) {
      printMenu()
      const choice = await ask(rl, '\n선택: ')
      if (choice === 'q' || choice === '') break
      const idx = Number.parseInt(choice, 10) - 1
      const statuses = statusAll()
      const target = statuses[idx]
      if (!target) {
        console.log('잘못된 번호입니다.')
        continue
      }
      await editIntegration(rl, target.id)
    }
  } finally {
    rl.close()
  }
}

main().catch((e: unknown) => {
  console.error('[config] fatal:', e)
  process.exit(1)
})
