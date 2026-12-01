import { hasJobDescription, recordJobDescription } from './jobDescriptions'
import { hasDetectedLanguage, recordUndetectableLanguage } from './language'
import { reportLookupFailure, type LookupFailure } from './errorNotice'

// Asking LinkedIn for one job's description, on the new-style /jobs/search-results/ page
// only. This is the single place ApplyW issues a network request of its own, and it exists
// because that page leaves no alternative.
//
// On the legacy page descriptions arrive for free: LinkedIn bulk-prefetches them as you
// scroll and pageBridge.ts reads responses it was already going to make. The new page has no
// bulk equivalent — its description comes from an SDUI/React-Server-Components call made per
// job, only when that job is opened (this was checked before, see pageBridge.ts's note) — so
// filtering by language there means asking.
//
// The request shape (URL and its componentId/sduiid, the screenId, the clientArguments body,
// the csrf-token header read from the JSESSIONID cookie) and the Flight-payload-to-prose
// approach were taken from reading the source of maggie-cui/linkedin-job-filter (MIT), the
// one project known to have this working. Mirror that source, not a generalization of it, if
// this needs revisiting.
//
// Three rules keep this from being a scraper, and the first two matter more than the third:
// - A description is only ever requested when one of the user's own filters actually needs
//   it (index.ts decides). With no languages and no must-include words set, this module
//   makes no requests at all, ever.
// - A hard budget per rolling window, persisted across reloads, and a real backoff on 429
//   that honours Retry-After. This is what protects the account.
// - Lookups run one at a time, spaced by a random delay. Pacing alone protects nothing —
//   it only keeps a burst from looking like one.
const ABOUT_THE_JOB_URL =
  'https://www.linkedin.com/flagship-web/rsc-action/actions/component' +
  '?componentId=com.linkedin.sdui.generated.jobseeker.dsl.impl.aboutTheJob' +
  '&sduiid=com.linkedin.sdui.generated.jobseeker.dsl.impl.aboutTheJob'
const JOB_DETAILS_SCREEN_ID = 'com.linkedin.sdui.flagshipnav.jobs.SemanticJobDetails'

// Sequential spacing, jittered. The reference implementation uses a flat 1.5s; the jitter
// keeps the average well under that without ever putting two lookups in flight together.
const SPACING_MIN_MS = 100
const SPACING_MAX_MS = 1500

const WINDOW_MS = 5 * 60 * 1000
const MAX_LOOKUPS_PER_WINDOW = 30
// Used when a 429 arrives with no usable Retry-After. Deliberately long: a rate limit that
// is guessed at and retried too soon is worse than one waited out.
const DEFAULT_BACKOFF_MS = 30 * 60 * 1000

// Owned here rather than in shared/storage.ts, the same way metrics.ts owns its own keys —
// this is the module's internal pacing state, not user data the popup ever shows.
const TIMESTAMPS_KEY = 'applyw:lookupTimestamps'
const BACKOFF_KEY = 'applyw:lookupBackoffUntil'

// The response is a React Flight stream, not JSON, and its format is deliberately
// unspecified by React. Rather than parse it, every JSON string literal is pulled out and
// the structural scaffolding is filtered away, leaving prose. The filters below are
// heuristics and a stray token getting through is harmless: this text is only ever fed to
// n-gram language detection over a whole description, which doesn't care about a few
// leftovers.
const JSON_STRING_RE = /"((?:[^"\\]|\\.)*)"/g
// Attribute keys the stream uses for text slots, e.g. "text-attr-3".
const RSC_KEY_RE = /^text-attr-\d+$/
// Bare HTML tag names: "p", "div", "strong".
const TAG_NAME_RE = /^[a-z][a-z0-9]{0,5}$/
// One or more of the page's hashed atomic-CSS class names, e.g. "_46f248c1 bacff651".
const HASHED_CLASSNAME_RE = /^_?[a-f0-9]{6,8}(?:\s+_?[a-f0-9]{6,8})*$/
const MODULE_ID_RE = /^[a-f0-9]{32}$/

// A single lookup that hangs would stall the whole queue behind it, since these run one at
// a time — so each one is given a deadline of its own.
const REQUEST_TIMEOUT_MS = 15 * 1000

type LookupOutcome = 'found' | 'empty' | 'rate-limited' | 'failed'

const queue: string[] = []
let inFlightJobId: string | null = null
let isDraining = false

// Whether this job is waiting on, or currently having, its description fetched — what the
// card badge shows a spinner for. A job that is in neither state and still has no language
// isn't coming: either no filter needs it, or a guard stopped the queue.
export function isLookupPending(jobId: string): boolean {
  return inFlightJobId === jobId || queue.includes(jobId)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function extractProse(payload: string): string {
  const parts: string[] = []
  for (const match of payload.matchAll(JSON_STRING_RE)) {
    let value: string
    try {
      value = JSON.parse(`"${match[1]}"`) as string
    } catch {
      continue
    }
    // A Flight reference such as "$L2" or "$undefined", never text.
    if (value.startsWith('$')) continue
    if (RSC_KEY_RE.test(value) || TAG_NAME_RE.test(value)) continue
    if (HASHED_CLASSNAME_RE.test(value) || MODULE_ID_RE.test(value)) continue
    // Either a phrase, or a single word long enough to be worth having: short bare tokens
    // are scaffolding far more often than prose.
    if (!/\s/.test(value) && value.length <= 12) continue
    parts.push(value)
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

async function readGuardState(): Promise<{ timestamps: number[]; backoffUntil: number }> {
  const stored = await chrome.storage.local.get([TIMESTAMPS_KEY, BACKOFF_KEY])
  const rawTimestamps: unknown = stored[TIMESTAMPS_KEY]
  const rawBackoff: unknown = stored[BACKOFF_KEY]
  const now = Date.now()
  const backoffUntil = typeof rawBackoff === 'number' ? rawBackoff : 0
  // Cleared once it's in the past rather than left lying around: a stale value is
  // indistinguishable from an active one at a glance, and this key is the first thing to
  // suspect when detection seems dead for no reason.
  const hasExpired = backoffUntil !== 0 && now >= backoffUntil
  if (hasExpired) void chrome.storage.local.remove(BACKOFF_KEY)
  return {
    // Only the current window is kept, so the stored list can't grow without bound.
    timestamps: (Array.isArray(rawTimestamps) ? (rawTimestamps as number[]) : []).filter(
      (at) => now - at < WINDOW_MS
    ),
    backoffUntil: hasExpired ? 0 : backoffUntil
  }
}

// Retry-After is either a number of seconds or an HTTP date. Anything unparseable falls back
// to the default rather than being read as zero, which would turn a rate limit into a storm.
async function startBackoff(retryAfter: string | null): Promise<void> {
  let waitMs = DEFAULT_BACKOFF_MS
  if (retryAfter) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds) && seconds > 0) {
      waitMs = seconds * 1000
    } else {
      const until = Date.parse(retryAfter)
      if (Number.isFinite(until) && until > Date.now()) waitMs = until - Date.now()
    }
  }
  await chrome.storage.local.set({ [BACKOFF_KEY]: Date.now() + waitMs })
  console.warn(`ApplyW: LinkedIn rate-limited a description lookup — pausing for ${Math.round(waitMs / 1000)}s`)
}

async function lookUpDescription(jobId: string): Promise<LookupOutcome> {
  // LinkedIn's own client sends the JSESSIONID value as the csrf-token header; the cookie is
  // readable here because this runs on linkedin.com itself. Without it the request is
  // rejected, so there's no point making it.
  const csrfToken = document.cookie.match(/JSESSIONID="?([^";]+)"?/)?.[1]
  if (!csrfToken) {
    reportLookupFailure('signed-out')
    return 'failed'
  }

  let response: Response
  try {
    response = await fetch(ABOUT_THE_JOB_URL, {
      method: 'POST',
      credentials: 'include',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        accept: '*/*',
        'content-type': 'application/json',
        'csrf-token': csrfToken,
        'x-li-rsc-stream': 'true'
      },
      body: JSON.stringify({
        clientArguments: {
          payload: { jobId, renderAsCard: false },
          states: [],
          requestMetadata: { $type: 'proto.sdui.common.RequestMetadata' },
          screenId: JOB_DETAILS_SCREEN_ID,
          knownTemplateIds: []
        }
      })
    })
  } catch (error) {
    // AbortSignal.timeout rejects with a TimeoutError; anything else here is the network
    // itself failing. Worth telling them apart: one means LinkedIn is slow or throttling
    // quietly, the other that they're offline.
    reportLookupFailure((error as Error)?.name === 'TimeoutError' ? 'timeout' : 'network')
    return 'failed'
  }

  if (response.status === 429) {
    await startBackoff(response.headers.get('Retry-After'))
    reportLookupFailure('rate-limited')
    return 'rate-limited'
  }
  if (response.status === 401 || response.status === 403) {
    reportLookupFailure('forbidden')
    return 'failed'
  }
  if (!response.ok) {
    // Most likely LinkedIn changed the endpoint's shape under us — see this file's header
    // for what to re-check.
    reportLookupFailure('unexpected')
    return 'failed'
  }

  const payload = await response.text()
  const prose = extractProse(payload)
  if (!prose) {
    // Logged with both sizes because the two causes look identical from outside: LinkedIn
    // returning nothing for this job, versus extractProse's heuristics rejecting a payload
    // that did contain the description. A large payload here means the filters need tuning
    // against a real sample.
    console.warn(`ApplyW: no description text found for job ${jobId} (payload ${payload.length} chars)`)
    // Remembered, not just reported. Without this the job keeps no language, the next
    // rescan re-queues it, and a handful of jobs that return nothing usable spend the whole
    // five-minute budget retrying themselves — which looks exactly like detection stopping
    // dead after the first screenful.
    recordUndetectableLanguage(jobId)
    return 'empty'
  }
  recordJobDescription(jobId, prose)
  return 'found'
}

async function drainQueue(onQueueChanged: () => void): Promise<void> {
  if (isDraining) return
  isDraining = true
  try {
    while (queue.length > 0) {
      const { timestamps, backoffUntil } = await readGuardState()
      // The queue is dropped rather than held when a guard stops us: whatever is still on
      // screen gets re-queued by the next rescan, and a backlog saved up across a half-hour
      // backoff would fire as exactly the burst the backoff exists to prevent.
      //
      // Both exits report. These are the only two ways detection can stop without a single
      // request having failed, so staying quiet here produced the worst possible symptom:
      // badges that never resolve, a filter that silently stops filtering, and nothing at
      // all in the console to explain it.
      if (Date.now() < backoffUntil) {
        reportLookupFailure('paused-backoff')
        queue.length = 0
        // Re-render so the jobs that were queued drop their spinner instead of appearing
        // to still be loading something that is no longer coming.
        onQueueChanged()
        return
      }
      if (timestamps.length >= MAX_LOOKUPS_PER_WINDOW) {
        reportLookupFailure('paused-budget')
        queue.length = 0
        onQueueChanged()
        return
      }

      const jobId = queue.shift()
      // hasDetectedLanguage covers jobs resolved in an earlier session — the whole point of
      // persisting the result is that they never cost a second request.
      if (!jobId || hasJobDescription(jobId) || hasDetectedLanguage(jobId)) continue

      inFlightJobId = jobId
      let outcome: LookupOutcome
      try {
        outcome = await lookUpDescription(jobId)
      } finally {
        inFlightJobId = null
      }
      if (outcome === 'rate-limited') {
        queue.length = 0
        onQueueChanged()
        return
      }

      // Counted whatever the outcome: a failed request still cost LinkedIn a request, and a
      // budget that only counts successes isn't a budget.
      timestamps.push(Date.now())
      await chrome.storage.local.set({ [TIMESTAMPS_KEY]: timestamps })

      // Fired on every outcome, not just a hit: the card's badge reflects whether a lookup
      // is still pending, so "this one came back with nothing" has to repaint too, or it
      // spins forever.
      onQueueChanged()
      await sleep(SPACING_MIN_MS + Math.random() * (SPACING_MAX_MS - SPACING_MIN_MS))
    }
  } finally {
    isDraining = false
  }
}

// Queues the jobs whose descriptions a filter currently needs and starts working through
// them, one at a time. Safe to call on every rescan: jobs already known, or already queued,
// are skipped, and a drain already in progress keeps the new arrivals rather than starting a
// second one. `onQueueChanged` fires after every lookup and whenever the queue is dropped —
// not only on a hit — because a card's badge shows whether a lookup is still pending, and a
// job that came back empty would otherwise spin forever. The caller uses it to
// re-run its hidden-state checks.
export function queueDescriptionLookups(jobIds: string[], onQueueChanged: () => void): void {
  for (const jobId of jobIds) {
    if (hasJobDescription(jobId) || hasDetectedLanguage(jobId)) continue
    if (jobId === inFlightJobId || queue.includes(jobId)) continue
    queue.push(jobId)
  }
  if (queue.length > 0) void drainQueue(onQueueChanged)
}
