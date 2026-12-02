# BeerPassport product backlog

This backlog stays inside the relaunch foundation scope. It prioritizes one repeatable loop: discover a beverage, add it to your passport, make progress, share selectively with friends, and earn a reward.

## Status

Priority 0 and Priority 1 are approved and ready to begin implementation (decided Dec 2, 2026, after the decisions recorded at the bottom of this document). This phase is backend only. Two constraints govern every item:

- **Backwards compatible with the app in the field.** People still run the current app. Changes are additive: existing routes, response shapes, and behavior stay intact for older clients, and anything new lands alongside them.
- **Designed for the frontend rebuild.** Build stable API contracts now so a later frontend rebuild is a frontend project, not a compatibility rescue. No backend decisions that only make sense for the current frontend.

## Product shape

Beer is the default and most visible beverage in discovery, collection names, and examples. Non-beer canned beverages are treated exactly the same as beers: they are first-class catalog entries with the same logging, progress, and rewards, they appear beside beer in search, and they can appear together with beers in the same collection. A can is packaging; what is inside (beer, cider, a ready-to-drink beverage, or another canned beverage) does not change how the passport treats it.

A normal session should take seconds to log. Rating, notes, photos, and sharing stay optional.

## Priority 0: Make the core return loop dependable

1. **Discover a next beverage.** Search by name, brewery, and style; offer a small curated set such as new-to-you beers or a themed collection. Keep a can filter available without making it the default.
2. **Add it to the passport.** One quick action marks a beverage tried; a second action records liked. Keep optional notes out of the required path.
3. **Show useful progress.** For each active collection, show the count or percentage complete and the next few beverages needed. Preserve earned stamps when collection definitions change or retire.
4. **Bring friends into progress.** Follow a friend or request approval for a private account; view progress according to the account’s privacy setting. Focus on a chosen friend’s passport instead of an infinite public feed.
5. **Give a quiet reward.** Earn a durable digital stamp or milestone when a curated collection is completed. Notify once per newly earned reward and let the user control social notifications.

**Success signals:** users who discover and log a first beverage; return sessions among users with an unfinished collection; collection completion; friend follows that lead to shared progress. Track notification opt-outs as a quality guardrail.

## Priority 1: Low-friction improvements

- **On deck:** save beverages to a short “next to try” list and log one directly from it.
- **Quick log:** offer tried/liked actions from search results and beverage detail.
- **Reliable capture:** keep a failed log as a retryable draft when offline; do not silently create duplicate entries on sync.
- **Collection maintenance:** show why a collection changed and preserve earned rewards and membership history.

## Priority 2: A few distinctive, feasible features

1. **Flight builder:** assemble a small tasting flight around three styles or breweries, save it, and compare optional notes with invited friends. Avoid numeric scores and required reviews.
2. **Curated local trails:** offer a short, manually maintained regional beer trail with passport stamps. Start without background location tracking; add venue verification only if a later pilot needs it.
3. **Canned discovery shelf:** make canned beverages easy to browse as part of normal discovery. Because non-beer canned beverages are treated exactly the same as beers, this needs no separate shelf logic or special labeling; packaging (can vs bottle) stays a filter, not a separate catalog.

## Regional trails plan

Curated regional trails (Priority 2) are worth building, with a plan rather than a one-line idea:

- **Format:** a trail is a short, curated list of stops. Each stop pairs a venue with one or more catalog beverages. Logging a stop's beverage earns trail progress; finishing the trail earns a digital stamp. Trails reuse the collections and stamps machinery instead of inventing a parallel system.
- **Authoring:** manually authored only, at first. Start with one region (the NYC metro area, including Staten Island) and a small number of trails, with a named maintainer. No background location tracking and no venue verification in the first version; add verification only if a later pilot proves it is needed.
- **Data needs:** per stop, a venue name and area, a position in the trail, and links to catalog beverage IDs. Trails must tolerate a linked beverage being archived later; the Priority 0 progress-preservation rules apply to trail progress the same way they apply to collections.
- **Pilot and measure:** launch the first region quietly and watch trail starts, stop completions, and full-trail completions before authoring more regions.
- **Not required to launch:** venue partnerships, sponsored stops, or redemption of anything at a venue. Those belong with the partner rewards pilot, later.

## Rewards rollout

Start with digital stamps and collection milestones. Partner rewards (coupons, brewery benefits, partner offers) are a future pilot, not part of the relaunch (decided Dec 2, 2026). When that pilot happens it needs explicit eligibility, expiry, redemption, and partner-support rules, owned before anything ships. The core passport does not depend on commercial partnerships.

## Paused / not possible yet

- **Barcode assist (paused):** scan or enter a UPC to find a catalog match. Not possible today: the catalog database holds no UPC data, so there is nothing for a scan to match against. Revisit only if a UPC dataset is acquired. If it returns, preserve UPCs as text and show a clear review step when no match exists.

## Keep the experience focused

Do not add a global activity feed, public leaderboards, mandatory numeric ratings, streak pressure, automatic location posting, or a stream of badge notifications. Social sharing should be deliberate and privacy-aware. A reward should recognize exploration or completion, not encourage volume drinking.

## Product decisions

All four are resolved (Dec 2, 2026); nothing here blocks Priority 0 or Priority 1.

- **Non-beer canned beverages: resolved.** They are treated exactly the same as beers and can appear together with beers in the same collections and search results.
- **Partner rewards: resolved.** A future pilot, not part of the relaunch. Redemption ownership and support get defined when that pilot is planned.
- **Regional trails: resolved.** Manually authored first, with no location or venue verification; see the regional trails plan above.
- **Pagination compatibility: resolved.** Add paginated routes while preserving legacy route behavior and response shapes for older clients; confirm supported versions before any deprecation.
