// Codes from an authenticator app (RFC 6238), made from the setup key the site shows when you turn them on.
import { PatchbayError } from "./types.ts";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeKey(text: string): Uint8Array<ArrayBuffer> {
  const plain = (/^otpauth:/i.test(text.trim()) ? (new URL(text.trim()).searchParams.get("secret") ?? "") : text).toUpperCase().replace(/[\s=-]/g, "");
  const values = [...plain].map((c) => ALPHABET.indexOf(c));
  if (values.length < 8 || values.includes(-1)) throw new PatchbayError("The two-factor setup key is not one. It is the long code of letters and digits (A to Z, 2 to 7) that the site shows beside its QR code, not a six-digit code.");
  const bits = values.map((v) => v.toString(2).padStart(5, "0")).join("");
  return Uint8Array.from(bits.match(/.{8}/g) ?? [], (b) => parseInt(b, 2));
}

/** shortcut: six digits, SHA-1, 30 seconds, which is what nearly every site uses. Read the rest of the otpauth address if one differs. */
export async function totp(key: string, now = Date.now()): Promise<string> {
  const hmac = await crypto.subtle.importKey("raw", decodeKey(key), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const counter = new DataView(new ArrayBuffer(8));
  counter.setBigUint64(0, BigInt(Math.floor(now / 30_000)));
  const hash = new DataView(await crypto.subtle.sign("HMAC", hmac, counter.buffer));
  const at = hash.getUint8(19) & 15;
  return String((hash.getUint32(at) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
