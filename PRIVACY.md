# Privacy Policy

_Last updated: December 1, 2026_

ApplyW is a browser extension that runs entirely on your device. This page
describes what it does and does not do with your data.

## Nothing is transmitted

ApplyW has no backend server, no analytics, and no account. Nothing you do with
it is transmitted, sold, or shared — not with ApplyW, not with anyone else.
There is nowhere for your data to go: ApplyW has no server to send it to.

It does read the job listings on the page and save some of what it reads on your
device. Chrome Web Store policy asks for that to be described even when it never
leaves your browser, so the two sections below set out exactly what is read and
what is kept.

### The one request ApplyW makes

On LinkedIn's newer job search results page, and only there, ApplyW asks
LinkedIn itself for a job's description — the same request LinkedIn's own page
makes when you open that job, sent to LinkedIn and to nobody else.

It exists because that page, unlike the older one, never loads descriptions in
bulk, and the language filter has nothing to judge a job by without one. On the
older page no request is made: the descriptions are already being loaded, and
ApplyW just reads them.

It is bounded on purpose:

- **Only when a filter needs it.** If you have no language filter and no
  required keywords set, ApplyW never makes this request at all.
- **Only once per listing, ever.** The detected language is saved on your
  device, so a job ApplyW has already read is never requested again — not in
  this session, and not in any later one.
- **Not at all when the title already gives it away.** A job titled in a
  language other than English is judged from its title alone, with no request.
  Only jobs with an English or unclear title are looked up, since those are the
  ones whose description might be in any language.
- **Not at all when you open the job yourself.** Opening a listing makes
  LinkedIn load its description anyway; ApplyW reads that one and asks for
  nothing. This is also what keeps language detection working while it is
  paused.
- **Only for jobs still on your screen**, one at a time, never in parallel.
- **It stops the moment LinkedIn pushes back.** If LinkedIn asks ApplyW to
  slow down, it stops and waits at least as long as it is told to — and waits
  longer each time it happens. If several attempts fail in a row it stops of
  its own accord for a while rather than keep trying, and it never asks about
  the same job more than twice.

No part of this leaves LinkedIn. The description that comes back is used to
detect the job's language, is kept only in memory, and is gone when you close
the page.

## Data storage

The following is saved locally in your browser, via the standard
`chrome.storage.local` extension API, and never leaves your device:

- Job listings you've hidden — the listing's ID, title, link, company, location,
  and the time you hid it, so the extension can show you that list and let you
  unhide individual jobs
- Company names you've blocked
- Your "Hide Applied" / "Hide Viewed", language, and keyword filter preferences
- Counts of how many listings each filter has hidden for you, including how many
  times each of your excluded words matched, so the metrics page can show
  which filters are actually helping
- The IDs of listings already counted — up to 5,000, oldest forgotten first — so
  that scrolling the same search twice doesn't count a listing twice
- The language detected for each listing you've come across, stored as the
  listing's ID and a two-letter code. This is kept indefinitely on purpose: it
  is what stops ApplyW ever reading the same listing twice, so the longer you
  use it the fewer requests it makes

Job description text is never stored. It is read while the page is open, used to
detect the language and to match your keywords, and discarded when you leave.

This data is only accessible to the ApplyW extension itself, stays on your
device, and is deleted automatically if you remove the extension.

## Deleting your data

Removing the extension deletes all of it. Short of that, "Unhide all" in the
hidden jobs list and Unblock in the blocked companies list clear those entries,
and emptying your keyword and language selections clears those.

## Permissions

ApplyW requests:

- **`storage`** — to save the preferences above locally in your browser.
- **Access to all of `linkedin.com`** — LinkedIn is a single-page app, so
  reaching a job search page by clicking a link elsewhere doesn't reload the
  page, and an extension can only see a page at all if it's already present
  when that happens. ApplyW is technically present on every LinkedIn page for
  that reason, but it only reads or changes anything on three of them:
  `linkedin.com/jobs/` (a single button pointing you to LinkedIn's own job
  search, since that page has no link to it) and the two job search pages
  (`.../jobs/search/...` and `.../jobs/search-results/...`), where it reads
  listing content (title, company name, location, description, language) to
  hide, block, and filter listings, and adds its own controls to the page.
  On the older job search page, reading the full description means observing
  responses LinkedIn's own page already loads for the listings it shows you. On
  the newer one there are no such responses, so ApplyW asks LinkedIn for a
  description itself — within the limits described under "The one request
  ApplyW makes" above, and only when one of your filters needs it. Either way
  it never alters what LinkedIn receives, and never looks outside those job
  listings. On every other LinkedIn page — your profile, feed, messages,
  and so on — ApplyW reads nothing and changes nothing. This all happens
  locally, in your browser; nothing about any page or your activity on it is
  sent to ApplyW or any third party.

## The metrics page

The metrics page on [applyw.app](https://applyw.app/)
can ask the extension for the counts described above and display them. This is a
request from the page to the extension inside your own browser — no network
request is made, and nothing is sent to ApplyW or anyone else. It can only read
those counts, and nothing else. If the extension isn't installed, the page shows
nothing.

Only ApplyW's own site may ask. That is `applyw.app`, plus the address the site
used before it had its own domain (`applyw.chudnovskyi-v.workers.dev`), which is
listed only until everyone has updated and will be removed in a later version.
No other website can reach the extension.

## The website

[applyw.app](https://applyw.app/) has
no analytics, no tracking pixels, no advertising, and sets no cookies. It asks you
for nothing and stores nothing in your browser. Like any website it is served by a
host — Cloudflare — which keeps its own standard server logs; ApplyW neither reads
nor receives them.

## Changes to this policy

If this policy changes, the update will be reflected on this page with a
new "last updated" date above.

## Contact

Questions or concerns? [Open an issue](https://github.com/ApplyW/extension/issues).
