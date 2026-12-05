import { blockCompany, hideJob, type HiddenJob, type Settings } from '../shared/storage'
import { noteHide } from '../shared/metrics'
import { ensureLanguageDetected, getCachedLanguage, hasDetectedLanguage } from './language'
import { areLookupsPaused, getLookupDuration, isLookupPending } from './jobDescriptionLookup'
import { detectLanguageFromTitle } from './titleLanguage'
import { getJobDescription } from './jobDescriptions'

// LinkedIn serves job search results from two URLs today (see manifest.config.ts): the
// original /jobs/search/, which renders the classic BEM markup every selector below was
// first written against, and /jobs/search-results/ — the URL LinkedIn's own search bar
// actually navigates to now — which renders a completely different, newer design: every
// element uses hashed atomic-CSS classes (e.g. "_46f248c1") instead of named ones, so none
// of those are usable as selectors. The one durable hook on a new-style card is its own
// `componentkey="job-card-component-ref-<id>"` (a LinkedIn-assigned id, not a style hash)
// plus its buttons' aria-labels, which read the same in both designs. Every extractor below
// tries the legacy selector first, then falls back to the new-style path, so this works
// regardless of which page a visit lands on. The new-style paths are cross-checked against
// two independent real samples (different searches, different facets) — flag it here if a
// selector below turns out wrong on a third rather than silently patching it.
export const JOB_CARD_SELECTOR =
  'li[data-occludable-job-id], div[role="button"][componentkey^="job-card-component-ref-"]'

const ACTION_BUTTON_CLASS = 'applyw-action-button'
// Tracked separately from the Hide button above, not under the same class: a new-style
// card's company name is read by walking siblings (getNewStyleInfoSiblings) and can be
// missing on the pass that injects Hide, so Block has to be able to arrive on a later
// rescan rather than being skipped forever by a shared "already injected" check.
const BLOCK_BUTTON_CLASS = 'applyw-block-button'
// Same red as the legacy detail-pane Block button (topCardBlockButton.ts) — blocking a
// whole company is the less reversible of the two actions, so it doesn't share the Hide
// button's neutral treatment.
const BLOCK_RED = '#ef4444'
// Amber, not red: a paused lookup is "not yet", not "something is wrong". Same hue as the
// non-recoverable marker in errorNotice.ts.
const STALLED_AMBER = '#b4540a'
// LinkedIn's own per-card "X" dismiss button — aria-label is "Dismiss <job title> job", so
// matched by prefix rather than the full label. Present, with the same aria-label shape, on
// both card designs.
const NATIVE_DISMISS_BUTTON_SELECTOR = 'button[aria-label^="Dismiss "]'
const COMPANY_NAME_SELECTOR = '.artdeco-entity-lockup__subtitle'
// LinkedIn already combines location and workplace type into one string per <li> here
// (e.g. "Netherlands (Remote)") — joined rather than just reading the first, in case a
// card ever renders a second item (e.g. salary) in the same wrapper.
const LOCATION_ITEM_SELECTOR = '.job-card-container__metadata-wrapper li'
const FOOTER_ITEM_SELECTOR = '.job-card-container__footer-item'
const LANGUAGE_BADGE_CLASS = 'applyw-language-badge'
// Where the language badge gets inserted — see renderLanguageBadge.
const TITLE_LINK_SELECTOR = '.job-card-list__title--link'

const NEW_CARD_ID_PREFIX = 'job-card-component-ref-'
// "Dismiss <title> job" is the one accessible string the new design still exposes
// verbatim, so it doubles as the source of the plain job title there — see getJobTitle.
const NEW_DISMISS_LABEL_PATTERN = /^Dismiss (.+) job$/

function getNewStyleDismissButton(card: Element): HTMLElement | null {
  return card.querySelector<HTMLElement>(NATIVE_DISMISS_BUTTON_SELECTOR)
}

// New-style cards have no company/location class to key off. Two independent real card
// dumps confirmed the same structure: inside the info column, the title sits in its own
// wrapper, followed by a company <div>, followed by one or more location <p>s, all as
// siblings — so this walks from the title wrapper (the one durable anchor there) rather
// than guessing a class.
function getNewStyleInfoSiblings(card: Element): Element[] {
  const titleWrapper = card.querySelector('[data-display-contents="true"] > p')?.parentElement
  if (!titleWrapper) return []
  const siblings: Element[] = []
  for (let node = titleWrapper.nextElementSibling; node; node = node.nextElementSibling) siblings.push(node)
  return siblings
}

export function getJobId(card: Element): string | null {
  const legacyId = card.getAttribute('data-occludable-job-id')
  if (legacyId) return legacyId
  const componentKey = card.getAttribute('componentkey')
  return componentKey?.startsWith(NEW_CARD_ID_PREFIX) ? componentKey.slice(NEW_CARD_ID_PREFIX.length) : null
}

export function getCompanyName(card: Element): string | null {
  const legacyText = card.querySelector(COMPANY_NAME_SELECTOR)?.textContent
  if (legacyText) return legacyText.trim()
  const text = getNewStyleInfoSiblings(card)[0]?.textContent
  return text ? text.trim() : null
}

export function getJobLocation(card: Element): string {
  const legacyItems = Array.from(card.querySelectorAll(LOCATION_ITEM_SELECTOR))
  const items = legacyItems.length > 0 ? legacyItems : getNewStyleInfoSiblings(card).slice(1)
  return items
    .map((item) => item.textContent?.trim())
    .filter((text): text is string => Boolean(text))
    .join(' · ')
}

// The title link's own href carries a long tracking query string (eBP=..., trk=...) that
// isn't meant to be stored/reused — LinkedIn's permalink format is just the job id, seen in
// that same href's path (/jobs/view/<id>/...), so build a clean link from the id instead.
function getJobUrl(jobId: string): string {
  return `https://www.linkedin.com/jobs/view/${jobId}/`
}

// Shows the detected language right next to the job title, inline with LinkedIn's own
// "verified" icon — reads as part of the title rather than a separate row. Looked up (not
// a stale flag) each call so a recycled title link's badge gets updated/cleared for
// whatever job it's currently showing.
function renderLanguageBadge(card: HTMLElement, languageCode: string | null): void {
  const anchor = card.querySelector(TITLE_LINK_SELECTOR)
  if (!anchor) return

  let badge = anchor.querySelector<HTMLElement>(`.${LANGUAGE_BADGE_CLASS}`)
  if (!languageCode) {
    badge?.remove()
    return
  }

  if (!badge) {
    badge = document.createElement('span')
    badge.className = LANGUAGE_BADGE_CLASS
    Object.assign(badge.style, {
      display: 'inline-block',
      marginLeft: '6px',
      padding: '1px 6px',
      fontSize: '11px',
      fontWeight: '600',
      letterSpacing: '0.02em',
      textTransform: 'uppercase',
      borderRadius: '10px',
      border: '1px solid rgba(128, 128, 128, 0.5)',
      opacity: '0.75',
      verticalAlign: 'middle'
    })
    anchor.appendChild(badge)
  }
  if (badge.textContent !== languageCode) badge.textContent = languageCode
}

// Keyframes can't be expressed as an inline style, and this is the only animation in the
// content script, so it carries its own one-line stylesheet rather than earning a file.
const SPINNER_STYLE_ID = 'applyw-spinner-style'

function ensureSpinnerStyle(): void {
  if (document.getElementById(SPINNER_STYLE_ID)) return
  const style = document.createElement('style')
  style.id = SPINNER_STYLE_ID
  style.textContent = '@keyframes applyw-spin{to{transform:rotate(360deg)}}'
  document.head.appendChild(style)
}

function createSpinner(): HTMLSpanElement {
  ensureSpinnerStyle()
  const spinner = document.createElement('span')
  spinner.setAttribute('aria-hidden', 'true')
  Object.assign(spinner.style, {
    display: 'inline-block',
    width: '10px',
    height: '10px',
    border: '1.5px solid currentColor',
    borderTopColor: 'transparent',
    borderRadius: '50%',
    opacity: '0.7',
    animation: 'applyw-spin 0.7s linear infinite'
  })
  return spinner
}

// The language marker on a new-style card, in the same actions row as Hide and Block. The
// legacy page puts this next to the title instead (see renderLanguageBadge) — that page has
// a title link to hang it off, and this one has no element for it but the actions row.
//
// Three states, because "no badge yet" and "couldn't tell" mean very different things to
// someone wondering why a job wasn't filtered:
//   - a spinner while the job's description is queued or in flight
//   - the two-letter code once detected
//   - a dash once detection ran and found nothing
// A job in none of those — unknown, with no lookup coming, because no filter needs one or a
// guard stopped the queue — gets no badge at all, rather than a spinner that never stops.
function renderNewStyleLanguageBadge(
  card: HTMLElement,
  jobId: string | null,
  languageCode: string | null,
  isFromTitle: boolean
): void {
  // Legacy cards also have a Dismiss button, so the actions row alone doesn't identify the
  // design — the absence of the legacy container is what does, same test injectActionButtons
  // uses.
  if (card.querySelector('.job-card-list__actions-container')) return
  const actionsContainer = getNewStyleDismissButton(card)?.parentElement
  if (!actionsContainer) return

  const isDetected = isFromTitle || (jobId !== null && hasDetectedLanguage(jobId))
  const isPending = jobId !== null && isLookupPending(jobId)
  // A job left unresolved because lookups are paused keeps its badge and turns into a "!".
  // Removing it would be the worst of the three options: the row looks identical to a job
  // nobody ever needed to read, so a pause is indistinguishable from the feature not
  // existing. This says "not done, and here's why" in one character.
  const isStalled = jobId !== null && !isDetected && !isPending && areLookupsPaused()
  let badge = actionsContainer.querySelector<HTMLElement>(`.${LANGUAGE_BADGE_CLASS}`)

  if (!isDetected && !isPending && !isStalled) {
    badge?.remove()
    return
  }

  if (!badge) {
    badge = document.createElement('span')
    badge.className = LANGUAGE_BADGE_CLASS
    Object.assign(badge.style, {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      minWidth: '26px',
      height: '20px',
      flex: '0 0 auto',
      marginLeft: '4px',
      padding: '0 5px',
      fontSize: '11px',
      fontWeight: '600',
      letterSpacing: '0.02em',
      textTransform: 'uppercase',
      borderRadius: '2px',
      border: '1px solid rgba(128, 128, 128, 0.5)',
      color: 'inherit',
      opacity: '0.75'
    })
    actionsContainer.insertBefore(badge, actionsContainer.firstChild)
  }

  if (isPending && !isDetected) {
    const label = 'Detecting this job’s language'
    if (badge.getAttribute('aria-label') !== label) {
      badge.setAttribute('aria-label', label)
      badge.title = label
      badge.replaceChildren(createSpinner())
    }
    return
  }

  if (isStalled) {
    const label = 'Language detection is paused — ApplyW will read this job later'
    badge.style.color = STALLED_AMBER
    badge.style.borderColor = STALLED_AMBER
    badge.style.opacity = '1'
    if (badge.getAttribute('aria-label') !== label) {
      badge.setAttribute('aria-label', label)
      badge.title = label
      badge.replaceChildren('!')
    }
    return
  }

  // Reset in case this badge was showing the stalled state a moment ago — the element is
  // reused, so the amber has to be undone explicitly.
  badge.style.color = 'inherit'
  badge.style.borderColor = 'rgba(128, 128, 128, 0.5)'
  badge.style.opacity = '0.75'

  const text = languageCode ?? '–'
  // Says where the answer came from: a title-based call is a judgement made without reading
  // the posting, and someone wondering why a job vanished deserves to know that.
  const label = !languageCode
    ? "ApplyW couldn’t detect this job’s language"
    : isFromTitle
      ? `Read from the job title as "${languageCode}"`
      : `Job description detected as "${languageCode}"`
  if (badge.textContent !== text) badge.replaceChildren(text)
  if (badge.getAttribute('aria-label') !== label) {
    badge.setAttribute('aria-label', label)
    badge.title = label
  }
}

// The language badge (see renderLanguageBadge) lives *inside* the title link as a child
// element, so a plain textContent read would pick up its 2-letter code too — cloned and
// stripped out here so keyword matching only ever sees the actual title text.
export function getJobTitle(card: Element): string | null {
  const titleLink = card.querySelector(TITLE_LINK_SELECTOR)
  if (titleLink) {
    const clone = titleLink.cloneNode(true) as Element
    clone.querySelector(`.${LANGUAGE_BADGE_CLASS}`)?.remove()
    const text = clone.textContent
    return text ? text.trim() : null
  }

  // New-style cards have no title link to clone-and-strip from — the visible title <span>
  // there now also hosts our language badge, so instead this reads the one other place
  // LinkedIn still exposes the plain title text: the native Dismiss button's own aria-label.
  const dismissLabel = getNewStyleDismissButton(card)?.getAttribute('aria-label')
  const match = dismissLabel?.match(NEW_DISMISS_LABEL_PATTERN)
  return match ? match[1].trim() : null
}

// Memoised by title text: the same handful of titles is classified on every rescan of every
// recycled card. Cleared rather than evicted when it grows, since a fresh search is mostly
// fresh titles anyway.
const titleLanguageCache = new Map<string, string | null>()
const TITLE_CACHE_LIMIT = 2000

// The language a card's title clearly gives away, or null — null being the usual answer, and
// the one that means "this job's description is still needed".
export function getTitleLanguage(card: Element): string | null {
  const title = getJobTitle(card)
  if (!title) return null
  const cached = titleLanguageCache.get(title)
  if (cached !== undefined) return cached
  if (titleLanguageCache.size >= TITLE_CACHE_LIMIT) titleLanguageCache.clear()
  const language = detectLanguageFromTitle(title)
  titleLanguageCache.set(title, language)
  return language
}

// Companies are matched case-insensitively so "R+V Versicherung" and a differently-cased
// mention of the same company are treated as one block entry.
export function normalizeCompanyName(name: string): string {
  return name.trim().toLowerCase()
}

function hideCard(card: HTMLElement): void {
  card.style.display = 'none'
}

// LinkedIn shows badges like "Viewed" and "Applied" as short text in the card footer.
// Matched by text (both have now been seen in real markup) rather than a state-specific
// class, and `startsWith` covers a possible "Applied 2d ago" variant. New-style cards have
// no footer-item class at all — the badge is just a plain <p> in a "·"-separated meta row
// — so this also checks every <p> in the card; harmless on legacy cards too, since a plain
// text match there only ever fires on the same words.
function hasFooterState(card: Element, label: string): boolean {
  const items = [...card.querySelectorAll(FOOTER_ITEM_SELECTOR), ...card.querySelectorAll('p')]
  return items.some((item) => {
    const text = item.textContent?.trim()
    return text === label || text?.startsWith(`${label} `)
  })
}

function reportStorageError(action: string, error: unknown): void {
  console.error(`ApplyW: failed to ${action}`, error)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Whole-word match (case-insensitive) so "Java" doesn't match inside "JavaScript" — not a
// stemmed/partial match, so "Junior" also won't match "Juniors".
function containsAnyWord(lowerText: string, words: Set<string>): boolean {
  return Array.from(words).some((word) => new RegExp(`\\b${escapeRegExp(word)}\\b`).test(lowerText))
}

// Which words matched, not just whether any did — the per-word tallies in metrics.ts need
// to know which one caught the job.
function matchingWords(lowerText: string, words: Set<string>): string[] {
  return Array.from(words).filter((word) => new RegExp(`\\b${escapeRegExp(word)}\\b`).test(lowerText))
}

// Matches against the title (always known immediately) and the description (arrives
// later, if at all — see jobDescriptions.ts) — a word in either counts. Same "only hide on
// a positive, known mismatch" rule as language filtering below applies per-criterion:
// - must-exclude can hide as soon as the title alone matches; a word only in a
//   not-yet-arrived description can't cause a false hide.
// - must-include can only fail once the description has arrived (or never comes) — a title
//   that doesn't match yet might still be satisfied by the description.
interface KeywordVerdict {
  hidden: boolean
  // Which of the two rules fired, so metrics.ts can attribute the hide.
  reason?: 'excludedWord' | 'missingWord'
  // Every excluded word that matched — a job can be caught by several at once.
  matchedWords: string[]
}

function evaluateKeywords(
  card: Element,
  jobId: string | null,
  mustIncludeWords: Set<string>,
  mustExcludeWords: Set<string>
): KeywordVerdict {
  if (mustIncludeWords.size === 0 && mustExcludeWords.size === 0) return { hidden: false, matchedWords: [] }

  const title = getJobTitle(card)
  const description = jobId ? getJobDescription(jobId) : undefined
  const lowerTitle = title ? title.toLowerCase() : ''
  const lowerDescription = description?.toLowerCase()

  // Checked first, matching the precedence metrics.ts attributes by.
  const excluded = new Set<string>(matchingWords(lowerTitle, mustExcludeWords))
  if (lowerDescription !== undefined) {
    for (const word of matchingWords(lowerDescription, mustExcludeWords)) excluded.add(word)
  }
  if (excluded.size > 0) return { hidden: true, reason: 'excludedWord', matchedWords: Array.from(excluded) }

  const matchesInclude =
    containsAnyWord(lowerTitle, mustIncludeWords) ||
    (lowerDescription !== undefined && containsAnyWord(lowerDescription, mustIncludeWords))
  if (mustIncludeWords.size > 0 && !matchesInclude && lowerDescription !== undefined) {
    return { hidden: true, reason: 'missingWord', matchedWords: [] }
  }

  return { hidden: false, matchedWords: [] }
}

function createLegacyActionButton(label: string, ariaLabel: string, onClick: () => void): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.textContent = label
  button.className = ACTION_BUTTON_CLASS
  button.setAttribute('aria-label', ariaLabel)
  // Plain styling instead of LinkedIn's artdeco-button classes, which assume an
  // icon-sized box and wrap short text like "Hide"/"Block" onto multiple lines.
  Object.assign(button.style, {
    whiteSpace: 'nowrap',
    padding: '4px 12px',
    marginLeft: '4px',
    fontSize: '14px',
    lineHeight: '20px',
    borderRadius: '16px',
    border: '1px solid rgba(0, 0, 0, 0.6)',
    background: 'transparent',
    cursor: 'pointer'
  })
  button.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    onClick()
  })
  return button
}

function createHideIcon(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('aria-hidden', 'true')

  const eye = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  eye.setAttribute('d', 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z')
  const pupil = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
  pupil.setAttribute('cx', '12')
  pupil.setAttribute('cy', '12')
  pupil.setAttribute('r', '3')
  const slash = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  slash.setAttribute('d', 'M3 3l18 18')
  svg.append(eye, pupil, slash)
  return svg
}

function createBlockIcon(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('aria-hidden', 'true')

  const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
  circle.setAttribute('cx', '12')
  circle.setAttribute('cy', '12')
  circle.setAttribute('r', '9')
  const slash = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  slash.setAttribute('d', 'M5.6 5.6 18.4 18.4')
  svg.append(circle, slash)
  return svg
}

// Matches the icon-button footprint of the row it's joining (More options, Dismiss) on the
// new-style card, rather than the legacy pill above — kept as its own builder since the two
// pages are styled deliberately differently here, not just adapted from one another.
function createNewStyleActionButton(
  className: string,
  ariaLabel: string,
  icon: SVGSVGElement,
  color: string,
  onClick: () => void
): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = className
  button.setAttribute('aria-label', ariaLabel)
  Object.assign(button.style, {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '32px',
    height: '32px',
    flexShrink: '0',
    marginLeft: '4px',
    padding: '0',
    border: 'none',
    borderRadius: '50%',
    background: 'transparent',
    color,
    cursor: 'pointer'
  })
  button.appendChild(icon)
  button.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    onClick()
  })
  return button
}

// Injects a Hide button in place of LinkedIn's own Dismiss ("X") button, which is hidden —
// it's a separate, LinkedIn-side hide mechanism that duplicates ours without going through
// our own storage, so keeping both visible would just be two different "hide" buttons that
// do different things.
//
// Where Block lives differs by page, and not for aesthetic reasons. On the legacy page it
// is only in the opened job's detail pane (topCardBlockButton.ts): blocking a company is
// bigger and less undoable than hiding one job, so it belongs in the view where you have
// actually looked at the company. That pane has no company-name selector confirmed against
// a real sample of the new design, and a new-style card's own company name does have one
// (getCompanyName), so on that page Block sits on the card instead — reachable, but drawn
// in red rather than sharing the Hide button's neutral treatment, and undoable from the
// popup's blocked-companies list.
//
// LinkedIn virtualizes this list: a card's inner content (including the actions
// container) can be torn down and rebuilt as it scrolls in/out of view, so "already
// processed" is checked against the live container's own children rather than a flag
// on the outer <li> — a flag there would survive the rebuild and skip re-injecting.
export function injectActionButtons(card: HTMLElement): void {
  const jobId = getJobId(card)
  const legacyActionsContainer = card.querySelector('.job-card-list__actions-container')
  // New-style cards have no actions-container class — two real dumps confirmed the Dismiss
  // button's own parent is that same role: a small row holding it alongside a "More
  // options" button, so it's used directly rather than guessed.
  const actionsContainer = legacyActionsContainer ?? getNewStyleDismissButton(card)?.parentElement ?? null
  if (!jobId || !actionsContainer) return

  // Checked unconditionally (not just on first injection) since LinkedIn's recycling could
  // in principle restore it independently of our own buttons.
  const dismissButton = actionsContainer.querySelector<HTMLElement>(NATIVE_DISMISS_BUTTON_SELECTOR)
  if (dismissButton) dismissButton.style.display = 'none'

  const onHide = (): void => {
    // Snapshotted now, not re-read later — LinkedIn recycles this card's content once
    // it's hidden and scrolled away, so this is the only moment this data is available.
    const job: HiddenJob = {
      jobId,
      title: getJobTitle(card) ?? 'Job',
      url: getJobUrl(jobId),
      company: getCompanyName(card) ?? '',
      location: getJobLocation(card),
      hiddenAt: Date.now()
    }
    void hideJob(job)
      .then(() => hideCard(card))
      .catch((error) => reportStorageError('hide job', error))
  }

  // Re-read at click time, never closured at injection: LinkedIn recycles a card's content
  // as it scrolls, so a name captured earlier could belong to a different job by the time
  // the button is pressed. The block takes effect through index.ts's storage-change
  // listener, which rescans and hides every card from that company.
  const onBlock = (): void => {
    const company = getCompanyName(card)
    if (!company) return
    void blockCompany(normalizeCompanyName(company)).catch((error) =>
      reportStorageError(`block company ${company}`, error)
    )
  }

  if (legacyActionsContainer) {
    if (!card.querySelector(`.${ACTION_BUTTON_CLASS}`)) {
      actionsContainer.appendChild(createLegacyActionButton('Hide', 'Hide this job', onHide))
    }
    return
  }

  // The new-style card's actions row is a tight strip built for exactly two icon buttons
  // (More options, Dismiss) — the legacy text pill placed inline there got clipped/
  // squeezed out of view entirely (confirmed: it was in the DOM, just not visible). This
  // matches that row's own icon-button footprint instead — kept only on this page; the
  // legacy pill above is unchanged on /jobs/search/.
  if (!card.querySelector(`.${ACTION_BUTTON_CLASS}`)) {
    actionsContainer.appendChild(
      createNewStyleActionButton(ACTION_BUTTON_CLASS, 'Hide this job', createHideIcon(), 'inherit', onHide)
    )
  }

  const companyName = getCompanyName(card)
  if (!companyName) return
  const blockLabel = `Block ${companyName}`
  const existingBlockButton = card.querySelector<HTMLButtonElement>(`.${BLOCK_BUTTON_CLASS}`)
  if (!existingBlockButton) {
    actionsContainer.appendChild(
      createNewStyleActionButton(BLOCK_BUTTON_CLASS, blockLabel, createBlockIcon(), BLOCK_RED, onBlock)
    )
  } else if (existingBlockButton.getAttribute('aria-label') !== blockLabel) {
    // Re-synced rather than left alone: a button that outlives a recycle must not keep
    // naming the company it was created for.
    existingBlockButton.setAttribute('aria-label', blockLabel)
  }
}

export function applyHiddenState(
  card: HTMLElement,
  hiddenJobIds: Set<string>,
  blockedCompanies: Set<string>,
  settings: Settings,
  selectedLanguages: Set<string>,
  mustIncludeWords: Set<string>,
  mustExcludeWords: Set<string>
): void {
  const jobId = getJobId(card)
  const companyName = getCompanyName(card)
  const isHiddenJob = jobId !== null && hiddenJobIds.has(jobId)
  const isBlockedCompany = companyName !== null && blockedCompanies.has(normalizeCompanyName(companyName))
  const isHiddenApplied = settings.hideApplied && hasFooterState(card, 'Applied')
  const isHiddenViewed = settings.hideViewed && hasFooterState(card, 'Viewed')

  // The description is the authority whenever there is one. Short of that, a title that is
  // *clearly* not English is trusted (see titleLanguage.ts for why only that direction), and
  // is what lets most non-English listings be filtered instantly without a request. A title
  // guess is never stored, so it simply gives way the moment a description arrives.
  let descriptionLanguage: string | null = null
  if (jobId) {
    const description = getJobDescription(jobId)
    descriptionLanguage = description ? ensureLanguageDetected(jobId, description) : (getCachedLanguage(jobId) ?? null)
  }
  const titleLanguage = descriptionLanguage || !settings.detectLanguageFromTitle ? null : getTitleLanguage(card)
  const detectedLanguage = descriptionLanguage ?? titleLanguage
  renderLanguageBadge(card, detectedLanguage)
  renderNewStyleLanguageBadge(card, jobId, detectedLanguage, titleLanguage !== null)
  if (jobId) noteResolution(jobId, getJobTitle(card), descriptionLanguage, titleLanguage)

  // Only hide on a positive, known mismatch — a job whose language hasn't resolved yet
  // (or couldn't be detected) stays visible rather than being hidden on missing data.
  const isHiddenByLanguage =
    selectedLanguages.size > 0 && detectedLanguage !== null && !selectedLanguages.has(detectedLanguage)
  const keywords = evaluateKeywords(card, jobId, mustIncludeWords, mustExcludeWords)

  const isHidden =
    isHiddenJob || isBlockedCompany || isHiddenApplied || isHiddenViewed || isHiddenByLanguage || keywords.hidden

  // Set unconditionally (not just hide) so a recycled card correctly ends up visible
  // when reused for a job that isn't hidden/blocked.
  card.style.display = isHidden ? 'none' : ''

  if (jobId) {
    const reasons: string[] = []
    if (isHiddenJob) reasons.push('hidden by you')
    if (isBlockedCompany) reasons.push(`blocked company "${companyName}"`)
    if (isHiddenApplied) reasons.push('already applied (Hide Applied is on)')
    if (isHiddenViewed) reasons.push('already viewed (Hide Viewed is on)')
    if (isHiddenByLanguage) {
      reasons.push(
        `language "${detectedLanguage}" from the ${titleLanguage !== null ? 'title' : 'description'}` +
          ` is not one of the selected [${Array.from(selectedLanguages).join(', ')}]`
      )
    }
    if (keywords.reason === 'excludedWord') reasons.push(`contains excluded word(s): ${keywords.matchedWords.join(', ')}`)
    if (keywords.reason === 'missingWord') {
      reasons.push(`contains none of the required words: ${Array.from(mustIncludeWords).join(', ')}`)
    }
    logVisibilityChange(jobId, getJobTitle(card), reasons)
  }

  // Exactly one reason per job, most deliberate first — see PRIMARY_REASON_ORDER in
  // metrics.ts. noteHide() ignores a job it has already counted, so calling it on every
  // rescan is safe.
  if (isHidden && jobId) {
    if (isHiddenJob) noteHide(jobId, 'manual')
    else if (isBlockedCompany) noteHide(jobId, 'company')
    else if (keywords.reason === 'excludedWord') noteHide(jobId, 'excludedWord', keywords.matchedWords)
    else if (keywords.reason === 'missingWord') noteHide(jobId, 'missingWord')
    else if (isHiddenByLanguage) noteHide(jobId, 'language')
    else if (isHiddenApplied) noteHide(jobId, 'applied')
    else if (isHiddenViewed) noteHide(jobId, 'viewed')
  }
}

// --- Console diagnostics -----------------------------------------------------------------
//
// applyHiddenState runs for every card on every rescan, so everything below logs only on a
// change — never once per pass, which would bury the console in repeats.

// Why each job is currently hidden, as last logged: logged when a job is hidden, hidden for
// a different reason, or shown again.
const loggedHideReasons = new Map<string, string>()

function logVisibilityChange(jobId: string, title: string | null, reasons: string[]): void {
  const verdict = reasons.join('; ')
  const previous = loggedHideReasons.get(jobId)
  if (verdict === (previous ?? '')) return

  const label = `job ${jobId}${title ? ` "${title}"` : ''}`
  if (verdict) {
    loggedHideReasons.set(jobId, verdict)
    console.log(`ApplyW: hiding ${label} — ${verdict}`)
  } else {
    loggedHideReasons.delete(jobId)
    console.log(`ApplyW: showing ${label} again — no filter hides it any more`)
  }
}

// When this page first saw each job, so "resolved in N ms" means time from the card
// appearing to its language being known — what the user actually waits for.
const firstSeenAt = new Map<string, number>()
type ResolutionSource = 'title' | 'description'
const loggedResolutions = new Map<string, ResolutionSource>()

// Logs once when a job's language becomes known, saying how. A title answer can later be
// replaced by a description (opening the job, say), so that is logged once more; a
// description answer is final.
function noteResolution(jobId: string, title: string | null, descriptionLanguage: string | null, titleLanguage: string | null): void {
  if (!firstSeenAt.has(jobId)) firstSeenAt.set(jobId, performance.now())

  const source: ResolutionSource | null =
    descriptionLanguage !== null
      ? 'description'
      : titleLanguage !== null
        ? 'title'
        : hasDetectedLanguage(jobId)
          ? 'description'
          : null
  if (!source) return
  const previous = loggedResolutions.get(jobId)
  if (previous === 'description' || previous === source) return
  loggedResolutions.set(jobId, source)

  const ms = Math.round(performance.now() - (firstSeenAt.get(jobId) ?? performance.now()))
  const language = descriptionLanguage ?? titleLanguage ?? 'unknown'
  const label = `job ${jobId}${title ? ` "${title}"` : ''}`

  let how: string
  if (source === 'title') {
    how = 'from the title — no request needed'
  } else {
    const chars = getJobDescription(jobId)?.length
    const requestMs = getLookupDuration(jobId)
    const size = chars === undefined ? '' : `, ${chars} chars`
    if (requestMs !== undefined) how = `from the description, fetched by ApplyW (request ${requestMs} ms${size})`
    else if (chars !== undefined) how = `from the description, read from LinkedIn's own response (no request${size})`
    else how = 'remembered from an earlier visit — no request needed'
  }
  const replaced = previous === 'title' ? ' (replacing the title-based answer)' : ''
  console.log(`ApplyW: resolved ${label} as "${language}" ${how} in ${ms} ms${replaced}`)
}
