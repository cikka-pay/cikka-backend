# Cikka Notification Engine (backend)

Single entry point: `src/services/notificationEngine.service.ts`
`notify({userId,type,priority,title,body,url,data,channels?,sendAt?,cancelKey?,dedupeKey?,reschedule?})`, `cancelByKey(key)`, `processDueNotifications()`.
Domain hooks: `src/services/notificationTriggers.service.ts`. Pure rules/copy/IST maths: `src/services/notificationRules.ts`.
`createUserNotificationSafely` (legacy) still works for unmigrated call sites.

**Out of scope by product decision:** no SMS (no MSG91 transactional sender, no DLT templates, no T-1 SMS fallback), no PAN/TRACES KYC notifications.

## Tiers
| Tier | What | Channels | Cap |
|---|---|---|---|
| P0 | transactional + wallet (bill paid, orders, returns, vouchers, referral, welcome bonus) | push + in-app | unlimited, 24/7 |
| P1 | due-date reminders, Golden Hour | push + in-app | 1 per bill stage (dedupeKey) |
| P2 | Pay -> Mall bridge | push + in-app | 3 / week |
| P3 | drops, events, nudges | push only (stored with `metadata.pushOnly`, hidden from in-app list) | 2 / week |

Guardrails (all in the engine): quiet hours 22:00-08:30 IST hold P2/P3, released 08:35 IST; Golden Hour start overnight -> 09:00 IST; P0/P1 never held.
Fatigue: a P2/P3 promo unopened after 24h counts as ignored (cron sweep). 5 consecutive ignored -> max 1 promo/week until next app open (`POST /api/user-notifications/app-open` or push-token register) or until any promo is opened.
Cancel-on-payment: cancelKey `bill:{cardKey}`; `applyCardPaymentToCache` (BBPS PAYMENT_SUCCESS) cancels all pending reminders + Golden Hour; re-scheduled only if remaining due > 0; a fresh bill fetch re-schedules (`reschedule:true` revives CANCELLED rows).
Preferences honoured: bills -> billReminders (non-P0), orders -> mallUpdates, P2/P3 -> campaignOffers.

## Crons (`src/cron/notification.cron.ts`, registered in server.ts)
- every minute: worker (claims PENDING -> PROCESSING, delivers, applies caps/quiet hours)
- every 30 min: sync bill reminders + Golden Hour for bills due within 11 days; voucher 48h-expiry reminders; fatigue sweep
- daily 10:30 IST: P3 nudges (Zero-Fetch recharge, streak protection)

## Due-date reminders (P1)
T-10, T-7, T-3, T-1 at 09:30 IST; T-0 at 09:30 and 18:00 IST (calendar day of `dueDate` in IST). Missed stage earlier the same IST day is sent immediately; older stages are dropped.
## Golden Hour
Primary card with `0 <= dueDaysLeft < 7`. Start (overnight -> 09:00 IST), end = start + 16h. Copy uses `goldenHourMultiplier()` (env `GOLDEN_HOUR_MULTIPLIER`, default 1.1) so it shows exactly what is awarded (e.g. "1.1x"). 1.5x is NOT hard-coded or advertised.
Note: the copy's "18 hours" is the product spec wording; the backend multiplier is actually awarded throughout the last 7 days before due.
## Nudges (P3)
Zero-Fetch: last successful prepaid/recharge/FASTag/NCMC/OTT payment >= 26 days ago, OR >= 3 counted fetches in 14 days with no successful payment in 14 days. Streak: paid last month (streak active, not yet paid this month) and (IST day 28 or due in 4 days).

## Env vars
`GOLDEN_HOUR_MULTIPLIER` (default 1.1), `LEGACY_CARD_REMINDER_SYNC` (default off; the old client-driven `sync-card-reminders` is a no-op to avoid duplicate reminders). Expo push needs no env (public Expo endpoint; FCM/APNs credentials live in the Expo project).

## API
- `POST /api/user-notifications/:id/opened` (user auth, idempotent) -> `{success, firstOpen}`
- `POST /api/user-notifications/app-open` (user auth)
- `GET /api/user-notifications/bill/:billId` (user auth) resolves `cikka://pay/bill/{billId}`; billId = cardKey `billerId:last4` (CardBillCache id also accepted)
- Admin: `POST /api/admin/user-notifications/drop {brand,product,productId,userIds?}`, `POST /api/admin/user-notifications/event {name,eventId,userIds?}` (P3, caps and quiet hours apply)
- Push `data`: `notificationId, category, url, priority, screen, params` (legacy keys kept). Android channel `promotions` for P2/P3.

## cikka:// URLs
| Link | Used by |
|---|---|
| `cikka://pay/bill/{cardKey}` | due reminders T-10..T-0, streak nudge |
| `cikka://pay/bill/{cardKey}?boost=golden_hour` | Golden Hour start/end |
| `cikka://pay` | Zero-Fetch nudge |
| `cikka://wallet/rewards` | bill paid, Mall order placed, referral held/unlocked/reversed |
| `cikka://wallet/main` | welcome bonus |
| `cikka://wallet/vouchers/{voucherId}` | voucher unlocked / expiring |
| `cikka://orders/{orderId}` | C-Cart confirmed, shipped, out for delivery, delivered, rating ask, cancelled, return approved/declined |
| `cikka://mall/collection/under-5000` | Pay->Mall bridge (+10 min) |
| `cikka://mall/product/{productId}` | brand/product drop |
| `cikka://mall/events/{eventId}` | sale/event |
`{orderId}` is the Order DB id.

## Not built
- Abandoned cart: carts are client-only (no server cart table), so it cannot be sent from the server.
- Voucher 48h expiry only fires for vouchers with `validTill` (Hubble vouchers are created "Never Expires").

## External setup
Expo push credentials (FCM/APNs) in the Expo project; app must register tokens, call `/opened` on tap and `/app-open` on launch. Shipway must deliver `OOD` (out for delivery) / `DEL` webhooks for those milestones.
