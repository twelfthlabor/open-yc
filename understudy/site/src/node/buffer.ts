// Node's Buffer for the browser. The npm package lacks the base64url encoding the simulators use.
import { Buffer } from "buffer";

const B = Buffer as any;
if (!B.isEncoding("base64url")) {
  const { from, isEncoding } = B;
  const { toString } = B.prototype;
  B.isEncoding = (e: string) => e === "base64url" || isEncoding(e);
  B.from = (v: unknown, enc?: unknown, len?: number) => (typeof v === "string" && enc === "base64url" ? from(v.replace(/-/g, "+").replace(/_/g, "/"), "base64") : from(v, enc, len));
  B.prototype.toString = function (enc?: string, start?: number, end?: number) {
    return enc === "base64url" ? toString.call(this, "base64", start, end).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : toString.call(this, enc, start, end);
  };
}
(globalThis as any).Buffer ??= B;

export { Buffer };
