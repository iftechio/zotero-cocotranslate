// Unit tests for diagnostic ring buffer, report builder, failure stages, retry strategy,
// filename sanitization, and locale copy invariants.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { clearLogs, getRecentLogs, pushLog } from '../src/diag/log-buffer.ts'
import { buildDiagnosticPayload } from '../src/diag/report.ts'
import { en } from '../src/i18n/en.ts'
import { ja } from '../src/i18n/ja.ts'
import { ko } from '../src/i18n/ko.ts'
import { zhCN } from '../src/i18n/zh-CN.ts'
import { zhHK } from '../src/i18n/zh-HK.ts'
import { zhTW } from '../src/i18n/zh-TW.ts'
import { FAILURES, isReportableFailure, retryStrategyFor } from '../src/translate/errors.ts'
import { extractErrorInfo } from '../src/translate/jobs.ts'

test('log ring buffer caps at 80 lines, flattens newlines, and clips long lines', () => {
  clearLogs()
  for (let i = 0; i < 95; i++) {
    pushLog(`line ${i}\nsecond`, new Date(Date.UTC(2026, 11, 24, 4, 0, i % 60)))
  }
  const logs = getRecentLogs()
  assert.equal(logs.length, 80)
  assert.ok(logs[0].includes('line 15 second'))
  assert.ok(logs[79].includes('line 94 second'))

  pushLog('z'.repeat(400), new Date(Date.UTC(2026, 11, 24, 4, 1, 0)))
  const latest = getRecentLogs().at(-1)
  assert.equal(latest.length, 300)
  assert.ok(latest.endsWith('…'))
  clearLogs()
})

test('failure phases, reportability, and retry strategies avoid double-charging completed tasks', () => {
  assert.equal(FAILURES.save.phase, 'deliver')
  assert.equal(FAILURES.save.act, 'web')
  assert.equal(FAILURES.save.retry, undefined)
  assert.equal(isReportableFailure({ key: 'save', facts: {} }), true)

  assert.equal(FAILURES.download.phase, 'deliver')
  assert.equal(FAILURES.download.act, 'web')
  assert.equal(FAILURES.download.retry, true)
  assert.equal(isReportableFailure({ key: 'download', facts: {} }), true)

  assert.equal(isReportableFailure({ key: 'internal', facts: {} }), true)
  assert.equal(isReportableFailure({ key: 'quota', facts: {} }), false)
  assert.equal(isReportableFailure({ key: 'scan', facts: {} }), false)
  assert.equal(isReportableFailure({ key: 'auth', facts: {} }), false)

  // download/save failure on a completed task must resume delivery, never call /retry or start fresh
  assert.equal(
    retryStrategyFor({ taskId: 'task-1', stage: 'fail', failure: { key: 'download', facts: {} }, retries: 0, maxRetries: 3 }),
    'deliver',
  )
  assert.equal(
    retryStrategyFor({ taskId: 'task-1', stage: 'fail', failure: { key: 'save', facts: {} }, retries: 3, maxRetries: 3 }),
    'deliver',
  )
  assert.equal(
    retryStrategyFor({ taskId: 'task-1', stage: 'fail', failure: { key: 'internal', facts: {} }, retries: 1, maxRetries: 3 }),
    'server',
  )
  assert.equal(
    retryStrategyFor({ taskId: 'task-1', stage: 'fail', failure: { key: 'internal', facts: {} }, retries: 3, maxRetries: 3 }),
    'fresh',
  )
  assert.equal(
    retryStrategyFor({ reusedFrom: 'task-old', stage: 'fail', failure: { key: 'download', facts: {} }, retries: 0, maxRetries: 3 }),
    'reuse',
  )
})

test('buildDiagnosticPayload produces admin-compatible schema with zero PII leaks', () => {
  const job = {
    id: 'job1',
    pdfID: 412,
    title: 'Dimensionless formulae for penetration depth of concrete target',
    filename: 'Li和Chen - 2003 - Dimensionless formulae.pdf',
    fileSizeBytes: 377465,
    standalone: false,
    mode: 'dual',
    lang: 'zh-CN',
    model: 'gpt-6-luna',
    stage: 'fail',
    fraction: 1,
    taskId: '2c82a5b0-aba4-4c8d-b2ce-fc1aa31cd32d',
    failure: { key: 'save', facts: {} },
    retries: 0,
    maxRetries: 3,
    offline: false,
    confirmCancel: false,
    diagnostic: {
      stage: 'save',
      failureKey: 'save',
      taskCompleted: true,
      fileSizeBytes: 377465,
      filenameLen: 44,
      filenameHasNonAscii: true,
      libraryType: 'user',
      libraryEditable: true,
      hasParentItem: true,
      error: {
        name: 'NotAllowedError',
        code: null,
        httpStatus: null,
        targetHost: null,
        message: 'Could not write C:\\Users\\张三\\AppData\\Local\\Temp\\cocotranslate-ab12\\Li和Chen - 2003 - Dimensionless formulae.pdf',
        stack: 'saveOutput@jar:file:///C:/Users/张三/Zotero/extensions/coco.xpi!/content/scripts/index.js:1842:11',
      },
    },
  }

  const payload = buildDiagnosticPayload({
    trigger: 'job',
    jobs: [job],
    accountId: 'cmy11kysw09gq3601astm6bf3',
    env: {
      pluginVersion: '1.1.2',
      zoteroVersion: '8.0.1',
      os: 'WINNT',
      locale: 'zh-CN',
      webLocale: 'zh-CN',
      siteOrigin: 'https://cocotranslate.com',
      signedIn: true,
    },
    recentLogs: [
      '04:32:57 fetch failed https://coco-pdf.oss-cn-hangzhou.aliyuncs.com/x.pdf?Signature=topsecret',
    ],
    recentPluginErrors: ['cocotranslate error for Dimensionless formulae for penetration depth of concrete target'],
    sanitizeCtx: {
      roots: { HOME: 'C:\\Users\\张三', TEMP: 'C:\\Users\\张三\\AppData\\Local\\Temp' },
      titles: [job.title],
      filenames: [job.filename],
    },
    now: new Date('2026-12-24T04:32:57.120Z'),
  })

  assert.equal(payload.schema, 'zotero-diag/v1')
  assert.equal(payload.source, 'zotero-plugin')
  assert.equal(payload.userInfo?.id, 'cmy11kysw09gq3601astm6bf3')
  assert.equal(payload.message, '[Zotero 1.1.2] save: NotAllowedError (task 2c82a5b0)')
  assert.ok(payload.description.includes('2c82a5b0-aba4-4c8d-b2ce-fc1aa31cd32d'))
  assert.ok(payload.description.includes('zotero-plugin'))
  assert.equal(payload.job?.taskCompleted, true)
  assert.equal(payload.job?.error?.stack, 'saveOutput@app:///index.js:1842:11')

  const serialized = JSON.stringify(payload)
  assert.ok(!serialized.includes('张三'))
  assert.ok(!serialized.includes('Li和Chen'))
  assert.ok(!serialized.includes('Dimensionless formulae'))
  assert.ok(!serialized.includes('topsecret'))
})

test('extractErrorInfo preserves name, code/result, and stack for cross-compartment errors', () => {
  const foreignDomErr = {
    name: 'NotAllowedError',
    message: 'Could not write temp file',
    result: 0x80520015,
    stack: 'saveOutput@app:///index.js:100:5',
  }
  const info = extractErrorInfo(foreignDomErr)
  assert.equal(info.name, 'NotAllowedError')
  assert.equal(info.code, String(0x80520015))
  assert.equal(info.message, 'Could not write temp file')
  assert.equal(info.stack, 'saveOutput@app:///index.js:100:5')
})

test('no locale catalog mentions 客服', () => {
  for (const [name, catalog] of Object.entries({ zhCN, zhTW, zhHK, en, ja, ko })) {
    for (const [key, val] of Object.entries(catalog)) {
      const sample = typeof val === 'function' ? String(val('x', 'y', 'z', 'w')) : String(val)
      assert.ok(!sample.includes('客服'), `${name}.${key} should not contain 客服: ${sample}`)
    }
  }
})
