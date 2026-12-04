// Glossary API. The plugin lists the user's glossaries and turns them on or off; entries are edited
// on the web.
import { authedCall } from '../auth/session.ts'

export interface Glossary {
  id: string
  name: string
  /** null: an older glossary not bound to a language yet, used with any target language */
  targetLang: string | null
  /** 「翻译时使用」, shared with the web */
  enabled: boolean
  termCount: number
  /** goes up on every change to the entries */
  version: number
}

interface GlossaryPage {
  glossaries: Glossary[]
  total: number
  page: number
  limit: number
}

const BASE = '/api/v1/pdf/glossaries'

/** Every glossary of the user, all languages: at most 50, so one page holds them. */
export const listGlossaries = () => authedCall<GlossaryPage>(`${BASE}?page=1&limit=100`)

export const updateGlossary = (id: string, patch: { enabled?: boolean }) =>
  authedCall<Glossary>(`${BASE}/${encodeURIComponent(id)}`, { body: patch })
