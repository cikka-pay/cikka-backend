export interface CCBillerParam {
  paramName: string;
  dataType: string;
  minLength: number;
  maxLength: number;
  regex?: string;
}

export interface CCBillerEntry {
  name: string;
  mobileParamName: string;
  cardParamName: string;
}

export const CC_BILLERS_MAP: Record<string, CCBillerEntry> = {
  "AUBA00000NAT3Q": {
    name: "AU Bank Credit Card",
    mobileParamName: "Registered Mobile No",
    cardParamName: "Last 4 Digits of Credit Card"
  },
  "AXIS00000NATKF": {
    name: "Axis Bank Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "BAND00010NATWS": {
    name: "Bandhan Bank Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Primary Credit Card Number"
  },
  "BANK00000NAT0Q": {
    name: "Bank of Maharashtra Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 Digits of Primary Credit Card Number"
  },
  "BANK00000NATKB": {
    name: "BoB Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "BANK00026NATRG": {
    name: "Bank of India Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "CANA00000NATDO": {
    name: "Canara Credit Card",
    mobileParamName: "Mobile number",
    cardParamName: "Last 4 Digits Of Credit Card"
  },
  "CSBO00026NATWL": {
    name: "CSB One Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "CUBC00000NATGR": {
    name: "CUB Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Primary Credit Card Number"
  },
  "DBSB00000NATPR": {
    name: "DBS Bank Credit Card",
    mobileParamName: "Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "DCBB00017NATCL": {
    name: "DCB Bank Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "DHAN00000NAT6X": {
    name: "Dhanlaxmi Bank Limited",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "EDGE00000NATWS": {
    name: "Edge CSB Bank Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "ESAF00000NATPB": {
    name: "ESAF Bank Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "FEDE00000NATDL": {
    name: "Federal Bank Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card"
  },
  "HDFC00000NATBH": {
    name: "HDFC Bank Pixel Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Primary Credit Card Number"
  },
  "HDFC00000NATW1": {
    name: "HDFC Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Primary Credit Card Number"
  },
  "HSBC00000NAT4M": {
    name: "HSBC Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 Digit of Primary Credit Card Number"
  },
  "ICIC00000NATSI": {
    name: "ICICI Credit card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "IDBI00000NAT7G": {
    name: "IDBI Bank Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "IDFC00000NATFQ": {
    name: "IDFC FIRST Bank Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Primary Credit Card Number"
  },
  "INDI00000NAT8I": {
    name: "Indian Bank One Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "INDI00000NATFA": {
    name: "Indian bank credit card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Primary Credit Card Number"
  },
  "INDU00000NATL1": {
    name: "IndusInd Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of primary creditcard"
  },
  "IOBC00000NATI3": {
    name: "IOB Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "JAND00020NAT9D": {
    name: "J And K Bank Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Primary Credit Card Number"
  },
  "KOTA00000NATED": {
    name: "Kotak Mahindra Bank Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "ONEB00000NATS1": {
    name: "BOBCARD One Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Primary Credit Card Number"
  },
  "PUNJ00000NATEY": {
    name: "Punjab National Bank Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "RBLB00000NATN3": {
    name: "RBL Bank Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digit of Primary Credit Card Number"
  },
  "SARA00000NAT16": {
    name: "Saraswat Co-Operative Bank Ltd",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "SBIC00000NATDN": {
    name: "SBI Card",
    mobileParamName: "Mobile Number",
    cardParamName: "Last 4 digit of primary credit card number"
  },
  "SBMB00000NATX5": {
    name: "SBM Bank India Limited",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Primary Credit Card Number"
  },
  "SLIC00016NAT9L": {
    name: "SLICE Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "last 4 digits of card"
  },
  "SOUT00000NAT68": {
    name: "SIB One Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Primary Credit Card Number"
  },
  "SURY00000NATNX": {
    name: "Suryoday Small Finance Bank Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "TAMI00027NAT9C": {
    name: "Tamilnad Mercantile Bank Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Credit Card Number"
  },
  "UNIO00000NATG9": {
    name: "Union Bank of India Credit Card",
    mobileParamName: "Mobile Number",
    cardParamName: "Last 4 Digits of Primary Credit Card"
  },
  "YESB00000NAT8U": {
    name: "Yes Bank Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Primary Credit Card Number"
  }
};

export function resolveCardBillParams(
  billerId: string,
  mobile: string,
  last4: string
): { name: string; value: string }[] {
  const entry = CC_BILLERS_MAP[billerId] || {
    name: "Credit Card",
    mobileParamName: "Registered Mobile Number",
    cardParamName: "Last 4 digits of Primary Credit Card Number"
  };

  const cleanMobile = mobile.replace(/\D/g, "").slice(-10);
  const cleanLast4 = last4.replace(/\D/g, "").slice(-4);

  return [
    { name: entry.mobileParamName, value: cleanMobile },
    { name: entry.cardParamName, value: cleanLast4 }
  ];
}
