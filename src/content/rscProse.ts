// Pulling readable text out of a React Flight (RSC) stream.
//
// Shared by two worlds on purpose: jobDescriptionLookup.ts (ISOLATED) uses it as a fallback
// when the Voyager endpoint isn't available, and pageBridge.ts (MAIN) uses it to read the
// response LinkedIn itself makes when the user opens a job. Separate bundles, one source —
// two copies of these heuristics would drift, and they're already the guessiest code here.
//
// The format is deliberately unspecified by React, so this doesn't parse it: every JSON
// string literal is pulled out and the structural scaffolding filtered away. Measured
// against the Voyager endpoint's authoritative `description.text`, this returns roughly 40%
// *more* text than the real description — the surplus being UI labels, section headings and
// button text. That surplus is mostly English regardless of the job's language, which is
// exactly the wrong thing to feed a language detector, and it is why this is the fallback
// now rather than the primary path.
const JSON_STRING_RE = /"((?:[^"\\]|\\.)*)"/g
// Attribute keys the stream uses for text slots, e.g. "text-attr-3".
const RSC_KEY_RE = /^text-attr-\d+$/
// Bare HTML tag names: "p", "div", "strong".
const TAG_NAME_RE = /^[a-z][a-z0-9]{0,5}$/
// One or more of the page's hashed atomic-CSS class names, e.g. "_46f248c1 bacff651".
const HASHED_CLASSNAME_RE = /^_?[a-f0-9]{6,8}(?:\s+_?[a-f0-9]{6,8})*$/
const MODULE_ID_RE = /^[a-f0-9]{32}$/

export function extractProseFromRsc(payload: string): string {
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

// The job id travels in the *request* body of an SDUI component call, not its URL, so
// anything watching these responses has to read it from what was sent.
export function jobIdFromRscBody(body: unknown): string | null {
  if (typeof body !== 'string') return null
  try {
    const parsed = JSON.parse(body) as { clientArguments?: { payload?: { jobId?: unknown } } }
    const jobId = parsed?.clientArguments?.payload?.jobId
    return typeof jobId === 'string' && jobId ? jobId : null
  } catch {
    return null
  }
}
