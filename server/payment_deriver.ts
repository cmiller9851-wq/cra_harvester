import crypto from "crypto";

// BIP47 reusable payment codes (Samourai / BlueWallet "PM8T..." codes).
//
// A payment code carries the receiver's BIP32 public key (chain code +
// compressed public key). Deriving a payment address for index i is:
//   1. notification tx: the sender pays the receiver's notification address
//      (payment code index 0) from an input the sender controls;
//   2. S = sender_input_privkey * receiver_pubkey   (ECDH shared secret)
//   3. s = HMAC-SHA512(key = outpoint, data = S.x)
//   4. child = receiver_pubkey + s_left * G, then P2PKH.
// Steps 2-4 need the SENDER's private key for the notification input, which
// this service neither has nor should hold. The previous implementation
// returned "bc1q" + sha256(code + index), which is not a BIP47 address, is not
// controlled by anyone, and would silently burn funds sent to it. This module
// therefore decodes and validates the payment code for real and fails closed
// on address derivation instead of fabricating an address.

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export class PaymentCodeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "PaymentCodeError";
  }
}

// Base conversion on byte arrays (tsconfig target predates BigInt literals).
function base58Decode(input: string): Buffer {
  const bytes: number[] = [];
  for (const ch of input) {
    let carry = BASE58_ALPHABET.indexOf(ch);
    if (carry < 0) throw new PaymentCodeError(`Invalid base58 character ${JSON.stringify(ch)} in payment code`, 400, "invalid_base58");
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let leading = 0;
  for (const ch of input) {
    if (ch !== "1") break;
    leading++;
  }
  return Buffer.concat([Buffer.alloc(leading), Buffer.from(bytes.reverse())]);
}

function base58CheckEncode(payload: Buffer): string {
  const checksum = crypto.createHash("sha256").update(crypto.createHash("sha256").update(payload).digest()).digest().subarray(0, 4);
  const full = Buffer.concat([payload, checksum]);
  const digits: number[] = [];
  for (const b of Array.from(full)) {
    let carry = b;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i] << 8;
      digits[i] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let out = "";
  for (const b of Array.from(full)) {
    if (b !== 0) break;
    out += "1";
  }
  return out + digits.reverse().map((d) => BASE58_ALPHABET[d]).join("");
}

function hash160(data: Buffer): Buffer {
  return crypto.createHash("ripemd160").update(crypto.createHash("sha256").update(data).digest()).digest();
}

function isValidCompressedPubkey(pub: Buffer): boolean {
  if (pub.length !== 33 || (pub[0] !== 0x02 && pub[0] !== 0x03)) return false;
  try {
    // Throws for x >= p or x with no matching y on secp256k1.
    crypto.ECDH.convertKey(pub, "secp256k1", undefined, undefined, "compressed");
    return true;
  } catch {
    return false;
  }
}

export interface DecodedPaymentCode {
  version: number;
  compressedPubkey: string;
  chainCode: string;
  notificationAddress: string;
  bitmessageNotification: boolean;
}

export function decodePaymentCode(paymentCode: string): DecodedPaymentCode {
  const code = paymentCode.trim();
  const raw = base58Decode(code);
  if (raw.length !== 85) {
    throw new PaymentCodeError(`Payment code must decode to 85 bytes (base58check version + 80-byte payload + 4-byte checksum; got ${raw.length})`, 400, "invalid_length");
  }
  const payload = raw.subarray(0, 81);
  const checksum = raw.subarray(81);
  const expected = crypto.createHash("sha256").update(crypto.createHash("sha256").update(payload).digest()).digest().subarray(0, 4);
  if (!crypto.timingSafeEqual(checksum, expected)) {
    throw new PaymentCodeError("Payment code checksum mismatch", 400, "invalid_checksum");
  }
  if (payload[0] !== 0x47) {
    throw new PaymentCodeError(`Not a BIP47 payment code (base58check version 0x${payload[0].toString(16)}, expected 0x47)`, 400, "invalid_version");
  }
  // 80-byte payload: [0] version, [1] features, [2] sign, [3..34] x, [35..66] chain code, [67..79] reserved.
  const pcVersion = payload[1];
  if (pcVersion !== 0x01 && pcVersion !== 0x02) {
    throw new PaymentCodeError(`Unsupported BIP47 payment code version 0x${pcVersion.toString(16)} (expected 0x01 or 0x02)`, 400, "unsupported_payment_code_version");
  }
  const pubkey = payload.subarray(3, 36);
  if (!isValidCompressedPubkey(pubkey)) {
    throw new PaymentCodeError("Payment code does not contain a valid compressed secp256k1 public key", 400, "invalid_pubkey");
  }
  const chainCode = payload.subarray(36, 67);
  const notificationAddress = base58CheckEncode(Buffer.concat([Buffer.from([0x00]), hash160(pubkey)]));
  return {
    version: pcVersion,
    compressedPubkey: pubkey.toString("hex"),
    chainCode: chainCode.toString("hex"),
    notificationAddress,
    bitmessageNotification: (payload[2] & 0x01) !== 0,
  };
}

/**
 * Fail-closed: validates the payment code and refuses to emit a derived
 * payment address, because BIP47 derivation requires the sender's private
 * key for the notification input. Never returns a fabricated address.
 */
export function deriveAddressFromPaymentCode(paymentCode: string, index: number): never {
  const decoded = decodePaymentCode(paymentCode);
  throw new PaymentCodeError(
    `BIP47 payment address derivation for index ${index} requires the sender private key of the notification transaction input; ` +
      `this service does not hold it and will not return a fabricated address. ` +
      `Payment code is valid: notification address ${decoded.notificationAddress}.`,
    501,
    "bip47_sender_key_required",
  );
}
