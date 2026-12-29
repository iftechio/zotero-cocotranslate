// Upload a PDF straight to object storage with the signed URLs from `POST /uploads/intent`:
// one PUT below 8MB, otherwise parts in parallel and `POST /uploads/complete`.
import { completeUpload, createUploadIntent, type UploadIntent } from '../api/pdf.ts'

const PART_CONCURRENCY = 4
const PART_RETRIES = 2

export interface UploadErrorOptions {
  /** The signed URL expired; start over with a new intent. */
  expired?: boolean
  /** No HTTP response reached us (DNS/NXDOMAIN, firewall, TLS, timeout); proxying via the API can recover. */
  network?: boolean
  targetHost?: string | null
  httpStatus?: number | null
}

export class UploadError extends Error {
  /** The signed URL expired; start over with a new intent. */
  readonly expired: boolean
  /** The PUT never received an HTTP response from object storage. */
  readonly network: boolean
  readonly targetHost: string | null
  readonly httpStatus: number | null

  constructor(message: string, options: UploadErrorOptions | boolean = {}) {
    super(message)
    this.name = 'UploadError'
    const opts: UploadErrorOptions = typeof options === 'boolean' ? { expired: options } : options
    this.expired = opts.expired ?? false
    this.network = opts.network ?? false
    this.targetHost = opts.targetHost ?? null
    this.httpStatus = opts.httpStatus ?? null
  }
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host || null
  } catch {
    return null
  }
}

function put(
  url: string,
  headers: Record<string, string>,
  body: Uint8Array,
  onLoaded: (bytes: number) => void,
  signal: AbortSignal,
): Promise<string | null> {
  const targetHost = hostOf(url)
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', url)
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v)
    xhr.upload.onprogress = (e) => onLoaded(e.loaded)

    const abort = () => xhr.abort()
    const cleanup = () => signal.removeEventListener('abort', abort)
    signal.addEventListener('abort', abort, { once: true })

    xhr.onload = () => {
      cleanup()
      if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.getResponseHeader('ETag'))
      else reject(new UploadError(`PUT ${xhr.status}`, { expired: xhr.status === 403, targetHost, httpStatus: xhr.status }))
    }
    xhr.onerror = () => {
      cleanup()
      reject(new UploadError('PUT network error', { network: true, targetHost, httpStatus: 0 }))
    }
    xhr.ontimeout = () => {
      cleanup()
      reject(new UploadError('PUT timeout', { network: true, targetHost, httpStatus: 0 }))
    }
    xhr.onabort = () => {
      cleanup()
      reject(signal.reason ?? new Error('aborted'))
    }
    if (signal.aborted) {
      cleanup()
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    xhr.send(body as Uint8Array<ArrayBuffer>)
  })
}

async function putWithRetry(
  url: string,
  headers: Record<string, string>,
  body: Uint8Array,
  onLoaded: (bytes: number) => void,
  signal: AbortSignal,
): Promise<string | null> {
  let last: unknown
  for (let attempt = 0; attempt <= PART_RETRIES; attempt++) {
    onLoaded(0)
    try {
      return await put(url, headers, body, onLoaded, signal)
    } catch (e) {
      if (signal.aborted || (e instanceof UploadError && e.expired)) throw e
      last = e
      if (attempt < PART_RETRIES) await new Promise((r) => setTimeout(r, 500 * (attempt + 1)))
    }
  }
  throw last
}

async function putAll(
  intent: UploadIntent,
  bytes: Uint8Array,
  onProgress: (pct: number) => void,
  signal: AbortSignal,
): Promise<void> {
  const headers = intent.headers ?? {}
  const total = bytes.byteLength
  if (intent.mode === 'single') {
    if (!intent.uploadUrl) throw new UploadError('intent without uploadUrl')
    await putWithRetry(intent.uploadUrl, headers, bytes, (n) => onProgress(n / total), signal)
    return
  }
  const { parts, partSizeBytes, uploadId } = intent
  if (!parts?.length || !partSizeBytes || !uploadId) throw new UploadError('intent without parts')
  const loaded = new Map<number, number>()
  const report = () => onProgress([...loaded.values()].reduce((a, b) => a + b, 0) / total)
  const etags: { partNumber: number; etag: string }[] = []
  let next = 0
  const worker = async () => {
    while (next < parts.length) {
      const part = parts[next++]!
      const start = (part.partNumber - 1) * partSizeBytes
      const etag = await putWithRetry(
        part.url,
        headers,
        bytes.subarray(start, start + partSizeBytes),
        (n) => {
          loaded.set(part.partNumber, n)
          report()
        },
        signal,
      )
      if (!etag) throw new UploadError(`part ${part.partNumber} without ETag`, { targetHost: hostOf(part.url) })
      etags.push({ partNumber: part.partNumber, etag })
    }
  }
  await Promise.all(Array.from({ length: Math.min(PART_CONCURRENCY, parts.length) }, worker))
  etags.sort((a, b) => a.partNumber - b.partNumber)
  await completeUpload(intent.objectKey, uploadId, etags)
}

/** Returns the object key to create the task with. `onProgress` gets 0..1. */
export async function uploadPdf(
  filename: string,
  bytes: Uint8Array,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const intent = await createUploadIntent(filename, bytes.byteLength, signal)
    try {
      await putAll(intent, bytes, onProgress, signal)
      return intent.objectKey
    } catch (e) {
      if (attempt === 0 && e instanceof UploadError && e.expired) continue
      throw e
    }
  }
}
