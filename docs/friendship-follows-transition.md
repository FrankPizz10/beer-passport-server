# Legacy friendships and a possible move to approved follows

Status: PROPOSAL, awaiting Frank's decision. Nothing in this document is
implemented. It exists so the transition is decided explicitly before any
code maps legacy friendship rows to an approval-based follow model.

## Why this document exists

An Instagram-style follow model has two separate concepts:

- a **follow**, which is one-directional, and
- an **approval**, where the followed person agrees before the follower
  gains access to their private content.

BeerPassport's `friends` table has neither concept. It stores a single
mutual pair with no status, no direction, and no record of who initiated
it or whether the other party agreed to anything. If a future release
introduces private accounts whose content is gated on approved follows,
someone will have to decide what the existing friendship rows mean in
that model. The default engineering shortcut, treating every legacy pair
as an approved follow in both directions, would silently convert
unilateral adds into approved access. That conversion is a privacy
decision, not a data migration detail, and it is Frank's to make.

## (a) Verified facts: how legacy friendships were created

Each fact below is cited to code or git history in this repository.

1. **The add was unilateral and instantly mutual.** The original add-friend
   flow (commit c786514, "add friends", 2023-09-06) is a single
   `POST /api/friends/:user1/:user2` that calls `addFriend`, which did a
   raw insert:
   `prisma.friends.create({ data: { user_1: user1, user_2: user2 } })`.
   One request from one user created the complete friendship row. There
   was no request state, no pending status, and no acceptance step, in
   that commit or in any later version of `src/Routes/friends.ts` or
   `src/DBclient/userclient.ts` (full file history reviewed; the only
   later changes are the not-friends route, notifications, convenience
   routes, and the Phase 0 field-filter and ordering fixes).
2. **The other party's only involvement was an after-the-fact
   notification.** Commit 49258a6 ("Notifications are working for friends
   adding you!") and the current route send a `NEW_FRIEND` notification
   and an Expo push saying "X added you as a friend" AFTER the row
   exists. A notification of a completed act is not a consent prompt: it
   has no approve/decline path, and the friendship stands whether or not
   the notified user ever opens the app.
3. **The schema has never carried consent metadata.** The `friends`
   model introduced in commit 30849f9 (2023-08-24) and unchanged in shape
   since is `{ id, user_1, user_2, created_at, updated_at }` with a
   unique constraint on the ordered pair. There is no status column, no
   `requested_by`, no `approved_by`, no timestamps for any approval.
   Nothing in a legacy row records who added whom, let alone agreement.
4. **Legacy rows could be stored in either order, and the same pair
   could exist twice.** The original insert used raw caller/target order
   and MySQL carried no ordering constraint, so (A, B) and (B, A) are
   distinct rows under the unique constraint and both could exist. The
   db-recovery workstream status (2026-11-21) confirms this from the
   data side: "The old app could store pairs in either order... the
   pipeline normalizes order and collapses both-orders duplicates,
   reporting each collapse." Canonical ordering (`user_1 < user_2`,
   CHECK constraint `friends_user_order_check`, audit finding F-1) only
   arrived with the PostgreSQL port on 2026-10-27 (migration
   20261027000001_init), and `addFriend` ordering normalization arrived
   in Phase 0 (commit c538f44).
5. **Today, friendship gates nothing.** The `users.private` flag is
   enforced nowhere (QA finding F-4, deferred by explicit CTO decision
   on 2026-11-21; the skipped tests in test/QA/crossUserChecklist.test.ts
   describe the recommended future behavior). Any authenticated caller
   can currently read any user's beers and badges. So at this moment a
   legacy pair grants no private access, because no private access
   control exists to grant. The trade-off below is about the moment
   enforcement is switched on.

Assumption, stated as such: the production MySQL data still sits in the
EFS datadir and has not been migrated yet (db-recovery status,
2026-11-21: zero production user records recovered so far). The exact
count of legacy pairs, reversed pairs, and both-orders duplicates will
only be known when that migration pipeline runs and reports its
collapses. No option below depends on those counts.

## (b) What mapping legacy pairs to approved follows would silently grant

If enforcement lands in the form QA recommended (a private profile's
beers, tried/liked lists, and badges are readable by approved followers,
i.e. the F-4 skipped tests with "friend" read as "approved follower"),
then converting a legacy pair (A, B) into approved follows in both
directions grants, with no new action by either person:

- **B gains access to A's private content even if B never asked for
  it**, because A unilaterally added B at some point, possibly years
  ago, in an app where adding someone carried no access implications
  and the added person may not even know the row exists (notifications
  are fire-and-forget; the unique `(user_id, message)` upsert means a
  repeat add does not even re-notify).
- **A gains access to B's private content on the strength of A's own
  unilateral act.** This is the sharper problem: the person who clicked
  "add" is the only person who ever expressed any intent, and the
  conversion would reward that act with access the other party never
  agreed to share. Anyone who ever mass-added users would inherit
  approved-follower access to all of them.
- **Neither party is told.** A silent mapping produces no notification
  and no list either user can review or revoke before access is live.

In short: a legacy row is evidence that ONE person, at some point,
pressed add in a system where that meant "show this person in my friend
list". It is not evidence that the other person approved anything.

## (c) Options

Two concepts are kept separate in every option: the **visible friend
list** (what the Friends screen shows; social, low-stakes, already
exists) and **private access** (approved-follow status gating private
content; does not exist yet).

### Option 1: Grandfather the friend list, start follows empty
Legacy pairs remain mutual friends for list purposes. Approved-follow
relations start empty (or equivalently, every follow begins unapproved).
When a private account receives a follow request, they approve or not,
fresh.
- Friend lists: unchanged. Nobody loses a visible friend.
- Private access: nobody gains any from legacy data. Access accrues only
  from new, explicit approvals.
- Cost: users who turn their account private must collect approvals from
  scratch; their existing friends do not automatically see private
  content until approved. This is friction, but it is visible,
  explainable friction.

### Option 2: Convert legacy pairs to pending follow requests
Each legacy pair becomes two pending follow requests (one per
direction). Nothing is approved until the followed person acts. The
pending state can be surfaced ("X added you back in 2024, approve?")
or left for the followed person to discover in a requests list.
- Friend lists: unchanged if the list keeps reading the friends table;
  if the list is rebuilt from follows, lists would empty until approvals
  land, which is a visible regression. The options differ here by
  implementation choice; keeping the list on the friends table avoids it.
- Private access: none until approved, same as Option 1, but the
  approval step is pre-populated with the legacy counterparties instead
  of starting blank.
- Cost: a one-time approvals backlog for every user; pending requests
  from people a user never interacted with may read as spam. Also
  implies building request state (status column or a follows table)
  before enforcement can launch.

### Option 3: Treat legacy pairs as approved follows
Every legacy pair becomes approved follows in both directions at
migration time.
- Friend lists: unchanged.
- Private access: fully granted per section (b), including access
  granted to the initiator of a unilateral add over the other party's
  private content, with no notice and no fresh consent.
- Cost: none in engineering effort; the entire cost is privacy, and it
  falls on the added parties, who are the ones who never acted. This
  option contradicts the position that a unilateral add is not evidence
  of approval.

### Option 4 (hybrid): Grandfather mutual visibility, require approval only for private content, notify
Option 1 plus two additions: when an account first goes private, its
existing friends are shown a one-time prompt ("your friends from before
private accounts existed need your approval to keep seeing your private
posts; review them"), and approvals can be granted in bulk from that
review screen, per person, by the account owner only.
- Friend lists: unchanged.
- Private access: granted only by the account owner's explicit action
  on the review screen; bulk-approve is the owner's choice, made with
  the list in front of them, not a silent default.
- Cost: one extra screen at the moment a user goes private; no backlog
  for public accounts (the prompt only matters when someone goes
  private).

## (d) Friend list vs private access, per option

| Option | Visible friend list | Private access from legacy rows |
| --- | --- | --- |
| 1. Grandfather list, follows empty | Preserved exactly | None; approvals are all new |
| 2. Pairs become pending requests | Preserved if list stays on friends table | None until each owner approves |
| 3. Pairs become approved follows | Preserved exactly | Full, both directions, silently |
| 4. Hybrid (1 + owner review prompt) | Preserved exactly | Only via the owner's explicit per-person approval |

## Decision (Frank, 2026-12-01)

Frank decided: **every legacy user is public, and the behavior is the
same as when a user switches from public to private on Instagram.**

In Instagram's model, an account that switches from public to private
keeps its existing followers: they are not removed and do not need to
re-request. Only new follow requests after the switch require approval.
Applied here:

- Legacy accounts are public by default. Friendships formed while an
  account is public stand as approved follows, exactly as followers
  gained while public stand on Instagram.
- If a legacy user later switches to private, their existing legacy
  friendships remain approved follows (grandfathered by the switch
  semantics, not by a separate exception). New follow requests after
  the switch require the owner's approval.
- This adopts the effect of Option 3 for existing pairs, on the stated
  basis that the relationships were formed while the accounts were
  public. It supersedes the Option 4 recommendation in section (e).
- Nothing in this decision changes current behavior by itself:
  `users.private` is still enforced nowhere (F-4), and any follows
  implementation must be built to these semantics when enforcement is
  designed.

## (e) Recommendation (superseded by the decision above)

**Option 4, falling back to Option 1 if the review screen is out of
scope for the release that introduces private accounts.**

Reasoning: the only consent a legacy row can honestly support is "these
two people appeared in each other's friend lists", so the list is the
only thing that should be grandfathered. Private access should begin
accruing only from decisions the account owner makes after private
accounts exist and they can see what approval means. Option 4 keeps the
friction of Option 1 proportional: it appears once, at the moment a
user goes private, in front of the exact list of people affected, and
lets the owner convert legacy friendships into approvals deliberately,
in bulk or one by one. Option 2's pre-populated pending requests put
the same work on everyone including public accounts, and risk reading
as spam. Option 3 is the only option that grants access nobody agreed
to, and it is the one this document exists to prevent being chosen by
default.

Whichever option Frank picks, two implementation notes hold:

- Do not overload the `friends` table with follow semantics. If follows
  are built, they want their own relation (follower, followee, status,
  timestamps), so the friend list and private access can evolve
  independently, as this document treats them.
- The F-4 enforcement work and this decision are coupled: the skipped
  tests in test/QA/crossUserChecklist.test.ts are written against
  "friend" as the access key. Before un-skipping them, the access key
  needs to be whatever this decision says it is (approved follow, or
  friend under Option 3 only).
