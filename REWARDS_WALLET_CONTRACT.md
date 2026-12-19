# Rewards Wallet / Main Account contract

Invariant (AGENTS.md): **6 CI Points = ₹1**. Untouched by this work.

## Model
- **Rewards Wallet** (`UserWallet.ciPoints`, `cashPaise`): all earnings land here. Pay/referral **holds** are display-only (`reward_holds`).
- **Main Account** (`UserWallet.mainCiPoints`, `mainCashPaise`): the ONLY spendable balances.
  - Reward Store coupons (Hubble), C-Cart (`/rewards/confirm-redemption`, card flow): spend `mainCiPoints`.
  - Mall "Apply Cashback Discount": spends `mainCashPaise` (max ₹200 and 20% of product subtotal, never the ₹11.79 fee). Cap constants live only in `services/mallCashback.service.ts` (`MALL_CASHBACK_MAX_SHARE`, `MALL_CASHBACK_MAX_PER_ORDER`, `computeMallCashbackDiscount`).
  - Cancel/return refunds of C-Cart points and Mall cashback go back to **Main**.
  - Joiner bonus (₹50 + 300 pts, keys `JOINER_BONUS_CASH:<u>` / `JOINER_BONUS_POINTS:<u>`) credits **Main** directly.
- Existing balances stay in the Rewards Wallet; users must withdraw first (no auto-migration).
- Ledger: `LoyaltyLedger.pool` = `WALLET` | `MAIN`; `balanceAfter*` is the balance of that pool. New tx types `WITHDRAW_TO_MAIN_POINTS`, `WITHDRAW_TO_MAIN_CASH` (both legs use the same type; wallet leg key `WITHDRAW_TO_MAIN:<userId>:<idemKey>`, main leg `...:MAIN`).

## Endpoints (all `Authorization: Bearer <user JWT>`)

### GET /api/wallet/balance
Adds to the existing response (legacy `balance{...}` unchanged):
```json
{ "wallet": { "ciPoints": 0, "cashPaise": 0, "heldPoints": 0, "heldCashPaise": 0 },
  "main": { "ciPoints": 0, "cashPaise": 0 },
  "freeWithdrawable": { "ciPoints": 0, "cashPaise": 0 } }
```
`GET /api/rewards/balance`: `ci_points` / `cashback_balance` now mean the **Main** (spendable) balances; also returns `main{}` and `wallet{}`.

### POST /api/wallet/withdraw-to-main   (alias: POST /api/wallet/withdraw)
Body: `{ "amount": <int > 0>, "currency": "POINTS" | "CASH", "acknowledgeLock"?: boolean, "idempotencyKey"?: string(8-128) }`
(`CASH` amount is **paise**. Idempotency key may also be header `Idempotency-Key`; if absent a random one is used, i.e. not retry-safe. Legacy `{type:"points"|"cashback", idempotency_key}` accepted.)
- 200 `{ success, duplicate, currency, amount, wallet:{ciPoints,cashPaise}, main:{ciPoints,cashPaise}, lockedOrders:[orderNumber] }`
- 409 `{ success:false, code:"REWARD_LOCK_ACK_REQUIRED", affectedOrders:[{orderId, orderNumber, points | cashPaise}], freeWithdrawable }` – amount exceeds free balance and `acknowledgeLock !== true`; nothing changed. `freeWithdrawable` is a number in the requested currency's unit.
- 422 `{ code:"INSUFFICIENT_BALANCE" }`, 400 validation (non-integer, <=0, points > 100,000).
Debit + main credit + grant consumption + order lock are ONE DB transaction (a lock failure fails the withdrawal, 500, nothing changed).

### POST /api/mall/quote
Ignores any client `availableCashback`; reads main cash from the DB. `cashback_balance` = main cash (₹).

### POST /api/bbps/rewards/hold
Only `sessionId` is used. A hold is created only when a PENDING `BbpsTransaction` for that user+session already exists server-side; amount/biller/category come from it; `RewardHold.setuOrderId` is stored and used for release/void. Holds are extended (up to 24h) while the txn is still non-final rather than dropped at 30 min.

Removed: dead `earnPoints` / `earnCashback` controllers.

## Reward Sovereignty Lock (per order)
- `OrderRewardGrant` (one row per Mall order: `ptsGranted`, `cashPaiseGranted`, `ptsConsumed`, `cashPaiseConsumed`, `status ACTIVE|REVERSED`). Written by the `reward.credit` job (`recordOrderRewardGrants`: payment rewards incl. profile boost split across sibling orders by order value; idempotent).
- Protected = not `rewardLockedAt` and (PENDING/PACKED/SHIPPED, or DELIVERED within the return window from `deliveredAt ?? updatedAt`).
- `freeWithdrawable = max(0, wallet balance - sum unconsumed grants of protected orders)`. A withdrawal uses free balance first; only the excess consumes protected grants oldest-first and sets `rewardLockedAt` on exactly those orders. Spending Main balances never locks.
- API `rewardWithdrawn` is still derived from `rewardLockedAt`.

Helpers (`src/services/orderRewardLock.service.ts`):
- `RETURN_WINDOW_DAYS = 7` (single default), `getReturnWindowDays(orderWithItems)` (longest `product.returnPolicy` days; `NON_RETURNABLE` = 0; else 7). Load order with `items: { select: { product: { select: { returnPolicy: true } } } }`.
- `isOrderProtected(order)`, `getProtectedGrants(userId, db?)`, `getFreeWithdrawable(userId, wallet, db?)`, `planWithdrawal(...)`.
- `getUnconsumedGrant(orderId)` -> `{points, cashPaise, ptsGranted, ptsConsumed, ...} | null`.
- `releaseGrantOnReversal(orderId, tx)` -> marks REVERSED (idempotent) and returns `{points, cashPaise}` untouched (claw these back from the **Rewards Wallet**) plus `consumedPoints/consumedCashPaise` (already moved to Main). `reverseMallPurchaseRewards` (cancel) already calls it.
Wallet (`src/services/wallet.service.ts`): `applyEntryTx(tx, input)` (compose several entries in one tx), `LedgerEntryInput.pool?: "WALLET"|"MAIN"`, `InsufficientBalanceError` (`code INSUFFICIENT_BALANCE`), `DbTx` type. `withdrawToMain` in `src/services/mainAccount.service.ts`.

## Concurrency / safety
- Debits are conditional `UPDATE ... WHERE balance >= n` (no version conflicts); idempotency checked inside the tx, racing duplicates (P2002) return `duplicate: true`; P2034 retried.
- Mall cashback debit (main cash) for all order shares is one transaction, retried 3x, then enqueued as job `mall.cashback.debit` (12 retries) with an `[ALERT]` log; never swallowed. (The Razorpay payment/orders pipeline itself is not one DB transaction, so the debit cannot be inside it.)
- Dev bypass phones / auto-funded wallets (`isDevBypassPhone`, `isDevBypassAllowed`) are disabled when `NODE_ENV === "production"`.

## Setu webhook limitation
Setu BillPay docs in this repo only define the shared `X-BILL-WEBHOOK-API-KEY`. Kept (constant-time, fail-closed). Optional HMAC added: if `SETU_BILLPAY_WEBHOOK_HMAC_SECRET` is set, hex HMAC-SHA256 of the raw body must match header `SETU_BILLPAY_WEBHOOK_SIGNATURE_HEADER` (default `X-SETU-SIGNATURE`); optional replay window via `SETU_BILLPAY_WEBHOOK_TIMESTAMP_HEADER` (5 min). Without it only the shared key + existing event dedupe protect the endpoint. Confirm with Setu whether they sign deliveries.

## Migration
`prisma/migrations/20261221090000_main_balances_order_rewards` (hand-written; not applied locally).

## Referral (A = referrer, B = referee) — `src/services/referral.service.ts`, migration `20261221120000_referral_rewards`
- **Gate**: a code applies only to a brand-new B (no `profileCompletedAt`, no non-FAILED BBPS txn, no Mall order). At OTP verify (`referralCode` body field) and via `POST /api/referral/apply {code}` (Bearer; 200 `{success:true,status:"APPLIED"}`, 404 `INVALID`, 409 `SELF|NOT_ELIGIBLE|ALREADY_REFERRED|SUSPECTED_ABUSE`). Lookup = exact `referralCode` match only; ambiguous codes are rejected. Self-referral rejected. `User.signupDeviceId` (header `X-Device-Id`) and `signupIp` are stored at signup; same device or same IP as the referrer => rejected (shared-NAT IPs can false-positive; device id is only as good as what the app sends).
- **Trigger** (B profile complete AND first qualifying real-money txn): BBPS bill >= ₹250 (249 no) or a real-money Mall order. C-Cart / `Order.isPointsRedemption` / `ORD-RW-` orders never count. Creates `ReferralReward` as `PENDING_HOLD` (nothing credited). Fired from `createBbpsRewardHold` (PENDING txn), the Setu webhook (`billpayWebhook.applyRewards`), `payment.controller` verify-payment (Mall) and the sweep cron.
- **Tiers**: slot1 300, slot2 200, slot3+ 50 pts each, unlimited. Assigned in one transaction with `SELECT ... FOR UPDATE` on the referrer's user row. `refereeId` is UNIQUE (one reward per referee, idempotency). **Slot rule**: value = tier(n+1), n = referrals in PENDING_HOLD or RELEASED, plus RELEASED-then-REVERSED (`releasedAt` set; paid slots never freed). Reversed while still PENDING_HOLD frees the slot, so the next referral reuses that tier. A reversed referee is dead (never re-triggered).
- **Release** (credits A's Rewards Wallet, `EARN_REFERRAL`, key `REFERRAL:<rewardId>`): BBPS on Setu SUCCESS; MALL when order DELIVERED and `deliveredAt ?? updatedAt` + `getReturnWindowDays` elapsed (NON_RETURNABLE = at delivery), no non-rejected Return open. Cron `referral.cron.ts` every 15 min (`runReferralSweep`: missed triggers, missed BBPS outcomes, Mall releases).
- **Reversal**: BBPS FAILED/REFUNDED, Mall CANCELLED/RETURNED (cron) or `onOrderReversed(orderId)` (`orderReversalHooks.service.ts`, call for cancel pre-dispatch / RTO / return). If already RELEASED: debit A up to available (`REFERRAL_REV:<id>`), unrecovered amount stored in `shortfallPoints`.
- B's old extra 100 points removed; B's joiner bonus is the profile-complete one (Main). `User.referralRewarded` is legacy, unused.
- **GET /api/referral/summary**: `{code, totalReferrals, successful, pendingHold:[{refereeMasked, points, status, triggerType}], nextSlotPoints, tiers:[{slot:1,points:300},{slot:2,points:200},{slot:3,points:50}], minBillAmount:250}`. `successful` = RELEASED count.

## Referral hardening (flags 76-78) — migration `20261223110000_referral_hardening`
Supersedes the older Referral bullets where they conflict (gate, trigger amount, tiers, release/reversal, summary).
- **Proxy / IP (76)**: `app.set("trust proxy", TRUST_PROXY)` (`src/utils/trustProxy.ts`). Unset => `1` in production (one proxy hop), `false` otherwise; accepts `true|false|<hops>|<IP/CIDR list>`. `REFERRAL_SHARED_IPS` lists extra shared/proxy IPs. Abuse rule: same device id => block; both device ids present and different => allowed regardless of IP; IP is a weak signal only: private/loopback/CGNAT/listed IPs are ignored; with no device id on either side, block only if same /24 AND both accounts created within 10 min; any other same-IP/same-/24 match is logged for review and allowed. `signupDeviceId`/`signupIp` are each filled on any later login/apply while still null. A cannot be referred by B if B is in A's referral chain (A<->B or transitive, depth 5).
- **Statuses (77)**: `PENDING_HOLD | RELEASED | REVERSED | VOID`. Reversal while PENDING_HOLD => `VOID` (audit row, nothing credited); B may then create a new reward from a later qualifying txn. Uniqueness is a partial unique index on `refereeId` for non-VOID rows. A RELEASED reward that is later reversed (refund/return after release) stays `REVERSED` and that referee is dead for referral purposes (no re-trigger).
- **Atomicity**: release = status change + `EARN_REFERRAL` credit (`REFERRAL:<id>`) in one transaction (`applyEntryTx`); reversal of a RELEASED row = status + `DEBIT_REFUND` of min(points, available) (`REFERRAL_REV:<id>`) + `shortfallPoints` in one transaction. The 15-min cron reconciler repairs RELEASED rows without a `REFERRAL:<id>` entry, REVERSED-after-release rows without `REFERRAL_REV:<id>` (when a debit was due) and converts legacy pre-release REVERSED rows to VOID.
- **Sweep**: ₹250 / real-money filters are in the query; users are paged with an id cursor (no take:200-from-oldest starvation); the run holds `pg_try_advisory_xact_lock(7204001)` so overlapping runs skip. `onProfileChanged` triggers the referral for an existing qualifying txn as soon as the profile completes.
- **Tiers (78)**: follows the spec wording "N-th successful referral, without burning A's tier slot" for ALL reversals. Tier count = RELEASED (not reversed) + PENDING_HOLD; REVERSED and VOID rows never count. `points` is recomputed at RELEASE time as `tierPoints(RELEASED non-reversed count + 1)`; creation reserves ordering (FOR UPDATE on the referrer) and a provisional value. This replaces "paid slots never freed".
- **Amount rule**: one helper `meetsReferralBillThreshold(billAmount)`: BBPS `billAmount` only (never `amountPaid`/fees), null/0 = missing, `>= 250` qualifies (249.99 no). Used by the rewardHold trigger, Setu webhook and sweep.
- **Mall predicate**: one `isRealMoneyMallOrder` (+ equivalent `realMoneyMallOrderWhere`): has user, not CANCELLED/RETURNED, not `isPointsRedemption`, orderNumber not `ORD-RW-` / `CIKKA-BYPASS-`, customerName without `RDM-`. (Order has no separate payment-status column: Mall orders are only created after Razorpay verify.)
- **POST /referral/apply**: rate limited (per user 5/hour, per IP 20/hour, in-memory per instance; 429 `RATE_LIMITED`). Code-dependent failures (unknown, self, abuse, cycle) all return `400 {success:false,status:"INVALID"}`; only `409 ALREADY_REFERRED|NOT_ELIGIBLE` (about B, checked before the code lookup) differ.
- **Stuck holds**: cron flags (`needsReviewAt`, `reviewReason`, error log) BBPS holds whose txn is still PENDING (or missing) after 24h, and Mall holds whose order is SHIPPED > 30 days; settled txns/orders are processed as before.
- **GET /referral/summary**: existing fields unchanged; adds `referrals:[{refereeMasked, points, status, triggerType, createdAt}]` with PENDING_HOLD, RELEASED and REVERSED rows (VOID hidden). `nextSlotPoints` = tier(PENDING_HOLD + RELEASED + 1).

## Payments hardening (migration `20261223100000_wallet_payment_hardening`, hand-written, not applied locally)
New tables: `hubble_orders`, `mall_cashback_reservations`, `mall_cashback_shares`, `reversal_shortfalls`, `pending_bbps_rewards`.

- **POST /api/hubble/orders**: client `amount` is never trusted. total = `denomination * quantity` (positive ints, quantity <= min(10, brand maxVouchersPerOrder)); `denomination` must be in the brand's `denominations` (or min/max voucher range); an `amount` that differs from the computed total => 400 `{error:"amount mismatch: expected N"}`. Points = `RewardsCalcService.calculateCouponPointsRequired(total)` (6 pts/₹). Brand lookup failure => 503. Definite partner rejection (4xx / FAILED / CANCELLED) => points refunded to Main, 502. Timeout / network / unknown => **202** `{success:false, pending:true, status:"PENDING_RECONCILE", order_reference}`, points stay debited, `[ALERT]` log + `HubbleOrder.status=PENDING_RECONCILE` (cron alerts every 10 min after 15 min; manual reconcile). `HubbleOrder.status`: DEBITED | PLACED | FAILED_REFUNDED | PENDING_RECONCILE | REFUNDED_BY_PARTNER.
- **POST /api/hubble/reverse**: credits `originalDebit.userId` (mismatching body user => FAILED), idempotent across `HUBBLE_REVERSE:`, `HUBBLE_ORDER_ROLLBACK:`; finds debit under `HUBBLE_DEBIT:` or `HUBBLE_ORDER_DEBIT:`.
- **POST /api/payment/create-order**: `items`/`cartItems` now REQUIRED (400 otherwise); body `amount` is ignored. Razorpay amount = items at DB prices (variant price when `variantId`) + ₹11.79 fee - reserved cashback. `use_cashback:true` (signed in) reserves (debits) Main cash in one DB transaction with a `MallCashbackReservation` (cap: min(20% of items, ₹200, Main balance)). Response `amount` is the authoritative paise to pay.
- **POST /api/payment/cancel-order** `{razorpay_order_id}` (signed in): restores a never-captured reservation to Main (idempotent). Cron `paymentHardening.cron.ts` restores RESERVED reservations older than 120 min.
- **POST /api/payment/verify-payment** and **verify-card-otp**: reject (400 `code:"UNDERPAID"`) if captured paise < quoted total for that Razorpay order (reservation's `quotedTotalPaise`, or re-priced cart + fee when no reservation). On success the reservation becomes CAPTURED and per-order `MallCashbackShare` rows drive cancel/return restore (`getMallCashbackUsedForOrder`). The old "fullPrice - paidAmount" discount recovery is removed. `POST /mall/quote` now uses variant price.
- **GET /api/wallet/ledger**: each entry has `status` ("CLEARED" | "REVERSED" for DEBIT_REFUND / DEBIT_BBPS); response has `holds: [{id, source:"BBPS"|"REFERRAL", label, points, cash_paise, cash_rupees, status:"HOLD", created_at}]` (first page only).
- **POST /api/bbps/rewards/hold**: when 5 holds are already open returns `hold.status:"NONE"` plus `hold.reason:"MAX_ACTIVE_HOLDS"`.
- **POST /api/wallet/withdraw**: CASH amount is paise (must be a whole number); legacy `{type:"cashback"}` may send decimal rupees (converted to paise). Points must be whole.
- **BBPS rewards**: points / cashback / boost are checked independently (any candidate key), so a retry completes missing parts; points + cashback credit and the hold release run in ONE DB transaction. Refund reversal debits Rewards Wallet, then Main (same currency); any unrecovered remainder is stored in `reversal_shortfalls` (`refKey` = wallet-leg ledger key) with an `[ALERT]` log. Reversal throws on unexpected errors so the webhook event stays unprocessed and is retried. SUCCESS with an unresolved user queues `pending_bbps_rewards`; `sweepPendingBbpsRewards()` (cron) resolves `customerId` and applies it.
- **C-Cart** (`confirm-redemption`): if fulfilment throws before any order row exists, points are credited back to Main (`REDEEM_REWARD_REFUND:<razorpayOrderId>`); otherwise `[ALERT]` for manual review.

## Returns & exchange (migration `20261223090000_returns_hardening`)
All user endpoints: `Authorization: Bearer <user JWT>`. Errors are `{ success:false, code, error }`.

### Per-item returns
- **POST /api/returns/request** (alias `/returns/create`). Body `{ orderId | orderNumber, productId, variantId?, quantity?, reason }`. `quantity` defaults to every unit of that line still returnable. `productId` is required unless the order has exactly one line; `variantId` when the same product was ordered in several variants. `refundAmount` from the client is ignored.
  - 201 `{ success, data: Return }` (`Return.quantity`, `lineTotal`, `refundAmount` = estimate; final numbers are frozen at settlement in `Return.settlementPlan`).
  - Errors: 401 `AUTH_REQUIRED`; 400 `ORDER_REQUIRED`, `NO_PRODUCT`, `PRODUCT_REQUIRED`, `VARIANT_REQUIRED`, `C_CART_NO_RETURN`, `RETURN_USE_CANCEL` (not dispatched yet), `RETURN_NOT_DELIVERED`, `RETURN_NOT_ALLOWED` (policy NON_RETURNABLE / NO_RETURN / EXCHANGE_ONLY), `RETURN_WINDOW_CLOSED`, `RETURN_QTY_INVALID`; 403 `REWARD_LOCKED`; 404 `ORDER_NOT_FOUND`; 409 `RETURN_ALREADY_OPEN`, `RETURN_ALREADY_RETURNED`, `RETURN_QTY_EXCEEDED`, `DELIVERY_DATE_MISSING`.
- **Refund math** (paise, `services/returnMath.ts`): refund = returned `unitPrice*qty` - proportional share of the Mall cashback used (cashback share goes back to **Main** cash; the last return takes the remainder so shares sum exactly); extra charges (`totalAmount - sum(lines)`, e.g. shipping) are refunded only with the return that completes the order. Rewards of that order are clawed back from the Rewards Wallet in the same proportion (`returned value / value not yet returned`; the grant's `ptsGranted/cashPaiseGranted` shrink, consumed fields untouched; status REVERSED only on the last return). The seller's held transfer is reversed in the same proportion. No restock on returns (RTO only). If the item was exchanged earlier: a paid upgrade delta is refunded to the delta payment, a refunded downgrade delta is deducted.
- Seller side (`PATCH /api/returns/:id/status`, seller JWT): `REQUESTED -> APPROVED | REJECTED`, `APPROVED -> REFUNDED`. `APPROVED -> APPROVED` is a no-op (`noop:true`). Approval books the Shipway reverse pickup, applies `OrderItem.returnedQty` atomically under the order row lock and sets the order `RETURNED` only when every unit is returned (otherwise it stays `DELIVERED`; the app shows `returnedSummary`). **Refund, cashback, reward clawback and transfer reversal happen when the parcel is received**: the Shipway reverse-shipment webhook (`RET-*` order, status `DEL`/`RDEL`/`RCLO`) or the seller marking `REFUNDED`. Until then the order's rewards are held. Errors: 400 `INVALID_RETURN_STATUS`, `IS_EXCHANGE`, `C_CART_NO_RETURN`, `REVERSE_PICKUP_FAILED`; 409 `INVALID_RETURN_TRANSITION`, `STATUS_CHANGED`, `REWARD_LOCKED`, `RETURN_QTY_EXCEEDED`, `NO_PRODUCT`; 502 `RETURN_REFUND_PENDING` (retry the same call, safe), `RETURN_SETTLEMENT_MISSING` (no settlement row / payment id; ops alerted).
- Refund idempotency (`RefundClaim`, `services/refundClaim.service.ts`): every Razorpay refund / transfer reversal is claimed in the DB under a unique `reversalKey` (`RETURN:<id>`, `CANCEL:<orderId>`, `RTO:<orderId>`, `EXCHANGE_DELTA:...`) with a 60s lease, tagged `notes.reversalKey`, looked up at Razorpay before retrying (`fetchMultipleRefund`), id persisted immediately. A per-order cap protects multi-seller payments (shared `payment_id`). Internal errors: `REFUND_IN_PROGRESS`, `REFUND_EXCEEDS_PAID`.
- Reward hold (flag 74): while a non-exchange return is `REQUESTED`/`APPROVED` and not settled, that order's unconsumed grant is **not withdrawable and not consumable**: `freeWithdrawable` excludes it and `POST /wallet/withdraw-to-main` over the remaining balance returns 422 `INSUFFICIENT_BALANCE` (message names the held orders), even with `acknowledgeLock`. `cancelUserOrder` is atomic on `rewardLockedAt:null`. RTO / seller-cancel of an already-locked order records the consumed amount on the grant as `ptsUnrecovered/cashPaiseUnrecovered` and logs `[ALERT]`.

### GET /api/returns/exchange/eligibility?orderId=&productId=[&variantId=][&newProductId=][&newVariantId=]
200 `{ success, eligible, code|null, reason|null, exchangesUsed, exchangesLeft (max 2), windowEndsAt, priceDelta?, currentItemTotal?, newItemPrice? }` (`priceDelta` only when `newProductId` is given; item based: `(new unit - old unit) * qty`, positive = buyer pays). Codes: `C_CART_NO_RETURN`, `EXCHANGE_NOT_DELIVERED`, `EXCHANGE_LIMIT_REACHED`, `EXCHANGE_NOT_ALLOWED`, `EXCHANGE_WINDOW_CLOSED`, `DELIVERY_DATE_MISSING`. 400 `ORDER_REQUIRED`/`NO_PRODUCT`/`PRODUCT_REQUIRED`/`VARIANT_REQUIRED`, 404 `ORDER_NOT_FOUND`.

### POST /api/returns/exchange
Body `{ orderId|orderNumber, productId, variantId?, newProductId, newVariantId?, reason?, razorpayOrderId?, razorpayPaymentId?, razorpaySignature? }`. The order stays `DELIVERED`; exchanges are `Return` rows (`isExchange`) and `Order.exchangeCount` (claimed atomically, cap 2).
- Upgrade: first call (no payment triple) -> **402** `{ code:"EXCHANGE_PAYMENT_REQUIRED", priceDelta, amountPaise, razorpay:{orderId,keyId,amount,currency} }`; pay it, call again with the triple (signature, order notes and amount are verified; a payment can be used once). If the slot is gone after payment it is refunded idempotently (`EXCHANGE_LIMIT_REACHED`).
- Downgrade: the slot is claimed as a pending exchange, the difference refunded with a deterministic `reversalKey`; only a successful refund approves it. 502 `EXCHANGE_REFUND_FAILED` (slot released, nothing recorded; retry), 502 `EXCHANGE_REFUND_PENDING` (refund in flight; retry).
- 201 `{ success, autoApproved, data, reverseDetails, routingSummary, customerRefundResult, exchangesUsed, exchangesLeft }`; 200 `{ duplicate:true }` on a replay.
- Errors: 400 `NEW_PRODUCT_REQUIRED`, `ORDER_REQUIRED`, `NEW_VARIANT_NOT_FOUND`, `EXCHANGE_PAYMENT_INVALID`, plus the eligibility codes; 404 `ORDER_NOT_FOUND`, `NEW_PRODUCT_NOT_FOUND`; 409 `EXCHANGE_LIMIT_REACHED`, `EXCHANGE_PAYMENT_ALREADY_USED`; 502 `EXCHANGE_PAYMENT_ORDER_FAILED`.

### GET /api/user/orders (and aliases) - added fields
Per order: `canCancel`, `canReturn`, `canExchange` (any item), `returnWindowEnded`, `returnWindowEndsAt`, `returnPolicy` (label, e.g. "7-day return", "Non-returnable", "Exchange only (7 days)"), `rewardWithdrawn`, `exchangesUsed`, `exchangesLeft`, `returnedSummary {returnedQty,totalQty}`. Per `items[]`: `variantId`, `returnedQty`, `returnableQty`, `hasActiveReturn`, `canReturn`, `canExchange`, `returnWindowEnded`, `returnWindowEndsAt`, `returnPolicy`, `returnBlockedCode`, `exchangeBlockedCode`, `rewardWithdrawn`. There is no separate user order-detail endpoint; the list is the detail.

### Other behaviour
- Shipway webhook `CAN`/`PCAN` runs restock + `settleOrderCancellation` (guarded status transition; failure flagged `reversalPending:"CANCEL"` and retried hourly). Seller `PATCH /orders/:id` with `RETURNED` is only valid from `SHIPPED` (RTO path, same money steps); from `DELIVERED` -> 400 `USE_RETURNS_FLOW`.
- One policy parser: `parseReturnPolicy` (`RETURN` / `NO_RETURN` / `EXCHANGE_ONLY`). `deliveredAt` is required (migration backfilled it from `updatedAt` once); no sliding `updatedAt` fallback. `isOrderProtected` treats `EXCHANGE` like `DELIVERED`.
- Return SLA: only `cron/return-seller-sla.cron.ts` (24h reminder, 48h escalation: seller notice, buyer in-app notice, support ticket). The legacy strike / suspension cron is deleted.

## Referral — Rajat rules merged

One engine (`referral.service.ts`), one table (`ReferralReward`), one cron. Pure rules live in `src/services/referralRules.ts`.

- Tier amounts: 1st = 300, 2nd = 200, 3rd and later = 50 CI Points (`tierPoints`, single source). A tier is occupied by PENDING_HOLD + RELEASED rewards; reversed ones free it.
- Minimum for Cikka Pay: bill amount of Rs 250 or more (`REFERRAL_MIN_PAY_RUPEES`). Any real-money Mall order qualifies.
- Self-referral / duplicate account: if the friend's phone or alternate phone matches the referrer's phone or alternate phone (last 10 digits), the code cannot be applied (clients get the same uniform error as other abuse blocks; internal reason `SHARED_PHONE`). The check repeats when the reward is created and when a hold is about to release (an alternate phone may be added later); a match creates nothing / voids the hold.
- Legacy: a friend already paid under the old instant rule (referrer ledger key `EARN_REFERRAL:<friendId>`) never creates a new reward.
- Cikka Pay: the reward is created on the friend's qualifying payment and unlocks as soon as Setu confirms SUCCESS; failed / refunded voids the hold.
- Cikka Mall: a checkout may span several orders (`order_X`, `order_X-2`). They are judged together: VOID only when every order is cancelled / RTO / fully returned (a partial return counts only if every unit was returned); WAIT while any remaining order is undelivered, has an open return request, or is inside its return window (longest window wins); RELEASE when all remaining orders are delivered and past the window. Exchange-only and non-returnable items have a 0-day window (release at delivery). Return windows use the one app parser (`parseReturnPolicy`).
- A hold voided before release lets the friend qualify again; a released reward that is reversed stays dead.
- No AWAITING_PROFILE state: the reward is created only once the friend's profile is complete; the sweep and profile-completion hook find a qualifying payment made earlier.

## C-Cart seller payout flow

The buyer pays only the Rs11.79 platform fee via Razorpay. The product is paid with CI Points (6 CI Points = Rs1).
The seller payout, Shipway cost and Razorpay fees are funded from Cikka's own Razorpay balance, never from the Rs11.79.

1. Redemption: points burned, Order + Settlement created. With `CCART_PAYOUT_MODE=DIRECT_TRANSFER` a direct
   `POST /v1/transfers` (not tied to the customer payment) is sent to the seller's linked account, on hold with no date,
   idempotent via `notes.referenceKey = ccart:<orderNumber>`. Default `MANUAL` records `PENDING_TRANSFER` and logs an alert.
2. `settlement.transferStatus` is honest: `ON_HOLD` (transfer held), `SETTLED` (transfer, no hold), `PENDING_TRANSFER`
   (not attempted / manual), `FAILED` (error in `ledgerBreakdown.payout.lastError`). The Mall path never says `SETTLED` without a transfer id.
3. Retry cron (`ccart-payout.cron.ts`, every 10 min) retries `PENDING_TRANSFER`/`FAILED` rows without `razorpayTransferId`
   with exponential backoff, max attempts, then alerts (log + seller notification). Existing transfers are looked up by reference key first.
4. Delivery: `startDeliveryHold` sets hold to delivery + T+N on the Razorpay transfer; `processDueT7Settlements` releases it.
   A row paid by retry after its hold date has elapsed is created un-held (`SETTLED`/`PAID`).
5. Cost ledger: `ledgerBreakdown.costLedger` per redemption (sellerPayout, shippingCostEstimate, razorpayFee/Tax of the
   Rs11.79 payment, estimated route fee, customerFeePaid, couponOutflow = points/6, netCostToCikka, netCostExGst).
   Admin report: `GET /api/admin/ccart/cost-report?from=&to=`.

Env: `CCART_PAYOUT_MODE` (MANUAL | DIRECT_TRANSFER, default MANUAL), `CCART_PAYOUT_MAX_ATTEMPTS` (6),
`CCART_PAYOUT_BACKOFF_MINUTES` (15), `CCART_ROUTE_FEE_PERCENT` (0.25, estimate only).
Razorpay must have Route direct transfers enabled and a funded balance.
