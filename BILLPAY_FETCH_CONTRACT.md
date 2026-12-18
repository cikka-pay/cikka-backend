# Card bill fetch contract (app <-> backend)

Router mount: `/api/bbps`. All routes need the user JWT.

## POST /api/bbps/fetch-card-bill
Body: existing `{ billerId, last4, mobileNumber? }` plus optional `cardKey` (default `${billerId}:${last4}`), `cardId` (app local id, stored for debugging), `reason: 'ADD_CARD' | 'MANUAL'` (default MANUAL).
`reason: 'BACKGROUND'` -> 403 `{ code: 'BACKGROUND_FETCH_DISABLED' }`.

- 200: legacy fields (`success, status, billAmount, minDue, dueDate, ...` as strings) plus `bill: CardBill|null`, `cached: boolean`, `eligibility`.
  Inside the 30-minute lock the cached bill is returned with `cached: true` (no Setu call, no count).
  A Setu failure/timeout is still 200 with `status: 'FAILED'|'TIMEOUT'` and counts as a fetch.
- 429 cooldown: `{ success:false, code:'FETCH_COOLDOWN', nextFetchAt, bill, eligibility }`
- 429 exhausted: `{ success:false, code:'LADDER_EXHAUSTED', nextFetchAt:null, bill, eligibility }`

## GET /api/bbps/card-bills
`{ cards: [{ cardKey, cardId?, bill: CardBill|null, eligibility, isPrimary, streakCount, dueDaysLeft: number|null }] }` for every card with a cache row. Never calls Setu.

## Types
- CardBill = { billAmount (rupees), minDue, dueDate ISO|null, billDate ISO|null, billNumber|null, customerName|null, lastFetchedAt ISO, lastPaidAt ISO|null }
- Eligibility = { canFetch, reason: 'OK'|'LOCKED_30_MIN'|'COOLDOWN'|'LADDER_EXHAUSTED'|'DEAD_CARD'|null, nextFetchAt, lockedUntil, fetchCount, step }
  `step` = the next fetch's number on the ladder (fetchCount + 1, max 5).
- NO_BILL_DUE is stored as billAmount 0 with lastFetchedAt set and counts as a fetch.

## Ladder (fetches since last payment)
After fetch #1: 24h, #2: 72h, #3: 5d, #4: 10d, so fetch #5 is allowed after the 10d wait; after #5 -> LADDER_EXHAUSTED (pay via Pay Now, which is untouched). ADD_CARD = fetch #1. A confirmed card-bill payment resets the count to 0.

## Payment (webhook) effects, no Setu call
Credit-card payment SUCCESS of Rs P: billAmount/minDue = max(0, x - P), lastPaidAt = now, fetchCount = 0, streak updated. Mall purchases never touch the cache.

## Rewards boosts (6 CI = Rs1 unchanged)
Golden Hour 1.1x (Primary Card, 0 <= dueDaysLeft <= 6) x streak (2 months 1.05, 3 months 1.10, 4+ 1.15), combined cap 1.25x; FULL/TIER1 only. Product assumptions, see `REWARD_BOOST_CONFIG`.

## Admin
GET /api/admin/bbps/ratio -> `{ fetches, payments, ratio, alert, window }` (rolling 30 days; cron logs `[BBPS Ratio]`, `[ALERT]` above 4.0).

## Add-card fetch (reason ADD_CARD) - counted server path
The add-card screens (AddCardScreen, OnboardingCardScreen, HomeScreen add-card) no longer open a Setu session in a hidden WebView
(`HeadlessSetuBillFetcher` is not mounted for add-card any more). They call `fetchBillForNewCard` (app `cardRefetch.service.ts`) which does
`POST /bbps/fetch-card-bill { reason: 'ADD_CARD', cardKey }`. Why: `fetchCardBillService` already does the whole job server-side (link, session cookies,
TOTP, fetch request, up to 8 polls) and is the same code Fetch Due uses, so the WebView was not required by Setu; going through the server means
the lock / ladder is enforced, the Setu call is logged in BillFetchLog (5:1 monitor) and the bill is cached in CardBillCache.
- No cache row for `cardKey` -> fetch #1 (Setu call, `SETU_CALL` logged). With a row (card removed and re-added; removing a card in the app never deletes the
  server row) ADD_CARD is evaluated exactly like MANUAL: inside the 30-minute lock the cached bill is returned (`cached: true`), inside a cooldown the 429 body
  carries the cached `bill`; the app adds the card with that cached bill and no Setu call. Remove + re-add therefore cannot bypass the ladder.
- The response populates the same app fields as Fetch Due (`billToCardUpdates` + `eligibilityToCardUpdates`: billAmount, minDueAmount, dueDateIso, billDate, billNumber,
  customerName, lastFetchedAt, lockedUntil, nextFetchAt, fetchCount ...), passed to `addCard` as `extra`.
- Exactly one card is fetched (that card's cardKey); no other card is touched.
- Failure (`FAILED`/`TIMEOUT`) still counts as a fetch (a ladder step); AddCard/Home show the not-found modal, Onboarding continues without a bill.
- A late result after the screen's deadline fired is ignored by the UI but is already cached server-side (Fetch Due returns it from cache).

## Primary Card score (isPrimary)
Score per card over the last 90 days = Mall/C-Cart orders paid by that card (Order.payCardLast4 + bank compatible, status not CANCELLED/RETURNED)
+ successful credit-card bill payments for that biller + that card's counted Setu fetches. Weights are all 1 (`PRIMARY_CARD_SCORE_CONFIG` in cardBillCache.service.ts).
Only one card => primary; with 2+ cards score must be > 0; ties -> most recently fetched.
Order.payCardLast4/payCardNetwork/payCardBank/payCardSource (migration 20261224110000_order_pay_card) are written server-side, best effort, from the Razorpay
payment (`card.last4/network/issuer`, fallback UserSavedCard via token_id) after verifyPayment / verifyCardOtp (this covers payWithCard / processCustomPayment, whose
orders are created in those two verify steps) and for C-Cart fee orders. UPI / netbanking leave them null. Bank match: both sides are normalised to a canonical bank
(issuer code or name vs biller id prefix); if both known and different the order does not count (no cross-credit between two cards sharing last4); unknown on either side matches.
The cache has no network column, so network is stored but not used for matching.
