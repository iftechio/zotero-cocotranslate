// Names of translated files. The backend names results `<original stem>-dual.pdf` / `-mono.pdf`
// and puts that name on the signed download URL.

import type { Mode } from '../api/pdf.ts'

/** Same rule as the backend, for when the download carries no name. */
export function resultFilename(original: string, mode: Mode): string {
  const base = original.replace(/\.pdf$/i, '').trim()
  return base === '' ? `${mode}.pdf` : `${base}-${mode}.pdf`
}

/** The file name in a Content-Disposition value, preferring RFC 5987 `filename*`. */
export function filenameFromDisposition(value: string | null | undefined): string | null {
  if (!value) return null
  const extended = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(value)
  if (extended?.[2]) {
    try {
      return decodeURIComponent(extended[2].trim().replace(/^"|"$/g, ''))
    } catch {
      // fall through to the plain parameter
    }
  }
  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(value)
  const name = plain?.[2] ?? plain?.[1]
  return name ? name.trim() : null
}

/** The name an OSS / S3 signed URL asks the browser to save as (`response-content-disposition`). */
export function filenameFromSignedURL(url: string): string | null {
  try {
    const u = new URL(url)
    return filenameFromDisposition(u.searchParams.get('response-content-disposition'))
  } catch {
    return null
  }
}

const MAX_FILENAME_CHARS = 150
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i

/** Drops characters illegal on Windows/macOS/Linux, strips trailing dots/spaces, and caps length. */
export function safeFilename(name: string): string {
  // eslint-disable-next-line no-control-regex
  let cleaned = name.replace(/[/\\<>:"|?*\u0000-\u001f]/g, '_').trim().replace(/[. ]+$/, '')
  if (!cleaned) return 'translation.pdf'
  if (WINDOWS_RESERVED.test(cleaned)) cleaned = `_${cleaned}`
  if (cleaned.length > MAX_FILENAME_CHARS) {
    const suffixMatch = /(-(?:dual|mono))?\.pdf$/i.exec(cleaned)
    const suffix = suffixMatch ? suffixMatch[0] : ''
    const stem = cleaned.slice(0, Math.max(1, MAX_FILENAME_CHARS - suffix.length)).replace(/[. ]+$/, '')
    cleaned = stem ? `${stem}${suffix}` : 'translation.pdf'
  }
  return cleaned || 'translation.pdf'
}
