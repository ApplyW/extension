// LinkedIn's job search address, in one place. Two things open it — the popup's primary
// button and the floating button injected on LinkedIn's Jobs home — and they must not drift
// apart, for the same reason site.ts exists: two copies means one of them gets forgotten.
//
// LinkedIn redirects the old /jobs/search/ here now, so this is the only address worth
// sending anyone to.
//
// It carries a default query rather than opening bare: the point of the button is to land
// on a filtered list of results, and a search with no terms gives ApplyW nothing to filter.
// This is a starting point, not a preference — the user retypes it the moment they want
// something else — so it isn't stored or configurable.
export const DEFAULT_JOBS_SEARCH_QUERY = 'Software Engineer'

export const JOBS_SEARCH_URL = `https://www.linkedin.com/jobs/search-results/?keywords=${encodeURIComponent(
  DEFAULT_JOBS_SEARCH_QUERY
)}`
