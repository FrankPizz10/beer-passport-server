# Database access review

**Baseline:** `release/2.0` at `936719b48fb254ca9d5d5b6fe062c74e73904363` (includes merged PRs #51, #54, and #57).  
**Scope:** Prisma constraints and indexes, SQL migrations, and query shapes used by the API and discovery/admin routes. No production database connection or query-plan capture was performed.

## Constraints and deletion behavior

| Area | Current protection | Review |
|---|---|---|
| Users | Unique Firebase UID, email, username, and nullable notification token | Matches identity lookups and prevents duplicate accounts/tokens. |
| Beers | Unique `(brewery_id, name)`; foreign keys to brewery, category, and style | UPC is text; it is not unique, so imports must still detect barcode duplicates. |
| User beer history | Unique `(user_id, beer_id)`; user deletion cascades, beer deletion is restricted | Supports the user/beer upsert and preserves history when a beer is retired. |
| Collection membership | Unique `(collection_id, beer_id)`; both foreign keys currently cascade on physical delete | The safe collection-admin change retires collections and writes membership history rather than deleting the collection. |
| Earned badges | Unique `(user_id, collection_id)`; collection deletion is restricted | Stored earned rows are durable; readers merge them with live progress. |
| Friend pairs | Unique `(user_1, user_2)` plus a SQL check requiring `user_1 < user_2` | Prevents self-friendship and reverse duplicate rows; application writes use the same canonical order. |
| Follow requests | Unique `(requester_id, target_id)`; target lookup index; user foreign keys cascade | Matches incoming-request lookup and idempotent creation. |
| Notifications | Unique `(user_id, message)` plus user lookup index | This intentionally deduplicates some messages; it can collapse repeated events and remains a product/data-model decision. |
| Brewery geocodes | No FK or uniqueness constraint on `brewery_id`; default is 0 | Keep open until recovered data is checked for orphan/duplicate rows and a canonical one-to-one rule is confirmed. Do not add a constraint blindly. |

## Index coverage

- Beer reads by brewery/category/style have matching indexes. The brewery index overlaps the leading column of unique `(brewery_id, name)`; it is a narrower index and may still make brewery scans cheaper.
- User beer reads by user use the leading column of unique `(user_id, beer_id)`; the separate user index is narrower and may reduce scan cost.
- Notification reads by user use the leading column of unique `(user_id, message)`; the separate user index is narrower.
- Candidate reads by batch use the leading column of unique `(batch_id, candidate_key)`; the separate batch index is narrower and may be useful for batch counts/listing.
- Reverse lookups have distinct indexes where needed: `collection_beers(beer_id)`, `user_badges(collection_id)`, `friends(user_2)`, and `follow_requests(target_id)`.
- Search indexes on `beers.search_vector` and trigram names are created by the discovery-search migration. Its README documents the import refresh obligation and the write-lock implications of non-concurrent index creation.

The four prefix-overlap indexes are not removed in this review. Schema shape proves overlap, but not that removal improves production: the single-column versions are narrower and may be cheaper for the observed filters and counts. There are no approved production row counts, index-size statistics, or `EXPLAIN (ANALYZE, BUFFERS)` plans in this workspace to justify dropping them. Operational verification should compare those plans and `pg_stat_user_indexes` before any index change.

## Query bounds

- `GET /api/beers` and `GET /api/beers/basic` load the active catalog without a server limit. The lightweight form is used as a full client-side catalog lookup; changing it to pagination could break older clients.
- User beer logs, friends, notifications, and several legacy admin list routes also use unbounded `findMany` calls. Current data volume and client paging behavior are not confirmed here.
- Newer discovery and admin catalog list routes use explicit pagination. Category/trending beer requests enforce a maximum result count.

These are open compatibility and scale items. The CTO has chosen additive pagination: add cursor/page contracts on new routes while leaving existing paths, response shapes, and full-list behavior unchanged for older clients. Before implementation, confirm supported mobile versions, production row counts, and response sizes. Keep legacy routes until client adoption and a supported-version cutoff are reviewed.

## Review result

No constraint or index change is justified by the repository evidence alone. The known points requiring operational verification are brewery-geocode integrity, current production table/index sizes, and actual query plans for the full-list endpoints. This review intentionally makes no production access or deployment changes.
