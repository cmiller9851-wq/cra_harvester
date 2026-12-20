import { Buffer } from "buffer";
import axios from "axios";

// Decodes a base64 protocol token (raw / JWT / binary) and then performs a
// REAL lookup against the Arweave gateway for every Arweave transaction ID
// found in the input or the decoded content. The previous implementation
// skipped the lookup ("Simulation of external index search") and always
// returned artifactMatch=false with the fixed conclusion
// "Non-functional token / visual artifact", regardless of the input.

const ARWEAVE_ID_RE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g;
const MAX_LOOKUPS = 8;

export interface ArweaveLookup {
  txid: string;
  found: boolean;
  httpStatus: number | null;
  confirmations: number | null;
  blockHeight: number | null;
  error?: string;
}

function extractArweaveIds(...sources: Array<string | undefined>): string[] {
  const ids = new Set<string>();
  for (const src of sources) {
    if (!src) continue;
    const re = new RegExp(ARWEAVE_ID_RE.source, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) ids.add(m[0]);
  }
  return Array.from(ids).slice(0, MAX_LOOKUPS);
}

async function lookupArweave(txid: string): Promise<ArweaveLookup> {
  try {
    const res = await axios.get(`https://arweave.net/tx/${txid}/status`, {
      timeout: 8000,
      validateStatus: () => true,
    });
    const confirmations =
      res.status === 200 && typeof res.data?.number_of_confirmations === "number"
        ? res.data.number_of_confirmations
        : null;
    return {
      txid,
      found: confirmations !== null,
      httpStatus: res.status,
      confirmations,
      blockHeight: confirmations !== null && typeof res.data?.block_height === "number" ? res.data.block_height : null,
    };
  } catch (err) {
    return { txid, found: false, httpStatus: null, confirmations: null, blockHeight: null, error: (err as Error).message };
  }
}

export async function decodeProtocolToken(b64Str: string) {
  const cleaned = b64Str.replace(/\s/g, "");
  if (!cleaned || !/^[A-Za-z0-9+/_=-]+$/.test(cleaned)) {
    throw new Error("Invalid base64: input is empty or contains non-base64 characters");
  }
  const normalized = cleaned.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  const decoded = Buffer.from(normalized, "base64");
  if (decoded.length === 0) {
    throw new Error("Invalid base64: decoded payload is empty");
  }

  let result: any = { type: "UNKNOWN", valid: false };
  const decodedStr = decoded.toString("utf8");
  const isUtf8 = Buffer.from(decodedStr, "utf8").equals(decoded);
  if (isUtf8) {
    const parts = decodedStr.split(".");
    if (parts.length === 3) {
      try {
        const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
        const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
        result = { type: "JWT", header, payload, valid: true };
      } catch {
        // Not a JWT; fall through to RAW.
      }
    }
    if (!result.valid) {
      result = { type: "RAW", content: decodedStr, preview: decodedStr.slice(0, 100) };
    }
  } else {
    result = { type: "BINARY", preview: decoded.toString("hex").slice(0, 100) };
  }

  const ids = extractArweaveIds(b64Str, isUtf8 ? decodedStr : undefined, result.payload ? JSON.stringify(result.payload) : undefined);
  const lookups = await Promise.all(ids.map(lookupArweave));
  const matched = lookups.filter((l) => l.found);
  const unreachable = lookups.filter((l) => l.httpStatus === null);

  let conclusion: string;
  if (ids.length === 0) {
    conclusion = "Decoded; no Arweave transaction ID present to verify against the gateway";
  } else if (matched.length > 0) {
    conclusion = `Anchored on Arweave: ${matched.length}/${ids.length} referenced transaction(s) confirmed`;
  } else if (unreachable.length === lookups.length) {
    conclusion = "Arweave gateway unreachable; referenced transactions could not be checked";
  } else {
    conclusion = `Referenced Arweave transaction(s) not found on gateway (0/${ids.length})`;
  }

  return {
    ...result,
    decodedBytes: decoded.length,
    arweaveLookups: lookups,
    artifactMatch: matched.length > 0,
    conclusion,
  };
}
