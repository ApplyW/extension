import { hasJobDescription, recordJobDescription } from './jobDescriptions'
import { extractProseFromRsc } from './rscProse'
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
//   makes no requests at all, ever. Each job is asked about once in its life — the answer
//   is stored permanently (see language.ts), so the longer ApplyW is used the less it asks.
// - It stops the moment anything pushes back, and stops harder each time. See the backoff
//   and circuit-breaker constants below. This is what protects the account.
// - Lookups run one at a time, spaced by a random delay. Pacing alone protects nothing —
//   it only keeps a burst from looking like one.
// Primary: LinkedIn's REST job-posting endpoint. Measured over 10 real jobs it answered 200
// every time, with the full description at `data.description.text` in all ten, 244–514 ms.
// Preferred over the SDUI/RSC call below for one reason that matters more than tidiness:
// it returns the description as a named field, where RSC returns ~40% more text made up of
// UI labels and headings. That surplus is mostly English whatever language the job is in,
// and it was being fed straight into the language detector.
const postingUrl = (jobId: string): string =>
  `https://www.linkedin.com/voyager/api/jobs/jobPostings/${encodeURIComponent(jobId)}` +
  '?decorationId=com.linkedin.voyager.deco.jobs.web.shared.WebFullJobPosting-65'

// Fallback, kept for one release: if the decoration id above is ever retired, this is what
// used to work, so a retirement degrades the feature instead of killing it.
const ABOUT_THE_JOB_URL =
  'https://www.linkedin.com/flagship-web/rsc-action/actions/component' +
  '?componentId=com.linkedin.sdui.generated.jobseeker.dsl.impl.aboutTheJob' +
  '&sduiid=com.linkedin.sdui.generated.jobseeker.dsl.impl.aboutTheJob'
const JOB_DETAILS_SCREEN_ID = 'com.linkedin.sdui.flagshipnav.jobs.SemanticJobDetails'

// Sequential spacing, jittered between 0.1 and 1 s. The reference implementation uses a flat 1.5s; the jitter
// keeps the average well under that without ever putting two lookups in flight together.
const SPACING_MIN_MS = 100
const SPACING_MAX_MS = 1000

// There is no quota here any more, on purpose. The previous 30-per-5-minutes cap was
// invented — inherited from a reference implementation, never measured — and it stopped
// detection dead on an ordinary page while LinkedIn itself had raised no objection at all:
// no 429, no Retry-After, no failures. A guessed limit that bites before the real one is
// just a broken feature. LinkedIn's own limit is the boundary now.
//
// What replaces it is failure-driven, which is the honest shape for a limit nobody has
// measured: keep going until something actually pushes back, then stop properly.
//   - 429 starts a backoff that honours Retry-After and *escalates* each time. Hitting a
//     limit, waiting the bare minimum, and walking straight back into it is both rude and
//     the most bot-like pattern available; doubling the wait is neither.
//   - A run of consecutive failures trips a circuit breaker, so a broken endpoint is never
//     hammered.
//   - A job is attempted at most twice per page, so nothing can retry forever.
const BASE_BACKOFF_MS = 5 * 60 * 1000
const MAX_BACKOFF_MS = 2 * 60 * 60 * 1000
const MAX_CONSECUTIVE_FAILURES = 5
// Cooldown after the circuit breaker trips — shorter than a rate-limit backoff, because
// this is usually a transient fault rather than LinkedIn objecting.
const CIRCUIT_BREAK_MS = 10 * 60 * 1000
// Per page, not persisted: a network blip shouldn't permanently write a job off, but
// nothing may retry indefinitely either.
const MAX_ATTEMPTS_PER_JOB = 2

// Owned here rather than in shared/storage.ts, the same way metrics.ts owns its own keys —
// this is the module's internal pacing state, not user data the popup ever shows.
const BACKOFF_KEY = 'applyw:lookupBackoffUntil'
const BACKOFF_LEVEL_KEY = 'applyw:lookupBackoffLevel'

// A single lookup that hangs would stall the whole queue behind it, since these run one at
// a time — so each one is given a deadline of its own.
const REQUEST_TIMEOUT_MS = 15 * 1000

type LookupOutcome = 'found' | 'empty' | 'rate-limited' | 'failed'

const queue: string[] = []
let inFlightJobId: string | null = null
let isDraining = false
// Reset by any success — this counts a *run* of failures, not failures in general.
let consecutiveFailures = 0
const attemptsByJobId = new Map<string, number>()

// Whether this job is waiting on, or currently having, its description fetched — what the
// card badge shows a spinner for. A job that is in neither state and still has no language
// isn't coming: either no filter needs it, or a guard stopped the queue.
export function isLookupPending(jobId: string): boolean {
  return inFlightJobId === jobId || queue.includes(jobId)
}

// Set when a guard stops the queue, cleared by the next clean lookup. Cards read this so a
// job left unresolved by a pause can say so — an unexplained blank is the thing that made
// this feature feel broken rather than paused.
let isPaused = false

export function areLookupsPaused(): boolean {
  return isPaused
}

// How long each lookup's request took, for the console's per-job resolution line — and its
// presence is how that line knows a description was fetched by ApplyW rather than read off
// LinkedIn's own traffic.
const lookupDurations = new Map<string, number>()

export function getLookupDuration(jobId: string): number | undefined {
  return lookupDurations.get(jobId)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function readBackoff(): Promise<{ backoffUntil: number; level: number }> {
  const stored = await chrome.storage.local.get([BACKOFF_KEY, BACKOFF_LEVEL_KEY])
  const rawBackoff: unknown = stored[BACKOFF_KEY]
  const rawLevel: unknown = stored[BACKOFF_LEVEL_KEY]
  const backoffUntil = typeof rawBackoff === 'number' ? rawBackoff : 0
  // Cleared once it's in the past rather than left lying around: a stale value is
  // indistinguishable from an active one at a glance, and this key is the first thing to
  // suspect when detection seems dead for no reason. The *level* deliberately survives
  // expiry — that's what makes the next backoff longer than the last one.
  const hasExpired = backoffUntil !== 0 && Date.now() >= backoffUntil
  if (hasExpired) void chrome.storage.local.remove(BACKOFF_KEY)
  return {
    backoffUntil: hasExpired ? 0 : backoffUntil,
    level: typeof rawLevel === 'number' ? rawLevel : 0
  }
}

// Retry-After is either a number of seconds or an HTTP date. Unparseable reads as "nothing
// asked for" rather than zero, which would turn a rate limit into a retry storm.
function parseRetryAfter(retryAfter: string | null): number | null {
  if (!retryAfter) return null
  const seconds = Number(retryAfter)
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000
  const until = Date.parse(retryAfter)
  return Number.isFinite(until) && until > Date.now() ? until - Date.now() : null
}

// Waits at least as long as LinkedIn asked, and at least as long as our own escalating
// floor — whichever is longer. The floor doubles per consecutive rate limit, so repeatedly
// walking back into the same wall costs progressively more instead of settling into a
// regular, obviously-automated retry rhythm.
async function startBackoff(retryAfter: string | null, level: number): Promise<void> {
  const requested = parseRetryAfter(retryAfter)
  const floor = Math.min(BASE_BACKOFF_MS * 2 ** level, MAX_BACKOFF_MS)
  const waitMs = Math.max(requested ?? 0, floor)
  await chrome.storage.local.set({
    [BACKOFF_KEY]: Date.now() + waitMs,
    [BACKOFF_LEVEL_KEY]: Math.min(level + 1, 10)
  })
  console.warn(
    `ApplyW: LinkedIn rate-limited a description lookup — pausing ${Math.round(waitMs / 1000)}s` +
      `${requested === null ? '' : ` (Retry-After asked for ${Math.round(requested / 1000)}s)`}`
  )
}

// A clean lookup means whatever we backed off from is over, so the escalation starts again
// from the bottom next time rather than staying permanently punitive.
async function clearBackoffEscalation(): Promise<void> {
  await chrome.storage.local.remove([BACKOFF_KEY, BACKOFF_LEVEL_KEY])
}

async function tripCircuitBreaker(): Promise<void> {
  await chrome.storage.local.set({ [BACKOFF_KEY]: Date.now() + CIRCUIT_BREAK_MS })
  console.warn(
    `ApplyW: ${MAX_CONSECUTIVE_FAILURES} description lookups failed in a row — pausing for ` +
      `${Math.round(CIRCUIT_BREAK_MS / 60000)} minutes rather than keeping on trying.`
  )
}

async function lookUpDescription(jobId: string, backoffLevel: number): Promise<LookupOutcome> {
  // LinkedIn's own client sends the JSESSIONID value as the csrf-token header; the cookie is
  // readable here because this runs on linkedin.com itself. Without it the request is
  // rejected, so there's no point making it.
  const csrfToken = document.cookie.match(/JSESSIONID="?([^";]+)"?/)?.[1]
  if (!csrfToken) {
    reportLookupFailure('signed-out')
    return 'failed'
  }

  const primary = await requestPosting(jobId, csrfToken, backoffLevel)
  if (primary.outcome !== 'retry-elsewhere') return finish(jobId, primary.outcome, primary.text, primary.payloadChars)

  // Only reached when the REST endpoint answered in a way that suggests it has changed
  // rather than that the account is in trouble — a retired decoration id looks like a 4xx.
  // A 429, a 401/403 or a network failure never lands here; those are answers about us, and
  // asking a second time would only make them worse.
  console.warn(`ApplyW: job-posting endpoint unavailable for ${jobId}, falling back to the SDUI call`)
  const fallback = await requestRsc(jobId, csrfToken, backoffLevel)
  return finish(jobId, fallback.outcome === 'retry-elsewhere' ? 'failed' : fallback.outcome, fallback.text, fallback.payloadChars)
}

interface AttemptResult {
  // 'retry-elsewhere' means "this endpoint didn't work, but the account is fine" — the only
  // case where trying the other transport is reasonable.
  outcome: LookupOutcome | 'retry-elsewhere'
  text: string
  payloadChars: number
}

// Shared across both transports: everything that is a statement about the account rather
// than about one endpoint.
async function classifyFailure(response: Response, backoffLevel: number): Promise<LookupOutcome | null> {
  if (response.status === 429) {
    await startBackoff(response.headers.get('Retry-After'), backoffLevel)
    reportLookupFailure('rate-limited')
    return 'rate-limited'
  }
  if (response.status === 401 || response.status === 403) {
    reportLookupFailure('forbidden')
    return 'failed'
  }
  return null
}

function classifyThrow(error: unknown): LookupOutcome {
  // AbortSignal.timeout rejects with a TimeoutError; anything else here is the network
  // itself failing. Worth telling them apart: one means LinkedIn is slow or throttling
  // quietly, the other that they're offline.
  reportLookupFailure((error as Error)?.name === 'TimeoutError' ? 'timeout' : 'network')
  return 'failed'
}

async function requestPosting(jobId: string, csrfToken: string, backoffLevel: number): Promise<AttemptResult> {
  let response: Response
  try {
    response = await fetch(postingUrl(jobId), {
      credentials: 'include',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        accept: 'application/vnd.linkedin.normalized+json+2.1',
        'csrf-token': csrfToken,
        'x-restli-protocol-version': '2.0.0',
        'x-li-lang': 'en_US'
      }
    })
  } catch (error) {
    return { outcome: classifyThrow(error), text: '', payloadChars: 0 }
  }

  const accountProblem = await classifyFailure(response, backoffLevel)
  if (accountProblem) return { outcome: accountProblem, text: '', payloadChars: 0 }
  if (!response.ok) return { outcome: 'retry-elsewhere', text: '', payloadChars: 0 }

  const body = (await response.json()) as { data?: { description?: { text?: string } }; description?: { text?: string } }
  const text = body?.data?.description?.text ?? body?.description?.text ?? ''
  // A 200 with no description is the endpoint working and the job genuinely having none —
  // not a reason to go asking a second endpoint the same question.
  return { outcome: text ? 'found' : 'empty', text, payloadChars: 0 }
}

async function requestRsc(jobId: string, csrfToken: string, backoffLevel: number): Promise<AttemptResult> {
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
    return { outcome: classifyThrow(error), text: '', payloadChars: 0 }
  }

  const accountProblem = await classifyFailure(response, backoffLevel)
  if (accountProblem) return { outcome: accountProblem, text: '', payloadChars: 0 }
  if (!response.ok) {
    reportLookupFailure('unexpected')
    return { outcome: 'failed', text: '', payloadChars: 0 }
  }

  const payload = await response.text()
  const text = extractProseFromRsc(payload)
  return { outcome: text ? 'found' : 'empty', text, payloadChars: payload.length }
}

function finish(jobId: string, outcome: LookupOutcome, text: string, payloadChars: number): LookupOutcome {
  if (outcome === 'found') {
    recordJobDescription(jobId, text)
    return 'found'
  }
  if (outcome === 'empty') {
    if (payloadChars > 0) {
      // Only meaningful for the RSC path, where an empty result can mean either "LinkedIn
      // sent nothing" or "the heuristics rejected a payload that did contain it". A large
      // payload here means the filters need tuning against a real sample.
      console.warn(`ApplyW: no description text found for job ${jobId} (payload ${payloadChars} chars)`)
    }
    // Remembered, not just reported. Without this the job keeps no language, the next
    // rescan re-queues it, and jobs that return nothing usable retry themselves forever.
    recordUndetectableLanguage(jobId)
  }
  return outcome
}

async function drainQueue(onQueueChanged: () => void): Promise<void> {
  if (isDraining) return
  isDraining = true
  try {
    while (queue.length > 0) {
      const { backoffUntil, level } = await readBackoff()
      // The queue is dropped rather than held when a guard stops us: whatever is still on
      // screen gets re-queued by the next rescan, and a backlog saved up across a half-hour
      // backoff would fire as exactly the burst the backoff exists to prevent.
      //
      // Both exits report. These are the only two ways detection can stop without a single
      // request having failed, so staying quiet here produced the worst possible symptom:
      // badges that never resolve, a filter that silently stops filtering, and nothing at
      // all in the console to explain it.
      if (Date.now() < backoffUntil) {
        isPaused = true
        reportLookupFailure('paused-backoff')
        queue.length = 0
        // Re-render so the jobs that were queued drop their spinner instead of appearing
        // to still be loading something that is no longer coming.
        onQueueChanged()
        return
      }
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        await tripCircuitBreaker()
        isPaused = true
        reportLookupFailure('paused-errors')
        consecutiveFailures = 0
        queue.length = 0
        onQueueChanged()
        return
      }

      const jobId = queue.shift()
      // hasDetectedLanguage covers jobs resolved in an earlier session — the whole point of
      // persisting the result is that they never cost a second request.
      if (!jobId || hasJobDescription(jobId) || hasDetectedLanguage(jobId)) continue
      // Nothing is allowed to retry forever, even without a cap on the total.
      const attempts = attemptsByJobId.get(jobId) ?? 0
      if (attempts >= MAX_ATTEMPTS_PER_JOB) continue
      attemptsByJobId.set(jobId, attempts + 1)

      inFlightJobId = jobId
      let outcome: LookupOutcome
      const startedAt = performance.now()
      try {
        outcome = await lookUpDescription(jobId, level)
      } finally {
        inFlightJobId = null
        lookupDurations.set(jobId, Math.round(performance.now() - startedAt))
      }
      if (outcome === 'rate-limited') {
        queue.length = 0
        onQueueChanged()
        return
      }

      // 'empty' counts as a success: LinkedIn answered, the job is recorded, nothing is
      // wrong. Only an actual failure feeds the circuit breaker.
      if (outcome === 'failed') {
        consecutiveFailures += 1
      } else {
        consecutiveFailures = 0
        isPaused = false
        if (level > 0) await clearBackoffEscalation()
      }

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
