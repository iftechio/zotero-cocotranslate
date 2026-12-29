// HTTP calls to the Coco API: JSON, multipart upload fallback, and binary download fallback.
// Every JSON response is `{ success, data }` or `{ success: false, error }`.

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
  }

  /** The request never got an answer from the server (offline, DNS, TLS, timeout). */
  get isNetwork(): boolean {
    return this.status === 0
  }
}

export interface CallOptions {
  method?: 'GET' | 'POST'
  body?: unknown
  token?: string | null
  signal?: AbortSignal
  timeoutMs?: number
}

export interface MultipartUploadOptions {
  file: Uint8Array
  filename: string
  mimeType?: string
  fields?: Record<string, string>
  token?: string | null
  onProgress?: (fraction: number) => void
  signal?: AbortSignal
  timeoutMs?: number
}

export interface BinaryDownloadOptions {
  token?: string | null
  signal?: AbortSignal
  timeoutMs?: number
}

export interface BinaryDownloadResult {
  bytes: Uint8Array
  contentDisposition: string | null
}

export interface ApiConfig {
  baseURL: string
  appVersion: string
}

const CODE_BY_STATUS: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  402: 'QUOTA_EXCEEDED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  413: 'FILE_TOO_LARGE',
  429: 'RATE_LIMIT_EXCEEDED',
}

interface JsonEnvelope<T> {
  success?: boolean
  data?: T
  error?: { code?: string; message?: string; details?: Record<string, unknown> }
}

function parseEnvelope<T>(text: string): JsonEnvelope<T> {
  try {
    return text ? (JSON.parse(text) as JsonEnvelope<T>) : {}
  } catch {
    return {}
  }
}

function toApiError(status: number, statusText: string, parsed: JsonEnvelope<unknown>): ApiError {
  const err = parsed.error ?? {}
  return new ApiError(
    status,
    err.code ?? CODE_BY_STATUS[status] ?? (status >= 500 ? 'SERVICE_UNAVAILABLE' : 'UNKNOWN_ERROR'),
    err.message ?? statusText,
    err.details ?? {},
  )
}

export async function callApi<T>(config: ApiConfig, path: string, options: CallOptions = {}): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-App-Id': 'ZOTERO',
    'X-App-Version': config.appVersion,
  }
  if (options.token) headers.Authorization = `Bearer ${options.token}`

  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), options.timeoutMs ?? 30_000)
  const onAbort = () => timeout.abort()
  options.signal?.addEventListener('abort', onAbort)

  let response: Response
  try {
    response = await fetch(config.baseURL + path, {
      method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      cache: 'no-store',
      credentials: 'omit',
      signal: timeout.signal,
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new ApiError(0, 'NETWORK_ERROR', error instanceof Error ? error.message : String(error))
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }

  const parsed = parseEnvelope<T>(await response.text())
  if (!response.ok || parsed.success === false) {
    throw toApiError(response.status, response.statusText, parsed)
  }
  return parsed.data as T
}

function sanitizeDispositionParam(value: string): string {
  return value.replace(/[\r\n]/g, ' ').replace(/"/g, '%22')
}

function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

/**
 * Assemble a multipart/form-data payload directly as Uint8Array.
 * Zotero loads bootstrap subscripts into a sandbox without global FormData/Blob, so building the
 * RFC 7578 body explicitly works across Zotero 7/10/11 and Node tests while keeping XHR progress.
 */
export function buildMultipartBody(options: {
  file: Uint8Array
  filename: string
  mimeType?: string
  fields?: Record<string, string>
}): { body: Uint8Array; contentType: string } {
  const boundary = `----CocoTranslate${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`
  const enc = new TextEncoder()
  const chunks: Uint8Array[] = []
  const pushText = (text: string) => chunks.push(enc.encode(text))

  for (const [k, v] of Object.entries(options.fields ?? {})) {
    pushText(
      `--${boundary}\r\nContent-Disposition: form-data; name="${sanitizeDispositionParam(k)}"\r\n\r\n${v}\r\n`,
    )
  }

  const safeFilename = sanitizeDispositionParam(options.filename)
  const asciiFallback = safeFilename.replace(/[^\x20-\x7e]/g, '_') || 'document.pdf'
  const mimeType = options.mimeType ?? 'application/pdf'
  pushText(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${asciiFallback}"; filename*=UTF-8''${encodeRfc5987(options.filename)}\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
  )
  chunks.push(options.file)
  pushText(`\r\n--${boundary}--\r\n`)

  let total = 0
  for (const c of chunks) total += c.byteLength
  const body = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    body.set(c, offset)
    offset += c.byteLength
  }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` }
}

/** Multipart POST via XHR so proxy fallback uploads report progress like direct OSS PUTs. */
export function uploadMultipart<T>(config: ApiConfig, path: string, options: MultipartUploadOptions): Promise<T> {
  return new Promise((resolve, reject) => {
    const { body, contentType } = buildMultipartBody(options)

    const xhr = new XMLHttpRequest()
    xhr.open('POST', config.baseURL + path)
    xhr.timeout = options.timeoutMs ?? 120_000
    xhr.setRequestHeader('Content-Type', contentType)
    xhr.setRequestHeader('X-App-Id', 'ZOTERO')
    xhr.setRequestHeader('X-App-Version', config.appVersion)
    if (options.token) xhr.setRequestHeader('Authorization', `Bearer ${options.token}`)

    const total = body.byteLength
    xhr.upload.onprogress = (e) => {
      const denom = e.lengthComputable && e.total > 0 ? e.total : total
      if (denom > 0) options.onProgress?.(Math.min(1, e.loaded / denom))
    }

    const abort = () => xhr.abort()
    const cleanup = () => options.signal?.removeEventListener('abort', abort)
    options.signal?.addEventListener('abort', abort, { once: true })

    xhr.onload = () => {
      cleanup()
      const parsed = parseEnvelope<T>(xhr.responseText)
      if (xhr.status >= 200 && xhr.status < 300 && parsed.success !== false) {
        resolve(parsed.data as T)
      } else {
        reject(toApiError(xhr.status, xhr.statusText, parsed))
      }
    }
    xhr.onerror = () => {
      cleanup()
      reject(new ApiError(0, 'NETWORK_ERROR', 'POST multipart network error'))
    }
    xhr.ontimeout = () => {
      cleanup()
      reject(new ApiError(0, 'NETWORK_ERROR', 'POST multipart timeout'))
    }
    xhr.onabort = () => {
      cleanup()
      reject(options.signal?.reason ?? new Error('aborted'))
    }

    if (options.signal?.aborted) {
      cleanup()
      reject(options.signal.reason ?? new Error('aborted'))
      return
    }
    xhr.send(body as Uint8Array<ArrayBuffer>)
  })
}

/** Authenticated binary GET for proxy-streamed result downloads. */
export async function downloadBinary(
  config: ApiConfig,
  path: string,
  options: BinaryDownloadOptions = {},
): Promise<BinaryDownloadResult> {
  const headers: Record<string, string> = {
    'X-App-Id': 'ZOTERO',
    'X-App-Version': config.appVersion,
  }
  if (options.token) headers.Authorization = `Bearer ${options.token}`

  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), options.timeoutMs ?? 120_000)
  const onAbort = () => timeout.abort()
  options.signal?.addEventListener('abort', onAbort)

  let response: Response
  try {
    response = await fetch(config.baseURL + path, {
      method: 'GET',
      headers,
      cache: 'no-store',
      credentials: 'omit',
      signal: timeout.signal,
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new ApiError(0, 'NETWORK_ERROR', error instanceof Error ? error.message : String(error))
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }

  if (!response.ok) {
    const parsed = parseEnvelope<unknown>(await response.text())
    throw toApiError(response.status, response.statusText, parsed)
  }

  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(await response.arrayBuffer())
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new ApiError(0, 'NETWORK_ERROR', error instanceof Error ? error.message : String(error))
  }
  return {
    bytes,
    contentDisposition: response.headers.get('Content-Disposition'),
  }
}
