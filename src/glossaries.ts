// The signed-in user's glossaries: listed and switched on or off in the settings pane, and read
// before a mode is taken from an earlier task, which must have used the glossaries in use now.
import { listGlossaries, updateGlossary, type Glossary } from './api/glossary.ts'
import { isSignedIn, onSessionChange } from './auth/session.ts'
import { log } from './env.ts'

let list: Glossary[] | null = null
let failed = false
let fetchedAt = 0
let loading: Promise<readonly Glossary[]> | null = null
/** glossaries whose last switch did not reach the server */
const unsaved = new Set<string>()
/** bumped on sign-in and sign-out, so a list fetched for the previous session is dropped */
let generation = 0
const listeners = new Set<() => void>()

export function glossaryState(): { list: readonly Glossary[] | null; failed: boolean; unsaved: ReadonlySet<string> } {
  return { list, failed, unsaved }
}

/** Called when the list arrives or cannot be fetched, and when a switch is saved or is not. */
export function onGlossariesChange(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function changed(): void {
  for (const fn of listeners) {
    try {
      fn()
    } catch (e) {
      Zotero.logError(e)
    }
  }
}

/** The list from the server, or the one fetched less than `maxAgeMs` ago. Rejects when it cannot be fetched. */
export function loadGlossaries(maxAgeMs = 0): Promise<readonly Glossary[]> {
  if (list && maxAgeMs > 0 && Date.now() - fetchedAt < maxAgeMs) return Promise.resolve(list)
  if (loading) return loading
  const mine = generation
  const p = listGlossaries().then(
    (page) => {
      if (mine === generation) {
        list = page.glossaries
        failed = false
        fetchedAt = Date.now()
        unsaved.clear()
        changed()
      }
      return page.glossaries
    },
    (e: unknown) => {
      if (mine === generation) {
        log(`glossaries unavailable: ${String(e)}`)
        failed = true
        changed()
      }
      throw e
    },
  )
  loading = p
  void p.catch(() => {}).finally(() => {
    if (loading === p) loading = null
  })
  return p
}

function patch(id: string, fn: (g: Glossary) => Glossary): void {
  if (list) list = list.map((g) => (g.id === id ? fn(g) : g))
}

/** Turns a glossary on or off for translations, on the web too. Shown at once; put back if the server does not take it. */
export async function setGlossaryEnabled(id: string, enabled: boolean): Promise<void> {
  const mine = generation
  unsaved.delete(id)
  patch(id, (g) => ({ ...g, enabled }))
  try {
    const updated = await updateGlossary(id, { enabled })
    if (mine === generation) {
      // also puts back the switch if a list fetched meanwhile still had the old value
      patch(id, (g) => ({ ...g, ...updated }))
      changed()
    }
  } catch (e) {
    if (mine === generation) {
      patch(id, (g) => ({ ...g, enabled: !enabled }))
      unsaved.add(id)
      changed()
    }
    throw e
  }
}

/** Forgets the list on sign-out and sign-in; fetches it again for a settings pane that is open. */
export function watchGlossaries(): () => void {
  return onSessionChange(() => {
    generation++
    list = null
    failed = false
    fetchedAt = 0
    loading = null
    unsaved.clear()
    changed()
    if (isSignedIn() && listeners.size) void loadGlossaries().catch(() => {})
  })
}
