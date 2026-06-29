import { createRequire } from 'node:module'

const KEYCHAIN_SERVICE = 'ailor'

export type IntegrationId = 'anthropic'

type IntegrationDef = {
  id: IntegrationId
  label: string
  account: string
  description: string
}

export const INTEGRATIONS: Record<IntegrationId, IntegrationDef> = {
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic API',
    account: 'anthropic_api_key',
    description: 'Claude 호출에 쓰는 BYOK 키. https://console.anthropic.com 에서 발급.',
  },
}

export type IntegrationStatus = IntegrationDef & {
  // 'configured'          = secret stored and reachable.
  // 'not_configured'      = backend works, no secret stored.
  // 'invalid_entry'       = backend works, but the stored value is corrupted
  //                         (blank). The user can fix this with setSecret /
  //                         deleteSecret without touching the binding.
  // 'backend_unavailable' = keyring native binding failed to load — we cannot
  //                         read/write/delete. Recovery requires fixing the
  //                         binding or going through the env-var opt-in.
  state: 'configured' | 'not_configured' | 'invalid_entry' | 'backend_unavailable'
  backendError?: string
  invalidReason?: string
}

// Narrow class used by getSecret() to flag corrupted entries so statusAll()
// and requireAnthropicApiKey() can react to them differently than backend
// failures. instanceof check is reliable across module boundaries because
// this class is exported and not duplicated.
export class InvalidSecretError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidSecretError'
  }
}

// Lazy-loaded keyring binding. The native addon (@napi-rs/keyring) can fail to
// load on architecture mismatch, missing prebuild, or sandbox restrictions —
// importing it at module top-level would take down the entire config path
// (including the ANTHROPIC_API_KEY env fallback), which is what Codex flagged.
// Loading on first use lets degraded environments still hit the env fallback.
type KeyringModule = typeof import('@napi-rs/keyring')
let keyringState: KeyringModule | null | undefined
let keyringLoadError: Error | null = null

function loadKeyring(): KeyringModule | null {
  if (keyringState !== undefined) return keyringState
  try {
    const requireFn = createRequire(import.meta.url)
    keyringState = requireFn('@napi-rs/keyring') as KeyringModule
    keyringLoadError = null
  } catch (e) {
    keyringState = null
    keyringLoadError = e instanceof Error ? e : new Error(String(e))
  }
  return keyringState
}

function entryOrNull(id: IntegrationId): InstanceType<KeyringModule['Entry']> | null {
  const m = loadKeyring()
  if (!m) return null
  return new m.Entry(KEYCHAIN_SERVICE, INTEGRATIONS[id].account)
}

export function isKeychainAvailable(): boolean {
  return loadKeyring() !== null
}

export function keychainLoadError(): Error | null {
  loadKeyring()
  return keyringLoadError
}

// @napi-rs/keyring contract has a documentation/type mismatch: the .d.ts says
// getPassword returns `string | null` and deletePassword returns `boolean`, but
// the Rust doc comments say both return a NoEntry error when the credential is
// missing. We can't tell at static-analysis time which path the runtime takes,
// and a future minor release could swing it the other way. The defensive net
// below normalises NoEntry-shaped errors to null/false; any other error
// (permission denied, locked keychain, OS-level failure) propagates.
//
// We deliberately do NOT match the bare substring 'not found' — too many real
// backend errors (file not found, OS-level resource failures, localized
// messages) carry that phrase and would be silently reclassified as "empty".
// Keep the patterns to ones specific to keyring-rs / Security.framework.
const NO_ENTRY_PATTERNS: readonly RegExp[] = [
  /\bno entry\b/i,
  /\bnoentry\b/i,
  /\bno matching entry\b/i,
  /\berrsecitemnotfound\b/i,
]

function isNoEntryError(e: unknown): boolean {
  if (!(e instanceof Error)) return false
  return NO_ENTRY_PATTERNS.some((re) => re.test(e.message))
}

export function getSecret(id: IntegrationId): string | null {
  const e = entryOrNull(id)
  if (!e) return null // backend not loaded — caller distinguishes via isKeychainAvailable()
  let v: string | null
  try {
    v = e.getPassword()
  } catch (err) {
    if (isNoEntryError(err)) return null
    throw err
  }
  if (v === null || v === undefined) return null
  // An empty/whitespace stored value is corruption, not "no entry". Returning
  // null here would let requireAnthropicApiKey() flow into env fallback —
  // exactly the silent identity switch we're trying to prevent. Throw a
  // typed error so callers can show a recovery message different from the
  // generic 'backend unavailable' one.
  if (v.trim().length === 0) {
    throw new InvalidSecretError(
      `Keychain entry for ${INTEGRATIONS[id].account} exists but stored value is empty/blank. ` +
        'Re-run `npm run config` to set a real value, or delete the entry first.',
    )
  }
  return v
}

export function setSecret(id: IntegrationId, value: string): void {
  // Reject empty / whitespace-only values up front so we never plant the
  // corrupted state that getSecret() now refuses to read.
  if (value.trim().length === 0) {
    throw new Error('Refusing to store empty/blank value as a secret.')
  }
  const e = entryOrNull(id)
  if (!e) {
    throw new Error(
      'macOS Keychain unavailable (native binding failed to load). ' +
        `Cause: ${keyringLoadError?.message ?? 'unknown'}.`,
    )
  }
  e.setPassword(value)
}

export function deleteSecret(id: IntegrationId): { deleted: boolean } {
  const e = entryOrNull(id)
  if (!e) {
    throw new Error(
      'macOS Keychain unavailable (native binding failed to load). ' +
        `Cannot confirm deletion. Cause: ${keyringLoadError?.message ?? 'unknown'}.`,
    )
  }
  let deleted: boolean
  try {
    deleted = e.deletePassword()
  } catch (err) {
    // NoEntry on delete = idempotent OK; everything else is a real backend
    // error (permission denied, locked keychain, OS error) and must propagate.
    if (isNoEntryError(err)) return { deleted: false }
    throw err
  }
  return { deleted }
}

export function statusAll(): IntegrationStatus[] {
  const backendOk = isKeychainAvailable()
  const loadErr = keychainLoadError()
  return (Object.keys(INTEGRATIONS) as IntegrationId[]).map((id) => {
    const def = INTEGRATIONS[id]
    if (!backendOk) {
      return {
        ...def,
        state: 'backend_unavailable' as const,
        backendError: loadErr?.message ?? 'unknown',
      }
    }
    try {
      const secret = getSecret(id)
      return {
        ...def,
        state: secret ? ('configured' as const) : ('not_configured' as const),
      }
    } catch (e) {
      if (e instanceof InvalidSecretError) {
        // Recoverable by the user via setSecret / deleteSecret — keep this
        // distinct from backend_unavailable so the CLI can guide them to fix
        // it directly instead of suggesting binding repair.
        return {
          ...def,
          state: 'invalid_entry' as const,
          invalidReason: e.message,
        }
      }
      // Read failure (perms, locked keychain, OS error) — surface as backend
      // unavailable so the user can diagnose instead of seeing 'not configured'
      // and trying to re-set a key that's actually unreachable.
      return {
        ...def,
        state: 'backend_unavailable' as const,
        backendError: (e as Error).message,
      }
    }
  })
}

// Set AILOR_ALLOW_ENV_FALLBACK=1 to opt into using ANTHROPIC_API_KEY when the
// keychain backend is unreachable. Without it, a backend-unavailable state
// errors out instead of silently switching to whatever key happens to be in
// the shell environment — the silent switch is the BYOK identity hazard
// Codex flagged in rounds 5 and 6.
const ENV_FALLBACK_OPT_IN = 'AILOR_ALLOW_ENV_FALLBACK'

export function requireAnthropicApiKey(): string {
  // Resolution order — fail-loud whenever we can't be sure which account
  // would actually be billed:
  //   1. Keychain reachable + entry present       → use the keychain entry
  //   2. Keychain reachable + entry not present   → try env (no opt-in needed)
  //   3. Keychain reachable + read FAILED         → throw (don't fall through)
  //   4. Keychain backend not loaded              → require AILOR_ALLOW_ENV_FALLBACK=1,
  //                                                 otherwise throw
  let fromKeychain: string | null = null
  let readError: Error | null = null
  const backendOk = isKeychainAvailable()
  if (backendOk) {
    try {
      fromKeychain = getSecret('anthropic')
    } catch (e) {
      readError = e as Error
    }
  }
  if (fromKeychain) return fromKeychain

  if (readError) {
    throw new Error(
      `Keychain read failed (${readError.message}). Refusing to fall back to ` +
        'ANTHROPIC_API_KEY automatically — that could silently switch which ' +
        'account is billed. Resolve the keychain issue, or `npm run config` to ' +
        'remove the entry first if you want env fallback.',
    )
  }

  const envValue = process.env.ANTHROPIC_API_KEY?.trim()
  const optedIn = process.env[ENV_FALLBACK_OPT_IN] === '1'

  // Path 2: keychain works, no entry stored → env is the natural fallback.
  if (backendOk && envValue) return envValue

  // Path 4: keychain backend not loaded. Require explicit opt-in even if env
  // is set, since an old shell-exported key could silently take over billing.
  if (!backendOk && envValue) {
    if (!optedIn) {
      throw new Error(
        `Keychain backend unavailable (${keychainLoadError()?.message ?? 'unknown'}). ` +
          `ANTHROPIC_API_KEY is set in the environment, but using it would silently ` +
          `switch which account is billed (you may have configured a different key in ` +
          `the keychain). To opt in, re-run with ${ENV_FALLBACK_OPT_IN}=1.`,
      )
    }
    console.error(
      `[config] warning: keychain backend unavailable ` +
        `(${keychainLoadError()?.message ?? 'unknown'}); using ANTHROPIC_API_KEY from environment ` +
        `because ${ENV_FALLBACK_OPT_IN}=1 is set.`,
    )
    return envValue
  }

  // Nothing worked. Recovery advice splits by which subsystem is broken so
  // the user doesn't follow a path that can't actually succeed.
  if (!backendOk) {
    throw new Error(
      `Anthropic API key not available. Keychain backend unavailable ` +
        `(${keychainLoadError()?.message ?? 'unknown'}) so \`npm run config\` cannot write. ` +
        `Either fix the keychain binding (architecture mismatch / missing prebuild / sandbox), ` +
        `or set both ANTHROPIC_API_KEY and ${ENV_FALLBACK_OPT_IN}=1 to use the env value explicitly.`,
    )
  }
  throw new Error(
    'Anthropic API key not configured. Run `npm run config` to set it ' +
      '(saved to macOS Keychain), or export ANTHROPIC_API_KEY for one-off testing.',
  )
}
