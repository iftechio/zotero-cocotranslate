// Unit tests for diagnostic scrubbing and 32 KB payload capping.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { capReportPayload, MAX_REPORT_BYTES, sanitizeString, sanitizeValue, utf8ByteLength } from '../src/diag/sanitize.ts'

test('redacts Windows, macOS, Linux, and file:// paths while normalizing plugin stack frames', () => {
  const ctx = {
    roots: {
      HOME: 'C:\\Users\\张三',
      PROFILE: 'C:\\Users\\张三\\AppData\\Roaming\\Zotero\\Zotero\\Profiles\\abc.default',
      TEMP: 'C:\\Users\\张三\\AppData\\Local\\Temp',
      DATA: 'D:\\ZoteroData',
    },
    titles: ['Dimensionless formulae for penetration depth of concrete target'],
    filenames: ['Li和Chen - 2003 - Dimensionless formulae.pdf'],
  }

  const winErr =
    'Could not write C:\\Users\\张三\\AppData\\Local\\Temp\\cocotranslate-9f2a\\Li和Chen - 2003 - Dimensionless formulae.pdf'
  const scrubbedWin = sanitizeString(winErr, ctx)
  assert.equal(scrubbedWin, 'Could not write <TEMP>\\cocotranslate-9f2a\\<FILENAME>')
  assert.ok(!scrubbedWin.includes('张三'))
  assert.ok(!scrubbedWin.includes('Li和Chen'))

  const fileUri = 'file:///C:/Users/%E5%BC%A0%E4%B8%89/AppData/Local/Temp/file.pdf'
  assert.equal(sanitizeString(fileUri, ctx), '<TEMP>/file.pdf')

  const dataPath = 'D:\\ZoteroData\\storage\\AB12CD34\\Li和Chen - 2003 - Dimensionless formulae.pdf'
  assert.equal(sanitizeString(dataPath, ctx), '<DATA>\\storage\\AB12CD34\\<FILENAME>')

  // Defense-in-depth: even without filenames in ctx, temp output & Zotero storage PDF names are scrubbed
  assert.equal(
    sanitizeString('Could not write /var/folders/x/T/cocotranslate-a1b2/Unlisted Paper - 2026-dual.pdf inside /Users/alice'),
    'Could not write /var/folders/x/T/cocotranslate-a1b2/<FILENAME> inside <HOME>',
  )
  assert.equal(
    sanitizeString('Locked C:\\Users\\bob\\Zotero\\storage\\AB12CD34\\Secret Title.pdf'),
    'Locked <HOME>\\Zotero\\storage\\<KEY>\\<FILENAME>',
  )

  const stack =
    'saveOutput@jar:file:///C:/Users/alice/AppData/Roaming/Zotero/Profiles/xyz/extensions/cocotranslate@cocotranslate.com.xpi!/content/scripts/index.js:1842:11\n' +
    'open@chrome://cocotranslate/content/report.xhtml:42:3'
  assert.equal(sanitizeString(stack, ctx), 'saveOutput@app:///index.js:1842:11\nopen@app:///report.xhtml:42:3')

  assert.equal(sanitizeString('/Users/alice/Zotero/storage/1234/paper.pdf'), '<HOME>/Zotero/storage/1234/paper.pdf')
  assert.equal(sanitizeString('/home/bob/.zotero/log.txt'), '<HOME>/.zotero/log.txt')
  assert.equal(sanitizeString('C:\\\\Users\\\\carol\\\\Desktop\\\\doc.pdf'), '<HOME>\\\\Desktop\\\\doc.pdf')
})

test('strips signed URL queries, Bearer tokens, JWTs, and paper titles/filenames', () => {
  const ctx = {
    titles: ['Dimensionless formulae for penetration depth', 'Hi'],
    filenames: ['秘密论文.pdf'],
  }

  const ossUrl =
    'https://coco-pdf.oss-cn-hangzhou.aliyuncs.com/results/task1/dual.pdf?OSSAccessKeyId=LTAI123&Expires=1800000000&Signature=abc%2Bdef&response-content-disposition=attachment%3Bfilename%3D%E7%A7%98%E5%AF%86%E8%AE%BA%E6%96%87.pdf'
  const scrubbedUrl = sanitizeString(`fetch failed: ${ossUrl}`, ctx)
  assert.equal(
    scrubbedUrl,
    'fetch failed: https://coco-pdf.oss-cn-hangzhou.aliyuncs.com/results/task1/dual.pdf?<REDACTED>',
  )
  assert.ok(!scrubbedUrl.includes('LTAI123'))
  assert.ok(!scrubbedUrl.includes('Signature'))

  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
  assert.equal(sanitizeString(`Authorization: Bearer ${jwt}`), 'Authorization: Bearer <REDACTED>')
  assert.equal(sanitizeString(`token=${jwt}`), 'token=<REDACTED>')

  // Titles/filenames >= 4 chars are scrubbed, but very short strings (< 4 chars) are not blindly replaced.
  const msg = sanitizeString('Failed on Dimensionless formulae for penetration depth (秘密论文.pdf) Hi there', ctx)
  assert.equal(msg, 'Failed on <TITLE> (<FILENAME>) Hi there')
})

test('sanitizeValue scrubs nested objects and arrays', () => {
  const scrubbed = sanitizeValue(
    {
      message: 'err at /Users/jane/Zotero/a.pdf',
      logs: ['https://example.com/dl?token=secret123'],
      count: 3,
      ok: false,
    },
    { filenames: ['a.pdf'] },
  )
  assert.deepEqual(scrubbed, {
    message: 'err at <HOME>/Zotero/<FILENAME>',
    logs: ['https://example.com/dl?<REDACTED>'],
    count: 3,
    ok: false,
  })
})

test('capReportPayload trims oldest logs first and never exceeds 32 KB', () => {
  const big = {
    schema: 'zotero-diag/v1',
    description: 'x'.repeat(1000),
    job: {
      error: {
        message: 'boom',
        stack: 'at fn@app:///index.js:1:1\n'.repeat(200),
      },
    },
    recentLogs: Array.from({ length: 200 }, (_, i) => `04:00:${String(i).padStart(2, '0')} ${'a'.repeat(250)}`),
    recentPluginErrors: Array.from({ length: 20 }, (_, i) => `err-${i}: ${'b'.repeat(400)}`),
  }
  assert.ok(utf8ByteLength(JSON.stringify(big, null, 2)) > MAX_REPORT_BYTES)

  const capped = capReportPayload(big, MAX_REPORT_BYTES)
  assert.ok(utf8ByteLength(JSON.stringify(capped, null, 2)) <= MAX_REPORT_BYTES)
  // Oldest logs were dropped first; newest log should survive.
  assert.ok(capped.recentLogs.length < big.recentLogs.length)
  if (capped.recentLogs.length > 0) {
    assert.equal(capped.recentLogs[capped.recentLogs.length - 1], big.recentLogs[big.recentLogs.length - 1])
  }
})
