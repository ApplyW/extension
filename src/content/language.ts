// Deep import (not the bare "languagedetect" specifier) — the package's package.json main
// field is "index" with no extension, which Rolldown resolves ambiguously and leaves as a
// runtime dynamic import CRXJS then mistakes for a chunk needing a web_accessible_resources
// entry, failing the build with "Could not load manifest asset \"languagedetect\"". Pointing
// at the real file sidesteps that; its type declarations (index.d.ts) still resolve since
// TypeScript looks for a co-located .d.ts next to any .js file it imports.
import LanguageDetect from 'languagedetect/index.js'
import { getJobLanguages, saveJobLanguages, type JobLanguages } from '../shared/storage'

// Same detection engine used by linkedin-language-filter
// (github.com/M1h4n1k/linkedin-language-filter) — a working reference for this exact
// feature — instead of chrome.i18n.detectLanguage, which was giving worse results in
// practice. N-gram based, entirely local/offline. One shared instance: building it isn't
// free and it holds no per-call state. 'iso2' matches the 2-letter codes languageFilter.ts
// already uses.
const detector = new LanguageDetect()
detector.setLanguageType('iso2')

// Cached per job id. Only ever detected from the full job description (see
// jobDescriptions.ts) — a short title is not reliable input for this, and detecting one
// twice (once from the title as a guess, then again once a description arrives) produced
// confusing, often-wrong intermediate results in practice. So a job simply has no
// detected language — no badge, never filtered — until its description actually arrives.
//
// Backed by storage and never expired: on the new-style page getting a description costs a
// request against a small budget, so a job detected once must still be known weeks later.
// `null` in here means "detected, couldn't tell"; a *missing* key means "never seen", and
// only the latter is worth spending a request on.
const languageCache = new Map<string, string | null>()

// Written back in batches rather than per job: the whole map is one storage value, so
// saving on each detection would rewrite every entry each time. Same buffered-flush shape
// as metrics.ts, and for the same reason.
const FLUSH_DELAY_MS = 1000
let pending: JobLanguages = {}
let flushTimer: ReturnType<typeof setTimeout> | undefined

export function getCachedLanguage(jobId: string): string | null | undefined {
  return languageCache.get(jobId)
}

// Whether this job has already been looked at, whatever the answer was. The question
// jobDescriptionLookup.ts asks before spending a request.
export function hasDetectedLanguage(jobId: string): boolean {
  return languageCache.has(jobId)
}

// Records that a job was asked about and produced nothing worth detecting on, so it is
// never requested again. Detection returning null already records itself (see below); this
// is the other way to end up with no language — the request came back with no usable prose,
// so detection never even ran. Both must be remembered, or the job is re-queued on every
// rescan and quietly eats the lookup budget forever.
export function recordUndetectableLanguage(jobId: string): void {
  if (languageCache.has(jobId)) return
  languageCache.set(jobId, null)
  pending[jobId] = null
  scheduleFlush()
}

async function flush(): Promise<void> {
  flushTimer = undefined
  const batch = pending
  pending = {}
  if (Object.keys(batch).length === 0) return
  try {
    // Re-read rather than writing the in-memory map wholesale: another tab on LinkedIn is
    // running this same code against the same key, and the last writer would otherwise
    // drop whatever the other one had just learned.
    await saveJobLanguages({ ...(await getJobLanguages()), ...batch })
  } catch {
    // A failed write only costs re-detecting later; the in-memory cache still has it for
    // this page's lifetime, so there's nothing useful to tell the user here.
  }
}

function scheduleFlush(): void {
  if (flushTimer !== undefined) return
  flushTimer = setTimeout(() => void flush(), FLUSH_DELAY_MS)
}

// Loads what previous sessions already worked out. Call once, before the first scan —
// anything already known then costs no request at all.
export async function primeLanguageCache(): Promise<void> {
  try {
    for (const [jobId, code] of Object.entries(await getJobLanguages())) {
      if (!languageCache.has(jobId)) languageCache.set(jobId, code)
    }
  } catch {
    // Starting with an empty cache is correct-but-slower, not broken.
  }
}

function detect(text: string): string | null {
  const [topMatch] = detector.detect(text, 1)
  return topMatch ? topMatch[0] : null
}

// Detection is synchronous (pure local computation, no network/extension API round-trip)
// and runs at most once per job id — the result is cached and just returned after that.
export function ensureLanguageDetected(jobId: string, description: string): string | null {
  const cached = languageCache.get(jobId)
  if (cached !== undefined) return cached

  const language = detect(description)
  languageCache.set(jobId, language)
  // Recorded even when it's null, so this job is never paid for a second time.
  pending[jobId] = language
  scheduleFlush()
  console.log(`ApplyW: detected "${language ?? 'unknown'}" for job ${jobId} (${description.length} chars)`)
  return language
}
