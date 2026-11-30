// A local, stateful stand-in for Amazon S3 (path-style REST and XML), written from the S3 API
// reference. Point the official client at it with
// new S3Client({ endpoint: "<base>", forcePathStyle: true, region: "us-east-1", credentials }).
// Signatures aren't checked, but a request must be signed (or presigned) as S3 requires.
import { createHash } from "node:crypto";
import type { Json, Req, Res, Sim, Vendor } from "../core/sim.ts";

type Obj = Record<string, Json>;
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n';
const NS = 'xmlns="http://s3.amazonaws.com/doc/2006-03-01/"';
const EMPTY = Buffer.alloc(0);

const esc = (s: Json) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const xml = (status: number, body: string, headers: Record<string, string> = {}): Res => ({ status, body: XML_HEAD + body, headers: { "content-type": "application/xml", ...headers } });
const requestId = (sim: Sim) => createHash("sha1").update(`${sim.seed}:s3:${sim.next("req")}`).digest("hex").slice(0, 16).toUpperCase();

function s3Error(sim: Sim, status: number, code: string, message: string, extra: Obj = {}): Res {
  const id = requestId(sim);
  const fields = Object.entries(extra)
    .map(([k, v]) => `<${k}>${esc(v)}</${k}>`)
    .join("");
  return xml(status, `<Error><Code>${code}</Code><Message>${esc(message)}</Message>${fields}<RequestId>${id}</RequestId><HostId>understudy</HostId></Error>`, { "x-amz-request-id": id });
}

const httpDate = (ms: number) => new Date(ms).toUTCString();
const isoDate = (ms: number) => new Date(ms).toISOString();
const md5 = (b: Buffer) => createHash("md5").update(b).digest("hex");
const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const tag = (text: string, name: string) => [...text.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))].map((m) => unescape(m[1]));
const BUCKET_NAME = /^(?!xn--)(?!.*\.\.)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const notAllowed = (sim: Sim) => s3Error(sim, 405, "MethodNotAllowed", "The specified method is not allowed against this resource.");
const noBucket = (sim: Sim, bucket: string) => s3Error(sim, 404, "NoSuchBucket", "The specified bucket does not exist", { BucketName: bucket });

/** Undo `aws-chunked` framing (streamed uploads): "<hex size>[;sig]\r\n<data>\r\n ... 0\r\n<trailers>". */
function dechunk(b: Buffer): Buffer {
  const parts: Buffer[] = [];
  let i = 0;
  while (i < b.length) {
    const eol = b.indexOf("\r\n", i);
    if (eol < 0) break;
    const size = Number.parseInt(b.subarray(i, eol).toString().split(";")[0], 16);
    if (!size) break;
    parts.push(b.subarray(eol + 2, eol + 2 + size));
    i = eol + 2 + size + 2;
  }
  return Buffer.concat(parts);
}

function objectsIn(sim: Sim, bucket: string) {
  return Object.values(sim.table("objects"))
    .filter((o) => o.bucket === bucket)
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function objectHeaders(o: Obj): Record<string, string> {
  const h: Record<string, string> = { etag: `"${o.etag}"`, "last-modified": httpDate(o.lastModified), "content-type": o.contentType, "accept-ranges": "bytes" };
  for (const [k, v] of Object.entries(o.metadata as Obj)) h[`x-amz-meta-${k}`] = String(v);
  if (o.cacheControl) h["cache-control"] = o.cacheControl;
  if (o.contentDisposition) h["content-disposition"] = o.contentDisposition;
  return h;
}

/** S3 event notifications, as an S3-to-webhook bridge would deliver them. */
function notify(sim: Sim, type: string, o: Obj) {
  const record = { eventVersion: "2.1", eventSource: "aws:s3", awsRegion: "us-east-1", eventTime: isoDate(sim.clock), eventName: type, s3: { bucket: { name: o.bucket, arn: `arn:aws:s3:::${o.bucket}` }, object: { key: o.key, size: o.size, eTag: o.etag } } };
  sim.emit(`s3:${type}`, { Records: [record] }, sim.forwards.map((url) => ({ url, headers: () => ({}) })));
}

function putObject(sim: Sim, req: Req, bucket: string, key: string): Res {
  const headers = req.headers as Record<string, string | undefined>;
  const source = headers["x-amz-copy-source"];
  const replace = headers["x-amz-metadata-directive"] === "REPLACE";
  let data: Buffer;
  let contentType = headers["content-type"] ?? "binary/octet-stream";
  let metadata: Obj = {};
  if (source) {
    const [srcBucket, ...rest] = decodeURIComponent(source.replace(/^\//, "").split("?")[0]).split("/");
    const srcKey = rest.join("/");
    if (!sim.get("buckets", srcBucket)) return noBucket(sim, srcBucket);
    const src = sim.get("objects", `${srcBucket}/${srcKey}`);
    if (!src) return s3Error(sim, 404, "NoSuchKey", "The specified key does not exist.", { Key: srcKey });
    data = Buffer.from(src.data, "base64");
    if (!replace) {
      contentType = src.contentType;
      metadata = { ...src.metadata };
    }
  } else {
    const raw: Buffer = req.body?.data ?? EMPTY;
    const chunked = String(headers["content-encoding"] ?? "").includes("aws-chunked") || String(headers["x-amz-content-sha256"] ?? "").startsWith("STREAMING");
    data = chunked ? dechunk(raw) : raw;
    const expected = headers["content-md5"];
    if (expected && createHash("md5").update(data).digest("base64") !== expected) return s3Error(sim, 400, "BadDigest", "The Content-MD5 you specified did not match what we received.");
  }
  if (!source || replace) for (const [k, v] of Object.entries(headers)) if (k.startsWith("x-amz-meta-")) metadata[k.slice(11)] = v;
  const o = sim.put("objects", { id: `${bucket}/${key}`, bucket, key, data: data.toString("base64"), size: data.length, etag: md5(data), contentType, metadata, cacheControl: headers["cache-control"], contentDisposition: headers["content-disposition"], lastModified: sim.clock });
  notify(sim, source ? "ObjectCreated:Copy" : "ObjectCreated:Put", o);
  if (source) return xml(200, `<CopyObjectResult ${NS}><LastModified>${isoDate(o.lastModified)}</LastModified><ETag>"${o.etag}"</ETag></CopyObjectResult>`);
  return { status: 200, body: "", headers: { etag: `"${o.etag}"`, "x-amz-request-id": requestId(sim) } };
}

function getObject(sim: Sim, req: Req, o: Obj, head: boolean): Res {
  const data = Buffer.from(o.data, "base64");
  const headers = objectHeaders(o);
  const ifNone = req.headers["if-none-match"];
  if (ifNone && String(ifNone).replace(/"/g, "") === o.etag) return { status: 304, body: EMPTY, headers };
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
  if (range && !head) {
    const start = range[1] === "" ? Math.max(0, data.length - Number(range[2])) : Number(range[1]);
    const end = Math.min(range[1] !== "" && range[2] !== "" ? Number(range[2]) : data.length - 1, data.length - 1);
    if (start > end || start >= data.length) return s3Error(sim, 416, "InvalidRange", "The requested range is not satisfiable", { ActualObjectSize: data.length });
    return { status: 206, body: data.subarray(start, end + 1), headers: { ...headers, "content-range": `bytes ${start}-${end}/${data.length}` } };
  }
  return { status: 200, body: head ? EMPTY : data, headers: { ...headers, "content-length": String(data.length) } };
}

function listObjects(sim: Sim, bucket: string, q: URLSearchParams): Res {
  const v2 = q.get("list-type") === "2";
  const prefix = q.get("prefix") ?? "";
  const delimiter = q.get("delimiter") ?? "";
  const maxKeys = Math.min(Number(q.get("max-keys") ?? 1000), 1000);
  if (!Number.isInteger(maxKeys) || maxKeys < 0) return s3Error(sim, 400, "InvalidArgument", "Argument max-keys must be an integer between 0 and 1000");
  const token = q.get("continuation-token");
  const after = (v2 ? (token ? Buffer.from(token, "base64").toString() : q.get("start-after")) : q.get("marker")) ?? "";
  const contents: Obj[] = [];
  const prefixes: string[] = [];
  let truncated = false;
  let last = "";
  for (const o of objectsIn(sim, bucket)) {
    if (!o.key.startsWith(prefix) || o.key <= after) continue;
    const rest = o.key.slice(prefix.length);
    const cut = delimiter ? rest.indexOf(delimiter) : -1;
    const common = cut >= 0 ? prefix + rest.slice(0, cut + delimiter.length) : undefined;
    if (common && prefixes.includes(common)) continue;
    if (contents.length + prefixes.length >= maxKeys) {
      truncated = true;
      break;
    }
    if (common) prefixes.push(common);
    else contents.push(o);
    last = common ?? o.key;
  }
  // A common prefix covers every key under it, so the next page starts after all of them.
  const nextAfter = prefixes.includes(last) ? `${last}￿` : last;
  const items = contents.map((o) => `<Contents><Key>${esc(o.key)}</Key><LastModified>${isoDate(o.lastModified)}</LastModified><ETag>"${o.etag}"</ETag><Size>${o.size}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join("");
  const commons = prefixes.map((p) => `<CommonPrefixes><Prefix>${esc(p)}</Prefix></CommonPrefixes>`).join("");
  const paging = v2
    ? `<KeyCount>${contents.length + prefixes.length}</KeyCount>${token ? `<ContinuationToken>${esc(token)}</ContinuationToken>` : ""}${truncated ? `<NextContinuationToken>${Buffer.from(nextAfter).toString("base64")}</NextContinuationToken>` : ""}${q.get("start-after") ? `<StartAfter>${esc(q.get("start-after"))}</StartAfter>` : ""}`
    : `<Marker>${esc(after)}</Marker>${truncated && delimiter ? `<NextMarker>${esc(nextAfter)}</NextMarker>` : ""}`;
  return xml(200, `<ListBucketResult ${NS}><Name>${esc(bucket)}</Name><Prefix>${esc(prefix)}</Prefix>${delimiter ? `<Delimiter>${esc(delimiter)}</Delimiter>` : ""}<MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${paging}${items}${commons}</ListBucketResult>`);
}

function bucketRequest(sim: Sim, req: Req, bucket: string): Res {
  const m = req.method;
  const b = sim.get("buckets", bucket);
  if (m === "PUT") {
    if (!BUCKET_NAME.test(bucket)) return s3Error(sim, 400, "InvalidBucketName", "The specified bucket is not valid.", { BucketName: bucket });
    if (b) return s3Error(sim, 409, "BucketAlreadyOwnedByYou", "Your previous request to create the named bucket succeeded and you already own it.", { BucketName: bucket });
    sim.put("buckets", { id: bucket, created: sim.clock, region: tag(String(req.body?.text ?? ""), "LocationConstraint")[0] ?? "us-east-1" });
    return { status: 200, body: "", headers: { location: `/${bucket}` } };
  }
  if (!b) return m === "HEAD" ? { status: 404, body: EMPTY } : noBucket(sim, bucket);
  if (m === "HEAD") return { status: 200, body: EMPTY, headers: { "x-amz-bucket-region": b.region } };
  if (m === "DELETE") {
    if (objectsIn(sim, bucket).length) return s3Error(sim, 409, "BucketNotEmpty", "The bucket you tried to delete is not empty", { BucketName: bucket });
    delete sim.table("buckets")[bucket];
    return { status: 204, body: EMPTY };
  }
  if (m === "GET" && req.query.has("location")) return xml(200, `<LocationConstraint ${NS}>${b.region === "us-east-1" ? "" : esc(b.region)}</LocationConstraint>`);
  if (m === "GET") return listObjects(sim, bucket, req.query);
  if (m === "POST" && req.query.has("delete")) {
    const body = String(req.body?.text ?? "");
    const keys = tag(body, "Key");
    if (!keys.length || keys.length > 1000) return s3Error(sim, 400, "MalformedXML", "The XML you provided was not well-formed or did not validate against our published schema.");
    const quiet = tag(body, "Quiet")[0] === "true";
    const deleted = keys.map((k) => {
      const o = sim.get("objects", `${bucket}/${k}`);
      if (o) {
        delete sim.table("objects")[o.id];
        notify(sim, "ObjectRemoved:Delete", o);
      }
      return quiet ? "" : `<Deleted><Key>${esc(k)}</Key></Deleted>`;
    });
    return xml(200, `<DeleteResult ${NS}>${deleted.join("")}</DeleteResult>`);
  }
  return notAllowed(sim);
}

function handle(req: Req, sim: Sim): Res {
  const auth = String(req.headers.authorization ?? "");
  if (!auth.startsWith("AWS4-HMAC-SHA256 ") && !req.query.get("X-Amz-Algorithm")) return s3Error(sim, 403, "AccessDenied", "Access Denied");
  const credential = /Credential=([^/,\s]+)/.exec(auth)?.[1] ?? req.query.get("X-Amz-Credential")?.split("/")[0];
  if (credential && !/^(AKIA|ASIA|AKID)[A-Z0-9]{2,}/.test(credential)) return s3Error(sim, 403, "InvalidAccessKeyId", "The AWS Access Key Id you provided does not exist in our records.", { AWSAccessKeyId: credential });
  const [, bucket = "", ...rest] = req.path.split("/");
  const key = decodeURIComponent(rest.join("/"));
  if (!bucket) {
    if (req.method !== "GET") return notAllowed(sim);
    const buckets = Object.values(sim.table("buckets"))
      .map((b) => `<Bucket><Name>${esc(b.id)}</Name><CreationDate>${isoDate(b.created)}</CreationDate></Bucket>`)
      .join("");
    return xml(200, `<ListAllMyBucketsResult ${NS}><Owner><ID>understudy</ID><DisplayName>understudy</DisplayName></Owner><Buckets>${buckets}</Buckets></ListAllMyBucketsResult>`);
  }
  if (!key) return bucketRequest(sim, req, bucket);
  if (!sim.get("buckets", bucket)) return req.method === "HEAD" ? { status: 404, body: EMPTY } : noBucket(sim, bucket);
  if (key.length > 1024) return s3Error(sim, 400, "KeyTooLongError", "Your key is too long", { Key: key.slice(0, 64) });
  const o = sim.get("objects", `${bucket}/${key}`);
  if (req.method === "PUT") return putObject(sim, req, bucket, key);
  if (req.method === "GET" || req.method === "HEAD") {
    if (!o) return req.method === "HEAD" ? { status: 404, body: EMPTY } : s3Error(sim, 404, "NoSuchKey", "The specified key does not exist.", { Key: key });
    return getObject(sim, req, o, req.method === "HEAD");
  }
  if (req.method === "DELETE") {
    if (o) {
      delete sim.table("objects")[o.id];
      notify(sim, "ObjectRemoved:Delete", o);
    }
    return { status: 204, body: EMPTY };
  }
  return notAllowed(sim);
}

function seed(sim: Sim, bucket: string, key: string, body: string | Buffer, contentType: string, metadata: Obj = {}) {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(body);
  sim.clock += 60_000;
  sim.put("objects", { id: `${bucket}/${key}`, bucket, key, data: data.toString("base64"), size: data.length, etag: md5(data), contentType, metadata, lastModified: sim.clock });
}

export const s3: Vendor = {
  name: "s3",
  title: "Amazon S3",
  defaultPort: 4020,
  connect: (url) => `new S3Client({ endpoint: "${url}", forcePathStyle: true, region: "us-east-1", credentials: { accessKeyId: "AKIAUNDERSTUDY", secretAccessKey: "x" } })`,
  // Object bodies are binary. XML request bodies (CreateBucket, DeleteObjects) are also kept as text.
  parseBody(raw, type, bytes) {
    return { data: bytes, text: type.includes("xml") ? raw : undefined };
  },
  handle,
  pageParam: { name: "max-keys", default: 1000 },
  rateLimit: { requests: 3500, perMs: 1000, status: 503, note: "S3's per-prefix write limit, 3,500 requests per second" },
  rejected(status, sim) {
    if (status === 401 || status === 403) return s3Error(sim, 403, "InvalidAccessKeyId", "The AWS Access Key Id you provided does not exist in our records.");
    if (status === 503 || status === 429) return s3Error(sim, 503, "SlowDown", "Please reduce your request rate.");
    return s3Error(sim, status, status >= 500 ? "InternalError" : "InvalidRequest", "We encountered an internal error. Please try again.");
  },
  scenarios: {
    empty: { description: "No buckets.", load() {} },
    assets: {
      description: "Two buckets: harbor-uploads with reports, avatars and a README (with metadata), and an empty harbor-backups.",
      load(sim) {
        sim.put("buckets", { id: "harbor-uploads", created: sim.clock, region: "us-east-1" });
        sim.put("buckets", { id: "harbor-backups", created: sim.clock, region: "us-east-1" });
        seed(sim, "harbor-uploads", "README.txt", "Uploads for Harbor Labs. Reports are monthly.\n", "text/plain");
        seed(sim, "harbor-uploads", "reports/2025-12/export.csv", "id,customer,amount\n1,Northwind,4800\n2,Lumen Labs,600\n", "text/csv", { "generated-by": "export-job" });
        seed(sim, "harbor-uploads", "reports/2026-01/export.csv", "id,customer,amount\n3,Copperleaf,1250\n", "text/csv", { "generated-by": "export-job" });
        seed(sim, "harbor-uploads", "avatars/ada.png", Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), "image/png", { owner: "ada" });
      },
    },
  },
};
