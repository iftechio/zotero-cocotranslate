// Unit tests for OSS proxy upload/download fallback predicates, diagnostics, and binary/multipart HTTP helpers.
import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'

import { ApiError, downloadBinary, uploadMultipart } from '../src/api/http.ts'
import { LoginRequired } from '../src/auth/session.ts'
import { extractErrorInfo, shouldFallbackDownload, shouldFallbackUpload } from '../src/translate/jobs.ts'
import { UploadError } from '../src/translate/upload.ts'

test('shouldFallbackUpload triggers only on OSS network errors or unavailable intent endpoints', () => {
  assert.equal(
    shouldFallbackUpload(new UploadError('PUT network error', { network: true, targetHost: 'coco-pdf.oss-cn-hangzhou.aliyuncs.com', httpStatus: 0 })),
    true,
  )
  assert.equal(
    shouldFallbackUpload(new UploadError('PUT 403', { expired: true, targetHost: 'coco-pdf.oss-cn-hangzhou.aliyuncs.com', httpStatus: 403 })),
    false,
  )
  assert.equal(shouldFallbackUpload(new ApiError(404, 'NOT_FOUND', 'missing')), true)
  assert.equal(shouldFallbackUpload(new ApiError(503, 'SERVICE_UNAVAILABLE', 'busy')), true)
  assert.equal(shouldFallbackUpload(new ApiError(0, 'NETWORK_ERROR', 'api unreachable')), false)
  assert.equal(shouldFallbackUpload(new ApiError(402, 'QUOTA_EXCEEDED', 'no quota')), false)
  assert.equal(shouldFallbackUpload(new ApiError(413, 'FILE_TOO_LARGE', 'too big')), false)
})

test('shouldFallbackDownload triggers only when OSS fetch failed after signing succeeded', () => {
  assert.equal(shouldFallbackDownload(new TypeError('Failed to fetch'), true), true)
  assert.equal(shouldFallbackDownload(new TypeError('Failed to fetch'), false), false)
  assert.equal(shouldFallbackDownload(new ApiError(0, 'NETWORK_ERROR', 'api down'), true), false)
  assert.equal(shouldFallbackDownload(new LoginRequired(), true), false)
})

test('extractErrorInfo preserves UploadError targetHost and httpStatus for diagnostics', () => {
  const err = new UploadError('PUT network error', {
    network: true,
    targetHost: 'coco-pdf.oss-cn-hangzhou.aliyuncs.com',
    httpStatus: 0,
  })
  const info = extractErrorInfo(err)
  assert.equal(info.name, 'UploadError')
  assert.equal(info.targetHost, 'coco-pdf.oss-cn-hangzhou.aliyuncs.com')
  assert.equal(info.httpStatus, 0)
  assert.equal(info.message, 'PUT network error')
})

test('downloadBinary fetches authenticated PDF stream and surfaces structured ApiErrors', async () => {
  const pdfBytes = Buffer.from('%PDF-1.7\nhello')
  const server = http.createServer((req, res) => {
    if (req.url === '/api/v1/pdf/task/t1/download/dual/file') {
      assert.equal(req.headers.authorization, 'Bearer tok-1')
      assert.equal(req.headers['x-app-id'], 'ZOTERO')
      assert.equal(req.headers['x-app-version'], '1.2.1')
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="paper-dual.pdf"; filename*=UTF-8''paper-dual.pdf`,
      })
      res.end(pdfBytes)
      return
    }
    if (req.url === '/api/v1/pdf/task/t1/download/mono/file') {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: false, error: { code: 'UNAUTHORIZED', message: 'expired' } }))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ success: false, error: { code: 'NOT_FOUND', message: 'gone' } }))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const cfg = { baseURL: `http://127.0.0.1:${port}`, appVersion: '1.2.1' }

  try {
    const ok = await downloadBinary(cfg, '/api/v1/pdf/task/t1/download/dual/file', { token: 'tok-1' })
    assert.deepEqual(Buffer.from(ok.bytes), pdfBytes)
    assert.ok(ok.contentDisposition?.includes('paper-dual.pdf'))

    await assert.rejects(
      () => downloadBinary(cfg, '/api/v1/pdf/task/t1/download/mono/file', { token: 'bad' }),
      (e) => e instanceof ApiError && e.status === 401 && e.code === 'UNAUTHORIZED',
    )
    await assert.rejects(
      () => downloadBinary(cfg, '/api/v1/pdf/task/missing/download/dual/file', { token: 'tok-1' }),
      (e) => e instanceof ApiError && e.status === 404 && e.code === 'NOT_FOUND',
    )
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test('uploadMultipart posts file and config via XHR with auth headers and parses JSON envelopes', async () => {
  const prevXHR = globalThis.XMLHttpRequest
  const prevFormData = globalThis.FormData
  const sent = { method: '', url: '', headers: {}, body: null }

  class FakeXHR {
    status = 201
    statusText = 'Created'
    responseText = JSON.stringify({ success: true, data: { id: 'task-proxy-1', status: 'PENDING' } })
    timeout = 0
    upload = { onprogress: null }
    onload = null
    onerror = null
    ontimeout = null
    onabort = null

    open(method, url) {
      sent.method = method
      sent.url = url
    }
    setRequestHeader(k, v) {
      sent.headers[k] = v
    }
    abort() {}
    send(body) {
      sent.body = body
      this.upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 10 })
      queueMicrotask(() => this.onload?.())
    }
  }

  globalThis.XMLHttpRequest = FakeXHR
  // Simulate Zotero bootstrap sandbox where FormData is not a global.
  globalThis.FormData = undefined
  try {
    const progresses = []
    const cfgJson = JSON.stringify({ sourceLang: 'auto', targetLang: 'zh-CN', model: 'm' })
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
    const task = await uploadMultipart(
      { baseURL: 'https://cocotranslate.com', appVersion: '1.2.1' },
      '/api/v1/pdf/upload',
      {
        file: pdfBytes,
        filename: '论文-test.pdf',
        fields: { config: cfgJson },
        token: 'tok-xyz',
        onProgress: (f) => progresses.push(f),
      },
    )
    assert.equal(sent.method, 'POST')
    assert.equal(sent.url, 'https://cocotranslate.com/api/v1/pdf/upload')
    assert.equal(sent.headers.Authorization, 'Bearer tok-xyz')
    assert.equal(sent.headers['X-App-Id'], 'ZOTERO')
    assert.match(sent.headers['Content-Type'], /^multipart\/form-data; boundary=----CocoTranslate/)
    assert.ok(sent.body instanceof Uint8Array)
    const bodyText = Buffer.from(sent.body).toString('utf8')
    assert.ok(bodyText.includes('name="config"'))
    assert.ok(bodyText.includes(cfgJson))
    assert.ok(bodyText.includes('name="file"'))
    assert.ok(bodyText.includes(`filename*=UTF-8''${encodeURIComponent('论文-test.pdf')}`))
    assert.ok(bodyText.includes('Content-Type: application/pdf'))
    assert.ok(Buffer.from(sent.body).includes(Buffer.from(pdfBytes)))
    assert.equal(progresses[0], 0.5)
    assert.deepEqual(task, { id: 'task-proxy-1', status: 'PENDING' })
  } finally {
    globalThis.XMLHttpRequest = prevXHR
    globalThis.FormData = prevFormData
  }
})
