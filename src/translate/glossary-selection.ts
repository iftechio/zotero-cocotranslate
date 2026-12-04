// Which glossaries a translation into a language uses, and whether an earlier task used the same.
// A new task carries no glossaryIds, so the backend takes the user's enabled glossaries for its
// target language, plus enabled ones not bound to a language yet.
import type { Glossary } from '../api/glossary.ts'

export interface GlossaryRef {
  id: string
  version: number
}

/** The glossaries that go with `lang`: bound to it (in any letter case, as the backend compares), or not bound to any language yet. */
export function glossariesFor(all: readonly Glossary[], lang: string): Glossary[] {
  const want = lang.toLowerCase()
  return all.filter((g) => g.targetLang === null || g.targetLang === undefined || g.targetLang.toLowerCase() === want)
}

const byId = (a: GlossaryRef, b: GlossaryRef) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/**
 * What a new task into `lang` would use now, by id, as the task records it: the enabled ones, and
 * only those with entries (an empty glossary adds nothing to the snapshot).
 */
export function selectionFor(all: readonly Glossary[], lang: string): GlossaryRef[] {
  return glossariesFor(all, lang)
    .filter((g) => g.enabled && g.termCount > 0)
    .map(({ id, version }) => ({ id, version }))
    .sort(byId)
}

/** The same glossaries at the same versions. A task that recorded none (null, or absent) used none. */
export function sameSelection(used: readonly GlossaryRef[] | null | undefined, current: readonly GlossaryRef[]): boolean {
  const a = [...(used ?? [])].sort(byId)
  const b = [...current].sort(byId)
  return a.length === b.length && a.every((g, i) => g.id === b[i]!.id && g.version === b[i]!.version)
}
