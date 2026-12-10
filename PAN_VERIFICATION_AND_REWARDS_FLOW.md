# Cikka App — Smart Local PAN Verification, TRACES KYC & Rewards Flow

**Target Audience:** Backend, Frontend, Mobile & Ops Engineering  
**Status:** Architecture & Product Spec  

---

## 1. Overview & Why This Architecture Exists

Because RBI restricts live PAN verification APIs to Regulated Entities (REs), Cikka uses a **Two-Tier Verification Architecture**:

1. **Tier 1 — 0ms Local Mathematical & Structural Gate (At Onboarding):**  
   Catches ~95% of fake/garbage PANs locally in `<1ms` with zero external API calls and lets genuine users enter the app immediately (**zero waitlist**).
2. **Tier 2 — Nightly TRACES Bulk CSV Sweep (Async Background KYC):**  
   Once TAN is active, Ops runs the free TRACES Bulk PAN CSV check nightly to verify the remaining ~5% (inactive/inoperative/random valid-looking fake PANs).
3. **Bonus Gating (Anti-Fraud):**  
   Users get immediate access to **Cikka Pay (BBPS / Setu)**, **Cikka Mall**, and **Rewards Wallet**, while the **First-Time Joiner Bonus (₹50 Cashback + 300 CI Points)** remains locked until TRACES confirms `Valid & Active`.

---

## 2. End-to-End User Journey

```text
[1. Phone Number]
       │
       ▼
[2. OTP Verification]
       │
       ▼
[3. First Name + Last Name + PAN Number]  ──(Fails Hard Block)──► Inline Error (Stay on Screen 3)
       │
       │ (Passes 0ms Gate: kyc_status = 'pending_traces', joiner_bonus_status = 'locked')
       ▼
[4. Add Minimum 1 Card]
       │
       ▼
[5. Welcome to Cikka (Full App Access)]
   ├──► Cikka Pay (Setu / BBPS Bill Fetch & Pay — no live PAN API needed)
   └──► Cikka Mall (Shopping)
       │
       ▼
[6. Rewards Wallet (Cashback + CI Points)]
   └──► Withdraw to Cikka Account anytime:
         • BBPS / Bill-Pay rewards: Withdraw freely
         • Cikka Mall In-Transit / Return-Window orders:
           Show In-Transit Caution (Rule 12) — early withdrawal locks
           Return & Cancellation rights (Exchange stays active)

═══════════════════════ ASYNC BACKGROUND LOOP (NIGHTLY) ═══════════════════════

[TRACES Bulk CSV Check]
   ├──► Valid & Active:
   │      • kyc_status = 'verified' ("KYC Verified" badge)
   │      • Atomically credit ₹50 Cashback + 300 CI Points to Rewards Wallet
   │      • Send push notification
   └──► Invalid / Inoperative / Name Mismatch:
          • kyc_status = 'action_required' (joiner bonus stays locked)
          • Show in-app retry banner (max 3 re-entry attempts)
```

---

## 3. Screen 3 UX & 0ms Local PAN Validation Spec

### UI Requirements (Same Screen)
Collect **three fields on the same screen** in order:
1. **First Name**
2. **Last Name / Surname**
3. **PAN Card Number** (auto-uppercase, max length `10`)

> **Required Helper Copy (below Name fields):**  
> *"Enter your First & Last Name exactly as printed on your PAN card."*  
> *(Prevents false rejections for married users using maiden surnames on PAN or South Indian users with swapped initials/patronymics.)*

---

### Validation Rules (Run Server-Side & Client-Side)

#### Step 0: Normalize Inputs
- `firstName = input.firstName.trim()`
- `lastName = input.lastName.trim()`
- `pan = input.pan.trim().toUpperCase()`

#### Step 1: Hard Blocks (Reject Immediately on Screen)

| # | Rule | Check | Error Code | User-Facing Message |
| :--- | :--- | :--- | :--- | :--- |
| **1** | **10-Char Format & Individual `P`** | `^[A-Z]{3}P[A-Z][0-9]{4}[A-Z]$` | `PAN_INVALID_FORMAT` | *"Enter a valid 10-character personal PAN (e.g. ABCDE1234F)."* |
| **2** | **Non-Individual Rejection** | Covered by 4th char = `P` (`C, H, F, A, T, B, L, J, G` rejected) | `PAN_NOT_INDIVIDUAL` | *"Only individual personal PAN cards (4th letter 'P') are allowed."* |
| **3** | **5th Char = Last Name Initial** | `pan[4] === lastName[0].toUpperCase()` | `PAN_SURNAME_MISMATCH` | *"Your PAN's 5th letter doesn't match your Last Name. Enter your name exactly as printed on your PAN."* |
| **4** | **`0000` Sequence Blocker** | `pan.slice(5, 9) !== '0000'` | `PAN_INVALID_SEQUENCE` | *"Please enter a valid PAN number."* |
| **5** | **Duplicate PAN Across Accounts** | `HMAC_SHA256(pan)` must not exist on another active user | `PAN_ALREADY_REGISTERED` | *"This PAN is already linked to another Cikka account."* |

> **Note on Check Order:** Run Rule 1 (`^[A-Z]{3}[PCHFATBLJG][A-Z][0-9]{4}[A-Z]$`) first to detect valid non-individual entity PANs and return `PAN_NOT_INDIVIDUAL`, then enforce `pan[3] === 'P'`.

#### Step 2: Soft Risk Flags (Allow Entry, Flag `pan_risk_flag = true`)

**Do NOT hard-block these patterns.** The first 3 letters (`AAA`–`ZZZ`) and digits (`0001`–`9999`) are sequentially assigned by NSDL/UTIITSL—prefixes like `AAAP`, `ABCP`, `BBBP`, and suffixes like `1234` or `9999` belong to real users.

Instead, allow entry (since the ₹50 + 300 CI bonus is held until TRACES passes anyway) and set `pan_risk_flag = true` for ops review:
- **Triplet / Keyboard-Mash Prefixes (`pan.slice(0, 3)`):**  
  `AAA`, `BBB`, `CCC`, `XXX`, `YYY`, `ZZZ`, `ABC`, `XYZ`, `QWE`, `WER`, `ERT`, `ASD`, `SDF`, `ZXC`, `XCV`, `QAZ`, `WSX`
- **Repeating / Sequential Digits (`pan.slice(5, 9)`):**  
  `1111`, `2222`, `3333`, `4444`, `5555`, `6666`, `7777`, `8888`, `9999`, `1234`, `4321`, `0123`, `9876`

---

### Reference Validator Implementation (TypeScript / Node.js)

```ts
import crypto from 'crypto';

const GENERAL_PAN_REGEX = /^[A-Z]{3}[PCHFATBLJG][A-Z][0-9]{4}[A-Z]$/;

const SOFT_FLAG_PREFIXES = new Set([
  'AAA', 'BBB', 'CCC', 'XXX', 'YYY', 'ZZZ',
  'ABC', 'XYZ', 'QWE', 'WER', 'ERT', 'ASD',
  'SDF', 'ZXC', 'XCV', 'QAZ', 'WSX',
]);

const SOFT_FLAG_DIGITS = new Set([
  '1111', '2222', '3333', '4444', '5555',
  '6666', '7777', '8888', '9999',
  '1234', '4321', '0123', '9876',
]);

export interface PanValidationResult {
  valid: boolean;
  errorCode?:
    | 'NAME_REQUIRED'
    | 'PAN_INVALID_FORMAT'
    | 'PAN_NOT_INDIVIDUAL'
    | 'PAN_SURNAME_MISMATCH'
    | 'PAN_INVALID_SEQUENCE'
    | 'PAN_ALREADY_REGISTERED';
  message?: string;
  riskFlag: boolean;
  riskReasons: string[];
  panHash?: string;
}

export function hashPan(normalizedPan: string, serverPepper: string): string {
  return crypto
    .createHmac('sha256', serverPepper)
    .update(normalizedPan)
    .digest('hex');
}

export async function validatePanSubmission(
  rawFirstName: string,
  rawLastName: string,
  rawPan: string,
  checkDuplicatePanHash: (panHash: string) => Promise<boolean>,
  serverPepper: string
): Promise<PanValidationResult> {
  const firstName = rawFirstName.trim();
  const lastName = rawLastName.trim();
  const pan = rawPan.trim().toUpperCase();

  if (!firstName || !lastName || !/^[A-Za-z]/.test(lastName)) {
    return {
      valid: false,
      errorCode: 'NAME_REQUIRED',
      message: 'Enter your First and Last Name as printed on your PAN card.',
      riskFlag: false,
      riskReasons: [],
    };
  }

  if (!GENERAL_PAN_REGEX.test(pan)) {
    return {
      valid: false,
      errorCode: 'PAN_INVALID_FORMAT',
      message: 'Enter a valid 10-character PAN (e.g. ABCDE1234F).',
      riskFlag: false,
      riskReasons: [],
    };
  }

  if (pan[3] !== 'P') {
    return {
      valid: false,
      errorCode: 'PAN_NOT_INDIVIDUAL',
      message: "Only individual personal PAN cards (4th letter 'P') are accepted.",
      riskFlag: false,
      riskReasons: [],
    };
  }

  const lastNameInitial = lastName[0].toUpperCase();
  if (pan[4] !== lastNameInitial) {
    return {
      valid: false,
      errorCode: 'PAN_SURNAME_MISMATCH',
      message:
        "Your PAN's 5th character doesn't match your Last Name. Enter your name exactly as printed on your PAN.",
      riskFlag: false,
      riskReasons: [],
    };
  }

  const digits = pan.slice(5, 9);
  if (digits === '0000') {
    return {
      valid: false,
      errorCode: 'PAN_INVALID_SEQUENCE',
      message: 'Please enter a valid PAN number.',
      riskFlag: false,
      riskReasons: [],
    };
  }

  const panHash = hashPan(pan, serverPepper);
  const alreadyExists = await checkDuplicatePanHash(panHash);
  if (alreadyExists) {
    return {
      valid: false,
      errorCode: 'PAN_ALREADY_REGISTERED',
      message: 'This PAN is already linked to another Cikka account.',
      riskFlag: false,
      riskReasons: [],
    };
  }

  // Soft flags (do NOT block entry)
  const riskReasons: string[] = [];
  const prefix = pan.slice(0, 3);
  if (SOFT_FLAG_PREFIXES.has(prefix)) {
    riskReasons.push(`SUSPICIOUS_PREFIX_${prefix}`);
  }
  if (SOFT_FLAG_DIGITS.has(digits)) {
    riskReasons.push(`SUSPICIOUS_DIGITS_${digits}`);
  }

  return {
    valid: true,
    riskFlag: riskReasons.length > 0,
    riskReasons,
    panHash,
  };
}
```

---

## 4. Database Schema & State Machine

### User KYC & Bonus Columns (`users` table)

| Column | Type | Values / Notes |
| :--- | :--- | :--- |
| `first_name` | `VARCHAR` | As entered on Screen 3 |
| `last_name` | `VARCHAR` | As entered on Screen 3 |
| `pan_encrypted` | `TEXT` | AES-256-GCM encrypted PAN (used only for TRACES CSV export) |
| `pan_hash` | `CHAR(64) UNIQUE` | `HMAC-SHA256(pan, PEPPER)` for deduplication |
| `pan_masked` | `VARCHAR(10)` | e.g., `DXXXX48XXA` (safe for UI/support display) |
| `kyc_status` | `ENUM` | `'pending_traces'` \| `'verified'` \| `'action_required'` |
| `pan_risk_flag` | `BOOLEAN` | `true` if soft-flagged by local heuristics |
| `pan_risk_reasons` | `JSONB` | e.g., `["SUSPICIOUS_PREFIX_QWE"]` |
| `pan_retry_count` | `INT DEFAULT 0` | Max `3` retries if TRACES marks `'action_required'` |
| `joiner_bonus_status` | `ENUM` | `'locked'` \| `'credited'` |
| `traces_verified_at` | `TIMESTAMP NULL` | Timestamp of TRACES confirmation |

### State Transitions

```text
[On Screen 3 Pass]
  kyc_status = 'pending_traces'
  joiner_bonus_status = 'locked'

[Nightly TRACES Sweep -> VALID]
  kyc_status: 'pending_traces' -> 'verified'
  joiner_bonus_status: 'locked' -> 'credited'  (atomic DB transaction!)
  Credit ₹50 Cashback + 300 CI Points -> Rewards Wallet

[Nightly TRACES Sweep -> INVALID / INOPERATIVE]
  kyc_status: 'pending_traces' -> 'action_required'
  joiner_bonus_status: stays 'locked'

[User Re-submits PAN on Action Banner (pan_retry_count < 3)]
  pan_retry_count += 1
  Re-run 0ms local validation + duplicate hash check
  kyc_status: 'action_required' -> 'pending_traces'
```

---

## 5. Rewards Wallet & Cikka Mall Rule (Rule 12 Preserved)

The existing **Rewards Wallet** behavior in `Screens.html` remains unchanged:

1. **Immediate Earn & Withdraw:**  
   Cashback and CI Points earned from BBPS/Setu bill payments and Cikka Mall orders go directly into the **Rewards Wallet** and can be withdrawn into the **Cikka Account**.
2. **In-Transit / Return-Window Caution (Rule 12):**  
   - If a user taps **Withdraw** while any Cikka Mall order is `IN_TRANSIT` or within its `RETURN_WINDOW`, show the **In-Transit Order Caution** sheet:
     > *"Withdrawing rewards early while your item is in transit or within the return window will lock your return & cancellation rights for this item. Item exchange window remains active."*
   - Confirming withdrawal marks that order as `return_cancel_locked = true` on the order record (while keeping exchange enabled).
3. **Joiner Bonus (₹50 Cashback + 300 CI Points):**  
   Does **not** appear as withdrawable until `kyc_status === 'verified'` via TRACES. Once TRACES confirms, credit it atomically into the Rewards Wallet.

---

## 6. Nightly TRACES Bulk CSV Ops Workflow

1. **Export Job (Daily, e.g. 11:00 PM IST):**  
   Query all users where `kyc_status = 'pending_traces'`. Decrypt `pan_encrypted` into a temporary password-protected / restricted CSV batch (`user_id`, `pan`, `full_name`) for Ops.
2. **TRACES Portal Upload:**  
   Ops uploads the CSV via TAN login on TRACES Bulk PAN Verification and downloads the result file.
3. **Ingestion Endpoint (`POST /internal/kyc/traces-reconcile`):**  
   - **Idempotency Guard:** Use a single DB transaction with `WHERE id = $1 AND joiner_bonus_status = 'locked'` before crediting `₹50` + `300 CI Points` so re-uploading the same CSV never double-credits.
   - **If `VALID` & Active:** Set `kyc_status = 'verified'`, `traces_verified_at = NOW()`, credit bonus, and fire push notification.
   - **If `INVALID` / `INOPERATIVE`:** Set `kyc_status = 'action_required'` and trigger an in-app banner prompting the user to verify/correct their PAN (up to 3 attempts).

---

## 7. Security & Compliance Checklist

- [ ] **Never log raw PANs** in application logs, error trackers (Sentry), or analytics events—log `pan_hash` or `pan_masked` only.
- [ ] **Encrypt `pan_encrypted`** with AES-256-GCM; keep encryption keys in KMS/env secrets, separate from DB backups.
- [ ] **Use HMAC-SHA256 with a secret pepper** for `pan_hash` (plain SHA-256 of 10-char PANs can be rainbow-tabled).
- [ ] **BBPS / Setu Bill Pay:** Do not gate bill fetch/pay behind `kyc_status === 'verified'`; `pending_traces` users have full access.
- [ ] **Rate-limit Screen 3** per `user_id` and IP (e.g., max 5 failed local attempts per 10 mins) to prevent automated enumeration of duplicate PAN hashes.

---

## 8. QA Test Matrix

| Test Case | Input | Expected 0ms Result | Expected DB State |
| :--- | :--- | :--- | :--- |
| **Happy Path** | `Sujal Choubisa`, `XYZPC4821M` | Pass -> Screen 4 (Add Card) | `pending_traces`, `locked`, `riskFlag=false` |
| **Entity PAN (Company)** | `Sujal Choubisa`, `XYZCC4821M` | Hard Reject (`PAN_NOT_INDIVIDUAL`) | Not saved |
| **Surname Mismatch** | `Sujal Choubisa`, `XYZPK4821M` | Hard Reject (`PAN_SURNAME_MISMATCH`) | Not saved |
| **All Zeros (`0000`)** | `Sujal Choubisa`, `XYZPC0000M` | Hard Reject (`PAN_INVALID_SEQUENCE`) | Not saved |
| **Soft-Flagged Real PAN** | `Sujal Choubisa`, `AAAPC1234M` | Pass -> Screen 4 (Add Card) | `pending_traces`, `locked`, `riskFlag=true` |
| **Duplicate PAN (2nd Phone)** | New phone + already used PAN | Hard Reject (`PAN_ALREADY_REGISTERED`) | Blocked |
| **TRACES Pass (Nightly)** | CSV marks `VALID` | Push notification + Wallet updated | `verified`, `credited` (+₹50, +300 CI) |
| **TRACES Re-run Idempotency** | Same `VALID` CSV uploaded twice | No duplicate credit | Balance unchanged |
| **TRACES Fail (Typo)** | CSV marks `INVALID` | In-app retry banner (max 3 tries) | `action_required`, `locked` |
| **Mall Early Withdrawal** | Withdraw while order `IN_TRANSIT` | Rule 12 Caution modal shown | `return_cancel_locked=true`, exchange active |
