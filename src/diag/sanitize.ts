// Pure scrubbing and size-capping pipeline for user-triggered diagnostic reports.
// Keeps technical error context (hosts, error names, plugin stack frames) while stripping
// local paths, paper titles/filenames, signed URL queries, and auth credentials.

export const MAX_REPORT_BYTES = 32_768

export interface SanitizeContext {
  /** Known system directories to redact (homeDir, profileDir, tempDir, Zotero DataDirectory). */
  roots?: Partial<Record<'HOME' | 'PROFILE' | 'TEMP' | 'DATA', string | null | undefined>>
  /** Paper titles currently known to the plugin (length >= 4 replaced with <TITLE>). */
  titles?: readonly (string | null | undefined)[]
  /** PDF filenames currently known to the plugin (length >= 4 replaced with <FILENAME>). */
  filenames?: readonly (string | null | undefined)[]
}

const MIN_SECRET_LEN = 4

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeRootVariants(raw: string): { pattern: string; caseInsensitive: boolean }[] {
  const trimmed = raw.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return []
  const isWin = /^[A-Za-z]:[\\/]/.test(trimmed)
  const slash = trimmed.replace(/\\/g, '/')
  const backslash = trimmed.replace(/\//g, '\\')
  const doubleBackslash = backslash.replace(/\\/g, '\\\\')
  const fileRaw = isWin ? `file:///${slash}` : `file://${slash.startsWith('/') ? '' : '/'}${slash}`
  const fileEncoded = encodeURI(fileRaw)

  const seen = new Set<string>()
  const out: { pattern: string; caseInsensitive: boolean }[] = []
  for (const variant of [fileEncoded, fileRaw, doubleBackslash, backslash, slash, trimmed]) {
    if (!variant || seen.has(variant)) continue
    seen.add(variant)
    out.push({ pattern: variant, caseInsensitive: isWin })
  }
  return out
}

function collectSensitiveLiterals(ctx?: SanitizeContext): { literal: string; replacement: string }[] {
  if (!ctx) return []
  const items: { literal: string; replacement: string }[] = []
  const seen = new Set<string>()
  const add = (value: string | null | undefined, replacement: string) => {
    const trimmed = value?.trim()
    if (!trimmed || trimmed.length < MIN_SECRET_LEN) return
    const key = `${replacement}\0${trimmed}`
    if (!seen.has(key)) {
      seen.add(key)
      items.push({ literal: trimmed, replacement })
    }
    try {
      const encoded = encodeURIComponent(trimmed)
      if (encoded !== trimmed && encoded.length >= MIN_SECRET_LEN) {
        const encKey = `${replacement}\0${encoded}`
        if (!seen.has(encKey)) {
          seen.add(encKey)
          items.push({ literal: encoded, replacement })
        }
      }
    } catch {}
  }

  for (const name of ctx.filenames ?? []) {
    add(name, '<FILENAME>')
    const stem = name?.trim().replace(/\.pdf$/i, '').trim()
    if (stem && stem !== name?.trim()) add(stem, '<FILENAME>')
  }
  for (const title of ctx.titles ?? []) {
    add(title, '<TITLE>')
  }
  // Replace longest matches first so a full filename wins over a shorter title/stem substring.
  items.sort((a, b) => b.literal.length - a.literal.length)
  return items
}

export function sanitizeString(input: string, ctx?: SanitizeContext): string {
  let out = input

  // 1. Normalize plugin script locations before stripping system directories so stack traces stay readable.
  out = out.replace(/(?:jar:)?file:\/\/\/[^\s"'<>()]*?\/content\/scripts\/index\.js/gi, 'app:///index.js')
  out = out.replace(/chrome:\/\/cocotranslate\/content\/([^\s"'<>():]+)/gi, 'app:///$1')
  out = out.replace(/moz-extension:\/\/[0-9a-f-]+\/([^\s"'<>():]+)/gi, 'app:///$1')

  // 2. Strip query strings from URLs (OSS signatures, response-content-disposition, auth_code, OAuth state).
  out = out.replace(/(https?:\/\/[^\s"'<>?]+)\?[^\s"'<>)\]]+/gi, '$1?<REDACTED>')

  // 3. Redact Bearer tokens and JWTs.
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <REDACTED>')
  out = out.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '<REDACTED>')

  // 4. Redact known paper titles and filenames from active/recent jobs.
  for (const { literal, replacement } of collectSensitiveLiterals(ctx)) {
    out = out.split(literal).join(replacement)
  }

  // 5. Redact known system directories (longest first so nested DATA/PROFILE/TEMP win over HOME).
  const rootEntries: { tag: string; path: string }[] = []
  for (const [tag, dir] of Object.entries(ctx?.roots ?? {})) {
    if (typeof dir === 'string' && dir.trim()) rootEntries.push({ tag: `<${tag}>`, path: dir.trim() })
  }
  rootEntries.sort((a, b) => b.path.length - a.path.length)
  for (const { tag, path } of rootEntries) {
    for (const { pattern, caseInsensitive } of normalizeRootVariants(path)) {
      const re = new RegExp(escapeRegExp(pattern), caseInsensitive ? 'gi' : 'g')
      out = out.replace(re, tag)
    }
  }

  // 6. Fallback patterns for OS user home directories and Zotero/plugin PDF file paths.
  out = out.replace(/file:\/\/\/[A-Za-z]:\/Users\/[^\\/\s"'<>]+/gi, 'file:///<HOME>')
  out = out.replace(/[A-Za-z]:\\\\Users\\\\[^\\/\s"'<>]+/gi, '<HOME>')
  out = out.replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s"'<>]+/gi, '<HOME>')
  out = out.replace(/file:\/\/\/Users\/[^/\s"'<>]+/g, 'file:///<HOME>')
  out = out.replace(/\/Users\/[^/\s"'<>]+/g, '<HOME>')
  out = out.replace(/\/home\/[^/\s"'<>]+/g, '<HOME>')
  // Defense-in-depth: scrub any PDF/output filename inside plugin temp dirs or Zotero storage folders,
  // even when the original Job is no longer in memory or the server returned a renamed filename.
  out = out.replace(/(cocotranslate-[A-Za-z0-9_-]+)(\\\\|[\\/])[^\r\n"'<>]+?\.pdf\b/gi, '$1$2<FILENAME>')
  out = out.replace(/(storage)(\\\\|[\\/])[A-Z0-9]{8}(\\\\|[\\/])[^\r\n"'<>]+?\.pdf\b/gi, '$1$2<KEY>$3<FILENAME>')

  return out
}

export function sanitizeValue<T>(value: T, ctx?: SanitizeContext): T {
  if (typeof value === 'string') return sanitizeString(value, ctx) as T
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, ctx)) as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = sanitizeValue(v, ctx)
    }
    return out as T
  }
  return value
}

export function utf8ByteLength(s: string): number {
  return new TextEncoder().encode(s).length
}

export interface CappableReport {
  description?: string
  job?: { error?: { message?: string; stack?: string | null } }
  failedJobs?: { error?: { message?: string; stack?: string | null } }[]
  recentLogs?: string[]
  recentPluginErrors?: string[]
}

function serialize(payload: unknown): string {
  return JSON.stringify(payload, null, 2)
}

function trimStack(error: { stack?: string | null } | undefined, limit: number): void {
  if (!error || typeof error.stack !== 'string') return
  if (limit <= 0) error.stack = null
  else if (error.stack.length > limit) error.stack = `${error.stack.slice(0, limit - 1)}…`
}

/**
 * Guarantees the formatted JSON representation stays within `maxBytes` (default 32 KB).
 * Drops oldest logs first, then plugin errors, then trims stack traces / description.
 */
export function capReportPayload<T extends CappableReport>(payload: T, maxBytes = MAX_REPORT_BYTES): T {
  // Zotero's plugin sandbox does not expose structuredClone; payload is plain JSON data.
  const copy = JSON.parse(JSON.stringify(payload)) as T
  const over = () => utf8ByteLength(serialize(copy)) > maxBytes
  if (!over()) return copy

  if (Array.isArray(copy.recentLogs)) {
    while (copy.recentLogs.length > 0 && over()) copy.recentLogs.shift()
  }
  if (over() && Array.isArray(copy.recentPluginErrors)) {
    while (copy.recentPluginErrors.length > 0 && over()) copy.recentPluginErrors.pop()
  }
  if (over()) {
    for (const limit of [600, 200, 0]) {
      trimStack(copy.job?.error, limit)
      if (Array.isArray(copy.failedJobs)) {
        for (const j of copy.failedJobs) trimStack(j.error, limit)
      }
      if (!over()) break
    }
  }
  if (over() && typeof copy.description === 'string' && copy.description.length > 200) {
    copy.description = `${copy.description.slice(0, 199)}…`
  }
  return copy
}
