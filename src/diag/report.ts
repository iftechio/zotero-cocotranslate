// Assembles and submits user-triggered diagnostic reports (`zotero-diag/v1`).
// Nothing is sent automatically; the user reviews the exact scrubbed JSON in report.xhtml first.
import { currentAccount } from '../account.ts'
import { callApi } from '../api/http.ts'
import { isSignedIn } from '../auth/session.ts'
import { apiConfig, siteURL, webLocale } from '../env.ts'
import { allJobs, type Job, type JobDiagnostic } from '../translate/jobs.ts'
import { getRecentLogs } from './log-buffer.ts'
import { capReportPayload, MAX_REPORT_BYTES, sanitizeString, sanitizeValue, type SanitizeContext } from './sanitize.ts'

export const CONTACT_WECHAT = '630443747'
export const CONTACT_EMAIL = 'lijianmin@iftech.io'
export const CONTACT_DISCORD = 'https://discord.gg/Kg96MAqcdr'
export const FEEDBACK_QR_PATH = '/wechat-feedback-qr.png'
export const DOC_PAGE = '/doc'

export type ReportTrigger = 'job' | 'batch' | 'settings'

export interface ReportContext {
  trigger: ReportTrigger
  jobs?: readonly Job[]
}

export interface DiagnosticEnv {
  pluginVersion: string
  zoteroVersion: string
  os: string
  oscpu?: string
  locale: string
  webLocale: string
  siteOrigin: string
  signedIn: boolean
}

export interface DiagnosticJobEntry {
  stage: string
  failureKey: string
  taskId: string | null
  taskCompleted: boolean
  mode: string
  lang: string
  model: string
  reused: boolean
  retranslate: boolean
  retries: number
  fileSizeBytes?: number
  filenameLen: number
  filenameHasNonAscii: boolean
  libraryType?: string
  libraryEditable?: boolean
  hasParentItem: boolean
  error?: JobDiagnostic['error']
}

export interface DiagnosticPayload {
  schema: 'zotero-diag/v1'
  source: 'zotero-plugin'
  message: string
  description: string
  createdAt: string
  userInfo?: { id: string }
  env: DiagnosticEnv
  job?: DiagnosticJobEntry
  failedJobs?: DiagnosticJobEntry[]
  recentLogs: string[]
  recentPluginErrors?: string[]
}

export interface BuildReportInput {
  trigger: ReportTrigger
  jobs: readonly Job[]
  accountId: string | null
  env: DiagnosticEnv
  recentLogs: readonly string[]
  recentPluginErrors: readonly string[]
  sanitizeCtx?: SanitizeContext
  now?: Date
}

function toJobEntry(job: Job): DiagnosticJobEntry {
  const d = job.diagnostic
  return {
    stage: d?.stage ?? job.stage,
    failureKey: d?.failureKey ?? job.failure?.key ?? 'unknown',
    taskId: job.taskId ?? null,
    taskCompleted: d?.taskCompleted ?? false,
    mode: job.mode,
    lang: job.lang,
    model: job.model,
    reused: Boolean(job.reusedFrom),
    retranslate: Boolean(job.retranslate),
    retries: job.retries,
    ...((d?.fileSizeBytes ?? job.fileSizeBytes) !== undefined ? { fileSizeBytes: d?.fileSizeBytes ?? job.fileSizeBytes } : {}),
    filenameLen: d?.filenameLen ?? job.filename.length,
    filenameHasNonAscii: d?.filenameHasNonAscii ?? /[^\x00-\x7f]/.test(job.filename),
    ...(d?.libraryType !== undefined ? { libraryType: d.libraryType } : {}),
    ...(d?.libraryEditable !== undefined ? { libraryEditable: d.libraryEditable } : {}),
    hasParentItem: d?.hasParentItem ?? !job.standalone,
    ...(d?.error ? { error: d.error } : {}),
  }
}

function summaryMessage(version: string, trigger: ReportTrigger, entries: readonly DiagnosticJobEntry[]): string {
  if (trigger === 'job' && entries.length === 1) {
    const j = entries[0]!
    const errLabel = j.error?.code || j.error?.name || j.stage
    const taskPart = j.taskId ? ` (task ${j.taskId.slice(0, 8)})` : ''
    return `[Zotero ${version}] ${j.failureKey}: ${errLabel}${taskPart}`
  }
  if (entries.length > 0) {
    const keys = [...new Set(entries.map((j) => j.failureKey))].join(', ')
    return `[Zotero ${version}] batch: ${entries.length} failed jobs (${keys})`
  }
  return `[Zotero ${version}] manual diagnostic export (${trigger})`
}

function searchableDescription(env: DiagnosticEnv, message: string, entries: readonly DiagnosticJobEntry[]): string {
  const parts = [
    'zotero-plugin',
    message,
    `zotero=${env.zoteroVersion}`,
    `os=${env.os}`,
    `locale=${env.locale}`,
  ]
  for (const j of entries) {
    if (j.taskId) parts.push(`task=${j.taskId}`)
    if (j.error?.code) parts.push(`code=${j.error.code}`)
    if (j.error?.name) parts.push(`err=${j.error.name}`)
    if (j.error?.targetHost) parts.push(`host=${j.error.targetHost}`)
    if (j.error?.message) parts.push(j.error.message)
  }
  return parts.join(' | ')
}

/** Pure builder used by both the plugin dialog and unit tests. */
export function buildDiagnosticPayload(input: BuildReportInput): DiagnosticPayload {
  const entries = input.jobs.map(toJobEntry)
  const rawMessage = summaryMessage(input.env.pluginVersion, input.trigger, entries)
  const rawDesc = searchableDescription(input.env, rawMessage, entries)
  const pluginErrors = input.recentPluginErrors
    .map((e) => e.trim())
    .filter(Boolean)
    .slice(-10)
    .map((e) => (e.length > 500 ? `${e.slice(0, 499)}…` : e))

  const raw: DiagnosticPayload = {
    schema: 'zotero-diag/v1',
    source: 'zotero-plugin',
    message: rawMessage,
    description: rawDesc,
    createdAt: (input.now ?? new Date()).toISOString(),
    ...(input.accountId ? { userInfo: { id: input.accountId } } : {}),
    env: input.env,
    ...(input.trigger === 'job' && entries.length === 1
      ? { job: entries[0] }
      : entries.length > 0
        ? { failedJobs: entries }
        : {}),
    recentLogs: [...input.recentLogs],
    ...(pluginErrors.length > 0 ? { recentPluginErrors: pluginErrors } : {}),
  }

  const scrubbed = sanitizeValue(raw, input.sanitizeCtx)
  scrubbed.message = sanitizeString(scrubbed.message, input.sanitizeCtx)
  return capReportPayload(scrubbed, MAX_REPORT_BYTES)
}

function safeGet<T>(fn: () => T): T | undefined {
  try {
    return fn()
  } catch {
    return undefined
  }
}

function collectPluginErrors(): string[] {
  const raw = safeGet(() => Zotero.getErrors?.(true))
  if (!Array.isArray(raw)) return []
  const matched: string[] = []
  for (const item of raw) {
    const text = typeof item === 'string' ? item : String(item)
    if (/cocotranslate/i.test(text)) matched.push(text)
  }
  return matched.slice(-10)
}

function detectOS(): string {
  const appOS = safeGet(() => Services.appinfo?.OS)
  if (appOS) return appOS
  if (safeGet(() => Zotero.isWin)) return 'WINNT'
  if (safeGet(() => Zotero.isMac)) return 'Darwin'
  if (safeGet(() => Zotero.isLinux)) return 'Linux'
  return 'unknown'
}

function detectHomeDir(): string | undefined {
  return (
    safeGet(() => PathUtils.homeDir) ||
    safeGet(() => Services.dirsvc?.get('Home', Components.interfaces.nsIFile)?.path)
  )
}

/** Collects and scrubs a diagnostic snapshot from the running Zotero session. */
export function collectDiagnosticReport(ctx: ReportContext): DiagnosticPayload {
  const targetJobs = ctx.jobs ? [...ctx.jobs] : []
  const knownJobs = [...allJobs(), ...targetJobs]
  const sanitizeCtx: SanitizeContext = {
    roots: {
      HOME: detectHomeDir(),
      PROFILE: safeGet(() => PathUtils.profileDir),
      TEMP: safeGet(() => PathUtils.tempDir),
      DATA: safeGet(() => Zotero.DataDirectory?.dir),
    },
    titles: knownJobs.map((j) => j.title),
    filenames: knownJobs.flatMap((j) => [j.filename, j.outputFilename]),
  }

  const env: DiagnosticEnv = {
    pluginVersion: __VERSION__,
    zoteroVersion: safeGet(() => Zotero.version) || 'unknown',
    os: detectOS(),
    ...(safeGet(() => Zotero.oscpu) ? { oscpu: safeGet(() => Zotero.oscpu) } : {}),
    locale: safeGet(() => Zotero.locale) || 'unknown',
    webLocale: webLocale(),
    siteOrigin: siteURL(),
    signedIn: isSignedIn(),
  }

  return buildDiagnosticPayload({
    trigger: ctx.trigger,
    jobs: targetJobs,
    accountId: currentAccount().profile?.id ?? null,
    env,
    recentLogs: getRecentLogs(),
    recentPluginErrors: collectPluginErrors(),
    sanitizeCtx,
  })
}

/** Sends the user-approved diagnostic payload anonymously to the existing bug-report endpoint. */
export async function submitDiagnosticReport(payload: DiagnosticPayload, signal?: AbortSignal): Promise<{ id: string }> {
  return callApi<{ id: string }>(apiConfig(), '/api/v1/user/bug-report', {
    method: 'POST',
    body: { json: payload },
    timeoutMs: 10_000,
    signal,
  })
}
