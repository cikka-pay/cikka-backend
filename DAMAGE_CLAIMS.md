# Damaged / Defective item claims — API contract

Reuses `POST /returns/request` (alias `POST /returns/create`), buyer-authenticated.

## Upload photos first
`POST /uploads/media?folder=returns` (existing) -> returns a URL whose path is `/files/<key>`.
Send 1-2 of those URLs as `photos`. URLs must point at OUR files host (path starts with `/files/`);
anything else is rejected with `INVALID_PHOTO_URL`.

## Request body
```json
{ "orderId": "...", "productId": "...", "variantId": "...", "quantity": 1,
  "reason": "DAMAGED",                     // "DAMAGED" | "DEFECTIVE" | "DAMAGED_OR_DEFECTIVE" => damage claim
  "photos": ["https://<host>/files/returns/a.jpg"],   // 1..2, required for damage claims
  "resolution": "REPLACEMENT" }            // "REPLACEMENT" | "REFUND", required for damage claims
```
Non-damage returns are unchanged (`photos`/`resolution` ignored; resolution = REFUND, 48h seller SLA).

## Response (201)
```json
{ "success": true, "autoApproved": true|false, "isDamageClaim": true,
  "resolution": "REPLACEMENT", "slaDueAt": "ISO (now + 4h)",
  "message": "...", "data": { ...return row incl. evidencePhotos, resolution, isDamageClaim, slaDueAt, replacementOrderId, replacementOrder?: { id, orderNumber, status } } }
```
* `autoApproved: true` -> claim approved instantly, free pickup booked (zero cost to customer). For REPLACEMENT a replacement order
  (`isReplacement: true`, total 0) is created and appears in the buyer's orders, labelled via `isReplacement` + `parentOrderId`.
* `autoApproved: false` -> pickup booking failed; claim stays `REQUESTED`, 4h SLA still running (support/seller handles it). The UI must NOT say "approved".

## Error codes
`PHOTOS_REQUIRED` (400, 0 photos / not array), `TOO_MANY_PHOTOS` (400, >2), `INVALID_PHOTO_URL` (400),
`INVALID_RESOLUTION` (400), `CLAIM_WINDOW_EXPIRED` (400, >7 days since delivery), plus existing return codes
(`RETURN_ALREADY_OPEN`, `REWARD_LOCKED`, `C_CART_NO_RETURN`, `RETURN_NOT_DELIVERED`, `ORDER_NOT_FOUND`, ...).

## Payload additions
* Return rows (seller `GET /returns`, buyer return payloads): `evidencePhotos[]`, `resolution`, `isDamageClaim`, `slaDueAt`, `replacementOrderId`, `replacementOrder {id, orderNumber, status}`.
* Order payloads: `isReplacement`, `parentOrderId`.
* Damage window: 7 days from `deliveredAt`, even for NON_RETURNABLE products.

## Behaviour notes
* Auto-approval: a valid damage claim is approved immediately through the normal approval path (free Shipway reverse pickup, platform-paid; customer never charged). Pickup failure => stays `REQUESTED`, `autoApproved:false`, cron escalates after `slaDueAt`.
* REFUND: unchanged refund-on-pickup-received. REPLACEMENT: no refund ever (`PATCH /returns/:id/status REFUNDED` => 409 `REPLACEMENT_NO_REFUND`); a replacement `Order` is created (`orderNumber` = `REP-<parentOrderNumber>-<n>`, total 0, status PENDING, `isReplacement`, `parentOrderId`, `packDeadline` = +4h, no auto-cancel) and appears in the buyer's order list. Buyer order payload also has `damageClaims[]` (returnId, status, resolution, evidencePhotos, slaDueAt, replacementOrderNumber/Status).
* Replacement stock: decremented at creation; out of stock => seller approval returns 409 `REPLACEMENT_OUT_OF_STOCK`, auto-approval is skipped (claim stays REQUESTED).
* Item flags on order payload items: `canReportDamage` (true even for NON_RETURNABLE, within window). Reward-locked orders: replacement allowed, refund => `REWARD_LOCKED`.
* Replacement orders can't be returned/exchanged/cancelled (`REPLACEMENT_NO_RETURN`, `REPLACEMENT_NOT_CANCELLABLE`).
* Upload folder `returns` is now publicly served at `/files/returns/...` (so the seller dashboard can render evidence).
