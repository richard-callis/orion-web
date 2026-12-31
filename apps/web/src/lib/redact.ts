/**
 * Sensitive data redaction for logging.
 * SOC2: [M-004] Prevents sensitive data (tokens, keys, passwords) from being logged in plaintext.
 */

// Patterns that indicate sensitive data — order matters (longer patterns first)
const SENSITIVE_PATTERNS = [
  /(?:orion_ak_[a-zA-Z0-9]{36})/g,             // API keys (orion_ak_ + 36 hex chars)
  /(?:Bearer\s+[a-zA-Z0-9._-]+)/gi,            // Bearer tokens
  /(?:password(?:Hash)?["\s:=]+)["']?[^"'\s,}\]]+/gi,  // password=password_hash
  /(?:token|secret|apiKey|kubeconfig|gatewayToken)["\s:=]+["']?[^"'\s,}\]]+/gi,  // key=value pairs
  /(?:eyJ[a-zA-Z0-9_-]*\.eyJ[a-zA-Z0-9_-]*\.[a-zA-Z0-9_-]+)/g,  // JWT tokens
  /(?:mcg_[a-f0-9]{64})/g,                     // Gateway join tokens
  /(?:setup\.token["\s:=]+)["']?([a-f0-9]{64})/gi,  // Setup tokens
  /(?:GATEWAY_TOKEN|NEXTAUTH_SECRET|ORION_ENCRYPTION_KEY)["\s:=]+["']?[^"'\s,}\]]+/gi,  // Known secret env vars
] as const

/**
 * Redact sensitive data from a string for safe logging.
 * Preserves the first/last 4 chars of values to maintain log readability.
 */
export function redactSensitive(input: string): string {
  let result = input
  for (const pattern of SENSITIVE_PATTERNS) {
    result = result.replace(pattern, (match, ...captureGroups) => {
      // Check if any capture group contains a token-like value
      for (const group of captureGroups) {
        if (group && typeof group === 'string' && group.length > 8) {
          // Preserve first 4 and last 4 chars for log readability
          const masked = group.slice(0, 4) + '*'.repeat(group.length - 8) + group.slice(-4)
          // Replace only this occurrence
          const escaped = pattern.source.replace(/\(\\?:.*?\)/, `\\(?:${group.slice(0, 4)}[^\\]]*`)
          return match.replace(group, masked)
        }
      }
      // Full match — mask it
      return '***REDACTED***'
    })
  }
  return result
}

/**
 * Redact key=value / key: value secret pairs from tool output before storing or
 * displaying. Used by worker.ts and room-agents.ts — centralised here so the
 * pattern stays consistent.
 */
const TOOL_RESULT_SECRET_PATTERN = /\b(token|password|secret|api_?key|bearer|credential|private_key)\s*[=:]\s*\S+/gi
export function redactSecrets(content: string): string {
  return content.replace(TOOL_RESULT_SECRET_PATTERN, (match) => {
    const eqIdx = match.search(/[=:]/)
    return match.slice(0, eqIdx + 1) + ' [REDACTED]'
  })
}

/**
 * Wrap console.log to automatically redact sensitive data from all arguments.
 * Usage: const log = makeRedactedLog('[my-module]')
 */
export function makeRedactedLog(prefix: string) {
  return (...args: unknown[]) => {
    const redacted = args.map(arg => {
      if (typeof arg === 'string') return redactSensitive(arg)
      if (arg && typeof arg === 'object') {
        try {
          return JSON.stringify(arg, (_key, value) => {
            if (typeof value === 'string') return redactSensitive(value)
            return value
          }, 2)
        } catch {
          return String(arg)
        }
      }
      return arg
    })
    console.log(`${prefix} ${redacted.join(' ')}`)
  }
}

/**
 * Redact arguments and call the original console method.
 */
function redactAndLog(originalMethod: (...args: unknown[]) => void, args: unknown[]): void {
  const redacted = args.map(arg => {
    if (typeof arg === 'string') return redactSensitive(arg)
    if (arg && typeof arg === 'object') {
      try {
        return JSON.stringify(arg, (_key, value) => {
          if (typeof value === 'string') return redactSensitive(value)
          return value
        }, 2)
      } catch {
        return String(arg)
      }
    }
    return arg
  })
  originalMethod(...redacted)
}

/**
 * Wrap global console methods (log, error, warn, info, debug) to automatically redact all output.
 * Call this once at application startup.
 * SOC2: [K8S-001] Prevents secrets from leaking via any console output channel.
 */
let wrapped = false
export function wrapConsoleLog(): void {
  if (wrapped) return
  wrapped = true

  // Preserve originals before wrapping
  const originalLog = console.log.bind(console)
  const originalError = console.error.bind(console)
  const originalWarn = console.warn.bind(console)
  const originalInfo = console.info.bind(console)
  const originalDebug = console.debug.bind(console)

  // Wrap each method
  console.log = function (...args: unknown[]) {
    redactAndLog(originalLog, args)
  }
  console.error = function (...args: unknown[]) {
    redactAndLog(originalError, args)
  }
  console.warn = function (...args: unknown[]) {
    redactAndLog(originalWarn, args)
  }
  console.info = function (...args: unknown[]) {
    redactAndLog(originalInfo, args)
  }
  console.debug = function (...args: unknown[]) {
    redactAndLog(originalDebug, args)
  }
}

/**
 * ─── FIELD-LEVEL REDACTION (for #186) ────────────────────────────────────
 * Complements regex redaction with explicit field-level stripping
 * for known secret columns
 */

export interface SafeObject {
  [key: string]: unknown
}

/**
 * Redact sensitive fields in an object.
 * Used for known secret columns: apiKey, gatewayToken, kubeconfig, passwordHash
 */
export function redactObjectFields<T extends SafeObject>(obj: T, fieldsToRedact: string[] = [
  'apiKey',
  'gatewayToken',
  'kubeconfig',
  'passwordHash',
  'apiSecret',
  'webhookSecret',
  'privateKey',
]): T {
  const redacted = JSON.parse(JSON.stringify(obj)) as T

  for (const field of fieldsToRedact) {
    if (field in redacted) {
      (redacted as any)[field] = '[REDACTED]'
    }
  }

  return redacted
}

/**
 * Recursively redact sensitive fields in nested objects/arrays.
 * Performs deep walk of JSON structure.
 */
export function redactNestedFields(
  value: unknown,
  fieldsToRedact: string[] = [
    'apiKey',
    'gatewayToken',
    'kubeconfig',
    'passwordHash',
    'apiSecret',
    'webhookSecret',
    'privateKey',
  ]
): unknown {
  if (value === null || value === undefined) {
    return value
  }

  if (typeof value !== 'object') {
    return value
  }

  if (Array.isArray(value)) {
    return value.map(item => redactNestedFields(item, fieldsToRedact))
  }

  const obj = value as Record<string, unknown>
  const result: Record<string, unknown> = {}

  for (const [key, val] of Object.entries(obj)) {
    if (fieldsToRedact.includes(key)) {
      result[key] = '[REDACTED]'
    } else {
      result[key] = redactNestedFields(val, fieldsToRedact)
    }
  }

  return result
}

/**
 * JSON replacer function for use with JSON.stringify
 * Redacts sensitive fields during serialization
 */
export function createRedactionReplacer(
  fieldsToRedact: string[] = [
    'apiKey',
    'gatewayToken',
    'kubeconfig',
    'passwordHash',
    'apiSecret',
    'webhookSecret',
    'privateKey',
  ]
) {
  return (_key: string, value: unknown) => {
    if (_key && fieldsToRedact.includes(_key)) {
      return '[REDACTED]'
    }
    return value
  }
}

/**
 * Safe stringify: Redacts sensitive fields before JSON encoding
 */
export function safeStringify(obj: unknown): string {
  const fieldsToRedact = [
    'apiKey',
    'gatewayToken',
    'kubeconfig',
    'passwordHash',
    'apiSecret',
    'webhookSecret',
    'privateKey',
  ]
  return JSON.stringify(obj, createRedactionReplacer(fieldsToRedact))
}

/**
 * ─── SCRUB BEFORE STORING (docs/design/factory-logging.md §6) ─────────────
 * For text that is kept (factory events, later task text, logs, transcripts).
 * Best effort. Input is untrusted and can be large, so every pattern is linear:
 * once it gets past its short prefix it cannot fail and be retried one
 * character further on. Write `x{20}x*`, not `x{20,}`, and do not repeat a group
 * without a bound: on megabytes V8 throws "Maximum call stack size exceeded".
 */
const MARKER = '[REDACTED]'

// Secrets recognisable by their own shape. An unterminated key block is removed as far as it looks like key material;
// a terminated one may hold single dashes (diff or timestamp prefixes) but no `-----`.
// A secret may follow an escaped \n, \r, \t or an ANSI colour code, which end in a letter: hence the extra lookbehinds.
const TOKEN_FORMATS = new RegExp([
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:[^-]*(?:-{1,4}[^-]+){0,1000}-?-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|(?:(?:[^A-Za-z]|\\[nrt]|\[[\d;]{0,12}m|T(?=\d)|Z(?=\s)){0,60}?(?:Proc-Type|DEK-Info|Version|Comment)(?:[^\n\\]{200}|[^\n\\]{0,199}(?![^\n\\])|[^\n\\]{0,199}?(?=[ \t][A-Za-z0-9+/=]{16}))){0,4}(?:(?:\s|\\[nrt]){0,40}-?[A-Za-z0-9+/=]{16}[A-Za-z0-9+/=\s\\]*|(?:[^A-Za-z]|\\[nrt]|\[[\d;]{0,12}m|T(?=\d)|Z(?=\s)){0,60}?(?<![0-9])(?![a-f0-9]{40}(?:[a-f0-9]{24})?(?![A-Za-z0-9+/=]))[A-Za-z0-9+/=]{40}[A-Za-z0-9+/=]*|(?:(?:\r?\n|(?:\\{1,4}r)?\\{1,4}n)(?:[^\r\n\\]|\r(?!\n)|\\(?!r\\{1,4}n)[^n\n\\]){0,160}){0,3}?(?:\r?\n|(?:\\{1,4}r)?\\{1,4}n)(?:[^\r\n\\]|\r(?!\n)|\\(?!r\\{1,4}n)[^n\n\\]){0,160}?(?<![A-Za-z0-9+/=])(?=[a-f0-9]{0,63}[A-Zg-z+/])[A-Za-z0-9+/=]{60}[A-Za-z0-9+/=]*){1,200}(?:(?:\r?\n|(?:\\{1,4}r)?\\{1,4}n)(?:(?:[^\r\n\\]|\r(?!\n)|\\(?!r\\{1,4}n)[^n\n\\]){0,160}?(?<![A-Za-z0-9+/=]))?(?:[A-Za-z0-9+/=]{1,63}(?=\s*(?:$|…))|[A-Za-z0-9+/=]{16,63}(?=\r?\n|\\)))?)/,
  /(?:(?<![A-Za-z0-9])|(?<=\\[nrt])|(?<=(?:\x1b|\\u001[bB])\[[\d;]{0,12}m))(?:gh[pousr]_[A-Za-z0-9]{20}[A-Za-z0-9]*|github_pat_\w{20}\w*|glpat-[\w-]{20}[\w-]*|xox[abeoprs]-[A-Za-z0-9-]{10}[A-Za-z0-9-]*)/,
  /(?:(?<![A-Za-z0-9])|(?<=\\[nrt])|(?<=(?:\x1b|\\u001[bB])\[[\d;]{0,12}m))(?:hv[sbr]\.[\w-]{20}[\w-]*|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[\w-]{35}|npm_[A-Za-z0-9]{36}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16}[A-Za-z0-9]*)/,
  /(?:(?<![A-Za-z0-9])|(?<=\\[nrt])|(?<=(?:\x1b|\\u001[bB])\[[\d;]{0,12}m))(?:orion_ak_[A-Za-z0-9]{20}[A-Za-z0-9]*|mcga?_[a-f0-9]{32}[a-f0-9]*)/,
  /(?:(?<![A-Za-z0-9+/])|(?<=\\[nrt])|(?<=(?:\x1b|\\u001[bB])\[[\d;]{0,12}m))eyJ[\w-]{14}[\w-]*(?:\.[\w-]+){0,4}/, // JWT / JWE
  /(?<=\/api\/webhooks\/\d{5,25}\/)[\w-]{20}[\w-]*/, // Discord webhook token
].map(r => r.source).join('|'), 'g')

const SK_KEY = /(?:(?<![A-Za-z0-9])|(?<=\\[nrt])|(?<=(?:\x1b|\\u001[bB])\[[\d;]{0,12}m))sk-[\w-]{20}[\w-]*/g
const URL_USERINFO = /(?<=:\/\/)[^\s/"'<>]+@/g
const AUTH_HEADER = /(?:(?<![A-Za-z])|(?<=\\[nrt])|(?<=(?:\x1b|\\u001[bB])\[[\d;]{0,12}m))(authorization(?:\\?["'`])?[ \t]{0,8}[:=][ \t]{0,8}(?:\\?["'`])?)([A-Za-z][\w-]{0,40}[ \t]+`?(?=[^\s"'`,;\\]))?([^\s"'`,;\\]+)/gi
const AUTH_SCHEME = /^(?:bearer|basic|token|digest|apikey|negotiate|ntlm|dpop|hawk|oauth|key)[ \t]/i
const BARE_AUTH = /(?:(?<!\w)|(?<=\\[nrt])|(?<=(?:\x1b|\\u001[bB])\[[\d;]{0,12}m))((?:bearer|basic)[ \t]+)([\w.~+/=-]{16}[\w.~+/=-]*)/gi
// name = value, where the name looks secret. The lookbehind lets a match start only at the head of a name.
const ASSIGNMENT = new RegExp(
  /(?<![\w.-])(?![\w.-]{0,100}\.(?:[cm]?[jt]sx?|py|go|rs|md|json|ya?ml|sh|sql|prisma|css|toml|txt):\d+:)(?=[\w.-]{0,100}?(?:passw(?:or)?d|pwd|secret|token|credential|(?:api|access|private|encryption|signing|master)[_.-]?key|client[_-]key))/.source +
  /([\w.-]+)((?:\\?["'])?[ \t]*(?::|=>?)[ \t]*)/.source +
  // value: quoted (plain or JSON-escaped quotes, closing quote optional) or bare
  /(?:(\\")([^"\\\n]*(?:\\[^"\n][^"\\\n]*){0,1000})|(")([^"\\\n]*(?:\\.[^"\\\n]*){0,1000})|(')([^'\\\n]*(?:\\.[^'\\\n]*){0,1000})|([^\s"',;:=][^\s"',;]*))/.source,
  'gi',
)
// Values that are not secrets: our marker, literals and type names, $VARIABLE references.
const HARMLESS = /^(?:\[REDACTED\]\W*|(?:true|false|null|none|undefined|string|number|boolean)\W*)$/i
const VARIABLE = /^\$(?:[A-Z_][A-Z0-9_]*|\{[A-Z_][A-Z0-9_]*\})$/ // case matters: `$abc` can be a password
const placeholder = (value: string) => HARMLESS.test(value) || VARIABLE.test(value)

function harmless(name: string, value: string): boolean {
  if (!value || placeholder(value)) return true
  // Counts and limits (input_tokens: 512), file:line references and $PWD are not secrets.
  // The two parts of each pattern cannot overlap, so a hostile value stays linear.
  if (/tokens|count|limit|max|ttl|expir|length|size/i.test(name) && /^~?\d[\d:._]*(?:(?:[kKmM%]|[^\w.:])\W*)?$/.test(value)) return true
  if (/\.(?:[cm]?[jt]sx?|py|go|rs|md|json|ya?ml|sh|sql|prisma|css|toml|txt)$/i.test(name) && /^\d+\W*$/.test(value)) return true
  return /pwd$/i.test(name) && value.startsWith('/')
}

/** Orion's own secret values, for scrubSecrets. Short ones are left out: they would eat ordinary text. */
export function ownSecrets(env: Record<string, string | undefined> = process.env): string[] {
  const values = Object.entries(env).flatMap(([name, value = '']) => {
    // A path to a key file is not the key.
    if (/(?:SECRET|TOKEN|PASSWORD|_KEY)(?:_PREVIOUS)?$/.test(name)) return /^\/[\w.\/-]+\.(?:key|pem|crt)$/.test(value.trim()) ? [] : [value.trim()]
    if (/WEBHOOK_URL$/.test(name)) return [value.trim()] // the path is the secret
    const password = /_URL$/.test(name) ? /:\/\/[^\s/:@]*:([^\s/]+)@/.exec(value)?.[1] : undefined
    return password ? [password] : []
  })
  // Longest first, so a secret that contains another goes whole.
  return values.filter(v => v.length >= 8 && !MARKER.includes(v)).sort((a, b) => b.length - a.length)
}

/** Remove secrets from text before it is stored. `count` is how many were found; never log the input. */
export function scrubSecrets(input: string, secrets: string[] = ownSecrets()): { text: string; count: number } {
  let count = 0
  const hit = (replacement = MARKER) => { count++; return replacement }
  let text = input
  for (const secret of secrets) {
    const parts = text.split(secret)
    count += parts.length - 1
    text = parts.join(MARKER)
  }
  text = text
    .replace(TOKEN_FORMATS, () => hit())
    // Lower-case words and hyphens only is a branch or slice name, not a key, unless one run is 20 long.
    .replace(SK_KEY, m => (/[A-Z]|[a-z0-9]{20}/.test(m.slice(3)) || !m.slice(3).includes('-') || /^sk-(?:ant|proj|svcacct)-/.test(m) ? hit() : m))
    // user:password, or a long token on its own; `git@host` stays.
    .replace(URL_USERINFO, m => (m !== `${MARKER}@` && (m.includes(':') || m.length > 20) ? hit(`${MARKER}@`) : m))
    .replace(AUTH_HEADER, (m, head: string, scheme: string | undefined, value: string) => {
      const known = !scheme || AUTH_SCHEME.test(scheme)
      return known && placeholder(value) ? m : hit(head + (known ? scheme ?? '' : '') + MARKER)
    })
    // "Basic understanding" is prose: a credential has a digit, a symbol or mixed case inside it.
    .replace(BARE_AUTH, (m, head: string, value: string) => (/[0-9+/=_~]|[a-z][A-Z]/.test(value) ? hit(head + MARKER) : m))
    .replace(ASSIGNMENT, (m, name: string, sep: string, q1?: string, v1?: string, q2?: string, v2?: string, q3?: string, v3?: string, bare?: string) => {
      const value = v1 ?? v2 ?? v3 ?? bare ?? ''
      return harmless(name, value) ? m : hit(name + sep + (q1 ?? q2 ?? q3 ?? '') + MARKER)
    })
  return { text, count }
}
