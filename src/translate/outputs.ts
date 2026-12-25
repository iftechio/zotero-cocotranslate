// Translated PDFs saved back into Zotero, and which attachment came from which source.
//
// The source of each translation is kept in a plugin pref keyed by library and item key. It does not
// sync between computers yet; the 椰子译文 tag and the -dual / -mono file name still mark them.
//
// Attachment-linking plugins (Zotero Attanger, ZotMoov) and Zotero's own stored/linked converters
// replace a stored attachment by creating a new item (new id & key, same dateAdded) and erasing the
// original. Both `saveOutput()` and `watchOutputReplacements()` follow those replacements so
// tagging never hits FOREIGN KEY errors on an erased row and tracked outputs stay linked.
import { OUTPUT_TAGS, t } from '../i18n/index.ts'
import type { Mode, TaskGlossary } from '../api/pdf.ts'
import { log, pref, setPref } from '../env.ts'
import { randomToken } from '../auth/pkce.ts'
import { safeFilename } from './filename.ts'


export interface OutputMeta {
  /** `<libraryID>/<key>` of the source PDF attachment */
  src: string
  mode: Mode
  lang: string
  model: string
  taskId: string
  at: string
  /** the glossaries the task used; null: none; absent: saved before they were recorded */
  glossary?: TaskGlossary | null
}

/** An earlier task to take a mode from, and the glossaries it used as far as its translation recorded them. */
export interface Reuse {
  taskId: string
  glossary?: TaskGlossary | null
  /** already known to have used the glossaries in use now */
  checked?: boolean
}

export interface AttachmentSnapshot {
  id: number
  ref: string
  libraryID: number
  parentItemID: number | false
  dateAdded?: string
  title?: string
}

const RECENT_ADDED_TTL_MS = 30_000

const ref = (item: ZoteroItem) => `${item.libraryID}/${item.key}`

const hasTag = (item: ZoteroItem, tagName: string): boolean => item.getTags().some((tag) => tag.tag === tagName)

function safeDisplayTitle(item: ZoteroItem): string | undefined {
  try {
    return item.getDisplayTitle() || item.attachmentFilename || undefined
  } catch {
    return item.attachmentFilename || undefined
  }
}

export function snapshotOf(item: ZoteroItem): AttachmentSnapshot {
  return {
    id: item.id,
    ref: ref(item),
    libraryID: item.libraryID,
    parentItemID: item.parentItemID || false,
    ...(item.dateAdded ? { dateAdded: item.dateAdded } : {}),
    ...(safeDisplayTitle(item) ? { title: safeDisplayTitle(item) } : {}),
  }
}

// Parsed once per change: menus ask about every selected item.
let cache: { raw: string; all: Readonly<Record<string, OutputMeta>> } | null = null
const snapshotsById = new Map<number, AttachmentSnapshot>()
const snapshotsByRef = new Map<string, AttachmentSnapshot>()
const replacedRefs = new Map<string, string>()
const recentAdded: { id: number; addedAt: number }[] = []

function latestRef(itemRef: string): string {
  let cur = itemRef
  for (let i = 0; i < 8; i++) {
    const next = replacedRefs.get(cur)
    if (!next || next === cur) break
    cur = next
  }
  return cur
}

export function rememberItem(item: ZoteroItem | null | false | undefined): void {
  if (!item || !item.isAttachment()) return
  const snap = snapshotOf(item)
  snapshotsById.set(snap.id, snap)
  snapshotsByRef.set(snap.ref, snap)
}

/** Pure matcher for finding the linked/stored replacement created before an attachment is erased. */
export function pickReplacement(
  old: AttachmentSnapshot,
  candidates: readonly AttachmentSnapshot[],
  options: { excludeRefs?: ReadonlySet<string>; allowParentFallback?: boolean } = {},
): AttachmentSnapshot | null {
  const pool = candidates.filter(
    (c) =>
      c.id !== old.id &&
      c.ref !== old.ref &&
      c.libraryID === old.libraryID &&
      !options.excludeRefs?.has(c.ref),
  )
  if (!pool.length) return null

  const preferTitle = (list: AttachmentSnapshot[]): AttachmentSnapshot | null => {
    if (!list.length) return null
    if (old.title) {
      const sameTitle = list.findLast((c) => c.title === old.title)
      if (sameTitle) return sameTitle
    }
    return list[list.length - 1] ?? null
  }

  if (old.dateAdded) {
    const sameDate = pool.filter((c) => c.dateAdded === old.dateAdded)
    const sameParent = preferTitle(sameDate.filter((c) => c.parentItemID === old.parentItemID))
    if (sameParent) return sameParent
    // Standalone PDFs can be auto-recognized into a new parent before Attanger converts them.
    const sameLib = preferTitle(sameDate)
    if (sameLib) return sameLib
  }

  if (options.allowParentFallback && old.parentItemID !== false) {
    return preferTitle(pool.filter((c) => c.parentItemID === old.parentItemID))
  }

  return null
}

function pruneRecentAdded(now = Date.now()): void {
  while (recentAdded.length > 0 && now - recentAdded[0]!.addedAt > RECENT_ADDED_TTL_MS) recentAdded.shift()
}

function recordAddedId(id: number, now = Date.now()): void {
  pruneRecentAdded(now)
  const item = Zotero.Items.get(id)
  if (!item || item.deleted || !item.isAttachment() || !item.isPDFAttachment()) return
  rememberItem(item)
  const existingIdx = recentAdded.findIndex((entry) => entry.id === id)
  if (existingIdx >= 0) recentAdded.splice(existingIdx, 1)
  recentAdded.push({ id, addedAt: now })
}

function liveCandidateSnapshots(ids: Iterable<number>): AttachmentSnapshot[] {
  const seen = new Set<number>()
  const out: AttachmentSnapshot[] = []
  for (const id of ids) {
    if (seen.has(id)) continue
    seen.add(id)
    const item = Zotero.Items.get(id)
    if (!item || item.deleted || !item.isAttachment() || !item.isPDFAttachment()) continue
    out.push(snapshotOf(item))
  }
  return out
}

function readAll(): Readonly<Record<string, OutputMeta>> {
  const raw = pref('outputs', '{}')
  if (cache?.raw !== raw) {
    let all: Record<string, OutputMeta> = {}
    try {
      all = JSON.parse(raw) as Record<string, OutputMeta>
    } catch {}
    cache = { raw, all }
  }
  return cache.all
}

function writeAll(all: Record<string, OutputMeta>): void {
  setPref('outputs', JSON.stringify(all))
}

export function outputMeta(item: ZoteroItem): OutputMeta | null {
  return readAll()[ref(item)] ?? null
}

export function isOutput(item: ZoteroItem): boolean {
  return outputMeta(item) !== null || item.getTags().some((tag) => OUTPUT_TAGS.has(tag.tag))
}

function byRef(key: string): ZoteroItem | null {
  const [libraryID, itemKey] = key.split('/')
  const item = Zotero.Items.getByLibraryAndKey(Number(libraryID), itemKey ?? '')
  return item && !item.deleted ? item : null
}

/** Translations of `pdf` still in the library, oldest first. */
export function outputsOf(pdf: ZoteroItem): { item: ZoteroItem; meta: OutputMeta }[] {
  rememberItem(pdf)
  const src = ref(pdf)
  const out: { item: ZoteroItem; meta: OutputMeta }[] = []
  for (const [key, meta] of Object.entries(readAll())) {
    if (meta.src !== src) continue
    const item = byRef(key)
    if (item) {
      rememberItem(item)
      out.push({ item, meta })
    }
  }
  return out.sort((a, b) => a.meta.at.localeCompare(b.meta.at))
}

/** An earlier translation of `pdf` in this mode and language that is still in the library. */
export function existingOutput(pdf: ZoteroItem, mode: Mode, lang: string): ZoteroItem | null {
  return outputsOf(pdf).findLast((o) => o.meta.mode === mode && o.meta.lang === lang)?.item ?? null
}

/**
 * The task behind a translation of `pdf` in the other mode, which already rendered this one too:
 * every task makes both. Only once per task and mode, so deleting the fetched copy and asking again
 * translates afresh. Whether it used the glossaries in use now is checked when the job runs.
 */
export function reusableTask(pdf: ZoteroItem, mode: Mode, lang: string, model: string): Reuse | null {
  const all = Object.values(readAll())
  const other = outputsOf(pdf).findLast(
    (o) => o.meta.mode !== mode && o.meta.lang === lang && o.meta.model === model && o.meta.taskId,
  )
  if (!other) return null
  const { taskId, glossary } = other.meta
  return all.some((m) => m.taskId === taskId && m.mode === mode) ? null : { taskId, glossary }
}

/** The PDF a translation was made from: as recorded, else the first other PDF under the same parent. */
export function sourceOf(output: ZoteroItem): ZoteroItem | null {
  rememberItem(output)
  const meta = outputMeta(output)
  const recorded = meta ? byRef(meta.src) : null
  if (recorded) {
    rememberItem(recorded)
    return recorded
  }
  if (!output.parentItemID) return null
  const parent = Zotero.Items.get(output.parentItemID)
  if (!parent) return null
  for (const id of parent.getAttachments()) {
    const att = Zotero.Items.get(id)
    if (att && att.id !== output.id && att.isPDFAttachment() && !isOutput(att)) {
      rememberItem(att)
      return att
    }
  }
  return null
}

function findImportReplacement(
  imported: ZoteroItem,
  pdf: ZoteroItem,
  beforeParentAtts: ReadonlySet<number>,
  addedDuringSave: ReadonlySet<number>,
): ZoteroItem | null {
  pruneRecentAdded()
  const candidateIds = new Set<number>(addedDuringSave)
  for (const entry of recentAdded) candidateIds.add(entry.id)
  const parentID = imported.parentItemID || pdf.parentItemID
  if (parentID) {
    const parent = Zotero.Items.get(parentID)
    if (parent && !parent.deleted) {
      for (const id of parent.getAttachments()) {
        if (!beforeParentAtts.has(id)) candidateIds.add(id)
      }
    }
  }
  const excludeRefs = new Set<string>(Object.keys(readAll()))
  excludeRefs.add(ref(pdf))
  const match = pickReplacement(snapshotOf(imported), liveCandidateSnapshots(candidateIds), {
    excludeRefs,
    allowParentFallback: true,
  })
  if (!match) return null
  const rep = Zotero.Items.get(match.id)
  return rep && !rep.deleted ? rep : null
}

function resolveLiveAfterImport(
  imported: ZoteroItem,
  pdf: ZoteroItem,
  beforeParentAtts: ReadonlySet<number>,
  addedDuringSave: ReadonlySet<number>,
): ZoteroItem {
  const live = Zotero.Items.get(imported.id)
  if (live && !live.deleted) return live
  const rep = findImportReplacement(imported, pdf, beforeParentAtts, addedDuringSave)
  if (rep) {
    log(`imported item ${imported.id} replaced by ${rep.id} during save`)
    return rep
  }
  throw new Error(`imported attachment ${imported.id} was removed before save completed`)
}

async function tagOutputSafely(
  target: ZoteroItem,
  pdf: ZoteroItem,
  beforeParentAtts: ReadonlySet<number>,
  addedDuringSave: ReadonlySet<number>,
): Promise<ZoteroItem> {
  if (hasTag(target, t.outputTag)) return target
  try {
    target.addTag(t.outputTag)
    await target.saveTx()
    return target
  } catch (e) {
    const live = Zotero.Items.get(target.id)
    if (!live || live.deleted) {
      const rep = findImportReplacement(target, pdf, beforeParentAtts, addedDuringSave)
      if (rep) {
        log(`output item ${target.id} replaced by ${rep.id} while tagging`)
        if (!hasTag(rep, t.outputTag)) {
          try {
            rep.addTag(t.outputTag)
            await rep.saveTx()
          } catch (tagErr) {
            log(`tagging replacement item ${rep.id} failed: ${String(tagErr)}`)
          }
        }
        return rep
      }
    }
    // The PDF is already imported into Zotero; a tag write error must not fail the translation.
    log(`tagging output item ${target.id} failed: ${String(e)}`)
    return target
  }
}

/** Saves the downloaded translation next to its source: a child of the same parent, or a standalone item in the same collections. */
export async function saveOutput(
  pdf: ZoteroItem,
  filename: string,
  bytes: Uint8Array,
  meta: Omit<OutputMeta, 'src' | 'at'>,
): Promise<ZoteroItem> {
  rememberItem(pdf)
  const dir = PathUtils.join(PathUtils.tempDir, `cocotranslate-${randomToken(6)}`)
  await IOUtils.makeDirectory(dir, { createAncestors: true, ignoreExisting: true })
  const name = safeFilename(filename)
  const path = PathUtils.join(dir, name)
  const parentID = pdf.parentItemID
  const parent = parentID ? Zotero.Items.get(parentID) : false
  const beforeParentAtts = new Set<number>(parent && !parent.deleted ? parent.getAttachments() : [])
  const addedDuringSave = new Set<number>()
  const observerID = Zotero.Notifier.registerObserver(
    {
      notify(event, type, ids) {
        if (type !== 'item' || event !== 'add') return
        for (const raw of ids) {
          const id = Number(raw)
          if (Number.isInteger(id)) addedDuringSave.add(id)
        }
      },
    },
    ['item'],
    `cocotranslate-save-${randomToken(4)}`,
  )
  try {
    await IOUtils.write(path, bytes)
    const imported = await Zotero.Attachments.importFromFile(
      parentID
        ? { file: path, parentItemID: parentID, title: name, contentType: 'application/pdf' }
        : { file: path, libraryID: pdf.libraryID, collections: pdf.getCollections(), title: name, contentType: 'application/pdf' },
    )
    let target = resolveLiveAfterImport(imported, pdf, beforeParentAtts, addedDuringSave)
    if (pref('tagOutputs', true)) {
      target = await tagOutputSafely(target, pdf, beforeParentAtts, addedDuringSave)
    }
    target = resolveLiveAfterImport(target, pdf, beforeParentAtts, addedDuringSave)
    rememberItem(target)
    const livePdf = Zotero.Items.get(pdf.id)
    const srcRef = livePdf && !livePdf.deleted ? ref(livePdf) : latestRef(ref(pdf))
    writeAll({ ...readAll(), [ref(target)]: { ...meta, src: srcRef, at: new Date().toISOString() } })
    return target
  } finally {
    Zotero.Notifier.unregisterObserver(observerID)
    try {
      await IOUtils.remove(dir, { recursive: true, ignoreAbsent: true })
    } catch (e) {
      // On Windows, AV scanners or indexers can briefly lock the temp copy right after import.
      log(`temp cleanup failed: ${String(e)}`)
    }
  }
}

export interface ReplacementWatcherOptions {
  /** Whether any job currently references `itemID` (e.g. an in-flight source PDF). */
  isTrackedId?: (itemID: number) => boolean
  /** Called after an attachment is replaced so live jobs can follow its new ID. */
  onReplaced?: (oldID: number, replacement: ZoteroItem) => void
}

function seedSnapshots(): void {
  const all = readAll()
  const refs = new Set<string>(Object.keys(all))
  for (const meta of Object.values(all)) refs.add(meta.src)
  for (const key of refs) {
    const item = byRef(key)
    if (item) rememberItem(item)
  }
}

function deletedRefOf(id: number, extraData: Record<string, unknown> | undefined): string | null {
  const raw = extraData?.[id] ?? extraData?.[String(id)]
  if (raw && typeof raw === 'object') {
    const info = raw as { libraryID?: unknown; key?: unknown }
    if (typeof info.libraryID === 'number' && typeof info.key === 'string' && info.key) {
      return `${info.libraryID}/${info.key}`
    }
  }
  return snapshotsById.get(id)?.ref ?? null
}

/**
 * Follows attachment replacements performed after save or during translation (Zotero Attanger,
 * ZotMoov, Zotero's own stored/linked conversion) and migrates `outputs` entries and active jobs.
 */
export function watchOutputReplacements(options: ReplacementWatcherOptions = {}): () => void {
  seedSnapshots()
  const notifierID = Zotero.Notifier.registerObserver(
    {
      notify(event, type, ids, extraData) {
        if (type !== 'item') return
        if (event === 'add') {
          for (const raw of ids) {
            const id = Number(raw)
            if (Number.isInteger(id)) recordAddedId(id)
          }
          return
        }
        if (event === 'modify') {
          for (const raw of ids) {
            const id = Number(raw)
            if (!Number.isInteger(id)) continue
            if (snapshotsById.has(id)) {
              const item = Zotero.Items.get(id)
              if (item && !item.deleted) rememberItem(item)
            }
          }
          return
        }
        if (event !== 'delete') return

        pruneRecentAdded()
        if (!recentAdded.length) return

        for (const raw of ids) {
          const oldID = Number(raw)
          if (!Number.isInteger(oldID)) continue
          const oldRef = deletedRefOf(oldID, extraData)
          const all = readAll()
          const isTrackedOutput = Boolean(oldRef && oldRef in all)
          const isTrackedSource = Boolean(oldRef && Object.values(all).some((m) => m.src === oldRef))
          const isTrackedJob = Boolean(options.isTrackedId?.(oldID))
          if (!isTrackedOutput && !isTrackedSource && !isTrackedJob) continue

          const oldSnap = snapshotsById.get(oldID) ?? (oldRef ? snapshotsByRef.get(oldRef) : undefined)
          if (!oldSnap?.dateAdded) continue

          const excludeRefs = new Set<string>(Object.keys(all))
          if (isTrackedOutput && oldRef) excludeRefs.add(all[oldRef]!.src)

          const match = pickReplacement(
            oldSnap,
            liveCandidateSnapshots(recentAdded.map((entry) => entry.id)),
            { excludeRefs, allowParentFallback: false },
          )
          if (!match) continue

          const rep = Zotero.Items.get(match.id)
          if (!rep || rep.deleted) continue
          const newRef = ref(rep)

          // Consume the matched candidate so a simultaneous batch delete cannot claim it twice.
          const idx = recentAdded.findIndex((entry) => entry.id === rep.id)
          if (idx >= 0) recentAdded.splice(idx, 1)

          if (oldRef && (isTrackedOutput || isTrackedSource)) {
            const next: Record<string, OutputMeta> = { ...all }
            if (isTrackedOutput && next[oldRef]) {
              next[newRef] = next[oldRef]!
              delete next[oldRef]
            }
            if (isTrackedSource) {
              for (const [k, m] of Object.entries(next)) {
                if (m.src === oldRef) next[k] = { ...m, src: newRef }
              }
            }
            writeAll(next)
          }

          snapshotsById.delete(oldID)
          if (oldRef) {
            snapshotsByRef.delete(oldRef)
            replacedRefs.set(oldRef, newRef)
          }
          rememberItem(rep)

          if (isTrackedOutput && pref('tagOutputs', true) && !hasTag(rep, t.outputTag)) {
            void (async () => {
              try {
                rep.addTag(t.outputTag)
                await rep.saveTx()
              } catch (e) {
                log(`tagging replaced output ${rep.id} failed: ${String(e)}`)
              }
            })()
          }

          options.onReplaced?.(oldID, rep)
          log(`attachment replaced: ${oldRef ?? oldID} -> ${newRef} (item ${oldID} -> ${rep.id})`)
        }
      },
    },
    ['item'],
    'cocotranslate-outputs',
  )
  return () => {
    Zotero.Notifier.unregisterObserver(notifierID)
    recentAdded.length = 0
  }
}

export function resolveCurrentItem(item: ZoteroItem): ZoteroItem {
  const live = Zotero.Items.get(item.id)
  if (live && !live.deleted) return live
  return byRef(latestRef(ref(item))) ?? item
}

/** Clears in-memory caches (for unit tests). */
export function resetOutputCachesForTest(): void {
  cache = null
  snapshotsById.clear()
  snapshotsByRef.clear()
  replacedRefs.clear()
  recentAdded.length = 0
}
