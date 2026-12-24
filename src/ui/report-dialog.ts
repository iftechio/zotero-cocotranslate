// User-triggered diagnostic report dialog (`addon/content/report.xhtml`).
// Shows the exact scrubbed JSON before sending; returns a Report ID on success or falls back
// to one-click clipboard copy with direct contact details when offline.
import {
  collectDiagnosticReport,
  CONTACT_DISCORD,
  CONTACT_EMAIL,
  CONTACT_WECHAT,
  DOC_PAGE,
  FEEDBACK_QR_PATH,
  submitDiagnosticReport,
  type DiagnosticPayload,
  type ReportContext,
} from '../diag/report.ts'
import { MAX_REPORT_BYTES, utf8ByteLength } from '../diag/sanitize.ts'
import { log, siteURL, webLocale } from '../env.ts'
import { t } from '../i18n/index.ts'
import { FAILURES } from '../translate/errors.ts'
import { openWebPage } from '../web.ts'
import { h } from './dom.ts'

const WINDOW_URL = 'chrome://cocotranslate/content/report.xhtml'
const SVG_NS = 'http://www.w3.org/2000/svg'

type ViewState =
  | { kind: 'preview' }
  | { kind: 'sending' }
  | { kind: 'success'; reportId: string }
  | { kind: 'offline' }

let current: { win: Window; reset: (ctx: ReportContext) => void } | null = null

export function openReportDialog(ctx: ReportContext): void {
  if (current && !current.win.closed) {
    current.reset(ctx)
    current.win.focus()
    return
  }
  const parent = Zotero.getMainWindow()
  if (!parent) return
  const win = (parent as unknown as { openDialog(url: string, name: string, features: string): Window }).openDialog(
    WINDOW_URL,
    'cocotranslate-report',
    'chrome,titlebar,close,centerscreen,resizable=yes',
  )
  let pendingCtx = ctx
  let resetFn: (next: ReportContext) => void = (next) => {
    pendingCtx = next
  }
  current = { win, reset: (next) => resetFn(next) }
  win.addEventListener(
    'load',
    () => {
      resetFn = mount(win, pendingCtx)
    },
    { once: true },
  )
}

export function closeReportDialog(): void {
  if (current && !current.win.closed) current.win.close()
  current = null
}

function svgIcon(doc: Document, paths: string[], size = 15, strokeWidth = '1.5'): Element {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', strokeWidth)
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  for (const d of paths) {
    const path = doc.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  return svg
}

const shieldIcon = (doc: Document) => svgIcon(doc, ['M8 1.8l5 2v4c0 3.2-2.1 5.4-5 6.4-2.9-1-5-3.2-5-6.4v-4l5-2z', 'M5.8 8.2l1.5 1.5 3-3.2'])
const checkIcon = (doc: Document) => svgIcon(doc, ['M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0z', 'M5.3 8.2l1.8 1.8 3.6-3.8'], 15, '1.6')
const alertIcon = (doc: Document) => svgIcon(doc, ['M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0z', 'M8 5v3.5', 'M8 11h.01'], 15, '1.6')
const extIcon = (doc: Document) => svgIcon(doc, ['M6 3H3v10h10v-3', 'M9 3h4v4', 'M13 3L7 9'], 11, '1.6')
const copyIcon = (doc: Document) =>
  svgIcon(doc, ['M6.5 5h6A1.5 1.5 0 0 1 14 6.5v6a1.5 1.5 0 0 1-1.5 1.5h-6A1.5 1.5 0 0 1 5 12.5v-6A1.5 1.5 0 0 1 6.5 5z', 'M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5'], 13, '1.5')

const fmtKB = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`
const MAX_KB = `${Math.round(MAX_REPORT_BYTES / 1024)} KB`

function mount(win: Window, initialCtx: ReportContext): (next: ReportContext) => void {
  const doc = win.document
  const root = doc.getElementById('cocotranslate-report')!
  let ctx = initialCtx
  let payload: DiagnosticPayload = collectDiagnosticReport(ctx)
  let jsonText = JSON.stringify(payload, null, 2)
  let view: ViewState = { kind: 'preview' }
  let inFlight: AbortController | null = null
  const timers = new Set<ReturnType<typeof setTimeout>>()

  const schedule = (fn: () => void, ms: number) => {
    const id = setTimeout(() => {
      timers.delete(id)
      fn()
    }, ms)
    timers.add(id)
  }

  const copyWithFeedback = (text: string, btn: HTMLElement, labelEl: HTMLElement) => {
    Zotero.Utilities.Internal.copyTextToClipboard(text)
    const prev = labelEl.textContent ?? ''
    btn.classList.add('copied')
    labelEl.textContent = t.reportCopied
    schedule(() => {
      if (!btn.isConnected) return
      btn.classList.remove('copied')
      labelEl.textContent = prev
    }, 1500)
  }

  const inlineCopyButton = (value: string): HTMLElement => {
    const btn = h(doc, 'button', { class: 'rd-copy-inline', type: 'button', title: value }, value)
    btn.addEventListener('click', () => copyWithFeedback(value, btn, btn))
    return btn
  }

  const hasDeliverFailure = (): boolean =>
    Boolean(ctx.jobs?.some((j) => j.failure && FAILURES[j.failure.key].phase === 'deliver'))

  const stageSummary = (): { text: string; chip: string } | null => {
    const jobs = ctx.jobs ?? []
    if (!jobs.length) return null
    if (ctx.trigger === 'job' && jobs.length === 1) {
      const j = jobs[0]!
      const key = j.failure?.key
      const text =
        key === 'save' ? t.reportStageSave : key === 'download' ? t.reportStageDownload : t.reportStageFailed
      const chip = j.taskId ? `${j.taskId.slice(0, 8)}…` : ''
      return { text, chip }
    }
    return { text: t.reportStageBatch(jobs.length), chip: `${jobs.length}` }
  }

  const send = async () => {
    if (view.kind === 'sending') return
    inFlight?.abort()
    inFlight = new AbortController()
    view = { kind: 'sending' }
    render()
    try {
      const { id } = await submitDiagnosticReport(payload, inFlight.signal)
      if (win.closed) return
      log(`diagnostic report submitted (${id})`)
      view = { kind: 'success', reportId: id }
      render()
    } catch (e) {
      if (win.closed || inFlight.signal.aborted) return
      log(`diagnostic report upload failed: ${String(e)}`)
      view = { kind: 'offline' }
      render()
    } finally {
      inFlight = null
    }
  }

  const makeCopyBtn = (label: string, text: string, primary = false): HTMLElement => {
    const span = h(doc, 'span', {}, label)
    const btn = h(doc, 'button', { class: `rd-btn${primary ? ' pri' : ''}`, type: 'button' }, copyIcon(doc), span)
    btn.addEventListener('click', () => copyWithFeedback(text, btn, span))
    return btn
  }

  const contactCard = (): HTMLElement => {
    const isZhCN = webLocale() === 'zh-CN'
    let qr: HTMLElement | null = null
    if (isZhCN) {
      const img = h(doc, 'img', {
        class: 'rd-qr',
        src: `${siteURL()}${FEEDBACK_QR_PATH}`,
        alt: t.reportQrAlt,
        width: 76,
        height: 76,
      })
      img.addEventListener('error', () => img.remove())
      qr = img
    }
    return h(
      doc,
      'div',
      { class: 'rd-contact' },
      qr,
      h(
        doc,
        'div',
        { class: 'rd-contact-body' },
        h(doc, 'div', { class: 'rd-contact-title' }, t.reportContactTitle),
        isZhCN ? h(doc, 'div', {}, t.reportWechatLabel, inlineCopyButton(CONTACT_WECHAT)) : null,
        h(doc, 'div', {}, t.reportEmailLabel, inlineCopyButton(CONTACT_EMAIL)),
        !isZhCN
          ? h(
              doc,
              'div',
              {},
              t.reportDiscordLabel,
              h(
                doc,
                'button',
                { class: 'rd-copy-inline', type: 'button', onclick: () => Zotero.launchURL(CONTACT_DISCORD) },
                'discord.gg/Kg96MAqcdr',
              ),
            )
          : null,
      ),
    )
  }

  const offlineBanner = (): HTMLElement => {
    const isZhCN = webLocale() === 'zh-CN'
    return h(
      doc,
      'div',
      { class: 'rd-banner err', role: 'alert' },
      h(
        doc,
        'div',
        { class: 'rd-banner-lead' },
        alertIcon(doc),
        h(
          doc,
          'span',
          {},
          t.reportOfflinePrefix,
          isZhCN ? inlineCopyButton(CONTACT_WECHAT) : inlineCopyButton(CONTACT_EMAIL),
          t.reportOfflineMid,
          isZhCN
            ? inlineCopyButton(CONTACT_EMAIL)
            : h(
                doc,
                'button',
                { class: 'rd-copy-inline', type: 'button', onclick: () => Zotero.launchURL(CONTACT_DISCORD) },
                'Discord',
              ),
          t.reportOfflineSuffix,
        ),
      ),
    )
  }

  const render = () => {
    const isSuccess = view.kind === 'success'
    const isSending = view.kind === 'sending'
    const isOffline = view.kind === 'offline'
    const titleText = isSuccess ? t.reportSentTitle : t.reportTitle
    doc.title = titleText

    const head = h(
      doc,
      'div',
      { class: 'rd-head' },
      h(doc, 'img', { src: 'chrome://cocotranslate/content/icons/coco-32.png', alt: '' }),
      h(doc, 'h1', { class: 'rd-title' }, titleText),
    )

    let bodyChildren: (HTMLElement | null)[]
    let footChildren: (HTMLElement | null)[]

    if (view.kind === 'success') {
      const reportId = view.reportId
      bodyChildren = [
        h(doc, 'div', { class: 'rd-banner ok', role: 'status' }, h(doc, 'div', { class: 'rd-banner-lead' }, checkIcon(doc), h(doc, 'span', {}, t.reportSentLead))),
        h(
          doc,
          'div',
          { class: 'rd-receipt' },
          h(
            doc,
            'div',
            { class: 'rd-receipt-meta' },
            h(doc, 'span', { class: 'rd-receipt-label' }, t.reportReceiptLabel),
            h(doc, 'span', { class: 'rd-receipt-id' }, reportId),
          ),
          makeCopyBtn(t.reportCopyId, reportId, true),
        ),
        contactCard(),
        hasDeliverFailure()
          ? h(
              doc,
              'div',
              { class: 'rd-banner info' },
              h(
                doc,
                'button',
                { class: 'rd-inline-link', type: 'button', onclick: () => void openWebPage(DOC_PAGE) },
                t.reportCloudTip,
                extIcon(doc),
              ),
            )
          : null,
      ]
      footChildren = [
        makeCopyBtn(t.reportCopy, jsonText, false),
        h(
          doc,
          'div',
          { class: 'rd-foot-r' },
          h(doc, 'button', { class: 'rd-btn', type: 'button', onclick: () => win.close() }, t.reportDone),
        ),
      ]
    } else {
      const stage = stageSummary()
      const bytes = utf8ByteLength(jsonText)
      const textarea = h(doc, 'textarea', {
        id: 'rd-preview-ta',
        class: 'rd-textarea',
        readonly: true,
        spellcheck: 'false',
      }) as HTMLTextAreaElement
      textarea.value = jsonText

      bodyChildren = [
        isOffline
          ? offlineBanner()
          : h(doc, 'div', { class: 'rd-privacy' }, shieldIcon(doc), h(doc, 'span', {}, t.reportPrivacy)),
        stage && !isOffline
          ? h(
              doc,
              'div',
              { class: 'rd-banner info' },
              h(
                doc,
                'div',
                { class: 'rd-banner-row' },
                h(doc, 'span', { class: 'rd-stage' }, stage.text),
                stage.chip ? h(doc, 'span', { class: 'rd-task-chip' }, stage.chip) : null,
              ),
              hasDeliverFailure()
                ? h(
                    doc,
                    'button',
                    { class: 'rd-inline-link', type: 'button', onclick: () => void openWebPage(DOC_PAGE) },
                    t.reportCloudTip,
                    extIcon(doc),
                  )
                : null,
            )
          : null,
        h(
          doc,
          'div',
          { class: 'rd-preview-wrap' },
          h(
            doc,
            'div',
            { class: 'rd-preview-bar' },
            h(doc, 'label', { for: 'rd-preview-ta' }, t.reportPreviewLabel),
            h(doc, 'span', { class: 'rd-size' }, `${fmtKB(bytes)} / ${MAX_KB}`),
          ),
          textarea,
        ),
      ]

      footChildren = isOffline
        ? [
            h(
              doc,
              'div',
              { class: 'rd-foot-r' },
              h(doc, 'button', { class: 'rd-btn', type: 'button', onclick: () => win.close() }, t.cancel),
              makeCopyBtn(t.reportCopyDiag, jsonText, true),
            ),
          ]
        : [
            makeCopyBtn(t.reportCopy, jsonText, false),
            h(
              doc,
              'div',
              { class: 'rd-foot-r' },
              h(doc, 'button', { class: 'rd-btn', type: 'button', onclick: () => win.close() }, t.cancel),
              h(
                doc,
                'button',
                { class: 'rd-btn pri', type: 'button', disabled: isSending, onclick: () => void send() },
                isSending ? h(doc, 'span', { class: 'rd-spin', 'aria-hidden': 'true' }) : null,
                h(doc, 'span', {}, isSending ? t.reportSending : t.reportSend),
              ),
            ),
          ]
    }

    root.replaceChildren(head, h(doc, 'div', { class: 'rd-body' }, bodyChildren), h(doc, 'div', { class: 'rd-foot' }, footChildren))
  }

  win.addEventListener(
    'unload',
    () => {
      inFlight?.abort()
      for (const id of timers) clearTimeout(id)
      timers.clear()
      if (current?.win === win) current = null
    },
    { once: true },
  )
  win.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') win.close()
  })

  render()

  return (nextCtx: ReportContext) => {
    inFlight?.abort()
    inFlight = null
    ctx = nextCtx
    payload = collectDiagnosticReport(ctx)
    jsonText = JSON.stringify(payload, null, 2)
    view = { kind: 'preview' }
    render()
  }
}
