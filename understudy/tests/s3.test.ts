// The S3 simulator, driven only through the official @aws-sdk/client-s3.
import { CopyObjectCommand, CreateBucketCommand, DeleteBucketCommand, DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListBucketsCommand, ListObjectsV2Command, NoSuchKey, paginateListObjectsV2, PutObjectCommand, S3Client, type S3ServiceException } from "@aws-sdk/client-s3";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { s3 as vendor } from "../src/sims/s3.ts";
import { boot, ctl } from "./helpers.ts";

let env: Awaited<ReturnType<typeof boot>>;
let s3: S3Client;
const sim = () => env.sim("s3");
const Bucket = "harbor-uploads";

beforeAll(async () => {
  env = await boot([vendor], { s3: "assets" });
  s3 = new S3Client({ endpoint: sim().baseUrl, forcePathStyle: true, region: "us-east-1", credentials: { accessKeyId: "AKIAUNDERSTUDYTEST", secretAccessKey: "x" }, maxAttempts: 1 });
});
afterAll(() => env.close());
beforeEach(async () => {
  await sim().reset("assets");
});

async function errorName(p: Promise<unknown>) {
  const e = (await p.catch((x) => x)) as S3ServiceException;
  return { name: e.name, status: e.$metadata?.httpStatusCode };
}

describe("objects", () => {
  it("puts, gets, heads and copies objects with metadata, including binary bodies", async () => {
    await s3.send(new PutObjectCommand({ Bucket, Key: "notes/today.md", Body: "# Standup\n- ship export", ContentType: "text/markdown", Metadata: { author: "ada" } }));
    const got = await s3.send(new GetObjectCommand({ Bucket, Key: "notes/today.md" }));
    expect(await got.Body!.transformToString()).toBe("# Standup\n- ship export");
    expect(got.ContentType).toBe("text/markdown");
    expect(got.Metadata).toEqual({ author: "ada" });
    const bytes = Buffer.from([0, 1, 2, 250, 255]);
    await s3.send(new PutObjectCommand({ Bucket, Key: "bin/blob", Body: bytes }));
    expect(Buffer.from(await (await s3.send(new GetObjectCommand({ Bucket, Key: "bin/blob" }))).Body!.transformToByteArray())).toEqual(bytes);
    const head = await s3.send(new HeadObjectCommand({ Bucket, Key: "avatars/ada.png" }));
    expect(head.ContentLength).toBe(16);
    expect(head.Metadata).toEqual({ owner: "ada" });
    await s3.send(new CopyObjectCommand({ Bucket: "harbor-backups", Key: "README.txt", CopySource: `${Bucket}/README.txt` }));
    expect(await (await s3.send(new GetObjectCommand({ Bucket: "harbor-backups", Key: "README.txt" }))).Body!.transformToString()).toContain("Reports are monthly");
  });

  it("serves byte ranges", async () => {
    const part = await s3.send(new GetObjectCommand({ Bucket, Key: "README.txt", Range: "bytes=0-6" }));
    expect(await part.Body!.transformToString()).toBe("Uploads");
    expect(part.ContentRange).toMatch(/^bytes 0-6\/\d+$/);
  });

  it("returns S3's typed errors", async () => {
    expect(await s3.send(new GetObjectCommand({ Bucket, Key: "nope.txt" })).catch((e) => e)).toBeInstanceOf(NoSuchKey);
    expect(await errorName(s3.send(new GetObjectCommand({ Bucket: "no-such-bucket", Key: "x" })))).toMatchObject({ name: "NoSuchBucket", status: 404 });
    expect(await errorName(s3.send(new HeadObjectCommand({ Bucket, Key: "nope.txt" })))).toMatchObject({ name: "NotFound", status: 404 });
    expect(await errorName(s3.send(new CreateBucketCommand({ Bucket: "Bad_Name" })))).toMatchObject({ name: "InvalidBucketName", status: 400 });
    expect(await errorName(s3.send(new CreateBucketCommand({ Bucket })))).toMatchObject({ name: "BucketAlreadyOwnedByYou", status: 409 });
    expect(await errorName(s3.send(new DeleteBucketCommand({ Bucket })))).toMatchObject({ name: "BucketNotEmpty", status: 409 });
    const stranger = new S3Client({ endpoint: sim().baseUrl, forcePathStyle: true, region: "us-east-1", credentials: { accessKeyId: "bogus", secretAccessKey: "x" }, maxAttempts: 1 });
    expect(await errorName(stranger.send(new ListBucketsCommand({})))).toMatchObject({ name: "InvalidAccessKeyId", status: 403 });
  });
});

describe("listing", () => {
  it("lists with prefixes, delimiters and pagination", async () => {
    expect((await s3.send(new ListBucketsCommand({}))).Buckets!.map((b) => b.Name)).toEqual(["harbor-uploads", "harbor-backups"]);
    const top = await s3.send(new ListObjectsV2Command({ Bucket, Delimiter: "/" }));
    expect(top.Contents!.map((o) => o.Key)).toEqual(["README.txt"]);
    expect(top.CommonPrefixes!.map((p) => p.Prefix)).toEqual(["avatars/", "reports/"]);
    expect((await s3.send(new ListObjectsV2Command({ Bucket, Prefix: "reports/" }))).KeyCount).toBe(2);
    const keys: string[] = [];
    for await (const page of paginateListObjectsV2({ client: s3, pageSize: 1 }, { Bucket })) keys.push(...(page.Contents ?? []).map((o) => o.Key!));
    expect(keys).toEqual(["README.txt", "avatars/ada.png", "reports/2025-12/export.csv", "reports/2026-01/export.csv"]);
  });

  it("deletes many objects at once and then the empty bucket", async () => {
    const res = await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: ["README.txt", "avatars/ada.png", "reports/2025-12/export.csv", "reports/2026-01/export.csv"].map((Key) => ({ Key })) } }));
    expect(res.Deleted).toHaveLength(4);
    await s3.send(new DeleteBucketCommand({ Bucket }));
    expect((await s3.send(new ListBucketsCommand({}))).Buckets!.map((b) => b.Name)).toEqual(["harbor-backups"]);
  });
});

describe("faults and events", () => {
  it("throttles with SlowDown and records object events", async () => {
    await ctl(sim(), "POST", "/network", { profile: { "PUT /": { reject: { on_calls: [1], status: 503 } } } });
    expect(await errorName(s3.send(new PutObjectCommand({ Bucket, Key: "a.txt", Body: "x" })))).toMatchObject({ name: "SlowDown", status: 503 });
    await s3.send(new PutObjectCommand({ Bucket, Key: "a.txt", Body: "x" }));
    expect((await ctl(sim(), "GET", "/events")).body.map((e: { type: string }) => e.type)).toEqual(["s3:ObjectCreated:Put"]);
    expect((await ctl(sim(), "GET", "/calls")).body.at(-1).body.data).toEqual({ binary: true, bytes: 1 });
  });
});
