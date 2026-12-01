// A small notice, bottom-right of the page, for the one thing that can fail in a way the
// user would otherwise never understand: language detection needs a job's description, and
// on the new-style page that means asking LinkedIn for it (see jobDescriptionLookup.ts).
// When that stops working the symptom is silence — badges that never resolve and a language
// filter that quietly stops filtering — which reads as "the extension is broken" with no
// way to tell what happened or what to do. This says what happened and offers the one
// useful action.
//
// Deliberately not a blocking dialog and never more than one at a time: it reports a
// degraded optional feature, not a failure of the page the user is actually trying to use.

const NOTICE_ID = 'applyw-error-notice'
const ISSUES_URL = 'https://github.com/ApplyW/extension/issues'

const MARK = '#24314c'
const SIGNAL = '#1a7bff'
const WARN = '#b4540a'
const SHEAR = 'skewX(-18deg)'

export type LookupFailure =
  | 'rate-limited'
  | 'forbidden'
  | 'timeout'
  | 'network'
  | 'signed-out'
  | 'unexpected'
  | 'paused-errors'
  | 'paused-backoff'

// What each failure actually means for the user, in their terms rather than the protocol's.
// `recoverable` ones resolve on their own and say so; the rest are worth reporting.
const MESSAGES: Record<LookupFailure, { text: string; recoverable: boolean }> = {
  'rate-limited': {
    text: "LinkedIn asked ApplyW to slow down, so language detection has paused. It'll resume on its own — filters you've already set keep working on the jobs it has read.",
    recoverable: true
  },
  forbidden: {
    text: 'LinkedIn refused ApplyW\'s request for job descriptions, so language detection has stopped. Reloading the page sometimes clears this.',
    recoverable: false
  },
  timeout: {
    text: 'LinkedIn took too long to send a job description, so language detection skipped that listing.',
    recoverable: true
  },
  network: {
    text: "Couldn't reach LinkedIn to read a job description, so language detection has stopped. Check your connection.",
    recoverable: true
  },
  'signed-out': {
    text: 'ApplyW could not read job descriptions — you may be signed out of LinkedIn. Signing back in should fix it.',
    recoverable: false
  },
  unexpected: {
    text: "LinkedIn returned something ApplyW didn't understand, so language detection has stopped. This usually means LinkedIn changed their site and ApplyW needs an update.",
    recoverable: false
  },
  'paused-errors': {
    text: 'Several attempts to read job descriptions failed in a row, so ApplyW has stopped trying for a while rather than keep hammering LinkedIn. It tries again later; jobs it already read stay filtered.',
    recoverable: true
  },
  'paused-backoff': {
    text: 'Language detection is paused because LinkedIn asked ApplyW to slow down. It resumes on its own, and waits longer each time this happens — jobs it already read stay filtered.',
    recoverable: true
  }
}

// One notice per failure kind per page: a queue that trips the same guard on every job
// would otherwise stack up dozens of identical notices.
const alreadyShown = new Set<LookupFailure>()

function createTick(color: string): HTMLSpanElement {
  const tick = document.createElement('span')
  tick.setAttribute('aria-hidden', 'true')
  Object.assign(tick.style, {
    display: 'inline-block',
    width: '3px',
    height: '14px',
    flex: '0 0 auto',
    marginTop: '1px',
    background: color,
    transform: SHEAR
  })
  return tick
}

function createCloseButton(onClose: () => void): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.textContent = '×'
  button.setAttribute('aria-label', 'Dismiss')
  Object.assign(button.style, {
    flex: '0 0 auto',
    marginLeft: 'auto',
    padding: '0 2px',
    border: 'none',
    background: 'transparent',
    color: '#667089',
    font: '600 18px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    cursor: 'pointer'
  })
  button.addEventListener('click', onClose)
  return button
}

export function reportLookupFailure(kind: LookupFailure): void {
  if (alreadyShown.has(kind)) return
  alreadyShown.add(kind)

  const message = MESSAGES[kind]
  console.warn(`ApplyW: description lookup failed (${kind}) — ${message.text}`)

  // Replaced rather than stacked: a second kind of failure supersedes the first, and two
  // overlapping panels in the corner of LinkedIn would be worse than the problem.
  document.getElementById(NOTICE_ID)?.remove()

  const notice = document.createElement('div')
  notice.id = NOTICE_ID
  notice.setAttribute('role', 'status')
  Object.assign(notice.style, {
    position: 'fixed',
    right: '24px',
    bottom: '24px',
    zIndex: '9999',
    display: 'flex',
    alignItems: 'flex-start',
    gap: '10px',
    maxWidth: '340px',
    padding: '14px 16px',
    // The popup's geometry: 2px corners, no pills, one sheared tick as the marker.
    borderRadius: '2px',
    border: '1px solid rgba(36, 49, 76, 0.12)',
    background: '#ffffff',
    boxShadow: '0 2px 16px rgba(15, 23, 42, 0.18)',
    font: '400 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    color: '#1b2438'
  })

  notice.appendChild(createTick(message.recoverable ? SIGNAL : WARN))

  const body = document.createElement('div')
  const title = document.createElement('div')
  title.textContent = 'ApplyW'
  Object.assign(title.style, { fontWeight: '600', marginBottom: '2px', color: MARK })
  const text = document.createElement('div')
  text.textContent = message.text
  body.append(title, text)

  // Only offered where reporting it would actually tell us something. A rate limit or a
  // dropped connection is not a bug, and inviting an issue for it wastes the user's time.
  if (!message.recoverable) {
    const link = document.createElement('a')
    link.href = ISSUES_URL
    link.target = '_blank'
    link.rel = 'noreferrer noopener'
    link.textContent = 'Report this'
    Object.assign(link.style, {
      display: 'inline-block',
      marginTop: '8px',
      color: SIGNAL,
      fontWeight: '600',
      textDecoration: 'none'
    })
    body.appendChild(link)
  }

  notice.appendChild(body)
  notice.appendChild(createCloseButton(() => notice.remove()))
  document.body.appendChild(notice)
}
