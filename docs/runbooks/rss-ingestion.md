# RSS ingestion runbook

## Phase 0 quota spike

Measured on 2026-08-30 with Node.js 22.12.0, Wrangler 4.127.1,
workerd 1.20260828.1, Feedsmith 2.9.6, and the local D1 implementation shipped
with Wrangler. `feedsmith@2.9.6` was the npm `latest` release; prerelease 3.x
tags were deliberately not selected. The measurements are reproducible with:

```sh
npm ci
npm run typecheck
npm test
npm run test:integration
npm run benchmark
npm run deploy:dry-run
```

The runtime fixture suite parses RSS 2.0, Atom, RDF/RSS 1.0, and JSON Feed
inside workerd. Each fixture has three items. The benchmark executes 25 samples
at each feed count after module startup:

| Feed documents | Items/run | Input bytes/run | Parse p50 | Parse p95 | External subrequests |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 30 | 8,931 | 2 ms | 4 ms | 10 |
| 25 | 75 | 22,568 | 4 ms | 4 ms | 25 |
| 40 | 120 | 36,170 | 5 ms | 6 ms | 40 |

`performance.now()` in local workerd is millisecond-granularity wall time. The
fixture benchmark does no asynchronous I/O while timed, so it is a useful
local CPU proxy, not deployed-account CPU telemetry. Network wait is excluded
from Cloudflare CPU accounting, but response decoding, parsing, normalization,
logging, and serialization will add CPU beyond this isolated parser result.

The native D1 JSON spike passes one 174,891-byte parameter to one prepared
`INSERT ... SELECT FROM json_each` statement. A fresh 2,000-item insert took
3 ms and reported 2,000 changes; replay took 2 ms and reported zero changes.
This is one D1 query per call and proves conflict-ignore replay behavior without
using 2,000 bound parameters. The test performs two D1 queries in total.

The dry-run Worker bundle is 347.41 KiB raw and 83.82 KiB gzip. The macOS test
harness (npm, Vitest, workerd, and helper processes together) reported a maximum
resident set of 487,784,448 bytes, which is not an isolate-memory measurement
and must not be compared directly with the Workers limit. The enforceable
memory envelope is therefore based on application bounds: five concurrent
512 KiB response buffers use at most 2.5 MiB of feed-body storage, and the
measured 2,000-item D1 JSON payload is 171 KiB. Deployed memory must be checked
in Workers Metrics during the canary; any memory-limit outcome stops rollout.

The fetch accounting tests prove one `fetch()` call per feed at 10, 25, and 40
feeds. Redirects are disabled (`redirect: "manual"`), so a normal poll spends
exactly one external subrequest per selected feed. A full run is designed to
use a bounded number of D1 bulk calls rather than one query per item. Phase 0
uses one insert query; the complete pipeline will record its exact D1 query and
chunk count in each run.

## Deployment tier decision

Production requires Workers Paid (Standard). Do not deploy the 15-minute cron
on Workers Free.

The local 40-feed parser p95 of 6 ms consumes 60% of the Free plan's 10 ms cron
CPU allowance before response decoding, article normalization, DAO work, and
logging. It therefore does not meet the plan's required 30% safety margin for
the complete pipeline. Free also allows only 50 external subrequests per
invocation, leaving ten requests of headroom at 40 feeds and no safe retry
budget. Workers Paid gives a 30-second CPU limit for a cron running more often
than hourly and a default 10,000-subrequest envelope. The Worker explicitly
caps CPU at 30 seconds in `wrangler.jsonc`.

As of 2026-08-30, Workers Paid has a USD 5 monthly minimum. It includes 10
million requests and 30 million CPU milliseconds per month; overages are USD
0.30 per million requests and USD 0.02 per million CPU milliseconds. A
15-minute cron is about 2,880 invocations in a 30-day month, far inside the
included request allowance. D1 Paid includes 25 billion rows read, 50 million
rows written, and 5 GB storage per month; additional usage is billed according
to Cloudflare's current D1 rates. Review current prices before production:

- https://developers.cloudflare.com/workers/platform/pricing/
- https://developers.cloudflare.com/workers/platform/limits/
- https://developers.cloudflare.com/d1/platform/pricing/
- https://developers.cloudflare.com/d1/platform/limits/

## Approved initial hard limits

| Setting | Initial value | Rationale |
| --- | ---: | --- |
| `MAX_FEEDS_PER_RUN` | 40 | measured parser load; keeps the initial canary bounded |
| `MAX_ITEMS_PER_FEED` | 200 | caps normalization and persistence work at 8,000 candidates/run |
| `MAX_FEED_RESPONSE_BYTES` | 524,288 | bounds each buffered feed body at 512 KiB |
| `FEED_FETCH_TIMEOUT_MS` | 8,000 | bounds a single attempt's wall time |
| `POLL_CONCURRENCY` | 5 | remains below the six simultaneous outgoing-connection limit |
| `POLL_LEASE_SECONDS` | 600 | below the 15-minute schedule interval |

The RSS client permits three attempts. Its total retry budget is derived as
three attempt timeouts plus 300 ms for the bounded 100/200 ms backoffs (24.3 s
at the default timeout), so a full first-attempt timeout does not suppress the
configured retries.

Forty feeds is the approved initial support envelope, not evidence that a
larger set is safe. The preview canary must capture actual CPU time, wall time,
memory outcomes, response bytes, external subrequests, D1 query/chunk counts,
rows read, and rows written. Increase `MAX_FEEDS_PER_RUN` only after p95 usage
retains at least 30% headroom against every applicable limit. If 40 feeds cannot
finish reliably on Paid, reduce the cap; do not weaken the 15-minute promise or
add queues/sharding without a separate design phase.

## Local smoke test

Apply the spike migration, start Wrangler, and invoke the local scheduled
route printed by the current CLI:

```sh
npm run db:migrate:local
npm run dev
curl --fail http://localhost:8787/healthz
curl --fail http://localhost:8787/cdn-cgi/local/scheduled
```

The quota-spike parsing and bulk-insert endpoints were removed from the public
Worker surface after Phase 0; their reproducible checks remain in `npm test`,
`npm run test:integration`, and `npm run benchmark`. Cloudflare also documents
`/cdn-cgi/handler/scheduled` for local scheduled testing when Wrangler is
started with its scheduled-test mode; use the route Wrangler prints for the
installed CLI version.

## Feed administration API

Every `/api/*` request requires the `ADMIN_API_TOKEN` Worker secret. The API
fails closed when the secret is absent. Keep the token in an environment
variable and never paste its value into shell history, documentation, URLs, or
logs. For local development, copy `.dev.vars.example` to the gitignored
`.dev.vars` and replace its placeholder. For a deployed Worker, set the secret
with `npx wrangler secret put ADMIN_API_TOKEN`.

The following examples assume the Worker is running on localhost and
`ADMIN_API_TOKEN` is already present in the shell environment:

```sh
curl --fail-with-body \
  --header "Authorization: Bearer ${ADMIN_API_TOKEN:?ADMIN_API_TOKEN is required}" \
  http://localhost:8787/api/feeds

curl --fail-with-body \
  --request POST \
  --header "Authorization: Bearer ${ADMIN_API_TOKEN:?ADMIN_API_TOKEN is required}" \
  --header "Content-Type: application/json" \
  --data '{"name":"Example Technology","rssUrl":"https://example.com/feed.xml","siteUrl":"https://example.com","category":"technology","language":"en","sourceWeight":1}' \
  http://localhost:8787/api/feeds

curl --fail-with-body \
  --request PATCH \
  --header "Authorization: Bearer ${ADMIN_API_TOKEN:?ADMIN_API_TOKEN is required}" \
  --header "Content-Type: application/json" \
  --data '{"category":"engineering","sourceWeight":0.8}' \
  http://localhost:8787/api/feeds/FEED_ID

curl --fail-with-body \
  --request DELETE \
  --header "Authorization: Bearer ${ADMIN_API_TOKEN:?ADMIN_API_TOKEN is required}" \
  http://localhost:8787/api/feeds/FEED_ID

curl --fail-with-body \
  --request POST \
  --header "Authorization: Bearer ${ADMIN_API_TOKEN:?ADMIN_API_TOKEN is required}" \
  http://localhost:8787/api/pipeline/rss/poll

curl --fail-with-body \
  --header "Authorization: Bearer ${ADMIN_API_TOKEN:?ADMIN_API_TOKEN is required}" \
  "http://localhost:8787/api/pipeline/runs?limit=20"
```

Feed deletion is a soft disable: it leaves existing articles intact. To use a
different RSS URL, create a new feed and disable the old feed because `rssUrl`
is immutable after registration. List feeds with the optional `enabled`,
`limit`, and returned `cursor` query parameters.

## Preview and production rollout

Preview and production use distinct named Wrangler environments and distinct
D1 databases: `signal-feed-preview` and `signal-feed-production`. Neither
database identifier nor the admin token belongs in source control. Create both
databases in the target Cloudflare account, then add the returned
`database_id` to the matching `env.preview.d1_databases` or
`env.production.d1_databases` entry in `wrangler.jsonc`. Keep preview cron
disabled. Both deployment environments initially cap each run at five feeds;
production enables the 15-minute cron only after the preview checks pass.

Authenticate Wrangler, confirm the active account, and provision each secret
independently. The commands prompt for values and never put tokens on the
command line:

```sh
npx wrangler whoami
npx wrangler d1 create signal-feed-preview
npx wrangler d1 create signal-feed-production
npm run secret:put:preview
npm run secret:put:production
```

Before applying a remote migration, inspect the named environment and database
in the command and verify the pending list. Apply preview first. Do not apply a
production migration merely because preview succeeded; take a D1 Time Travel
bookmark and obtain the production rollout approval first.

```sh
npm run db:migrations:list:preview
npm run db:migrate:preview
npm run db:migrations:list:preview

npx wrangler d1 time-travel info signal-feed-production --env production
npm run db:migrations:list:production
npm run db:migrate:production
npm run db:migrations:list:production
```

Run the local checks and both named-environment bundle inspections before any
deployment:

```sh
npm run typecheck
npm test
npm run test:integration
npm ls --depth=0
npm run db:migrate:local
npm run deploy:dry-run
npm run deploy:dry-run:preview
npm run deploy:dry-run:production
```

Deploy preview, register three to five feeds covering RSS 2.0, Atom, RDF/RSS
1.0, and JSON Feed, then trigger a manual poll. Confirm that a replay creates
zero rows, a new item creates exactly one row, one feed exercises `304`, and a
broken feed produces `PARTIAL` without blocking the others. Inspect recent
runs through the API and compare them with D1 counts and Workers Metrics before
enabling production.

For the production canary, deploy with only the reviewed small feed set, retain
the five-feed cap, and observe at least 24 hours (96 scheduled intervals).
Disable cron and redeploy if counters diverge, duplicate rows appear, a memory
limit is reached, or p95 usage has less than 30% headroom. Never delete article
rows as part of rollback.

## Canary quota and counter baseline

The automated pre-canary baseline is 62 unit/runtime tests and 22
local-D1 integration tests passing, with a 418.53 KiB raw / 100.04 KiB gzip
default-environment bundle. A local zero-feed scheduled smoke run completed as
`SUCCEEDED` with feeds attempted/succeeded/failed `0/0/0` and items
received/new/duplicate `0/0/0`. These results prove the local execution path;
they are not deployed-account telemetry and cannot approve production.

Record the actual preview and production baseline below during the canary. Use
the latest 24-hour window, note the run count and feed mix, and record p50/p95
where the Cloudflare dashboard provides them. A blank value blocks rollout.

| Metric | Preview | Production (24 h) |
| --- | ---: | ---: |
| Observation window (UTC) | pending | pending |
| Scheduled/manual runs | pending | pending |
| Feeds attempted/succeeded/failed | pending | pending |
| Items received/new/duplicate | pending | pending |
| CPU time p50/p95 | pending | pending |
| Wall time p50/p95 | pending | pending |
| External subrequests/run p95 | pending | pending |
| D1 rows read/written | pending | pending |
| D1 queries/chunks per run p95 | pending | pending |
| Peak response bytes | pending | pending |
| Memory-limit outcomes | pending | pending |

Counter invariants for every completed run are
`feeds_attempted = feeds_succeeded + feeds_failed` and
`items_received = items_new + items_duplicate + invalid_items`. The current
schema does not persist `invalid_items`, so derive it from the structured run
log when reconciling a nonzero difference. Duplicate-row verification is a D1
query, not just the pipeline counter:

```sh
npx wrangler d1 execute signal-feed-preview --env preview --remote \
  --command "SELECT article_key, COUNT(*) AS copies FROM articles GROUP BY article_key HAVING copies > 1"
```
