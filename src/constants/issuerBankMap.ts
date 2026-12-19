/** Razorpay IIN issuer -> Cikka bankId (ids match the app's CIKKA_BANKS / BANK_CARD_ARTS). */
export const ISSUER_CODE_TO_BANK: Record<string, string> = {
  UTIB: "axis",
  AXIS: "axis",
  ICIC: "icici",
  SBIN: "sbi",
  SBIC: "sbi",
  KKBK: "kotak",
  IDFB: "idfc",
  RATN: "rbl",
  BARB: "bob",
  BOBC: "bob",
  HDFC: "hdfc",
  YESB: "yes",
  HSBC: "hsbc",
  INDB: "indusind",
  FDRL: "federal",
  CNRB: "canara",
  AUBL: "au",
  PUNB: "pnb",
  UBIN: "union",
  IDIB: "indian",
  IOBA: "iob",
  CSBK: "csb_one",
  BKID: "boi",
  IBKL: "idbi",
  BDBL: "bandhan",
  DBSS: "dbs",
  // Issuers that have no Cikka bank id (SCBL, CITI, AMEX, MAHB, ...) intentionally map to null:
  // the app then shows the "coming soon" state and links the card with the default look.
};

/** Ordered keyword fallback on issuer_name (lowercased). */
export const ISSUER_NAME_KEYWORDS: Array<[RegExp, string]> = [
  [/axis/, "axis"],
  [/bobcard|bank of baroda|baroda/, "bob"],
  [/icici/, "icici"],
  [/idfc/, "idfc"],
  [/kotak/, "kotak"],
  [/\brbl\b|ratnakar/, "rbl"],
  [/state bank|\bsbi\b/, "sbi"],
  [/hdfc/, "hdfc"],
  [/yes bank/, "yes"],
  [/hsbc/, "hsbc"],
  [/indusind/, "indusind"],
  [/federal/, "federal"],
  [/canara/, "canara"],
  [/\bau small|au bank/, "au"],
  [/punjab national|\bpnb\b/, "pnb"],
  [/union bank/, "union"],
  [/indian overseas|\biob\b/, "iob"],
  [/indian bank/, "indian"],
  [/\bcsb\b|catholic syrian/, "csb_one"],
  [/bank of india/, "boi"],
  [/idbi/, "idbi"],
  [/bandhan/, "bandhan"],
  [/\bdbs\b/, "dbs"],
];

export function mapIssuerToBankId(issuerCode?: string | null, issuerName?: string | null): string | null {
  const code = (issuerCode || "").trim().toUpperCase();
  if (code && ISSUER_CODE_TO_BANK[code]) return ISSUER_CODE_TO_BANK[code];
  const name = (issuerName || "").trim().toLowerCase();
  if (name) for (const [re, id] of ISSUER_NAME_KEYWORDS) if (re.test(name)) return id;
  return null;
}

/** Dev-only Card Art test cards: digits 0-7 of BANK_CARD_ARTS testCard -> bankId. */
export const TEST_CARD_PREFIX_TO_BANK: Record<string, string> = {
  "40000101": "axis",
  "40000102": "bob",
  "40000103": "icici",
  "40000104": "idfc",
  "40000105": "kotak",
  "40000106": "rbl",
  "40000107": "sbi",
};

export const BANK_DISPLAY: Record<string, { code: string; name: string }> = {
  axis: { code: "UTIB", name: "Axis Bank" },
  bob: { code: "BARB", name: "BOBCARD" },
  icici: { code: "ICIC", name: "ICICI Bank" },
  idfc: { code: "IDFB", name: "IDFC FIRST Bank" },
  kotak: { code: "KKBK", name: "Kotak Mahindra Bank" },
  rbl: { code: "RATN", name: "RBL Bank" },
  sbi: { code: "SBIN", name: "State Bank of India" },
};
