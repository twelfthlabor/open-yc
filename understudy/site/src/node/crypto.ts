// The part of node:crypto the simulators use, for the browser. Hashes make ids and signatures, so
// they have to match Node's exactly: tests/site.test.ts compares the two.
import { hmac } from "@noble/hashes/hmac.js";
import { md5, sha1 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { Buffer } from "./buffer.ts";

const HASHES = { md5, sha1, sha256 };
type Name = keyof typeof HASHES;
type Input = string | Uint8Array;
const bytes = (v: Input) => (typeof v === "string" ? new TextEncoder().encode(v) : new Uint8Array(v));

function wrap(h: { update(b: Uint8Array): unknown; digest(): Uint8Array }) {
  const self = {
    update(v: Input) {
      h.update(bytes(v));
      return self;
    },
    digest(enc?: BufferEncoding): any {
      const out = Buffer.from(h.digest());
      return enc ? out.toString(enc) : out;
    },
  };
  return self;
}

export const createHash = (name: string) => wrap(HASHES[name as Name].create());
export const createHmac = (name: string, key: Input) => wrap(hmac.create(HASHES[name as Name], bytes(key)));
export const randomUUID = () => crypto.randomUUID();
