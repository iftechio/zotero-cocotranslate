// PDF API: direct upload to object storage, proxy fallbacks, tasks, results.
import { authedCall, withAuthedToken } from '../auth/session.ts'
import { apiConfig } from '../env.ts'
import { downloadBinary, uploadMultipart, type BinaryDownloadResult } from './http.ts'

export type Mode = 'dual' | 'mono'
export type TaskStatus = 'PENDING' | 'TRANSLATING' | 'COMPLETED' | 'FAILED' | 'CANCELLED'

export interface UploadIntent {
  objectKey: string
  mode: 'single' | 'multipart'
  uploadUrl?: string
  uploadId?: string
  partSizeBytes?: number
  parts?: { partNumber: number; url: string }[]
  /** Signed together with the URL; must be sent as is. */
  headers?: Record<string, string>
  expiresInSeconds: number
}

export interface TaskConfig {
  sourceLang: string
  targetLang: string
  model: string
  noDual?: boolean
  noMono?: boolean
  /** translate again without the translation cache */
  retranslate?: boolean
}

/**
 * The glossaries a task translated with, merged into one snapshot. Without glossaryIds in the
 * config the backend takes the user's enabled glossaries for the target language.
 */
export interface TaskGlossary {
  /** sha256 of the snapshot */
  hash: string
  termCount: number
  truncated: boolean
  /** by id */
  glossaries: { id: string; version: number }[]
}

export interface PdfTask {
  id: string
  status: TaskStatus
  progress: number
  fileName: string
  pageCount?: number
  errorCode?: string | null
  retryCount: number
  maxRetries: number
  queuePosition?: { position: number; totalWaiting: number; estimatedWaitTime?: number }
  /** null: no glossary; absent: a backend from before glossaries were recorded */
  glossary?: TaskGlossary | null
}

const BASE = '/api/v1/pdf'

export const createUploadIntent = (filename: string, fileSize: number, signal?: AbortSignal) =>
  authedCall<UploadIntent>(`${BASE}/uploads/intent`, { body: { filename, fileSize }, signal })

export const completeUpload = (objectKey: string, uploadId: string, parts: { partNumber: number; etag: string }[]) =>
  authedCall<unknown>(`${BASE}/uploads/complete`, { body: { objectKey, uploadId, parts } })

export const createTask = (objectKey: string, filename: string, config: TaskConfig) =>
  authedCall<PdfTask>(`${BASE}/tasks`, { body: { objectKey, filename, config }, timeoutMs: 120_000 })

export const uploadTaskViaProxy = (
  filename: string,
  bytes: Uint8Array,
  config: TaskConfig,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
) =>
  withAuthedToken((token) =>
    uploadMultipart<PdfTask>(apiConfig(), `${BASE}/upload`, {
      file: bytes,
      filename,
      fields: { config: JSON.stringify(config) },
      token,
      onProgress,
      signal,
      timeoutMs: 120_000,
    }),
  )

export const getTask = (id: string) => authedCall<PdfTask>(`${BASE}/task/${encodeURIComponent(id)}`)

export const cancelTask = (id: string) => authedCall<unknown>(`${BASE}/task/${encodeURIComponent(id)}/cancel`, { body: {} })

export const retryTask = (id: string) => authedCall<PdfTask>(`${BASE}/task/${encodeURIComponent(id)}/retry`, { body: {} })

export const getDownloadURL = (id: string, mode: Mode) =>
  authedCall<{ url: string; expiresIn: number }>(`${BASE}/task/${encodeURIComponent(id)}/download/${mode}`)

export const downloadResultViaProxy = (id: string, mode: Mode, signal?: AbortSignal): Promise<BinaryDownloadResult> =>
  withAuthedToken((token) =>
    downloadBinary(apiConfig(), `${BASE}/task/${encodeURIComponent(id)}/download/${mode}/file`, {
      token,
      signal,
      timeoutMs: 120_000,
    }),
  )
