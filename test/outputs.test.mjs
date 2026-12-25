// Compatibility tests for attachment-linking plugins (Zotero Attanger, ZotMoov, Zotero converters).
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  existingOutput,
  outputsOf,
  pickReplacement,
  rememberItem,
  resetOutputCachesForTest,
  resolveCurrentItem,
  saveOutput,
  watchOutputReplacements,
} from '../src/translate/outputs.ts'

function createMockZotero() {
  const prefs = new Map()
  const items = new Map()
  const observers = new Map()
  const errors = []
  const logs = []
  let nextObserver = 1

  const makeItem = (opts) => {
    const tags = [...(opts.tags ?? [])].map((tag) => (typeof tag === 'string' ? { tag, type: 0 } : tag))
    const item = {
      id: opts.id,
      key: opts.key,
      libraryID: opts.libraryID ?? 1,
      parentItemID: opts.parentItemID ?? false,
      parentID: opts.parentItemID ?? false,
      itemType: opts.itemType ?? 'attachment',
      attachmentContentType: opts.attachmentContentType ?? 'application/pdf',
      attachmentFilename: opts.attachmentFilename ?? opts.title ?? 'paper.pdf',
      dateAdded: opts.dateAdded ?? '2026-12-25 08:00:00',
      deleted: opts.deleted ?? false,
      _attachments: opts.attachments ?? [],
      _collections: opts.collections ?? [],
      _title: opts.title ?? opts.attachmentFilename ?? 'paper.pdf',
      isRegularItem: () => (opts.itemType ?? 'attachment') === 'journalArticle',
      isNote: () => (opts.itemType ?? 'attachment') === 'note',
      isAttachment: () => (opts.itemType ?? 'attachment') === 'attachment',
      isPDFAttachment: () =>
        (opts.itemType ?? 'attachment') === 'attachment' &&
        (opts.attachmentContentType ?? 'application/pdf') === 'application/pdf',
      isFileAttachment: () => (opts.itemType ?? 'attachment') === 'attachment',
      getField: () => item._title,
      getDisplayTitle: () => item._title,
      getAttachments: () => [...item._attachments],
      getCollections: () => [...item._collections],
      getFilePathAsync: async () => `/tmp/${item.attachmentFilename}`,
      getTags: () => tags.map((t) => ({ ...t })),
      addTag: (tag, type = 0) => {
        if (!tags.some((t) => t.tag === tag)) tags.push({ tag, type })
        return true
      },
      setField: (_f, v) => {
        item._title = v
      },
      saveTx: opts.saveTx
        ? async () => opts.saveTx(item)
        : async () => {
            if (!items.has(item.id)) {
              throw new Error(
                `Error(s) encountered during statement execution: FOREIGN KEY constraint failed [QUERY: INSERT OR REPLACE INTO itemTags (itemID, tagID, type) VALUES (?, ?, ?)] [PARAMS: ${item.id}, 907, 0] [ERROR: FOREIGN KEY constraint failed]`,
              )
            }
          },
      getBestAttachments: async () => [],
      getAnnotations: () => [],
    }
    return item
  }

  const addItem = (item) => {
    items.set(item.id, item)
    if (item.parentItemID) {
      const parent = items.get(item.parentItemID)
      if (parent && !parent._attachments.includes(item.id)) parent._attachments.push(item.id)
    }
    return item
  }

  const eraseItem = (item) => {
    items.delete(item.id)
    if (item.parentItemID) {
      const parent = items.get(item.parentItemID)
      if (parent) parent._attachments = parent._attachments.filter((id) => id !== item.id)
    }
  }

  const emit = (event, type, ids, extraData = {}) => {
    for (const obs of [...observers.values()]) {
      if (obs.types.includes(type)) obs.observer.notify(event, type, ids, extraData)
    }
  }

  const ZoteroMock = {
    debug: (m) => logs.push(m),
    logError: (e) => errors.push(e),
    Prefs: {
      get: (k) => prefs.get(k),
      set: (k, v) => prefs.set(k, v),
      clear: (k) => prefs.delete(k),
      registerObserver: () => Symbol('pref'),
      unregisterObserver: () => {},
    },
    Items: {
      get: (id) => items.get(id) ?? false,
      getAsync: async (id) => items.get(id) ?? false,
      getByLibraryAndKey: (libraryID, key) => {
        for (const item of items.values()) {
          if (item.libraryID === libraryID && item.key === key) return item
        }
        return false
      },
      trashTx: async () => {},
    },
    Attachments: {
      importFromFile: async () => {
        throw new Error('importFromFile stub not configured')
      },
    },
    Notifier: {
      registerObserver: (observer, types) => {
        const id = `obs-${nextObserver++}`
        observers.set(id, { observer, types })
        return id
      },
      unregisterObserver: (id) => {
        observers.delete(id)
      },
    },
  }

  const IOUtilsMock = {
    makeDirectory: async () => {},
    write: async () => 0,
    remove: async () => {},
  }

  const PathUtilsMock = {
    tempDir: '/tmp',
    join: (...parts) => parts.join('/'),
  }

  return {
    ZoteroMock,
    errors,
    makeItem,
    addItem,
    eraseItem,
    emit,
    install() {
      globalThis.Zotero = ZoteroMock
      globalThis.IOUtils = IOUtilsMock
      globalThis.PathUtils = PathUtilsMock
      resetOutputCachesForTest()
    },
    uninstall() {
      resetOutputCachesForTest()
      delete globalThis.Zotero
      delete globalThis.IOUtils
      delete globalThis.PathUtils
    },
  }
}

test('pickReplacement matches by dateAdded across renames and standalone recognition without false positives', () => {
  const old = {
    id: 2151,
    ref: '1/OLDKEY',
    libraryID: 1,
    parentItemID: 100,
    dateAdded: '2026-12-25 08:10:00',
    title: 'Paper-dual.pdf',
  }

  const renamed = {
    id: 2152,
    ref: '1/NEWKEY',
    libraryID: 1,
    parentItemID: 100,
    dateAdded: '2026-12-25 08:10:00',
    title: 'Paper_1.pdf',
  }
  const unrelated = {
    id: 2153,
    ref: '1/OTHER',
    libraryID: 1,
    parentItemID: 100,
    dateAdded: '2026-12-25 08:10:05',
    title: 'Another.pdf',
  }

  assert.equal(pickReplacement(old, [unrelated, renamed])?.id, 2152)

  // Standalone PDF recognized into a new parent before Attanger converts it
  const standaloneOld = { ...old, parentItemID: false }
  const recognizedLinked = { ...renamed, parentItemID: 555 }
  assert.equal(pickReplacement(standaloneOld, [recognizedLinked])?.id, 2152)

  // Strict mode (global watcher) never matches unrelated dateAdded
  assert.equal(pickReplacement(old, [unrelated], { allowParentFallback: false }), null)

  // Import-scoped fallback matches same parent when a mover did not preserve dateAdded
  assert.equal(pickReplacement(old, [unrelated], { allowParentFallback: true })?.id, 2153)

  // Excluded refs (source PDF or already-claimed outputs) are skipped
  assert.equal(pickReplacement(old, [renamed], { excludeRefs: new Set(['1/NEWKEY']) }), null)
})

test('saveOutput recovers when Attanger replaces and erases the stored attachment during importFromFile', async () => {
  const env = createMockZotero()
  env.install()
  try {
    const parent = env.addItem(env.makeItem({ id: 100, key: 'PARENT1', itemType: 'journalArticle' }))
    const srcPdf = env.addItem(env.makeItem({ id: 200, key: 'SRCPDF1', parentItemID: parent.id, title: 'Sample-2026.pdf' }))

    env.ZoteroMock.Attachments.importFromFile = async () => {
      const stored = env.addItem(
        env.makeItem({
          id: 2151,
          key: 'STORED1',
          parentItemID: parent.id,
          dateAdded: '2026-12-25 08:12:00',
          title: 'Sample-2026-dual.pdf',
        }),
      )
      env.emit('add', 'item', [stored.id])

      const linked = env.addItem(
        env.makeItem({
          id: 2152,
          key: 'LINKED1',
          parentItemID: parent.id,
          dateAdded: '2026-12-25 08:12:00',
          title: 'Sample-2026_1.pdf',
        }),
      )
      env.emit('add', 'item', [linked.id])
      env.eraseItem(stored)
      env.emit('delete', 'item', [stored.id], { [stored.id]: { libraryID: 1, key: 'STORED1' } })

      return stored
    }

    const saved = await saveOutput(srcPdf, 'Sample-2026-dual.pdf', new Uint8Array([37, 80, 68, 70]), {
      mode: 'dual',
      lang: 'zh-CN',
      model: 'gpt-6-luna',
      taskId: 'task-1',
    })

    assert.equal(saved.id, 2152)
    assert.equal(saved.key, 'LINKED1')
    assert.ok(saved.getTags().some((tag) => tag.tag === '椰子译文'))
    assert.equal(existingOutput(srcPdf, 'dual', 'zh-CN')?.id, 2152)
    assert.equal(env.errors.length, 0)
  } finally {
    env.uninstall()
  }
})

test('saveOutput recovers when attachment is erased right as tag saveTx runs, and tolerates non-fatal tag failures', async () => {
  const env = createMockZotero()
  env.install()
  try {
    const parent = env.addItem(env.makeItem({ id: 100, key: 'PARENT1', itemType: 'journalArticle' }))
    const srcPdf = env.addItem(env.makeItem({ id: 200, key: 'SRCPDF1', parentItemID: parent.id, title: 'Paper.pdf' }))

    env.ZoteroMock.Attachments.importFromFile = async () => {
      const stored = env.addItem(
        env.makeItem({
          id: 3001,
          key: 'STORED2',
          parentItemID: parent.id,
          dateAdded: '2026-12-25 08:15:00',
          title: 'Paper-dual.pdf',
          saveTx: async (self) => {
            const linked = env.addItem(
              env.makeItem({
                id: 3002,
                key: 'LINKED2',
                parentItemID: parent.id,
                dateAdded: '2026-12-25 08:15:00',
                title: 'Paper_1.pdf',
              }),
            )
            env.emit('add', 'item', [linked.id])
            env.eraseItem(self)
            env.emit('delete', 'item', [self.id], { [self.id]: { libraryID: 1, key: 'STORED2' } })
            throw new Error('FOREIGN KEY constraint failed')
          },
        }),
      )
      env.emit('add', 'item', [stored.id])
      return stored
    }

    const saved = await saveOutput(srcPdf, 'Paper-dual.pdf', new Uint8Array([1, 2, 3]), {
      mode: 'dual',
      lang: 'zh-CN',
      model: 'gpt-6-luna',
      taskId: 'task-2',
    })
    assert.equal(saved.id, 3002)
    assert.ok(saved.getTags().some((tag) => tag.tag === '椰子译文'))
    assert.equal(existingOutput(srcPdf, 'dual', 'zh-CN')?.id, 3002)

    env.ZoteroMock.Attachments.importFromFile = async () => {
      const stored = env.addItem(
        env.makeItem({
          id: 3010,
          key: 'STORED3',
          parentItemID: parent.id,
          dateAdded: '2026-12-25 08:16:00',
          title: 'Paper-mono.pdf',
          saveTx: async () => {
            throw new Error('transient tag DB error')
          },
        }),
      )
      env.emit('add', 'item', [stored.id])
      return stored
    }

    const mono = await saveOutput(srcPdf, 'Paper-mono.pdf', new Uint8Array([1, 2, 3]), {
      mode: 'mono',
      lang: 'zh-CN',
      model: 'gpt-6-luna',
      taskId: 'task-2',
    })
    assert.equal(mono.id, 3010)
    assert.equal(existingOutput(srcPdf, 'mono', 'zh-CN')?.id, 3010)
  } finally {
    env.uninstall()
  }
})

test('watchOutputReplacements migrates outputs, source PDFs, and tracked jobs after Attanger/ZotMoov conversion', async () => {
  const env = createMockZotero()
  env.install()
  const replacedEvents = []
  const trackedJobIds = new Set()
  const stop = watchOutputReplacements({
    isTrackedId: (id) => trackedJobIds.has(id),
    onReplaced: (oldID, rep) => replacedEvents.push([oldID, rep.id]),
  })
  try {
    const parent = env.addItem(env.makeItem({ id: 100, key: 'PARENT1', itemType: 'journalArticle' }))
    const srcPdf = env.addItem(
      env.makeItem({ id: 200, key: 'SRCOLD', parentItemID: parent.id, dateAdded: '2026-12-25 08:00:00', title: 'Orig.pdf' }),
    )
    rememberItem(srcPdf)
    trackedJobIds.add(srcPdf.id)

    env.ZoteroMock.Attachments.importFromFile = async () => {
      const stored = env.addItem(
        env.makeItem({
          id: 4001,
          key: 'OUTOLD',
          parentItemID: parent.id,
          dateAdded: '2026-12-25 08:20:00',
          title: 'Orig-dual.pdf',
        }),
      )
      env.emit('add', 'item', [stored.id])
      return stored
    }

    const out = await saveOutput(srcPdf, 'Orig-dual.pdf', new Uint8Array([1, 2, 3]), {
      mode: 'dual',
      lang: 'zh-CN',
      model: 'gpt-6-luna',
      taskId: 'task-3',
    })
    assert.equal(out.id, 4001)
    assert.equal(existingOutput(srcPdf, 'dual', 'zh-CN')?.id, 4001)

    const outLinked = env.addItem(
      env.makeItem({
        id: 4002,
        key: 'OUTNEW',
        parentItemID: parent.id,
        dateAdded: '2026-12-25 08:20:00',
        title: 'Orig_1.pdf',
        tags: ['椰子译文'],
      }),
    )
    env.emit('add', 'item', [outLinked.id])
    env.eraseItem(out)
    env.emit('delete', 'item', [out.id], { [out.id]: { libraryID: 1, key: 'OUTOLD' } })

    assert.equal(existingOutput(srcPdf, 'dual', 'zh-CN')?.id, 4002)
    assert.equal(resolveCurrentItem(out).id, 4002)
    assert.deepEqual(replacedEvents, [[4001, 4002]])

    const srcLinked = env.addItem(
      env.makeItem({
        id: 201,
        key: 'SRCNEW',
        parentItemID: parent.id,
        dateAdded: '2026-12-25 08:00:00',
        title: 'Orig.pdf',
      }),
    )
    env.emit('add', 'item', [srcLinked.id])
    env.eraseItem(srcPdf)
    env.emit('delete', 'item', [srcPdf.id], { [srcPdf.id]: { libraryID: 1, key: 'SRCOLD' } })

    assert.equal(outputsOf(srcLinked).length, 1)
    assert.equal(outputsOf(srcLinked)[0]?.item.id, 4002)
    assert.deepEqual(replacedEvents, [
      [4001, 4002],
      [200, 201],
    ])

    // Genuine permanent deletion with an unrelated newly-added PDF must NOT migrate
    const unrelated = env.addItem(
      env.makeItem({
        id: 4999,
        key: 'UNREL1',
        parentItemID: parent.id,
        dateAdded: '2026-12-25 08:30:00',
        title: 'Supplemental.pdf',
      }),
    )
    env.emit('add', 'item', [unrelated.id])
    env.eraseItem(outLinked)
    env.emit('delete', 'item', [outLinked.id], { [outLinked.id]: { libraryID: 1, key: 'OUTNEW' } })

    assert.equal(outputsOf(srcLinked).length, 0)
    assert.equal(replacedEvents.length, 2)
  } finally {
    stop()
    env.uninstall()
  }
})
