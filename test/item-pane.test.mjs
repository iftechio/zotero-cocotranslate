// Guard tests for ItemPaneManager lifecycle callbacks (undefined item, RSS feed items, notes).
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { registerItemPane, shows } from '../src/ui/item-pane.ts'

test('item-pane safely ignores undefined/null items and RSS feed items without logging errors', () => {
  const errors = []
  let section = null
  globalThis.Zotero = {
    logError: (e) => errors.push(e),
    Prefs: {
      get: () => undefined,
      set: () => {},
      clear: () => {},
      registerObserver: () => Symbol('pref'),
      unregisterObserver: () => {},
    },
    ItemPaneManager: {
      registerSection: (opts) => {
        section = opts
        return opts.paneID
      },
      unregisterSection: () => true,
    },
    Notifier: {
      registerObserver: () => 'obs-1',
      unregisterObserver: () => {},
    },
  }

  try {
    const makeItem = (itemType, extra = {}) => ({
      isRegularItem: () => itemType === 'journalArticle',
      isAttachment: () => itemType === 'attachment',
      isPDFAttachment: () => itemType === 'attachment' && extra.contentType === 'application/pdf',
      isFeedItem: Boolean(extra.isFeedItem),
    })

    const pdfAtt = makeItem('attachment', { contentType: 'application/pdf' })
    const htmlAtt = makeItem('attachment', { contentType: 'text/html' })
    const regular = makeItem('journalArticle')
    const note = makeItem('note')
    const feedItem = makeItem('journalArticle', { isFeedItem: true })

    assert.equal(shows(undefined), false)
    assert.equal(shows(null), false)
    assert.equal(shows(pdfAtt), true)
    assert.equal(shows(htmlAtt), false)
    assert.equal(shows(regular), true)
    assert.equal(shows(note), false)
    assert.equal(shows(feedItem), false)

    const cleanup = registerItemPane()
    assert.ok(section)

    let enabled = true
    let cleared = 0
    const body = { replaceChildren: () => { cleared++ } }
    section.onInit({ body, item: undefined, refresh: async () => {}, setEnabled: (v) => { enabled = v } })
    assert.equal(enabled, false)

    section.onRender({ doc: {}, body, item: undefined })
    section.onRender({ doc: {}, body, item: feedItem })
    assert.equal(cleared, 2)
    assert.equal(errors.length, 0)

    cleanup()
  } finally {
    delete globalThis.Zotero
  }
})
