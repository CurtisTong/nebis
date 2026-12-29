
    export const NS = 'nebis'
    export const REVISION_ROUTE = 'api/nebis/revision'
    export const REPORT_ROUTE = 'api/nebis/report'
    export const TRACE_ROUTE = 'api/nebis/trace'
    export const PROPOSAL_ROUTE = 'api/nebis/proposal'
    export const EXPLAIN_ROUTE = 'api/nebis/explain'
    export const TEAM_ROUTE = 'api/nebis/team'
    export const ACTION_ROUTE = 'api/nebis/action'
    export const SHORTCUT_ROUTE = 'api/nebis/shortcut'
    export const ASSETS_ROUTE = 'api/nebis/assets'
    export const CAPTURE_ROUTE = 'api/nebis/capture'
    export const POLL_MS = 1500
    export const POLL_ERROR_MS = 5000
    // A percentage over a handful of rows is noise dressed as a fact: "100% of
    // one skill" reads better as "1 read", which the legend beside it already
    // says. Below this many, the page prints no ratio at all.
    export const SMALL_SAMPLE = 5
    // The Host half truncates a reason at this length; the form says so rather
    // than letting the reader find out afterwards.
    export const MAX_REASON = 500
    // What a person did stays on the page until it is dismissed, so a merge
    // that cannot be rolled back is still there after the row is gone. Only the
    // most recent few are kept.
    export const MAX_OUTCOMES = 5
    // A session can hold hundreds of turns; the latest are the ones a reader
    // came for, and the count of the rest is said rather than printed.
    export const TURNS_SHOWN = 20