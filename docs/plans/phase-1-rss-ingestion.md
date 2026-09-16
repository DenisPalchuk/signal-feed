# Plan: Phase 1 — RSS Ingestion

Дата: 2026-08-30

Статус: локальная реализация завершена; Preview/production canary ожидает выполнения

Scope первой фазы: реестр RSS-источников, polling раз в 15 минут, parsing,
нормализация URL, дедупликация и сохранение новых Article в Cloudflare D1.

## Overview

Первая фаза создаёт один TypeScript Cloudflare Worker с двумя entrypoints:
native HTTP API для управления feeds и `scheduled()` handler для polling. Один
composition root собирает слои по образцу `telegram-to-rss`: `routers` вызывают
`services`, сервисы используют `dao` и внешние `sdk`, `entities` не зависят от
инфраструктуры, а `init.ts` явно связывает реализации.

```mermaid
flowchart LR
    Admin["Admin / curl"] -->|"Bearer + /api/feeds"| Router["Native HTTP routers"]
    Router --> FeedService["FeedsService"]
    FeedService --> FeedsDao["FeedsDao"]
    Cron["Cron */15 min"] --> PollingService["FeedPollingService"]
    PollingService --> FeedSdk["RSS SDK: fetch + Feedsmith"]
    FeedSdk --> Sources["RSS / Atom / RDF / JSON Feed"]
    PollingService --> IngestionService["ArticleIngestionService"]
    IngestionService --> ArticlesDao["ArticlesDao"]
    PollingService --> RunsDao["PipelineRunsDao"]
    FeedsDao --> D1["Cloudflare D1"]
    ArticlesDao --> D1
    RunsDao --> D1
```

Результат фазы:

> При повторном polling одного и того же feed каждый логический RSS item
> хранится в `articles` не более одного раза, а новые items появляются со
> статусом `NEW` без вызовов AI.

## Validation Commands

- `npm run typecheck`
- `npm test`
- `npm run test:integration`
- `npm ls --depth=0`
- `npm run db:migrate:local`
- `npm run dev` и `curl http://localhost:8787/cdn-cgi/handler/scheduled`
- `npm run deploy:dry-run`

## 1. Цели

- Поднять минимальный portable backend на TypeScript, Cloudflare Workers и D1.
- Управлять feeds через небольшой authenticated API.
- Запускать один идемпотентный ingestion pipeline каждые 15 минут.
- Поддержать RSS 2.0, Atom, RDF/RSS 1.0 и JSON Feed готовым parser package.
- Нормализовать идентификаторы и URL до обращения к D1.
- Сделать дедупликацию атомарной на уровне уникального DB constraint, а не
  только предварительного `SELECT`.
- Изолировать ошибочный feed: его failure не должен останавливать остальные.
- С первого дня видеть received/new/duplicate/error counters и причины ошибок.
- Не превысить лимиты ответа, памяти, времени и числа запросов из-за одного
  некорректного источника.
- Оставить структуру готовой к Phase 2 без добавления AI в текущую фазу.

## 2. Не входит в первую фазу

- Rule filtering и любые keyword/topic rules.
- OpenAI, classification, embeddings, clustering и `Story`.
- Загрузка полного текста web-страницы и поиск HTML canonical link.
- Summary, frontend, digest, notifications и user feedback.
- Individual polling intervals; все enabled feeds считаются due раз в 15 минут.
- Cloudflare Queues, Workflows, Durable Objects и несколько Workers.
- Автоматическое удаление старых articles.
- OPML import/export.
- Multi-user permissions; API защищает один personal admin token.
- Автоматическое отключение feed после N ошибок.

## 3. Архитектурный стиль

Структура повторяет понятный pattern из `telegram-to-rss`:

```text
router -> service -> dao -> database
                  -> sdk -> external service
index.ts -> init.ts -> explicit dependency construction
```

Правила зависимостей:

1. `entities` содержат только domain types/constants и ничего не знают о
   `Request`, D1 или Feedsmith.
2. `routers` отвечают только за HTTP, auth, validation и mapping errors/status.
3. `services` содержат use cases, orchestration и правила идентификации Article.
4. `dao` инкапсулируют native D1 binding, prepared statements и SQL-specific
   bulk operations.
5. `sdk/rss` инкапсулирует `fetch`, retry, response limits и parser-specific
   структуры; Feedsmith types не выходят из SDK.
6. `init.ts` — единственное место construction/DI. DI container не добавлять.
7. `index.ts` — только Cloudflare `fetch`/`scheduled` entrypoints и вызов
   composition root.
8. Между слоями передавать обычные typed objects, не `Request` и не D1 rows.

В отличие от исходного `telegram-to-rss`, DAO contracts покрываются tests, а
идемпотентность закрепляется unique index в БД. Отдельные repository interfaces
не нужны, пока существует одна D1 implementation: в unit tests достаточно
малых structural fakes конкретных DAO contracts.

## 4. Целевая структура репозитория

```text
signal-feed/
  src/
    index.ts                         # Worker fetch + scheduled entrypoints
    init.ts                          # composition root
    config.ts                        # typed Env и runtime config validation
    entities/
      article.ts
      feed.ts
      pipeline-run.ts
    dao/
      articles.dao.ts
      feeds.dao.ts
      pipeline-lock.dao.ts
      pipeline-runs.dao.ts
    services/
      article-ingestion.service.ts
      article-normalization.service.ts
      feed-polling.service.ts
      feeds.service.ts
    sdk/
      rss/
        rss.client.ts                # bounded HTTP + conditional requests
        rss.parser.ts                # Feedsmith adapter
        rss.types.ts                 # SDK-local normalized item/result
    routers/
      feeds.router.ts
      health.router.ts
      pipeline.router.ts             # protected manual poll/status endpoints
      middlewares/
        auth.middleware.ts
        errors.middleware.ts
    db/
      migrations.ts                  # migration metadata for tests
    shared/
      errors.ts
      logger.ts
  tests/
    fixtures/feeds/
      rss-2.xml
      atom.xml
      rdf.xml
      json-feed.json
      malformed.xml
    unit/
    integration/
  migrations/
    0001_initial.sql
  docs/
    runbooks/rss-ingestion.md
  .dev.vars.example
  package.json
  package-lock.json
  tsconfig.json
  vitest.config.ts
  worker-configuration.d.ts
  wrangler.jsonc
```

`shared` не должен стать свалкой: туда попадают только cross-layer errors и
structured logger. Любая RSS-specific логика остаётся в `sdk/rss` или ingestion
services.

## 5. Минимальная политика зависимостей

Принцип: сначала использовать Workers Web APIs и D1 binding; добавлять package
только если самописная замена должна реализовать сложный внешний стандарт.
В Phase 1 допускается одна production dependency:

| Задача | Решение | Почему package оправдан |
| --- | --- | --- |
| RSS/Atom/RDF/JSON Feed parsing | stable `feedsmith` | корректная поддержка нескольких feed standards сложнее небольшого локального helper |

Development dependencies ограничить необходимым toolchain:

| Задача | Решение |
| --- | --- |
| Type checking | `typescript` |
| Worker unit/integration tests | `vitest`, `vite`, `@cloudflare/vitest-plugin` |
| Local D1, generated binding types и deploy | `wrangler` |

Всё остальное реализовать platform primitives:

- routing — `URL` + `URLPattern` и маленькая таблица routes;
- request/response — native `Request`, `Response`, `Headers`;
- input validation — явные narrow validation functions для трёх маленьких DTO;
- database — typed D1 binding, `prepare().bind()`, `batch()` и SQL migrations;
- URL normalization — native `URL` + фиксированный tracking denylist;
- timeout/cancellation — `AbortController`/`AbortSignal`;
- retry — небольшой bounded loop с injected delay function;
- concurrency — локальный worker-pool helper на `Promise`;
- hashing/IDs — Web Crypto и `crypto.randomUUID()`;
- response size guard — `ReadableStream` reader + `TextDecoder`;
- HTTP mocks — injected `fetch` function, без отдельной mocking library.

Не добавлять Hono/Express, Zod, Drizzle, `normalize-url`, `p-limit`, `p-retry`,
Axios, UUID/date/crypto packages, DI container, ESLint или formatter package.
Production dependency фиксируется lockfile; beta/RC versions запрещены.

## 6. Domain entities и contracts

### Feed

```ts
type Feed = {
  id: string
  name: string
  rssUrl: string
  siteUrl: string | null
  category: string | null
  language: string | null
  sourceWeight: number
  enabled: boolean
  etag: string | null
  lastModified: string | null
  lastPolledAt: string | null
  lastSuccessAt: string | null
  errorCount: number
  lastErrorCode: string | null
  createdAt: string
  updatedAt: string
}
```

### Article

```ts
type ArticleStatus = 'NEW'

type Article = {
  id: string
  articleKey: string
  feedId: string
  guid: string | null
  url: string | null
  normalizedUrl: string | null
  urlHash: string | null
  title: string
  normalizedTitle: string
  rssDescription: string | null
  author: string | null
  language: string | null
  publishedAt: string | null
  firstSeenAt: string
  status: ArticleStatus
  createdAt: string
  updatedAt: string
}
```

`canonical_url` из README в Phase 1 не заполняется искусственно: настоящий HTML
canonical неизвестен до article fetcher из Phase 4. В D1 можно оставить nullable
`canonical_url` для будущего, но feed item link хранится как `url`, а его
детерминированная форма — как `normalized_url`.

### PipelineRun

```ts
type PipelineRunStatus = 'RUNNING' | 'SUCCEEDED' | 'PARTIAL' | 'FAILED' | 'SKIPPED'

type PipelineRun = {
  id: string
  trigger: 'CRON' | 'MANUAL'
  status: PipelineRunStatus
  feedsAttempted: number
  feedsSucceeded: number
  feedsFailed: number
  itemsReceived: number
  itemsNew: number
  itemsDuplicate: number
  startedAt: string
  finishedAt: string | null
  errorCode: string | null
}
```

## 7. D1 schema и invariants

### `feeds`

- `id TEXT PRIMARY KEY`;
- `rss_url TEXT NOT NULL` и unique index на normalized registry URL;
- metadata fields из `Feed`;
- `enabled INTEGER NOT NULL DEFAULT 1`;
- `source_weight REAL NOT NULL DEFAULT 1.0` с
  `CHECK (source_weight >= 0 AND source_weight <= 1)`;
- conditional request fields `etag`, `last_modified`;
- health fields `last_polled_at`, `last_success_at`, `error_count`,
  `last_error_code`;
- index `(enabled, last_polled_at)` для выбора due feeds.

### `articles`

- `id TEXT PRIMARY KEY`;
- `article_key TEXT NOT NULL UNIQUE` — окончательная защита exactly-once;
- foreign key `feed_id -> feeds.id`;
- Phase 1 fields из Article;
- `status TEXT NOT NULL DEFAULT 'NEW' CHECK (status = 'NEW')`;
- index `(feed_id, published_at DESC)`;
- index `(status, first_seen_at)` для Phase 2;
- non-unique index `url_hash` для будущего cross-feed exact duplicate analysis.

### `pipeline_runs`

- counters и timestamps из `PipelineRun`;
- index `(started_at DESC)`;
- unfinished run не блокирует следующий после истечения lease.

### `pipeline_locks`

- `name TEXT PRIMARY KEY`;
- `owner_id TEXT NOT NULL`;
- `lease_until TEXT NOT NULL`;
- atomic compare-and-set acquisition для lock `rss-polling`;
- normal completion освобождает lock; crash освобождается через lease expiry.

Все timestamps сохраняются как UTC ISO-8601. Handwritten D1 migration включает
foreign keys, constraints и indexes; SQL review обязателен. Production migration
только forward/additive и применяется явной командой Wrangler.

## 8. Article identification

Для каждого item `ArticleNormalizationService` строит source identity в таком
порядке:

1. непустой RSS/Atom GUID или Atom ID;
2. normalized item URL;
3. normalized title + valid `publishedAt`;
4. normalized title как последний fallback.

Затем:

```text
articleKey = SHA-256(feedId + "\0" + identityKind + "\0" + identityValue)
urlHash    = normalizedUrl ? SHA-256(normalizedUrl) : null
```

`feedId` обязателен: публикации разных источников остаются разными `Article`,
даже если они ссылаются на один URL. Объединение публикаций в `Story` относится
к Phase 3.

Нормализация title ограничивается Unicode normalization `NFKC`, trim,
whitespace collapse и lowercase. Стемминг, stop words и transliteration здесь
не нужны: это clustering concerns.

Локальная `normalizeArticleUrl()` использует native `URL` и зафиксированные
правила:

- разрешены только `http:` и `https:`;
- strip authentication и fragment;
- host переводится в lowercase, default ports и trailing slash нормализуются;
- удаляются `utm_*`, `fbclid`, `gclid` и согласованный список tracking keys;
- остальные query parameters сохраняются и сортируются;
- правила покрываются regression tests и меняются только вместе с новой
  версией identity policy.

Один GUID в одном feed всегда означает тот же Article, даже если title или URL
изменились в следующем response. Это сознательный приоритет identity над mutable
metadata; обновление существующей статьи в Phase 1 не выполняется.

## 9. Bulk deduplication и запись

Не выполнять `SELECT` для каждого item. `ArticlesDao.insertNew(items)` принимает
весь bounded run batch и делает один bulk `INSERT ... SELECT` из JSON parameter
через D1 `json_each`, с:

```sql
ON CONFLICT(article_key) DO NOTHING
```

Это DAO-specific optimization: все queries используют native D1 prepared
statements, а bulk SQL изолирован в `articles.dao.ts`. Причины:

- DB unique constraint остаётся источником истины при параллельном replay;
- один JSON parameter не упирается в D1 maximum 100 bound parameters;
- steady-state run не создаёт отдельный D1 query на каждый article;
- число inserted rows берётся из D1 `changes`; duplicates вычисляются как
  attempted minus inserted.

Размер JSON batch ограничить существенно ниже D1 row/statement/request limits.
Если bounded batch всё же превышает threshold, DAO делит его на несколько
предсказуемых chunks. Feed status updates также выполняются bulk через
`json_each`, а не одним `UPDATE` на feed.

## 10. RSS SDK contract

`RssClient.fetchAndParse(feed)` возвращает только normalized SDK result:

```ts
type FeedFetchResult =
  | { kind: 'not-modified'; etag: string | null; lastModified: string | null }
  | {
      kind: 'parsed'
      finalUrl: string
      etag: string | null
      lastModified: string | null
      items: ParsedFeedItem[]
    }
```

HTTP behavior:

- headers `User-Agent`, `Accept` для XML/Atom/JSON feeds;
- `If-None-Match` и `If-Modified-Since`, когда значения известны;
- `304` считается успешным poll с нулём items;
- bounded timeout на попытку и общий retry budget;
- retry только network errors, `408`, `425`, `429` и `5xx`;
- `Retry-After` учитывается в пределах общего budget;
- остальные `4xx`, invalid content type и parse errors не retry;
- response body читается с byte limit через stream reader;
- максимум items на feed берётся с нового конца feed и фиксируется config;
- HTML, binary и oversized responses отклоняются до parser;
- response body, article description и auth headers не логируются.

Feedsmith adapter преобразует разные форматы к одному `ParsedFeedItem` и
скрывает format-specific shape. Для невалидной даты сохраняется `null`, а не
текущее время. Item без title пропускается с counter; весь feed не падает, если
остальные items валидны.

Scheduled polling использует `redirect: "manual"`: redirect считается
configuration drift и не должен бесконтрольно расходовать subrequest budget.
Оператор регистрирует конечный URL как новый Feed и soft-disable старый.

## 11. Polling orchestration

`FeedPollingService.run(trigger)`:

1. Создаёт `runId` и атомарно пытается получить `rss-polling` lease.
2. При занятом lease сохраняет/логирует `SKIPPED` и завершает run без fetch.
3. Выбирает bounded set enabled feeds одним DAO query.
4. Обрабатывает feeds локальным `mapConcurrent` helper; initial concurrency `5`,
   не выше Workers simultaneous outgoing connections.
5. Каждый fetch выполняет маленький `retryTransient` loop в пределах per-feed
   timeout и общего числа попыток.
6. Собирает parsed items и per-feed outcomes; ошибка одного feed не reject-ит
   общий `Promise.all`.
7. Нормализует items, отбрасывает malformed entries с counters.
8. Одним/несколькими bounded bulk calls вставляет Articles с conflict-ignore.
9. Bulk-обновляет feed success/failure metadata и conditional headers.
10. Завершает `pipeline_runs` как `SUCCEEDED`, `PARTIAL` или `FAILED`.
11. Освобождает lease в `finally`; при hard termination работает expiry.

`scheduled()` обязан `await`-ить service run. Ручной endpoint использует тот же
service и тот же lock, поэтому не создаёт отдельный pipeline path.

## 12. Cloudflare limits и Phase 0 gate

На 2026-08-30 Workers Free имеет 10 ms CPU для cron с интервалом меньше часа,
50 external subrequests на invocation и D1 Free — 50 queries на invocation.
Parsing XML нескольких десятков feeds может превысить CPU ещё до сетевых
лимитов. Поэтому бесплатность нельзя считать доказанной архитектурой.

До основной реализации выполнить измеримый spike:

- собрать Worker на native Workers APIs + stable Feedsmith + native D1 binding;
- прогнать 10/25/40 реалистичных feed fixtures и live feeds;
- измерить CPU time, wall time, bundle size, peak response size и D1 query count;
- подтвердить, что один feed poll расходует ровно один external subrequest при
  отсутствии redirect;
- проверить bulk JSON insert на 2 000 items и повторный insert тех же keys;
- проверить maximum safe `MAX_FEEDS_PER_RUN` на реальном account plan;
- зафиксировать runtime profile в runbook.

Gate:

- если Free проходит с запасом минимум 30%, оставить Free;
- если не проходит CPU, выбрать Workers Paid до production или уменьшить scope;
- если число feeds превышает safe run budget, не обещать 15-minute freshness:
  либо Paid, либо отдельный Phase 1.1 design с queues/sharding;
- Queues и несколько Workers не добавлять скрыто в эту фазу.

Config содержит `MAX_FEEDS_PER_RUN`, `MAX_ITEMS_PER_FEED`,
`MAX_FEED_RESPONSE_BYTES`, `FEED_FETCH_TIMEOUT_MS`, `POLL_CONCURRENCY` и
`POLL_LEASE_SECONDS`. Defaults утверждаются по spike, а не угадываются.

## 13. HTTP API

Все `/api/*` endpoints требуют constant-time checked bearer `ADMIN_API_TOKEN`.
`GET /healthz` публичен, не вызывает D1 или external feeds и возвращает только
version/status.

### `GET /api/feeds`

Возвращает feeds и operational fields. Поддерживает `enabled`, bounded `limit`
и cursor; offset pagination не нужна.

### `POST /api/feeds`

```json
{
  "name": "Reuters Technology",
  "rssUrl": "https://example.com/feed.xml",
  "siteUrl": "https://example.com",
  "category": "technology",
  "language": "en",
  "sourceWeight": 1
}
```

Validation: length limits, `http/https`, no URL credentials, finite weight
`0..1`, normalized unique feed URL. Ответ `201`; duplicate registry URL — `409`.
Remote fetch не является частью transaction создания feed.

### `PATCH /api/feeds/:id`

Разрешает менять metadata и `enabled`; `rssUrl` в Phase 1 immutable, чтобы не
ломать source identity. Для другого URL создаётся новый Feed.

### `DELETE /api/feeds/:id`

Soft-disable feed и возвращает `204`; articles не удаляются.

### `POST /api/pipeline/rss/poll`

Protected manual запуск того же polling service. Ответ содержит `runId` и
summary. Endpoint предназначен для local/preview smoke test, не для публичного
scheduler.

### `GET /api/pipeline/runs`

Возвращает последние bounded runs для диагностики Phase 1.

Ошибки имеют стабильный envelope:

```json
{
  "error": {
    "code": "FEED_URL_ALREADY_EXISTS",
    "message": "Feed URL is already registered",
    "requestId": "..."
  }
}
```

Stack traces, raw feed bodies и D1 messages клиенту не возвращать.

## 14. Configuration и secrets

### `wrangler.jsonc`

- `main = "src/index.ts"`;
- fixed current `compatibility_date` на момент implementation;
- D1 binding `DB` и `migrations_dir = "migrations"`;
- cron `*/15 * * * *` в production environment;
- observability logs and traces explicitly enabled;
- 100% trace sampling during the bounded Phase 1 canary, reviewed before the
  feed set or number of pipeline phases grows;
- preview/dev не получают production cron автоматически.

### Runtime config

- `ADMIN_API_TOKEN` — Worker secret, обязателен fail-closed для `/api/*`;
- non-secret bounded limits из предыдущего раздела;
- `APP_ENV`, `APP_VERSION`;
- никаких OpenAI keys в Phase 1.

`.dev.vars.example` содержит только имена и безопасные placeholders. `.dev.vars`,
Cloudflare API token и database credentials запрещены Git. `config.ts` валидирует
env один раз на composition root и возвращает typed config.

## 15. Идемпотентность и failure semantics

- Повторный cron, manual retry и overlap безопасны из-за lease + unique
  `article_key` + `ON CONFLICT DO NOTHING`.
- Если fetch завершился, но DB commit упал, следующий run повторно fetch-ит и
  сохраняет data; feed watermark не сдвигается раньше article insert.
- Если article insert прошёл, а final run update упал, повторный run считает
  items duplicates; данные не теряются.
- `304` обновляет `last_polled_at`/`last_success_at`, но не меняет Article.
- Partial feed failure даёт run status `PARTIAL`; successful feeds commit-ятся.
- Parse error не стирает предыдущие `etag`/`last_modified`, чтобы оператор мог
  диагностировать источник; conditional headers можно очистить отдельным feed
  update позднее.
- Existing Article не обновляется mutable fields в этой фазе. Это исключает
  nondeterministic replacement и лишние writes.

## 16. Наблюдаемость

Каждый run пишет один structured start и finish event:

- `runId`, `trigger`, `status`, duration;
- feeds selected/succeeded/failed/not-modified;
- items received/valid/skipped/new/duplicate;
- fetch attempts, retry count, bytes received;
- normalized error code counts;
- D1 query/chunk count.

Per-feed warning содержит `runId`, `feedId`, hostname, attempt, duration,
HTTP/error code. Не логировать full URL query, XML/JSON body, titles,
descriptions, ETag value или bearer token.

Cloudflare Workers Traces включаются явно через
`observability.traces.enabled`; общий `observability.enabled` сам по себе
включает только logs. Один invocation создаёт root span, а application code
добавляет bounded custom spans:

```text
pipeline.rss.poll
  pipeline.lock.acquire
  pipeline.run.create
  pipeline.feeds.select
  pipeline.feeds.process
    pipeline.feed.process
      pipeline.feed.fetch_and_parse
      pipeline.articles.normalize
  pipeline.articles.persist
  pipeline.feed_outcomes.persist
  pipeline.run.finish
  pipeline.lock.release
```

Каждый custom span содержит `pipeline.run_id`; phase/feed spans добавляют только
bounded metadata: phase status, `feed.id`, hostname, item counters, normalized
error code и D1 chunk count. Raw URL, feed body, title, description, ETag и
exception message в span attributes не попадают. Автоматические fetch и D1
spans должны оставаться вложенными в соответствующий custom span.

Trace sampling не является источником точных business counters: `pipeline_runs`
и D1 constraints остаются source of truth. Каждая следующая pipeline phase
обязана определить span boundary, безопасные attributes и ожидаемую trace
cardinality до реализации. При разделении pipeline между несколькими Worker
invocations сквозная корреляция строится по собственному `runId`, даже если
platform trace context не может быть продолжен вручную.

Initial stable error taxonomy:

```text
FEED_TIMEOUT
FEED_NETWORK_ERROR
FEED_HTTP_4XX
FEED_HTTP_5XX
FEED_RATE_LIMITED
FEED_REDIRECTED
FEED_TOO_LARGE
FEED_UNSUPPORTED_CONTENT
FEED_PARSE_ERROR
FEED_NO_VALID_ITEMS
DATABASE_ERROR
POLL_ALREADY_RUNNING
```

Alerts/notifications не входят в Phase 1, но logs и `pipeline_runs` позволяют
увидеть три последовательных failures, отсутствие successful run и рост
duplicate ratio.

## 17. Тестирование

### Unit tests

- URL normalization удаляет только согласованные tracking keys и сохраняет
  meaningful query parameters;
- GUID, URL, title+date и title fallback выбираются в нужном порядке;
- одинаковый item даёт одинаковый `articleKey`;
- одинаковый URL в разных feeds даёт разные `articleKey`, но тот же `urlHash`;
- title normalization корректно обрабатывает Unicode/whitespace;
- invalid/missing dates становятся `null`;
- Feedsmith adapter читает RSS 2.0, Atom, RDF и JSON Feed fixtures;
- malformed document, missing title и unexpected namespaces нормализуются
  предсказуемо;
- retry policy повторяет только transient failures;
- error mapper не раскрывает response body и secrets.

### DAO integration tests на local D1

- migrations создаются с ожидаемыми constraints/indexes;
- duplicate feed URL возвращает conflict;
- bulk JSON insert сохраняет все новые rows;
- повторный insert сохраняет ноль rows;
- duplicate keys внутри одного input batch не ломают statement;
- concurrent/replayed inserts не создают duplicates;
- bulk feed status update корректно reset/increment error count;
- lease acquire/release/expiry и конкурентный owner;
- foreign key не позволяет Article без Feed.

### Service tests

- `200` feed создаёт Articles и counters;
- `304` не вызывает parser/insert;
- один failed feed не отменяет successful feeds;
- response timeout/oversize/redirect/429/500 obey policy;
- max items и max feeds enforce hard bounds;
- DB failure не помечает feed successful;
- occupied lease завершает второй run как `SKIPPED`;
- manual и cron trigger используют один execution path.

### API tests

- missing/wrong/correct bearer token;
- explicit DTO validation и stable error envelopes;
- create/list/update/disable feed;
- duplicate URL `409`;
- health endpoint не обращается к D1;
- manual poll возвращает traceable `runId`.

### End-to-end acceptance test

1. Применить migrations к local D1.
2. Зарегистрировать fixture HTTP feed.
3. Запустить scheduled handler: N rows имеют status `NEW`.
4. Запустить его повторно с тем же response: row count не изменился,
   `itemsDuplicate = N`.
5. Добавить один item: третий run добавляет ровно одну row.
6. Изменить title/URL item с тем же GUID: новая row не появляется.
7. Сломать второй feed: первый продолжает ingest, run становится `PARTIAL`.

## 18. Rollout

### Phase 0 — dependency and quota spike

- Подтвердить stable Feedsmith API и Workers bundle compatibility.
- Подтвердить native D1 prepared statements и JSON bulk SQL.
- Измерить Free/Paid runtime profile и утвердить bounded defaults.
- Зафиксировать support envelope: account plan, max feeds/run, max items/feed.
- Остановить rollout, если 15-minute target не помещается в выбранный plan.

### Phase 1A — local ingestion

- Scaffold layers, local D1, migrations и fixture tests.
- Реализовать RSS SDK, normalization и bulk Article DAO.
- Доказать replay/idempotency end-to-end локально.

### Phase 1B — API and cron

- Добавить authenticated feed registry API.
- Добавить lease, pipeline runs и scheduled handler.
- Добавить structured logs и runbook.

### Phase 1C — preview/canary

- Создать отдельную preview D1 database и token.
- Добавить 3–5 feeds разных форматов.
- Выполнить manual polling и проверить rows/counters.
- Включить production cron сначала с малым feed set.
- Наблюдать минимум 24 часа и повторно проверить quota profile.

### Phase 1D — traces

- Явно включить Workers Traces в каждом deployment environment.
- Добавить custom spans для run, фаз, per-feed обработки и внешних зависимостей.
- Проверить parent-child nesting автоматических fetch/D1 spans.
- Проверить наличие `pipeline.run_id`, bounded attributes и отсутствие
  чувствительных данных.
- Зафиксировать число spans/run и пересмотреть sampling до расширения pipeline.

## Implementation Tasks

### Task 1: Validate dependencies and Cloudflare quota envelope

- [x] Scaffold minimal Worker using native Workers APIs, stable Feedsmith and
  native D1 binding.
- [x] Verify RSS/Atom/RDF/JSON parsing in the Workers runtime.
- [x] Benchmark 10/25/40 feeds and 2 000-item bulk insert.
- [x] Record CPU, subrequests, D1 queries, memory/bundle and safe limits.
- [x] Select Free or Paid Workers explicitly and document the cost impact.

Результат: deployment tier и hard polling limits подтверждены измерениями.

### Task 2: Create the layered project foundation

- [x] Add strict TypeScript, minimal npm scripts and the current
  `@cloudflare/vitest-plugin` Workers test integration.
- [x] Keep `package.json` within the approved one-production/five-development
  direct dependency budget.
- [x] Add `entities`, `dao`, `services`, `sdk`, `routers`, `init.ts` and `index.ts`.
- [x] Add typed config validation and stable application errors.
- [x] Add small native route dispatcher plus health/error/request-id wrappers.
- [x] Generate Cloudflare binding types with Wrangler.

Результат: слои собираются только через composition root и проходят static checks.

### Task 3: Add D1 schema and persistence layer

- [x] Define feeds, articles, pipeline_runs and pipeline_locks in handwritten SQL.
- [x] Add and review the initial SQL migration.
- [x] Implement typed FeedsDao and PipelineRunsDao.
- [x] Implement atomic lease DAO.
- [x] Implement D1 JSON bulk Article insert and bulk feed outcome update.
- [x] Add local D1 integration tests for all constraints and replay cases.

Результат: D1 атомарно запрещает повторный `article_key` и хранит run state.

### Task 4: Implement RSS fetch, parsing and article normalization

- [x] Add bounded native fetch adapter with conditional requests and redirects policy.
- [x] Add bounded local retry loop and Promise worker pool.
- [x] Add stable Feedsmith adapter behind normalized SDK types.
- [x] Add native URL normalization and Web Crypto hashes.
- [x] Add all feed fixtures and normalization unit tests.
- [x] Enforce response/item/text size limits before persistence.

Результат: heterogeneous feeds превращаются в bounded normalized Article candidates.

### Task 5: Build the idempotent polling pipeline

- [x] Implement lease-protected `FeedPollingService.run`.
- [x] Isolate per-feed failures and aggregate run outcomes.
- [x] Insert all new Articles with conflict-ignore before advancing feed metadata.
- [x] Persist run counters and structured logs.
- [x] Export the 15-minute `scheduled()` handler.
- [x] Add replay, overlap, partial failure and DB failure tests.

Результат: cron безопасно повторяется и сохраняет каждый новый item один раз.

### Task 6: Add feed administration API

- [x] Add fail-closed bearer auth for all `/api/*` routes.
- [x] Add create/list/update/disable feed routes with explicit DTO validation.
- [x] Add manual poll and recent pipeline run routes.
- [x] Add stable error envelopes and API tests.
- [x] Document curl examples without real tokens.

Результат: оператор управляет источниками и запускает smoke poll без D1 console.

### Task 7: Deploy and verify the canary

- [x] Configure separate preview/production D1 bindings and secrets (named
  environments configured; remote IDs and secret values require the operator).
- [ ] Apply migrations to Preview and production through explicit Wrangler
  commands (local migration applied; remote application requires an authorized
  Cloudflare account).
- [x] Run all validation commands and dry-run bundle inspection.
- [ ] Verify 3–5 real feeds of different formats in Preview (requires remote
  deployment, credentials, and external feed checks).
- [ ] Enable production cron with a small feed set and observe 24 hours
  (requires deployment and elapsed-time observation).
- [ ] Record the actual deployed quota/counter baseline in the runbook (the
  local baseline and deployed-metrics worksheet are present; live values await
  the canary).

Ожидаемый результат: production canary подтверждает 15-minute ingestion и zero
duplicate rows. Этот результат ещё не подтверждён.

## 19. Критерии готовности

- Layer dependency direction соответствует разделу 3; external parser/DB types
  не протекают в entities или routers.
- Один Worker обслуживает API и cron, один D1 хранит Phase 1 state.
- Единственная production dependency — stable `feedsmith`, зафиксированный
  lockfile.
- Direct development dependencies ограничены `typescript`, `vitest`, `vite`,
  `@cloudflare/vitest-plugin` и `wrangler`.
- RSS 2.0, Atom, RDF и JSON Feed проходят fixture и preview tests.
- Каждый external request имеет timeout, retry budget и response size limit.
- Один failed/invalid feed не прерывает polling остальных.
- Conditional `ETag`/`Last-Modified` и `304` работают хотя бы на одном live feed.
- `article_key` имеет unique constraint; replay и concurrent test не создают
  duplicate rows.
- Второй идентичный polling сохраняет `0` новых Articles.
- Feed metadata обновляется только после успешной DB записи соответствующего run.
- Cron overlap предотвращён lease, hard termination восстанавливается по expiry.
- API закрыт bearer token и fail-closed без configured secret.
- Logs и API errors не содержат secrets, raw feed body или article descriptions.
- Traces включены явно; каждый pipeline и phase span коррелируется через `runId`.
- Span attributes не содержат raw URLs, feed bodies, titles, descriptions,
  ETag values, bearer tokens или exception messages.
- Preview trace показывает custom phase spans и вложенные automatic fetch/D1 spans.
- Counters `received/new/duplicate/failed` сходятся в acceptance test.
- Выбранный Cloudflare plan и максимальный feed set подтверждены measurements;
  15-minute promise не выходит за доказанный envelope.
- Все validation commands проходят, Preview canary работает минимум 24 часа.

## 20. Rollback

1. Отключить cron через `crons: []` и deploy, если ingestion пишет неверные
   данные; API остаётся доступен для диагностики.
2. Откатить Worker version на предыдущую совместимую с текущей D1 schema.
3. Soft-disable проблемные feeds, не удаляя Articles.
4. Не откатывать initial additive migration автоматически. При доказанной порче
   данных использовать D1 Time Travel в отдельную database и сверить rows перед
   production restore.
5. После исправления повторно включить cron: unique `article_key` делает replay
   безопасным.

Удаление Articles не является штатным rollback первой фазы и требует отдельного
подтверждённого recovery plan.

## 21. Риски и будущие решения

### Workers Free CPU и subrequests

10 ms CPU для частого cron может быть недостаточно даже при малом feed set.
Mitigation — обязательный spike, hard caps и явный выбор Paid; queues/sharding
выносятся в отдельный plan.

### Нестабильные feed formats

Publishers отдают malformed XML, неверный encoding и HTML с status 200.
Mitigation — Feedsmith, fixtures из реальных anonymized failures, bounded body и
изоляция ошибки на feed.

### Нестабильные GUID

Некоторые publishers меняют GUID или переиспользуют title. Mitigation —
зафиксированный identity priority, per-feed scope, URL hash telemetry и тесты.
Cross-key fuzzy dedupe не добавлять до Story phase.

### Слишком агрессивная URL normalization

Удаление meaningful query parameter может склеить разные publications.
Mitigation — explicit tracking denylist, preservation by default и regression
fixtures до изменения identity policy.

### Initial backfill

Первый response десятков feeds может создать большой batch. Mitigation —
`MAX_ITEMS_PER_FEED`, global batch byte cap, canary onboarding небольшими
группами и повторный polling. Полный historical import не входит в Phase 1.

### Зависимость от D1-specific JSON SQL

Bulk insert использует `json_each`, поэтому эта DAO implementation не portable
на PostgreSQL. Service/entity contracts остаются portable; при смене БД меняется
DAO, а contract tests переиспользуются.

## 22. Следующая фаза

Phase 2 выбирает только `articles.status = 'NEW'`, выполняет deterministic rule
filtering и batch AI classification. Phase 1 не должна импортировать OpenAI SDK
или проектировать Story: её единственный handoff contract — валидные,
идемпотентно сохранённые Articles и наблюдаемые pipeline runs.

## 23. Ссылки

- Project requirements: [`../../README.md`](../../README.md)
- Layered reference: <https://github.com/DenisPalchuk/telegram-to-rss>
- Cloudflare Cron Triggers: <https://developers.cloudflare.com/workers/configuration/cron-triggers/>
- Cloudflare Workers limits: <https://developers.cloudflare.com/workers/platform/limits/>
- Cloudflare D1 limits: <https://developers.cloudflare.com/d1/platform/limits/>
- Cloudflare D1 JSON functions: <https://developers.cloudflare.com/d1/sql-api/query-json/>
- Cloudflare D1 Worker API: <https://developers.cloudflare.com/d1/worker-api/>
- Cloudflare Workers Web standards: <https://developers.cloudflare.com/workers/runtime-apis/web-standards/>
- Cloudflare Workers Traces: <https://developers.cloudflare.com/workers/observability/traces/>
- Cloudflare Workers custom spans: <https://developers.cloudflare.com/workers/observability/traces/custom-spans/>
- Cloudflare D1 prepared statements: <https://developers.cloudflare.com/d1/worker-api/prepared-statements/>
- Cloudflare Vitest integration: <https://developers.cloudflare.com/workers/testing/vitest-integration/>
- Feedsmith: <https://github.com/macieklamberski/feedsmith>
