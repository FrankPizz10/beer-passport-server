# BeerPassport product backlog

This backlog stays inside the relaunch foundation scope. It prioritizes one repeatable loop: discover a beverage, add it to your passport, make progress, share selectively with friends, and earn a reward.

## Product shape

Beer is the default and most visible beverage in discovery, collection names, and examples. Canned beverages are supported as an additional format/category: a can is packaging, while beer, cider, or a ready-to-drink beverage describes what is inside. The first release should keep beer filters and collection content complete even when other canned beverages are added.

A normal session should take seconds to log. Rating, notes, photos, and sharing stay optional.

## Priority 0 — Make the core return loop dependable

1. **Discover a next beverage.** Search by name, brewery, and style; offer a small curated set such as new-to-you beers or a themed collection. Keep a can filter available without making it the default.
2. **Add it to the passport.** One quick action marks a beverage tried; a second action records liked. Keep optional notes out of the required path.
3. **Show useful progress.** For each active collection, show the count or percentage complete and the next few beverages needed. Preserve earned stamps when collection definitions change or retire.
4. **Bring friends into progress.** Follow a friend or request approval for a private account; view progress according to the account’s privacy setting. Focus on a chosen friend’s passport instead of an infinite public feed.
5. **Give a quiet reward.** Earn a durable digital stamp or milestone when a curated collection is completed. Notify once per newly earned reward and let the user control social notifications.

**Success signals:** users who discover and log a first beverage; return sessions among users with an unfinished collection; collection completion; friend follows that lead to shared progress. Track notification opt-outs as a quality guardrail.

## Priority 1 — Low-friction improvements

- **On deck:** save beverages to a short “next to try” list and log one directly from it.
- **Barcode assist:** scan or enter a UPC to find a catalog match; preserve UPCs as text and show a clear review step when no match exists.
- **Quick log:** offer tried/liked actions from search results and beverage detail.
- **Reliable capture:** keep a failed log as a retryable draft when offline; do not silently create duplicate entries on sync.
- **Collection maintenance:** show why a collection changed and preserve earned rewards and membership history.

## Priority 2 — A few distinctive, feasible features

1. **Flight builder:** assemble a small tasting flight around three styles or breweries, save it, and compare optional notes with invited friends. Avoid numeric scores and required reviews.
2. **Curated local trails:** offer a short, manually maintained regional beer trail with passport stamps. Start without background location tracking; add venue verification only if a later pilot needs it.
3. **Canned discovery shelf:** make canned beer easy to browse and allow a small, clearly labeled set of other canned beverages. Keep each beverage’s type and packaging separate so beer remains central and filters stay understandable.

## Rewards rollout

Start with digital stamps and collection milestones. Treat coupons, brewery benefits, and partner offers as a later opt-in pilot with explicit eligibility, expiry, redemption, and partner-support rules. Do not make the core passport depend on commercial partnerships.

## Keep the experience focused

Do not add a global activity feed, public leaderboards, mandatory numeric ratings, streak pressure, automatic location posting, or a stream of badge notifications. Social sharing should be deliberate and privacy-aware. A reward should recognize exploration or completion, not encourage volume drinking.

## Product decisions to resolve before expanding scope

- Confirm the initial non-beer canned beverage types and how they appear beside beer in search.
- Choose whether partner rewards are in the relaunch or a later pilot; define redemption ownership and support.
- Confirm whether curated regional trails are manually authored or require location/venue verification.
- **Pagination compatibility is decided:** add paginated routes while preserving legacy route behavior and response shapes for older clients; confirm supported versions before any deprecation.
