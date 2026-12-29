// One translation from right-click to saved attachment, and the list the popup shows.
//
//   login? → upload → queue → translate → fetch → save → done
//                                           ↘ fail / cancelled
//
// A job can also start at fetch, taking the other mode from an earlier task (every task renders
// both) when that task used the glossaries in use now, or be a skip: a row in a multi-item list
// saying why that item was left out.
//
// A re-translation is a new task that skips the translation cache, even though the translation
// exists; subscribers confirm it first (it is charged again). When it is done, the translation it
// replaces goes to the trash unless it has annotations.
//
// Jobs that reached the server (have a taskId) are saved in a pref, so a Zotero restart picks them
// up again and still saves the result.
import { ApiError } from '../api/http.ts'
import {
  cancelTask,
  createTask,
  downloadResultViaProxy,
  getDownloadURL,
  getTask,
  retryTask,
  uploadTaskViaProxy,
  type Mode,
  type PdfTask,
  type TaskConfig,
  type TaskGlossary,
} from '../api/pdf.ts'
import { isSubscriber } from '../account.ts'
import { randomToken } from '../auth/pkce.ts'
import { isSignedIn, LoginRequired, onSessionChange } from '../auth/session.ts'
import { log, pref, setPref, siteURL } from '../env.ts'
import { loadGlossaries } from '../glossaries.ts'
import { modelName, modelTier } from '../settings.ts'
import { admitFailure, MAX_MB, MAX_PAGES, retryStrategyFor, runFailure, type Failure, type FailureFacts, type FailureKey } from './errors.ts'
import { filenameFromDisposition, filenameFromSignedURL, resultFilename, safeFilename } from './filename.ts'
import { sameSelection, selectionFor } from './glossary-selection.ts'
import { existingOutput, rememberItem, resolveCurrentItem, saveOutput, type Reuse } from './outputs.ts'
import { uploadPdf, UploadError } from './upload.ts'

/** why an item of a multi-item selection was left out */
export type SkipReason = 'noPdf' | 'isOutput' | 'notPdf' | 'exists'

export type Stage =
  | 'confirm'
  | 'login'
  | 'upload'
  | 'queue'
  | 'translate'
  | 'fetch'
  | 'save'
  | 'done'
  | 'fail'
  | 'cancelled'
  | 'skip'
export const RUNNING: ReadonlySet<Stage> = new Set(['upload', 'queue', 'translate', 'fetch', 'save'])

export interface JobErrorInfo {
  name: string
  code: string | null
  httpStatus: number | null
  targetHost: string | null
  message: string
  stack: string | null
}

export interface JobDiagnostic {
  stage: Stage
  failureKey: FailureKey
  taskCompleted: boolean
  fileSizeBytes?: number
  filenameLen: number
  filenameHasNonAscii: boolean
  libraryType?: string
  libraryEditable?: boolean
  hasParentItem: boolean
  error: JobErrorInfo
}

export interface Job {
  id: string
  pdfID: number
  title: string
  filename: string
  /** actual downloaded output filename (used for diagnostic scrubbing, never uploaded) */
  outputFilename?: string
  fileSizeBytes?: number
  /** the source PDF has no parent item, so the translation is saved next to it instead of under a parent */
  standalone: boolean
  mode: Mode
  lang: string
  model: string
  stage: Stage
  /** 0..1 while uploading or translating */
  fraction: number
  ahead?: number
  waitSec?: number
  taskId?: string
  failure?: Failure
  diagnostic?: JobDiagnostic
  /** server-side retries used / allowed */
  retries: number
  maxRetries: number
  offline: boolean
  /** waiting for the user to confirm cancelling (subscribers only) */
  confirmCancel: boolean
  resultID?: number
  /** fetching this mode from an earlier task instead of translating */
  reusedFrom?: string
  /** the earlier task used the glossaries in use now */
  reuseChecked?: boolean
  /** the glossaries the task used, saved with the result; undefined: not known yet */
  glossary?: TaskGlossary | null
  /** a new task even though the translation exists, without the translation cache */
  retranslate?: boolean
  /** the translation this one replaces */
  replaces?: number
  /** a re-translation: the paper's translation in the other mode when it was asked for, replaced from the same task */
  alsoReplaces?: number
  /** what became of it when this one was saved */
  replaced?: 'trashed' | 'kept'
  /** why a skipped item was left out, and the translation it already has */
  skipWhy?: SkipReason
  existingID?: number
}

const POLL_MS = 2500
const OFFLINE_POLL_MS = 5000
const DOWNLOAD_RETRIES = 2
/** a selection of several papers checks the glossaries once */
const GLOSSARY_MAX_AGE_MS = 10_000

const jobs: Job[] = []
const aborts = new Map<string, AbortController>()
const listeners = new Set<() => void>()

export function allJobs(): readonly Job[] {
  return jobs
}

export function onJobsChange(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function changed(): void {
  for (const fn of listeners) {
    try {
      fn()
    } catch (e) {
      Zotero.logError(e)
    }
  }
}

function update(job: Job, patch: Partial<Job>): void {
  Object.assign(job, patch)
  if (patch.taskId !== undefined || patch.stage !== undefined) persist()
  changed()
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(t)
      resolve()
    })
  })

function waitForSignIn(signal: AbortSignal): Promise<void> {
  if (isSignedIn()) return Promise.resolve()
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const off = onSessionChange((signedIn) => {
      if (!signedIn) return
      off()
      resolve()
    })
    signal.addEventListener('abort', () => {
      off()
      reject(signal.reason)
    })
  })
}

/** The paper's title for an item or one of its attachments. */
export function titleOf(item: ZoteroItem): string {
  const parent = item.parentItemID ? Zotero.Items.get(item.parentItemID) : null
  return (parent || item).getDisplayTitle() || item.attachmentFilename || ''
}

/** A translation of this PDF into this mode and language that has not ended yet. */
export function activeJob(pdfID: number, mode: Mode, lang: string): Job | undefined {
  return jobs.find(
    (j) => j.pdfID === pdfID && j.mode === mode && j.lang === lang && (RUNNING.has(j.stage) || j.stage === 'login' || j.stage === 'confirm'),
  )
}

function newJob(pdf: ZoteroItem, mode: Mode, lang: string, model: string): Job {
  rememberItem(pdf)
  return {
    id: randomToken(8),
    pdfID: pdf.id,
    title: titleOf(pdf),
    filename: pdf.attachmentFilename,
    standalone: !pdf.parentItemID,
    mode,
    lang,
    model,
    stage: isSignedIn() ? 'upload' : 'login',
    fraction: 0,
    retries: 0,
    maxRetries: 3,
    offline: false,
    confirmCancel: false,
  }
}

/**
 * Translates `pdf`, or with `reuse` downloads this mode from that earlier task. `replaces`: the
 * translation the result takes the place of.
 */
export function startJob(pdf: ZoteroItem, mode: Mode, lang: string, model: string, reuse?: Reuse | null, replaces?: number): Job {
  const job = newJob(pdf, mode, lang, model)
  job.replaces = replaces
  if (reuse) {
    job.taskId = reuse.taskId
    job.reusedFrom = reuse.taskId
    job.glossary = reuse.glossary
    job.reuseChecked = reuse.checked
    if (job.stage !== 'login') job.stage = 'fetch'
    log(`taking ${mode} from task ${reuse.taskId} for item ${pdf.id}`)
  }
  jobs.push(job)
  changed()
  void run(job)
  return job
}

/** Translates `pdf` again, in place of the translation `replaces`; subscribers confirm first. */
export function startRetranslate(pdf: ZoteroItem, mode: Mode, lang: string, model: string, replaces: number): Job {
  const job = newJob(pdf, mode, lang, model)
  job.retranslate = true
  job.replaces = replaces
  job.alsoReplaces = existingOutput(pdf, otherMode(mode), lang)?.id
  if (isSubscriber()) job.stage = 'confirm'
  jobs.push(job)
  changed()
  if (job.stage !== 'confirm') void run(job)
  return job
}

export function confirmRetranslate(job: Job): void {
  if (job.stage !== 'confirm') return
  update(job, { stage: isSignedIn() ? 'upload' : 'login' })
  void run(job)
}

/** Not confirmed: as if it had never been asked for. */
export function dropRetranslate(job: Job): void {
  const i = jobs.indexOf(job)
  if (job.stage !== 'confirm' || i < 0) return
  jobs.splice(i, 1)
  changed()
}

/**
 * A row saying an item of a multi-item selection was left out, and why. A source PDF goes by its
 * paper's title; anything else by its own, so a translation does not look like its original.
 */
export function addSkipped(item: ZoteroItem, mode: Mode, why: SkipReason, existingID?: number): void {
  jobs.push({
    id: randomToken(8),
    pdfID: item.id,
    title: existingID ? titleOf(item) : item.getDisplayTitle() || item.attachmentFilename || '',
    filename: item.attachmentFilename || '',
    standalone: !item.parentItemID,
    mode,
    lang: '',
    model: '',
    stage: 'skip',
    fraction: 0,
    retries: 0,
    maxRetries: 0,
    offline: false,
    confirmCancel: false,
    skipWhy: why,
    existingID,
  })
  changed()
}

class DownloadError extends Error {
  readonly status: number
  readonly targetHost: string | null
  constructor(status: number, targetHost: string | null = null) {
    super(`download ${status}`)
    this.name = 'DownloadError'
    this.status = status
    this.targetHost = targetHost
  }
}

class DeliveryError extends Error {
  readonly kind: 'download' | 'save'
  override readonly cause: unknown
  readonly targetHost: string | null
  readonly httpStatus: number | null

  constructor(kind: 'download' | 'save', cause: unknown, targetHost: string | null = null, httpStatus: number | null = null) {
    super(`${kind} failed`)
    this.name = 'DeliveryError'
    this.kind = kind
    this.cause = cause
    this.targetHost = targetHost
    this.httpStatus = httpStatus
  }
}

const shortId = (id: string | undefined): string => (id ? id.slice(0, 8) : 'none')

function safeHost(url: string): string | null {
  try {
    return new URL(url).host || null
  } catch {
    return null
  }
}

function errorSummary(e: unknown): string {
  if (e instanceof ApiError) return `ApiError(${e.status} ${e.code}): ${e.message}`
  if (e && typeof e === 'object') {
    const err = e as { name?: unknown; message?: unknown }
    if (typeof err.message === 'string' && err.message) {
      const name = typeof err.name === 'string' && err.name ? err.name : 'Error'
      return `${name}: ${err.message}`
    }
  }
  return String(e)
}

/** Extracts error fields across Zotero/Firefox JS compartments where `instanceof Error` can be false. */
export function extractErrorInfo(
  e: unknown,
  targetHost: string | null = null,
  httpStatus: number | null = null,
): JobErrorInfo {
  if (e instanceof ApiError) {
    return {
      name: e.name,
      code: e.code,
      httpStatus: httpStatus ?? e.status,
      targetHost,
      message: e.message || e.code,
      stack: e.stack ?? null,
    }
  }
  if (e instanceof DownloadError) {
    return {
      name: e.name,
      code: null,
      httpStatus: httpStatus ?? e.status,
      targetHost: targetHost ?? e.targetHost,
      message: e.message,
      stack: e.stack ?? null,
    }
  }
  if (e instanceof UploadError) {
    return {
      name: e.name,
      code: null,
      httpStatus: httpStatus ?? e.httpStatus,
      targetHost: targetHost ?? e.targetHost,
      message: e.message,
      stack: e.stack ?? null,
    }
  }
  if (e && typeof e === 'object') {
    const err = e as { name?: unknown; message?: unknown; stack?: unknown; code?: unknown; result?: unknown }
    const name = typeof err.name === 'string' && err.name ? err.name : 'Error'
    const rawCode = err.code ?? err.result
    const code = typeof rawCode === 'string' || typeof rawCode === 'number' ? String(rawCode) : null
    const message = typeof err.message === 'string' && err.message ? err.message : String(e)
    const stack = typeof err.stack === 'string' && err.stack ? err.stack : null
    return { name, code, httpStatus, targetHost, message, stack }
  }
  return {
    name: 'Error',
    code: null,
    httpStatus,
    targetHost,
    message: String(e),
    stack: null,
  }
}

function makeDiagnostic(
  job: Job,
  stage: Stage,
  failureKey: FailureKey,
  taskCompleted: boolean,
  error: JobErrorInfo | unknown,
  targetHost: string | null = null,
  httpStatus: number | null = null,
): JobDiagnostic {
  let libraryType: string | undefined
  let libraryEditable: boolean | undefined
  try {
    const pdf = Zotero.Items.get(job.pdfID)
    if (pdf) {
      const lib = Zotero.Libraries.get?.(pdf.libraryID)
      if (lib) {
        if (typeof lib.libraryType === 'string') libraryType = lib.libraryType
        if (typeof lib.editable === 'boolean') libraryEditable = lib.editable
      }
      if (libraryEditable === undefined) libraryEditable = Zotero.Libraries.isEditable(pdf.libraryID)
    }
  } catch {}
  const info: JobErrorInfo =
    error &&
    !(error instanceof Error) &&
    typeof error === 'object' &&
    'name' in error &&
    'message' in error &&
    'httpStatus' in error &&
    'targetHost' in error
      ? (error as JobErrorInfo)
      : extractErrorInfo(error, targetHost, httpStatus)
  return {
    stage,
    failureKey,
    taskCompleted,
    ...(job.fileSizeBytes !== undefined ? { fileSizeBytes: job.fileSizeBytes } : {}),
    filenameLen: job.filename.length,
    filenameHasNonAscii: /[^\x00-\x7f]/.test(job.filename),
    ...(libraryType !== undefined ? { libraryType } : {}),
    ...(libraryEditable !== undefined ? { libraryEditable } : {}),
    hasParentItem: !job.standalone,
    error: info,
  }
}

const otherMode = (m: Mode): Mode => (m === 'dual' ? 'mono' : 'dual')

/** No answer from the server, or not now: worth asking again rather than giving up on it. */
const isTransient = (e: unknown) => e instanceof ApiError && (e.isNetwork || e.status >= 500 || e.status === 429)

/** The earlier task, or its file in storage, is no longer there to take a mode from. */
const isGone = (e: unknown) =>
  (e instanceof ApiError && !e.isNetwork && e.status < 500 && e.status !== 429) || (e instanceof DownloadError && e.status < 500)

/** True when direct upload to object storage failed at the network/intent layer, so proxying via the API can recover. */
export function shouldFallbackUpload(e: unknown): boolean {
  if (e instanceof UploadError) return e.network
  return e instanceof ApiError && (e.status === 404 || e.status >= 500)
}

/** True when direct download from object storage failed after signing succeeded, so proxying via the API can recover. */
export function shouldFallbackDownload(e: unknown, gotSignedUrl: boolean): boolean {
  if (!gotSignedUrl) return false
  if (e instanceof DownloadError) return e.status === 403 || e.status >= 500
  return !(e instanceof ApiError) && !(e instanceof LoginRequired)
}

function apiHost(): string | null {
  try {
    return safeHost(siteURL())
  } catch {
    return null
  }
}

/** what a refusal names: the model asked for and its quota bucket */
const modelFacts = (job: Job): FailureFacts => ({ modelName: modelName(job.model), tier: modelTier(job.model) })

async function run(job: Job): Promise<void> {
  const abort = new AbortController()
  aborts.set(job.id, abort)
  const { signal } = abort
  try {
    for (;;) {
      try {
        // a job with a task can wait for sign-in at fetch, which follow() does not ask the server about
        if (job.taskId && !isSignedIn()) throw new LoginRequired()
        if (job.reusedFrom && !job.reuseChecked) {
          const same = await sameGlossaries(job)
          if (signal.aborted) return
          if (!same) {
            log(`not taking ${job.mode} from task ${job.reusedFrom}: glossaries differ or are unknown`)
            update(job, { taskId: undefined, reusedFrom: undefined, glossary: undefined, stage: 'upload', fraction: 0 })
            continue
          }
          job.reuseChecked = true
        }
        if (!job.taskId) await admit(job, signal)
        if (job.taskId) await follow(job, signal)
        return
      } catch (e) {
        if (e instanceof LoginRequired) {
          if (signal.aborted) return
          const resumeStage: Stage = job.stage === 'fetch' ? 'fetch' : job.taskId ? 'queue' : 'upload'
          update(job, { stage: 'login' })
          await waitForSignIn(signal)
          // with a task, pick it up where it is
          update(job, { stage: resumeStage })
          continue
        }
        if (job.reusedFrom && !signal.aborted && isGone(e instanceof DeliveryError ? e.cause : e)) {
          log(`cannot take ${job.mode} from task ${job.reusedFrom}: ${errorSummary(e instanceof DeliveryError ? e.cause : e)}`)
          update(job, { taskId: undefined, reusedFrom: undefined, glossary: undefined, stage: 'upload', fraction: 0 })
          continue
        }
        throw e
      }
    }
  } catch (e) {
    if (signal.aborted) return
    const failStage = job.stage
    if (e instanceof DeliveryError) {
      Zotero.logError(e.cause)
      log(`${e.kind} failed (task ${shortId(job.taskId)}): ${errorSummary(e.cause)}`)
      update(job, {
        stage: 'fail',
        failure: { key: e.kind, facts: {} },
        diagnostic: makeDiagnostic(job, e.kind === 'download' ? 'fetch' : 'save', e.kind, true, e.cause, e.targetHost, e.httpStatus),
      })
    } else if (e instanceof ApiError) {
      const failure = admitFailure(e, modelFacts(job))
      log(`${failStage} api error (${e.status} ${e.code}): ${e.message}`)
      update(job, {
        stage: 'fail',
        failure,
        diagnostic: makeDiagnostic(job, failStage, failure.key, false, e, apiHost(), e.status),
      })
    } else if (e instanceof UploadError) {
      log(`upload failed (host=${e.targetHost ?? 'unknown'}): ${e.message}`)
      update(job, {
        stage: 'fail',
        failure: { key: 'network', facts: {} },
        diagnostic: makeDiagnostic(job, 'upload', 'network', false, e, e.targetHost, e.httpStatus),
      })
    } else {
      Zotero.logError(e)
      const key: FailureKey = job.taskId ? 'internal' : 'network'
      log(`${failStage} unexpected error: ${errorSummary(e)}`)
      update(job, {
        stage: 'fail',
        failure: { key, facts: {} },
        diagnostic: makeDiagnostic(job, failStage, key, false, e),
      })
    }
  } finally {
    aborts.delete(job.id)
  }
}

/**
 * Whether the earlier task of a reuse used the glossaries a new task would use now. Its
 * translation's record says which it used; one saved before they were recorded asks the server.
 * False when the server says it cannot tell. Offline or a server error throws, so the job fails and
 * Retry asks again instead of paying for a new task.
 */
async function sameGlossaries(job: Job): Promise<boolean> {
  try {
    const current = selectionFor(await loadGlossaries(GLOSSARY_MAX_AGE_MS), job.lang)
    if (job.glossary === undefined) job.glossary = (await getTask(job.reusedFrom!)).glossary ?? null
    return sameSelection(job.glossary?.glossaries, current)
  } catch (e) {
    if (e instanceof LoginRequired || isTransient(e)) throw e
    log(`glossaries of task ${job.reusedFrom}: ${String(e)}`)
    return false
  }
}

/** Local checks, upload, and `POST /tasks`. Ends with job.taskId set or a failure. */
async function admit(job: Job, signal: AbortSignal): Promise<void> {
  if (!isSignedIn()) throw new LoginRequired()
  const pdf = Zotero.Items.get(job.pdfID)
  const path = pdf ? await pdf.getFilePathAsync() : false
  if (!pdf || !path) return update(job, { stage: 'fail', failure: { key: 'missing', facts: {} } })
  const { size } = await IOUtils.stat(path)
  job.fileSizeBytes = size
  if (size > MAX_MB * 1024 * 1024) return update(job, { stage: 'fail', failure: { key: 'size', facts: {} } })
  const pages = await pageCount(pdf)
  if (signal.aborted) return
  if (pages !== null && pages > MAX_PAGES) return update(job, { stage: 'fail', failure: { key: 'pages', facts: { pages } } })

  update(job, { stage: 'upload', fraction: 0, failure: undefined })
  const bytes = await IOUtils.read(path)
  const taskConfig: TaskConfig = {
    sourceLang: 'auto',
    targetLang: job.lang,
    model: job.model,
    ...(job.retranslate ? { retranslate: true } : {}),
  }
  let objectKey: string | null = null
  try {
    objectKey = await uploadPdf(job.filename, bytes, (f) => update(job, { fraction: f }), signal)
  } catch (e) {
    if (signal.aborted) return
    if (!shouldFallbackUpload(e)) throw e
    const host = e instanceof UploadError && e.targetHost ? `, host=${e.targetHost}` : ''
    log(`direct upload failed (${errorSummary(e)}${host}); falling back to proxy upload`)
    update(job, { fraction: 0 })
  }
  if (signal.aborted) return
  const task = objectKey
    ? await createTask(objectKey, job.filename, taskConfig)
    : await uploadTaskViaProxy(job.filename, bytes, taskConfig, (f) => update(job, { fraction: f }), signal)
  if (signal.aborted) return
  log(`task ${task.id} created for item ${job.pdfID} (${job.mode}${job.retranslate ? ', again' : ''}${objectKey ? '' : ', via proxy'})`)
  update(job, { taskId: task.id })
  applyTask(job, task)
}

/** Read by Zotero's own PDF worker; null when it cannot tell (encrypted, damaged): the server decides then. */
async function pageCount(pdf: ZoteroItem): Promise<number | null> {
  try {
    const { totalPages } = await Zotero.PDFWorker.getFullText(pdf.id, 1, true)
    return typeof totalPages === 'number' ? totalPages : null
  } catch (e) {
    log(`page count of item ${pdf.id}: ${String(e)}`)
    return null
  }
}

function applyTask(job: Job, task: PdfTask): void {
  const patch: Partial<Job> = { offline: false, retries: task.retryCount ?? job.retries, maxRetries: task.maxRetries ?? job.maxRetries }
  if (task.glossary !== undefined) patch.glossary = task.glossary
  switch (task.status) {
    case 'PENDING':
      Object.assign(patch, { stage: 'queue', ahead: task.queuePosition?.position, waitSec: task.queuePosition?.estimatedWaitTime })
      break
    case 'TRANSLATING':
      Object.assign(patch, { stage: 'translate', fraction: Math.max(0, Math.min(1, (task.progress ?? 0) / 100)) })
      break
    case 'FAILED': {
      const failure = runFailure(task.errorCode)
      log(`task ${shortId(task.id)} failed on server (code=${task.errorCode ?? 'UNKNOWN'})`)
      Object.assign(patch, {
        stage: 'fail',
        failure,
        diagnostic: makeDiagnostic(job, 'translate', failure.key, false, {
          name: 'TaskError',
          code: task.errorCode ?? null,
          httpStatus: null,
          targetHost: null,
          message: `Backend ended FAILED (code=${task.errorCode ?? 'UNKNOWN'})`,
          stack: null,
        }),
      })
      break
    }
    case 'CANCELLED':
      Object.assign(patch, { stage: 'cancelled' })
      break
    case 'COMPLETED':
      Object.assign(patch, { stage: 'fetch' })
      break
  }
  update(job, patch)
}

/** Polls the task until it ends, then downloads and saves the result. */
async function follow(job: Job, signal: AbortSignal): Promise<void> {
  while (!signal.aborted && (job.stage === 'queue' || job.stage === 'translate' || job.stage === 'upload')) {
    await sleep(job.offline ? OFFLINE_POLL_MS : POLL_MS, signal)
    if (signal.aborted) return
    try {
      applyTask(job, await getTask(job.taskId!))
    } catch (e) {
      if (e instanceof ApiError && (e.isNetwork || e.status >= 500 || e.status === 429)) {
        if (!job.offline) update(job, { offline: true })
        continue
      }
      throw e
    }
  }
  if (signal.aborted || job.stage !== 'fetch') return

  let bytes: Uint8Array | null = null
  let filename = ''
  let lastHost: string | null = null
  let lastErr: unknown
  let lastGotSignedUrl = false
  let viaProxy = false
  for (let attempt = 0; attempt <= DOWNLOAD_RETRIES; attempt++) {
    let gotSignedUrl = false
    try {
      const { url } = await getDownloadURL(job.taskId!, job.mode)
      gotSignedUrl = true
      lastHost = safeHost(url)
      const response = await fetch(url, { signal, credentials: 'omit' })
      if (!response.ok) throw new DownloadError(response.status, lastHost)
      bytes = new Uint8Array(await response.arrayBuffer())
      filename =
        filenameFromDisposition(response.headers.get('Content-Disposition')) ??
        filenameFromSignedURL(url) ??
        resultFilename(job.filename, job.mode)
      job.outputFilename = safeFilename(filename)
      break
    } catch (e) {
      if (signal.aborted) return
      if (e instanceof LoginRequired) throw e
      if (job.reusedFrom && isGone(e)) throw e
      lastErr = e
      lastGotSignedUrl = gotSignedUrl
      const nonRetryableApi = e instanceof ApiError && !e.isNetwork && e.status < 500 && e.status !== 429
      if (nonRetryableApi) {
        throw new DeliveryError('download', e, lastHost ?? apiHost(), e.status)
      }
      if (attempt < DOWNLOAD_RETRIES) {
        log(`download attempt ${attempt + 1} failed (${errorSummary(e)}); retrying`)
        await sleep(800 * (attempt + 1), signal)
        if (signal.aborted) return
      }
    }
  }
  if (!bytes && shouldFallbackDownload(lastErr, lastGotSignedUrl)) {
    log(`direct download failed (host=${lastHost ?? 'unknown'}: ${errorSummary(lastErr)}); falling back to proxy download`)
    try {
      const proxied = await downloadResultViaProxy(job.taskId!, job.mode, signal)
      if (signal.aborted) return
      bytes = proxied.bytes
      filename = filenameFromDisposition(proxied.contentDisposition) ?? resultFilename(job.filename, job.mode)
      job.outputFilename = safeFilename(filename)
      lastHost = apiHost()
      viaProxy = true
    } catch (proxyErr) {
      if (signal.aborted) return
      if (proxyErr instanceof LoginRequired) throw proxyErr
      if (job.reusedFrom && isGone(proxyErr)) throw proxyErr
      if (proxyErr instanceof ApiError && proxyErr.status === 404) {
        log('proxy download endpoint unavailable (404); reporting direct download error')
      } else {
        const status = proxyErr instanceof ApiError ? proxyErr.status : 0
        throw new DeliveryError('download', proxyErr, apiHost(), status)
      }
    }
  }
  if (!bytes) {
    const status = lastErr instanceof DownloadError || lastErr instanceof ApiError ? lastErr.status : 0
    throw new DeliveryError('download', lastErr ?? new Error('empty download'), lastHost ?? apiHost(), status)
  }
  log(`fetch ok${viaProxy ? ' via proxy' : ''} (${bytes.byteLength} B, host=${lastHost ?? 'unknown'})`)

  update(job, { stage: 'save' })
  let pdf: ZoteroItem | false
  let att: ZoteroItem
  try {
    pdf = Zotero.Items.get(job.pdfID)
    if (!pdf) throw new Error('source item is gone')
    att = await saveOutput(pdf, filename, bytes, {
      mode: job.mode,
      lang: job.lang,
      model: job.model,
      taskId: job.taskId!,
      glossary: job.glossary,
    })
  } catch (e) {
    if (signal.aborted) return
    throw new DeliveryError('save', e)
  }
  log(`saved output (${job.mode}, len=${filename.length}) as item ${att.id}`)
  const replaced = job.replaces ? await retire(job.replaces) : undefined
  const finalAtt = resolveCurrentItem(att)
  update(job, { stage: 'done', resultID: finalAtt.id, replaced })
  if (job.retranslate) {
    const livePdf = Zotero.Items.get(job.pdfID)
    if (livePdf && !livePdf.deleted) replaceOtherMode(job, livePdf)
  }
  if (pref('autoOpen', false) && Zotero.Items.get(finalAtt.id)) void Zotero.Reader.open(finalAtt.id)
}

/** Moves a replaced translation to the trash, unless it has annotations. */
async function retire(id: number): Promise<Job['replaced']> {
  const old = Zotero.Items.get(id)
  if (!old || old.deleted) return undefined
  try {
    if (old.getAnnotations().length) return 'kept'
    await Zotero.Items.trashTx([id])
    log(`moved replaced translation ${id} to the trash`)
    return 'trashed'
  } catch (e) {
    Zotero.logError(e)
    return undefined
  }
}

/**
 * The re-translation rendered the other mode too: the paper's translation in that mode and language,
 * as it was when the re-translation was asked for, is replaced from the same task without
 * translating again.
 */
function replaceOtherMode(job: Job, pdf: ZoteroItem): void {
  const old = job.alsoReplaces ? Zotero.Items.get(job.alsoReplaces) : null
  const mode = otherMode(job.mode)
  if (!old || old.deleted || !job.taskId || activeJob(pdf.id, mode, job.lang)) return
  startJob(pdf, mode, job.lang, job.model, { taskId: job.taskId, glossary: job.glossary, checked: true }, old.id)
}

/** Subscribers confirm first because used quota is not refunded; free users cancel at once, like on the web. */
export function askCancel(job: Job): void {
  if (isSubscriber() && !job.reusedFrom) update(job, { confirmCancel: true })
  else void cancel(job)
}

export function keepGoing(job: Job): void {
  update(job, { confirmCancel: false })
}

export async function cancel(job: Job): Promise<void> {
  aborts.get(job.id)?.abort(new Error('cancelled'))
  update(job, { stage: 'cancelled', confirmCancel: false })
  // a finished earlier task: nothing to stop
  if (job.taskId && !job.reusedFrom) {
    try {
      await cancelTask(job.taskId)
    } catch (e) {
      log(`cancel ${job.taskId} failed: ${String(e)}`)
    }
  }
}

/** Retry after a failure: resume delivery for completed tasks, retry on server for failed tasks, or start over for refusals. */
export async function retry(job: Job): Promise<void> {
  const strategy = retryStrategyFor(job)
  if (strategy === 'reuse') {
    update(job, { taskId: job.reusedFrom, failure: undefined, diagnostic: undefined, stage: isSignedIn() ? 'fetch' : 'login' })
    void run(job)
    return
  }
  if (strategy === 'deliver') {
    update(job, { failure: undefined, diagnostic: undefined, stage: isSignedIn() ? 'fetch' : 'login' })
    void run(job)
    return
  }
  if (strategy === 'server') {
    try {
      const task = await retryTask(job.taskId!)
      update(job, { failure: undefined, diagnostic: undefined })
      applyTask(job, task)
      void run(job)
    } catch (e) {
      if (e instanceof ApiError) {
        const failure = admitFailure(e, modelFacts(job))
        update(job, { failure, diagnostic: makeDiagnostic(job, 'fail', failure.key, false, e, null, e.status) })
      } else {
        Zotero.logError(e)
      }
    }
    return
  }
  update(job, { taskId: undefined, failure: undefined, diagnostic: undefined, stage: isSignedIn() ? 'upload' : 'login', fraction: 0 })
  void run(job)
}

/** Drops finished jobs from the list (the popup was closed), except those `keep` holds on to. */
export function forgetFinished(keep: (job: Job) => boolean = () => false): void {
  for (let i = jobs.length - 1; i >= 0; i--) {
    const job = jobs[i]!
    if (!RUNNING.has(job.stage) && job.stage !== 'login' && !keep(job)) jobs.splice(i, 1)
  }
  changed()
}

/** Waiting for login counts as given up when the popup is closed. */
export function dropWaitingForLogin(): void {
  for (const job of jobs) {
    if (job.stage === 'login') {
      aborts.get(job.id)?.abort(new Error('closed'))
      job.stage = 'cancelled'
    }
  }
  changed()
}

interface SavedJob {
  id: string
  pdfID: number
  title: string
  filename: string
  mode: Mode
  lang: string
  model: string
  taskId: string
  reusedFrom?: string
  reuseChecked?: boolean
  retranslate?: boolean
  replaces?: number
  alsoReplaces?: number
}

function persist(): void {
  const saved: SavedJob[] = jobs
    .filter((j) => j.taskId && (RUNNING.has(j.stage) || j.stage === 'login'))
    .map(({ id, pdfID, title, filename, mode, lang, model, taskId, reusedFrom, reuseChecked, retranslate, replaces, alsoReplaces }) => ({
      id,
      pdfID,
      title,
      filename,
      mode,
      lang,
      model,
      taskId: taskId!,
      reusedFrom,
      reuseChecked,
      retranslate,
      replaces,
      alsoReplaces,
    }))
  setPref('activeJobs', JSON.stringify(saved))
}

/** After a restart: follow tasks that were still running. */
export function resumeSavedJobs(): void {
  let saved: SavedJob[] = []
  try {
    saved = JSON.parse(pref('activeJobs', '[]')) as SavedJob[]
  } catch {
    return
  }
  for (const s of saved) {
    if (jobs.some((j) => j.id === s.id)) continue
    const pdf = Zotero.Items.get(s.pdfID)
    if (pdf && !pdf.deleted) rememberItem(pdf)
    const job: Job = { ...s, standalone: !(pdf && pdf.parentItemID), stage: 'queue', fraction: 0, retries: 0, maxRetries: 3, offline: false, confirmCancel: false }
    jobs.push(job)
    log(`resuming task ${s.taskId}`)
    void run(job)
  }
  if (saved.length) changed()
}

export function isTrackingItem(itemID: number): boolean {
  return jobs.some(
    (j) =>
      j.pdfID === itemID ||
      j.resultID === itemID ||
      j.replaces === itemID ||
      j.alsoReplaces === itemID ||
      j.existingID === itemID,
  )
}

/** Updates active/recent jobs when an attachment-linking plugin replaces an item with a new ID. */
export function replaceTrackedItem(oldID: number, replacement: ZoteroItem): void {
  let dirty = false
  let needsPersist = false
  for (const job of jobs) {
    if (job.pdfID === oldID) {
      job.pdfID = replacement.id
      job.standalone = !replacement.parentItemID
      dirty = true
      needsPersist = true
    }
    if (job.resultID === oldID) {
      job.resultID = replacement.id
      dirty = true
    }
    if (job.replaces === oldID) {
      job.replaces = replacement.id
      dirty = true
      needsPersist = true
    }
    if (job.alsoReplaces === oldID) {
      job.alsoReplaces = replacement.id
      dirty = true
      needsPersist = true
    }
    if (job.existingID === oldID) {
      job.existingID = replacement.id
      dirty = true
    }
  }
  if (needsPersist) persist()
  if (dirty) changed()
}

export function stopAll(): void {
  for (const a of aborts.values()) a.abort(new Error('shutdown'))
  aborts.clear()
}
