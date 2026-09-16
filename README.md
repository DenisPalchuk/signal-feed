# AI News Aggregator — Technical Project Description

## Current implementation

Phase 1 RSS ingestion is implemented. The Worker provides an authenticated feed
registry, scheduled and manual polling, RSS 2.0/Atom/RDF/JSON Feed parsing, URL
normalization, D1-backed deduplication, pipeline run history, structured
telemetry, and trace spans. The filtering, AI classification, story clustering,
summaries, frontend, and notification features described later in this document
remain roadmap work.

Local development requires Node.js 22.12 or newer and a local D1 database. A
production deployment requires Cloudflare Workers Paid, D1, and an
`ADMIN_API_TOKEN` secret.

```sh
npm ci
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run typecheck
npm test
npm run test:integration
npm run dev
```

Set a long random token in `.dev.vars`; never commit that file. See
[`docs/runbooks/rss-ingestion.md`](docs/runbooks/rss-ingestion.md) for migration,
deployment, smoke-test, canary, and rollback procedures.

## 1. Project Goal

Build a personal news aggregator that automatically collects content from a large number of RSS sources, removes duplicates and low-value items, groups multiple articles covering the same event, and shows only genuinely important news in a heavily condensed form.

The main goal is not to summarize every publication, but to transform a large stream of articles into a small number of meaningful events:

```text
1000–2000 RSS items / day
            ↓
     20–50 relevant
            ↓
      5–15 stories
            ↓
   short news feed
```

Key requirements:

- infrastructure and AI cost should ideally stay at or below $5/month;
- previously processed articles must never be processed again unnecessarily;
- news should be processed close to real time;
- importance should be personalized;
- duplicate publications should be removed;
- different articles about the same event should be merged;
- summaries should be very short;
- the system should be able to improve from user feedback over time;
- LLM token usage should be minimized.

---

# 2. Core Concept

The system separates two entities:

## Article

A specific publication from a specific source.

Example:

```text
Reuters:
"OpenAI launches new agent platform"

The Verge:
"OpenAI introduces its new agent platform"

TechCrunch:
"OpenAI's latest product targets AI agents"
```

These are three different `Article` entities.

## Story

The real-world event behind those publications.

```text
Story:
OpenAI launches new agent platform
```

All three articles belong to the same `Story`.

`Story` is the primary entity shown in the user-facing news feed.

This prevents users from seeing several summaries of the same event.

---

# 3. High-Level Architecture

```text
                         ┌─────────────────────┐
                         │      RSS Feeds      │
                         │ Reuters / Blogs /   │
                         │ TechCrunch / etc.   │
                         └──────────┬──────────┘
                                    │
                                    ▼
                         ┌─────────────────────┐
                         │    RSS Collector    │
                         │                     │
                         │ cron every 15 min   │
                         └──────────┬──────────┘
                                    │
                                    ▼
                         ┌─────────────────────┐
                         │    Normalization    │
                         │                     │
                         │ URL normalization   │
                         │ title normalization │
                         │ GUID extraction     │
                         └──────────┬──────────┘
                                    │
                                    ▼
                         ┌─────────────────────┐
                         │     Article DB      │
                         │                     │
                         │ deduplication       │
                         │ already processed?  │
                         └──────────┬──────────┘
                                    │
                              only new items
                                    │
                                    ▼
                         ┌─────────────────────┐
                         │   Rule Filtering    │
                         │                     │
                         │ keywords / source   │
                         │ age / categories    │
                         └──────────┬──────────┘
                                    │
                                    ▼
                         ┌─────────────────────┐
                         │ Cheap LLM Classifier│
                         │                     │
                         │ title + description │
                         │ batch processing    │
                         └──────────┬──────────┘
                                    │
                              interesting only
                                    │
                                    ▼
                         ┌─────────────────────┐
                         │ Story Clustering    │
                         │                     │
                         │ existing story?     │
                         │ new story?          │
                         └──────┬───────┬──────┘
                                │       │
                       existing │       │ new
                                ▼       ▼
                         update story   create story
                                │       │
                                └───┬───┘
                                    │
                                    ▼
                         ┌─────────────────────┐
                         │ Importance Engine   │
                         │                     │
                         │ LLM score           │
                         │ sources             │
                         │ cross-source signal │
                         │ freshness           │
                         └──────────┬──────────┘
                                    │
                              important only
                                    │
                                    ▼
                         ┌─────────────────────┐
                         │ Article Fetcher     │
                         │                     │
                         │ full article / lead │
                         └──────────┬──────────┘
                                    │
                                    ▼
                         ┌─────────────────────┐
                         │ Summary Generator   │
                         │                     │
                         │ stronger LLM        │
                         └──────────┬──────────┘
                                    │
                                    ▼
                         ┌─────────────────────┐
                         │      Story DB       │
                         └──────────┬──────────┘
                                    │
                 ┌──────────────────┼──────────────────┐
                 ▼                  ▼                  ▼
             Web UI             Daily Digest       Notifications
```

---

# 4. Proposed Technology Stack

To minimize cost, the project can be hosted almost entirely on serverless infrastructure.

Recommended stack:

```text
Cloudflare Workers
Cloudflare Cron Triggers
Cloudflare D1
Cloudflare Pages / Workers frontend
OpenAI API
```

The architecture should remain portable and not depend conceptually on Cloudflare.

D1 can later be replaced with:

```text
PostgreSQL
SQLite
Supabase
Neon
Turso
```

And the Worker can be replaced with a regular Node.js backend.

---

# 5. System Components

## 5.1 RSS Feed Registry

Stores the list of RSS sources.

Example schema:

```text
feeds

id
name
url
website_url
category
language
priority
enabled
poll_interval
last_polled_at
last_success_at
error_count
```

Example:

```text
1
Reuters Technology
https://...
technology
en
priority = 100
```

Each source should also have a trust / quality coefficient:

```text
source_weight
```

Example:

```text
Reuters        1.00
BBC            0.95
FinancialTimes 0.95
The Verge      0.85
TechCrunch     0.80
RandomBlog     0.40
```

This coefficient contributes to Story importance.

---

# 6. RSS Collector

A Worker runs, for example, every 15 minutes.

```text
Cron Trigger
    ↓
get active feeds
    ↓
fetch RSS
    ↓
parse items
```

Running every 15 minutes does not imply higher LLM cost.

The LLM only receives newly discovered publications.

If an RSS feed returns:

```text
50 items
```

but:

```text
43 already exist in DB
7 are new
```

only those 7 are processed.

---

# 7. Article Identification

RSS sources behave differently.

Some provide a reliable:

```text
guid
```

Some modify URLs.

Some append tracking parameters.

Therefore, the system should compute an internal fingerprint.

Priority order:

```text
1. RSS GUID
2. canonical URL
3. normalized URL
4. source + normalized title
```

Example:

```text
article_key =
SHA256(
    feedId +
    canonicalUrl
)
```

URLs should be normalized before hashing.

Remove parameters such as:

```text
utm_source
utm_campaign
utm_medium
fbclid
gclid
ref
etc.
```

Example:

```text
https://example.com/article?id=123&utm_source=rss
```

becomes:

```text
https://example.com/article?id=123
```

---

# 8. Articles Table

Primary table for incoming publications:

```text
articles

id
feed_id
guid
url
canonical_url
url_hash

title
normalized_title
rss_description

author
language

published_at
first_seen_at

status

llm_importance
llm_category

story_id

created_at
updated_at
```

Possible statuses:

```text
NEW
RULE_FILTERED
LLM_REJECTED
CANDIDATE
CLUSTERED
IMPORTANT
SUMMARIZED
ERROR
```

---

# 9. First Filtering Layer — No AI

The purpose of this layer is to reduce the amount of content sent to the LLM as much as possible.

Use deterministic rules.

Example:

```text
published_at < now - 7 days
→ reject
```

Or:

```text
title contains:
Podcast
Weekly roundup
Sponsored
Advertisement
```

If these content types are not needed:

```text
→ RULE_FILTERED
```

Topic blacklists may include:

```text
celebrity
sport
crypto price predictions
```

Topic whitelists may include:

```text
AI
cloud
AWS
databases
backend
cybersecurity
business
geopolitics
```

---

# 10. LLM Classification Layer

This is the highest-volume AI step.

The model receives only:

```text
title
RSS description
source
published_at
```

The full article is not sent at this stage.

Example input:

```text
ID: 431
Source: Reuters
Title: OpenAI launches ...
Description: OpenAI announced ...
```

The LLM determines:

```text
importance
category
relevance
```

Example output:

```json
[
  {
    "id": 431,
    "importance": 92,
    "category": "ai"
  },
  {
    "id": 432,
    "importance": 12,
    "category": "other"
  }
]
```

---

# 11. Batch Classification

Articles should be sent in batches.

Avoid:

```text
article
→ API call

article
→ API call

article
→ API call
```

Prefer:

```text
30–50 articles
        ↓
one LLM request
```

Example prompt:

```text
Evaluate these 40 articles.

For each article return:

[id, importance, category]
```

Output should be minimal:

```json
[
  [431, 92, "ai"],
  [432, 12, "other"],
  [433, 71, "cloud"]
]
```

This significantly reduces output tokens.

---

# 12. Personalized Relevance Model

It is important to separate:

```text
globally important news
```

from:

```text
news important to this user
```

For example, a PostgreSQL release may have:

```text
global importance = 45
```

but for a backend developer:

```text
personal relevance = 90
```

Therefore, the classifier can produce both:

```text
globalImportance
personalRelevance
```

Then:

```text
llmScore =
globalImportance * 0.4 +
personalRelevance * 0.6
```

---

# 13. User Interest Profile

Maintain a separate user preference profile.

Example:

```json
{
  "highInterest": [
    "major AI product releases",
    "backend architecture",
    "AWS",
    "databases",
    "MongoDB",
    "PostgreSQL",
    "cloud infrastructure",
    "developer tooling"
  ],

  "mediumInterest": ["technology business", "cybersecurity", "startups"],

  "lowInterest": [
    "minor library releases",
    "opinion articles",
    "fundraising below $20M",
    "AI wrapper startups"
  ]
}
```

This profile becomes part of the classifier prompt.

---

# 14. Story Clustering

After classification, the system must answer:

> Is this a new event, or another article about an existing event?

This is the purpose of the `Story` entity.

---

# 15. Stories Table

```text
stories

id

title
normalized_title

category

importance_score

summary
summary_version

first_seen_at
last_seen_at

source_count
article_count

status

created_at
updated_at
```

Possible statuses:

```text
ACTIVE
IMPORTANT
PUBLISHED
STALE
ARCHIVED
```

---

# 16. Article → Story Relationship

Example:

```text
Story #812

"Microsoft announces new AI infrastructure service"
```

Related articles:

```text
Article #1012 Reuters
Article #1021 The Verge
Article #1037 TechCrunch
Article #1049 Ars Technica
```

Each Article stores:

```text
story_id = 812
```

---

# 17. Clustering Algorithm

Use several stages.

## Step 1. Title Similarity

Normalize the title:

```text
OpenAI Announces New Agent SDK
```

↓

```text
openai announce new agent sdk
```

Then calculate similarity.

Possible algorithms:

```text
Jaccard
Trigram similarity
Levenshtein
TF-IDF cosine similarity
```

This is effectively free compared with LLM calls.

---

# 18. Time Window

An article does not need to be compared against every Story in history.

Only compare with recent Stories:

```text
last_seen_at > now - 48h
```

For some categories:

```text
72h
```

This keeps clustering cheap and fast.

---

# 19. Semantic Clustering

If title similarity is insufficient, embeddings can be used.

For example:

```text
embedding(
    title + description
)
```

Then find the nearest Stories.

Example similarity interpretation:

```text
0.93 → almost certainly the same event

0.85 → probably the same event

0.65 → probably a different event
```

The actual threshold should be tuned empirically.

---

# 20. Hybrid Clustering

Recommended flow:

```text
new Article
      ↓
same normalized URL?
      ↓
YES → same article

NO
      ↓
title similarity > 0.85?
      ↓
YES → existing Story

NO
      ↓
embedding nearest-neighbour
      ↓
similarity > threshold?
      ↓
YES → existing Story
NO  → create Story
```

The LLM is usually unnecessary for clustering.

This is an important cost-saving measure.

---

# 21. Story Re-Evaluation

An event may initially appear insignificant.

Example at 10:00:

```text
RandomBlog publishes information

importance = 48
```

At 10:40:

```text
Reuters publishes the same story
```

Now:

```text
source_count = 2
```

At 11:10:

```text
Financial Times publishes it as well
```

The event is clearly becoming more important.

Therefore, Story importance must be recalculated whenever a new Article is attached to it.

---

# 22. Importance Engine

Final importance can be calculated without another LLM request.

Example:

```text
importance =
    llm_score             * 0.55
  + source_quality        * 0.15
  + cross_source_signal   * 0.15
  + personal_relevance    * 0.10
  + freshness             * 0.05
```

---

# 23. Cross-Source Signal

The number of independent sources is a useful signal.

Example:

```text
1 source  → 0
2 sources → 40
3 sources → 65
5 sources → 85
8 sources → 100
```

Source quality should also be considered.

```text
Reuters + FT
```

is more significant than:

```text
5 unknown blogs
```

---

# 24. Article Fetcher

The full article is downloaded only after its Story is considered potentially important.

Example:

```text
importance < 60
→ do NOT fetch full article

importance >= 60
→ fetch article
```

This reduces both infrastructure work and AI cost.

---

# 25. What to Send to the LLM

Do not send raw HTML.

After downloading the page:

```text
HTML
 ↓
remove:
 navigation
 footer
 ads
 related articles
 scripts
 styles
 ↓
extract article
```

Then limit the content to:

```text
title
lead
first 3–6k characters
```

For most news articles, the key information appears near the beginning.

---

# 26. Summary Generation

A stronger model can be used for the final summary.

Its task is not merely to shorten the article.

The output should answer:

```text
What happened?

Why does it matter?

What changed compared with the previous situation?
```

Example:

**OpenAI launches XYZ**

> OpenAI introduced XYZ, a platform for running autonomous AI agents. The main change is that developers no longer need to build the entire tool-execution and state-management infrastructure themselves.

Avoid:

- introductions;
- company history;
- SEO filler;
- CEO quotes;
- repetition.

---

# 27. Summary Length

Recommended target:

```text
40–80 words
```

For very simple news:

```text
20–40 words
```

For more complex stories:

```text
up to 120 words
```

---

# 28. Story Summary vs Article Summary

Summaries are created per Story, not per Article.

Example:

```text
Reuters
The Verge
TechCrunch
Bloomberg
     ↓
   STORY
     ↓
one summary
```

This reduces LLM usage and produces a better user experience.

---

# 29. Using Multiple Sources

For especially important Stories, the summarizer can receive snippets from several sources:

```text
SOURCE 1 — Reuters
...

SOURCE 2 — The Verge
...

SOURCE 3 — FT
...
```

Prompt:

```text
Extract only facts that are consistent between sources.
Mention meaningful disagreement if present.
```

This makes the final Story more reliable than a summary of a single article.

---

# 30. Summary Invalidation

Stories evolve.

Example:

```text
10:00 story created

12:00 second source added

14:00 Reuters reports major new detail
```

Store:

```text
summary_version
summary_generated_at
article_count_at_summary
```

Regenerate only when something meaningful changes.

For example:

```text
new high-quality source
OR
article_count increased by >= 3
OR
importance changed significantly
```

---

# 31. Avoid Excessive Re-Summarization

Add a cooldown:

```text
summary_refresh_after = 2h
```

This prevents a rapidly developing story from triggering dozens of LLM calls.

---

# 32. User Feedback

The UI can expose:

```text
👍 interesting

👎 not interesting

⭐ very important

🙈 hide topic
```

Store feedback:

```text
feedback

user_id
story_id
type
created_at
```

---

# 33. Learning From Feedback

Fine-tuning is not required for the MVP.

Periodically aggregate:

```text
stories liked
stories disliked
stories starred
```

Then update the interest profile.

Example:

```text
User consistently likes:

PostgreSQL
AWS architecture
AI infrastructure
developer tools
```

These topics can be moved into:

```text
highInterest
```

---

# 34. Negative Learning

Negative feedback is especially valuable.

If the user frequently hides:

```text
fundraising news
executive interviews
AI opinion articles
minor frontend frameworks
```

the classifier should lower personal relevance for those categories.

---

# 35. Feed Polling Strategy

Not every RSS source needs the same polling interval.

Possible future configuration:

```text
Reuters         5 min
TechCrunch     15 min
personal blog  60 min
weekly blog     6h
```

For the MVP:

```text
all feeds
every 15 minutes
```

is simpler.

---

# 36. Pipeline Orchestration

Each cycle:

```text
Cron
 ↓
pollFeeds()
 ↓
insertNewArticles()
 ↓
applyRules()
 ↓
classifyArticlesBatch()
 ↓
clusterArticles()
 ↓
updateStoryScores()
 ↓
fetchImportantArticles()
 ↓
generateRequiredSummaries()
```

Every stage should be idempotent.

It must be safe to run the same stage again.

---

# 37. Idempotency

Example classifier query:

```text
status = NEW
```

After successful classification:

```text
status = CANDIDATE
```

If the Worker crashes, the next run continues from the persisted state.

Summary generation can similarly select:

```text
summary IS NULL
AND importance > threshold
```

---

# 38. Queue Architecture

A queue is not required for the MVP.

The system can initially run:

```text
Cron
↓
DB
↓
batch
```

At larger scale, Cloudflare Queues or another message queue can be introduced:

```text
RSS Collector
      ↓
new article queue
      ↓
Classifier Worker
      ↓
story queue
      ↓
Clustering Worker
      ↓
summary queue
```

---

# 39. Recommended MVP Architecture

Do not over-engineer the first version.

Start with:

```text
1 Worker
1 D1 database
1 Cron
OpenAI API
1 frontend
```

One backend can own the entire pipeline.

Separate queues and Workers can be introduced only if actual load requires them.

---

# 40. API

Implemented in Phase 1:

```text
GET /api/feeds
POST /api/feeds
PATCH /api/feeds/:id
DELETE /api/feeds/:id
POST /api/pipeline/rss/poll
GET /api/pipeline/runs
```

Every `/api/*` route requires `Authorization: Bearer <ADMIN_API_TOKEN>`. Curl
examples are maintained in
[`docs/runbooks/rss-ingestion.md`](docs/runbooks/rss-ingestion.md).

Planned for later phases:

```text
GET /api/stories
GET /api/stories/:id
GET /api/categories
POST /api/stories/:id/feedback
```

---

# 41. GET /api/stories

Example:

```text
GET /api/stories?
    category=technology
    &minImportance=70
    &after=...
```

Response:

```json
{
  "stories": [
    {
      "id": 812,
      "title": "OpenAI launches XYZ",
      "summary": "OpenAI introduced...",
      "importance": 91,
      "category": "ai",
      "publishedAt": "2026-08-20T14:12:00Z",
      "sources": [
        {
          "name": "Reuters",
          "url": "..."
        },
        {
          "name": "The Verge",
          "url": "..."
        }
      ]
    }
  ]
}
```

---

# 42. UI

The main interface can stay intentionally simple.

```text
TODAY

92  OpenAI launches ...
    OpenAI introduced...
    Reuters · FT · Verge
    3h ago

────────────────────────────

84  AWS announces ...
    AWS added...
    AWS Blog · TechCrunch
    5h ago

────────────────────────────

76  PostgreSQL ...
    ...
```

Importance can be visualized as:

```text
🔥 critical

● important

○ interesting
```

---

# 43. Feed Views

Possible views:

```text
Top
Latest
AI
Technology
Business
World
```

The most useful one is likely:

```text
Top
```

showing only:

```text
importance >= 70
```

---

# 44. Daily Digest

A separate process can query:

```text
Top Stories
WHERE published_at > lastDigest
ORDER BY importance DESC
LIMIT 10
```

and produce:

```text
Your 8 important stories today
```

No additional LLM call is required because summaries already exist.

---

# 45. Morning / Afternoon / Evening Digest

A practical schedule:

```text
08:00
13:00
18:00
```

Each digest should include only Stories that appeared after the previous digest.

---

# 46. Notifications

Push notifications should be reserved for genuinely major events.

Example:

```text
importance >= 95
```

Additionally require either:

```text
source_quality >= threshold
```

or:

```text
source_count >= 2
```

This prevents a single unreliable article from generating an alert.

---

# 47. Example Database Schema

```text
feeds
-----
id
name
rss_url
site_url
category
language
source_weight
enabled
last_polled_at


articles
--------
id
feed_id
guid
url
canonical_url
url_hash
title
normalized_title
description
published_at
first_seen_at

status

llm_importance
personal_relevance
category

story_id

created_at
updated_at


stories
-------
id
title
category

importance_score

summary
summary_version
summary_generated_at

first_seen_at
last_seen_at

source_count
article_count

created_at
updated_at


story_sources
-------------
story_id
feed_id
article_id


user_profile
------------
id
preferences_json
updated_at


feedback
--------
id
story_id
type
created_at


pipeline_runs
-------------
id
type
started_at
finished_at

items_received
items_new
items_filtered
items_classified
stories_created
summaries_generated

error
```

---

# 48. Retention Policy

Not everything needs to be kept forever.

## Filtered Articles

Keep for:

```text
30–90 days
```

At minimum retain:

```text
hash
title
published_at
status
```

## Relevant Articles

Keep for:

```text
6–12 months
```

## Stories

Can be retained indefinitely.

## Full Article HTML

Do not store it.

Pipeline:

```text
download
↓
extract
↓
summarize
↓
discard
```

---

# 49. Why Keep Filtered Articles At All?

Example:

```text
RSS today:
Article A
```

The system decides:

```text
not interesting
```

A week later, the feed returns Article A again.

If the record was deleted completely, the system spends LLM tokens again.

Therefore, at minimum retain:

```text
fingerprint
status
timestamp
```

---

# 50. Observability

Track from the beginning:

```text
rss_items_received
new_articles
duplicate_articles

rule_filtered
llm_rejected
llm_accepted

stories_created
articles_clustered

summaries_generated

input_tokens
output_tokens
estimated_ai_cost
```

---

# 51. Cost Tracking

Record every LLM request:

```text
llm_usage

id
operation

model

input_tokens
output_tokens

estimated_cost

created_at
```

Possible operations:

```text
classification
summary
story_update
```

This makes it possible to show:

```text
Today:
classification $0.021
summaries      $0.047

Month:
$1.82
```

---

# 52. Cost Guard

Introduce a monthly soft budget:

```text
AI_MONTHLY_BUDGET = $4
```

Possible behavior:

```text
$3
→ warning

$4
→ use cheapest model only

$5
→ temporarily disable summaries
```

RSS ingestion can continue even if summary generation is paused.

---

# 53. Main AI Cost Optimizations

Priority order:

## 1.

Never analyze the same Article twice.

## 2.

Do not fetch full text before classification.

## 3.

The classifier sees only:

```text
title + RSS description
```

## 4.

Classification uses batches:

```text
30–50 articles/request
```

## 5.

Use minimal structured output.

## 6.

Generate summaries per Story, not per Article.

## 7.

Perform clustering algorithmically instead of with an LLM.

## 8.

Regenerate summaries only after meaningful Story updates.

---

# 54. Example Data Flow

During one 15-minute cycle, the RSS Collector receives:

```text
320 RSS items
```

Of those:

```text
260 are already known
60 are new
```

Rule filter:

```text
60
↓
48
```

Classifier:

```text
48
↓
12 relevant
```

Clustering:

```text
12 articles
↓
7 stories
```

Of those:

```text
3 existing stories
4 new stories
```

Importance threshold:

```text
7
↓
3 important stories
```

Only those three Stories trigger article fetches.

Summary:

```text
3 Stories
↓
3 summaries
```

The user receives:

```text
3 news stories
```

instead of 320 RSS items.

---

# 55. Example Story Lifecycle

## 10:01

RSS Blog A:

```text
Microsoft appears to be preparing new database product
```

Classifier:

```text
importance 54
```

Create:

```text
Story #100
```

No summary is required yet.

## 10:25

TechCrunch reports the same story.

Story becomes:

```text
source_count = 2
importance = 66
```

The Story enters the regular feed.

## 10:52

Reuters confirms the launch.

Now:

```text
source_count = 3

source_quality ↑

importance = 88
```

The system performs:

```text
fetch Reuters article
↓
generate summary
```

The Story becomes one of the day's top items.

## 12:20

Microsoft publishes an official announcement.

Story is updated:

```text
source_count = 4
```

Because a primary source appeared:

```text
summary invalidated
```

A new summary version is generated.

---

# 56. Primary Sources

Official sources should be marked separately.

Examples:

```text
AWS Blog
OpenAI Blog
Google Blog
Microsoft Blog
PostgreSQL.org
MongoDB Blog
```

Type:

```text
source_type = PRIMARY
```

And sources such as:

```text
Reuters
FT
TechCrunch
The Verge
```

can be:

```text
SECONDARY
```

A primary source increases confidence significantly, but does not necessarily increase importance.

---

# 57. Confidence vs Importance

These are different concepts.

Example:

```text
Apple released a small security patch.
```

Could have:

```text
confidence = 100
importance = 30
```

While a rumor:

```text
OpenAI supposedly preparing $500B acquisition
```

could have:

```text
importance = 95
confidence = 30
```

Store both:

```text
importance_score
confidence_score
```

---

# 58. Story Ranking

Final feed ranking can be:

```text
rankingScore =
importance
× confidenceFactor
× freshnessFactor
```

Example confidence factor:

```text
100 → 1.0
80  → 0.95
50  → 0.75
20  → 0.4
```

---

# 59. Freshness Decay

To prevent yesterday's stories from dominating today's feed:

```text
ranking =
importance × exp(-age / decay)
```

A simpler rule-based implementation is also sufficient:

```text
< 3h   × 1.0
< 12h  × 0.95
< 24h  × 0.85
< 48h  × 0.65
< 7d   × 0.4
```

---

# 60. Categories

MVP categories:

```text
AI
Technology
Business
World
Science
Security
Developer
Other
```

Multiple tags can also be supported:

```json
["AI", "Developer", "Cloud"]
```

---

# 61. MVP Roadmap

## Phase 1 — RSS Ingestion

Implemented:

```text
feeds
cron polling
RSS parser
articles table
URL normalization
dedupe
```

Result:

> Every new RSS item is stored exactly once.

## Phase 1.1 — Pipeline Observability

Implemented:

```text
Cloudflare Workers Traces
custom spans for pipeline phases
runId correlation in every span
phase duration, status, and item counters
```

Tracing contract for this and every following phase:

```text
one root span per pipeline run
one span per phase and external dependency
runId preserved across all phase boundaries
bounded, non-sensitive span attributes
sampling and trace volume included in the cost budget
```

Result:

> Every pipeline run can be followed across phases, and bottlenecks or failures
> can be localized without reconstructing the execution from logs alone.

## Phase 2 — AI Classification

Add:

```text
batch classifier
importance
category
personal relevance
```

Result:

> Only potentially useful content survives the general RSS stream.

## Phase 3 — Story Model

Add:

```text
stories
Article → Story
title similarity
time-window clustering
```

Result:

> Five articles about the same event become one Story.

## Phase 4 — Summaries

Add:

```text
article extraction
summary generation
summary versioning
```

Result:

> Important events are displayed in condensed form.

## Phase 5 — Frontend

Add:

```text
Top
Latest
categories
story details
source links
```

## Phase 6 — Feedback

Add:

```text
👍
👎
⭐
```

and adapt personal relevance.

## Phase 7 — Digest / Notifications

Add:

```text
morning digest
evening digest
important alerts
```

---

# 62. What Not to Add to the MVP

Avoid:

```text
Kafka
Kubernetes
microservices
vector database
fine-tuning
complex agents
RAG framework
LangChain
multiple LLM agents
```

These would significantly increase complexity without providing enough value at the initial scale.

---

# 63. Minimal MVP Infrastructure

```text
Cloudflare

Worker
├── RSS polling
├── classifier
├── clustering
├── summary
└── API

D1
├── feeds
├── articles
├── stories
├── feedback
└── llm_usage

Pages
└── frontend

External
└── OpenAI API
```

---

# 64. Scaling Strategy

If the project grows:

```text
100 feeds
↓
500 feeds
↓
5000 feeds
```

the architecture can gradually evolve into:

```text
Cron Worker
       ↓
Cloudflare Queue
       ↓
RSS Workers
       ↓
Article Queue
       ↓
Classifier Workers
       ↓
Story Queue
       ↓
Clustering
       ↓
Summary Queue
```

The core domain model `Article → Story` remains unchanged.

---

# 65. Core System Principle

The architecture should follow this rule:

> Use AI only where regular deterministic code can no longer make a reliable decision.

Regular code handles:

```text
whether a URL has already been seen
whether something is an exact duplicate
how old an article is
which source it came from
how many sources cover the Story
when the Story first appeared
when the summary was last updated
```

Cheap AI handles:

```text
what the publication is about
whether it is relevant to the user
how important it is
```

A stronger model handles:

```text
what actually happened
why it matters
how to explain it in the shortest useful form
```

This gives:

```text
low cost
+
good quality
+
predictable behavior
```

---

# 66. Target Economics

Example scale:

```text
2,000 RSS items/day

≈60,000 / month
```

Possible funnel:

```text
60,000
↓ dedupe/rules
40,000
↓ cheap classifier
3,000 relevant articles
↓ clustering
1,000–1,500 Stories
↓ importance threshold
500–1,000 summaries
```

Most AI traffic is spent on inexpensive classification of short RSS snippets.

Full article content is processed only for a small fraction of Stories.

Target cost structure:

```text
serverless infrastructure  ≈ $0
database                   ≈ $0
RSS fetching               ≈ $0
AI classification          ≈ $0.5–1.5
AI summaries               ≈ $0.5–2
misc                       ≈ $0–1

TOTAL                      ≈ $1–5/month
```

Exact cost should be measured through `llm_usage`, rather than relying only on estimates.

---

# 67. Key Architectural Decisions

1. **Article and Story are separate entities.**

2. **RSS polling runs frequently, but persistent state prevents duplicate processing.**

3. **Deduplication happens before LLM processing.**

4. **The cheap classifier never receives the full article text.**

5. **LLM classification is performed in batches.**

6. **Clustering primarily uses deterministic algorithms and embeddings.**

7. **A summary is generated once per Story, not once per publication.**

8. **Story importance can increase over time as more sources report it.**

9. **Importance and Confidence are stored separately.**

10. **User feedback gradually changes personal relevance.**

11. **All AI costs are measured and protected by a budget guard.**

---

# 68. Final MVP Architecture

```text
                            INTERNET
                               │
                               ▼
                     ┌───────────────────┐
                     │     RSS FEEDS     │
                     └─────────┬─────────┘
                               │
                               ▼
                    every 15 minutes
                               │
                               ▼
                ┌──────────────────────────┐
                │    Cloudflare Worker     │
                │       RSS Collector      │
                └────────────┬─────────────┘
                             │
                             ▼
                ┌──────────────────────────┐
                │     Normalize/Dedupe     │
                └────────────┬─────────────┘
                             │
                             ▼
                        Cloudflare D1
                         ARTICLES
                             │
                        only NEW
                             │
                             ▼
                ┌──────────────────────────┐
                │       Rule Filter        │
                └────────────┬─────────────┘
                             │
                             ▼
                ┌──────────────────────────┐
                │ Cheap LLM Classifier     │
                │                          │
                │ 30–50 articles / batch   │
                └────────────┬─────────────┘
                             │
                      relevant only
                             │
                             ▼
                ┌──────────────────────────┐
                │    Story Clustering      │
                │                          │
                │ title similarity         │
                │ embeddings if needed     │
                └────────────┬─────────────┘
                             │
                             ▼
                         STORIES DB
                             │
                             ▼
                ┌──────────────────────────┐
                │    Importance Engine     │
                └────────────┬─────────────┘
                             │
                     important stories
                             │
                             ▼
                ┌──────────────────────────┐
                │     Article Fetcher      │
                └────────────┬─────────────┘
                             │
                             ▼
                ┌──────────────────────────┐
                │      Summary LLM         │
                └────────────┬─────────────┘
                             │
                             ▼
                         STORIES DB
                             │
              ┌──────────────┼──────────────┐
              │              │              │
              ▼              ▼              ▼
           WEB UI          DIGEST          ALERT
```
