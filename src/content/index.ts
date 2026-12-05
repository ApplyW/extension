import {
  getBlockedCompanies,
  getHiddenJobIds,
  getMustExcludeWords,
  getMustIncludeWords,
  getSelectedLanguages,
  getSettings
} from '../shared/storage'
import { JOB_CARD_SELECTOR, applyHiddenState, getJobId, getTitleLanguage, injectActionButtons } from './jobCard'
import { queueDescriptionLookups } from './jobDescriptionLookup'
import { injectFilterToggles } from './filterToggles'
import { syncLanguageFilter } from './languageFilter'
import { syncTopCardBlockButton } from './topCardBlockButton'
import { listenForJobDescriptions } from './jobDescriptions'
import { primeLanguageCache } from './language'

// Version and id included so two installed copies (a dev build next to the store one) are
// obvious at a glance — they fight over the same cards and look exactly like a bug.
console.log(`ApplyW: loaded v${chrome.runtime.getManifest().version} (${chrome.runtime.id})`)

// The Keywords panel isn't mounted while it's reworked, and its rules are switched off with
// it. Applying words the user can no longer see or change is an invisible filter: must-include
// in particular only bites once a description arrives, so listings vanished right after their
// language was detected, with nothing on screen to explain why. Stored words are left
// untouched — flip this and re-mount syncKeywordFilter to bring both back together.
const IS_KEYWORD_FILTER_ENABLED = false
const NO_WORDS = new Set<string>()

// Languages detected in previous sessions, loaded once. Started here rather than awaited at
// the call site so it overlaps with everything else, and awaited before the first scan that
// could queue a lookup: a job whose language is already on record must never be paid for
// again, and the cache being empty for the first second would do exactly that.
const languageCacheReady = primeLanguageCache()

let rescanTimer: ReturnType<typeof setTimeout> | undefined
let domObserver: MutationObserver | undefined
let hasStoppedForInvalidatedContext = false
// The language selection as last logged. Logged on every change so a batch of "showing
// again" lines in the console reads as what it is — the selection changing — rather than a
// mystery.
let loggedLanguageFilter: string | null = null

function logLanguageFilter(selectedLanguages: Set<string>): void {
  const current = selectedLanguages.size > 0 ? `[${Array.from(selectedLanguages).sort().join(', ')}]` : 'off'
  if (current === loggedLanguageFilter) return
  console.log(`ApplyW: language filter ${loggedLanguageFilter === null ? 'is' : 'changed to'} ${current}`)
  loggedLanguageFilter = current
}

// This script now runs on all of linkedin.com (see manifest.config.ts), not just the two
// job-search URLs it actually does anything on — LinkedIn is a single-page app, so reaching
// one of those by clicking a link from elsewhere is a client-side route change, not a real
// page load, and Chrome only injects content scripts on real navigations. Being present
// from whichever page the user actually started on is the only way to notice a route
// change into a job-search page at all. Cheap to check before doing any real work — the
// MutationObserver below already fires on every DOM change site-wide, so without this,
// every one of those (LinkedIn's feed included) would trigger a full storage read + DOM
// scan for nothing.
function isJobSearchPage(): boolean {
  return location.pathname.startsWith('/jobs/search/') || location.pathname.startsWith('/jobs/search-results/')
}

// The new design, which is the only page that needs descriptions fetched — the legacy page
// gets them free from pageBridge.ts, off requests LinkedIn was making anyway.
function isNewStyleSearchPage(): boolean {
  return location.pathname.startsWith('/jobs/search-results/')
}

// Reloading/updating the extension severs an already-open tab's connection to chrome.*
// APIs — chrome.runtime.id reads as undefined once that's happened, with no exception
// thrown, which is what makes it usable as a cheap check before every rescan. Without
// this, a stale tab would keep retrying (and failing) on every scroll/DOM change for the
// rest of its life instead of stopping once and telling the user to refresh.
function stopForInvalidatedContext(): void {
  if (hasStoppedForInvalidatedContext) return
  hasStoppedForInvalidatedContext = true
  clearTimeout(rescanTimer)
  domObserver?.disconnect()
  console.warn('ApplyW: the extension was updated — refresh this page to keep using ApplyW.')
}

// Debounced so a burst of DOM mutations, or several job languages resolving back to
// back, collapse into a single rescan instead of one each.
function scheduleRescan(): void {
  if (hasStoppedForInvalidatedContext || !isJobSearchPage()) return
  clearTimeout(rescanTimer)
  rescanTimer = setTimeout(() => void scanForCards(), 200)
}

async function scanForCards(): Promise<void> {
  if (!chrome.runtime?.id) {
    stopForInvalidatedContext()
    return
  }

  await languageCacheReady

  let hiddenJobIds, blockedCompanies, settings, selectedLanguages, storedIncludeWords, storedExcludeWords
  try {
    ;[hiddenJobIds, blockedCompanies, settings, selectedLanguages, storedIncludeWords, storedExcludeWords] =
      await Promise.all([
        getHiddenJobIds(),
        getBlockedCompanies(),
        getSettings(),
        getSelectedLanguages(),
        getMustIncludeWords(),
        getMustExcludeWords()
      ])
  } catch {
    stopForInvalidatedContext()
    return
  }
  const mustIncludeWords = IS_KEYWORD_FILTER_ENABLED ? storedIncludeWords : NO_WORDS
  const mustExcludeWords = IS_KEYWORD_FILTER_ENABLED ? storedExcludeWords : NO_WORDS
  logLanguageFilter(selectedLanguages)

  // Each card wrapped in its own try/catch: the new-style card layout (see jobCard.ts's
  // dual-DOM note) is reverse-engineered from a handful of real samples, not a stable
  // published structure, so an unusual card is a real possibility, not just theoretical.
  // Without this, one bad card throwing here would abort the whole forEach — silently
  // skipping every card after it *and* the filter-pill injection below, which happens to
  // run after this loop in the same function.
  const needDescriptionJobIds: string[] = []
  document.querySelectorAll<HTMLElement>(JOB_CARD_SELECTOR).forEach((card) => {
    try {
      applyHiddenState(card, hiddenJobIds, blockedCompanies, settings, selectedLanguages, mustIncludeWords, mustExcludeWords)
      injectActionButtons(card)
      // Only cards still on screen are worth a description — one already hidden for another
      // reason can't be un-hidden by what its description turns out to say. And a title that
      // already settles the language makes the request pointless — unless must-include words
      // are set, which can only ever be checked against the description itself.
      const jobId = card.style.display === 'none' ? null : getJobId(card)
      const isSettledByTitle = settings.detectLanguageFromTitle && getTitleLanguage(card) !== null
      if (jobId && (mustIncludeWords.size > 0 || !isSettledByTitle)) needDescriptionJobIds.push(jobId)
    } catch (error) {
      console.error('ApplyW: failed to process a job card', error)
    }
  })

  // The one case where ApplyW makes a request of its own, and only ever this one: the new
  // design publishes no bulk description response to read, so a language or must-include
  // filter there has nothing to judge a job by unless it asks. Gated on the user actually
  // having such a filter set — with neither, nothing is ever requested. See
  // jobDescriptionLookup.ts for the budget and backoff that bound it.
  if (isNewStyleSearchPage() && (selectedLanguages.size > 0 || mustIncludeWords.size > 0)) {
    queueDescriptionLookups(needDescriptionJobIds, scheduleRescan)
  }
  void injectFilterToggles(scheduleRescan)
  syncLanguageFilter(selectedLanguages, scheduleRescan)
  // The Keywords filter is deliberately not mounted for now, and its rules are off with it —
  // see IS_KEYWORD_FILTER_ENABLED. keywordFilter.ts is intact; re-mount with syncKeywordFilter.
  syncTopCardBlockButton(blockedCompanies, scheduleRescan)
}

// Triggers on *any* subtree change under <body>, not just whole new cards being added:
// LinkedIn virtualizes this list, so a card already in the DOM can have its inner content
// torn down and rebuilt as it scrolls in/out of view. scanForCards() is idempotent, so
// rescanning on every batch is safe — scheduleRescan() just debounces it to stay cheap.
function observeJobList(): void {
  domObserver = new MutationObserver(scheduleRescan)
  domObserver.observe(document.body, { childList: true, subtree: true })
}

if (isJobSearchPage()) void scanForCards()
observeJobList()

// Re-apply hidden state when the popup edits blocked companies / hidden jobs (e.g.
// unblocking a company), so the page reflects it without needing a reload.
// Keys that are ApplyW's own bookkeeping rather than anything the page renders from.
// Without this exclusion the extension feeds itself: every description lookup writes its
// timestamp, every detected language gets flushed, and each of those fires this listener,
// which schedules a rescan, which re-queues lookups, which write again. A tight loop of
// full DOM scans and storage reads, triggered by ApplyW's own writes.
const BOOKKEEPING_KEYS = new Set([
  'applyw:jobLanguages',
  'applyw:lookupBackoffUntil',
  'applyw:lookupBackoffLevel',
  'applyw:metricCounts',
  'applyw:metricWordCounts',
  'applyw:metricSeenJobIds'
])

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return
  // A change that touches nothing but bookkeeping changes nothing on screen. Anything else
  // — the popup unhiding a job, a filter being applied — still rescans immediately.
  if (Object.keys(changes).every((key) => BOOKKEEPING_KEYS.has(key))) return
  scheduleRescan()
})

// Rescans when pageBridge.ts (a MAIN-world script) hands over a job's full description,
// so language detection can upgrade from the title-based guess to the real thing.
listenForJobDescriptions(scheduleRescan)
