/** `deploy`: uploads local accepted files, skips files already hosted at mediaBaseUrl, and verifies all hosted files. */
import assert from "node:assert/strict";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { onTestFinished, test } from "vitest";
import { OncueError } from "../src/core/errors.ts";
import type { MediaStore } from "../src/release/blob.ts";
import { deploy } from "../src/release/deploy.ts";
import { dumps, update } from "../src/release/registry.ts";
import { saveLedger } from "../src/release/versions.ts";
import { Workspace } from "../src/workspace/workspace.ts";
import { exampleConfig, exampleRoot, tempDir, writeFile } from "./helpers.ts";

interface HostedObject {
  body: Buffer;
  contentType: string;
}

async function startHost(initial: Record<string, HostedObject> = {}, overrides: Record<string, number> = {}) {
  const objects = new Map<string, HostedObject>(Object.entries(initial));
  const headCalls: string[] = [];
  const server: Server = createServer((req, res) => {
    const name = (req.url ?? "/").replace(/^\/+/, "");
    if (req.method === "HEAD") headCalls.push(name);
    if (name in overrides) {
      res.writeHead(overrides[name]!);
      res.end();
      return;
    }
    const obj = objects.get(name);
    if (!obj) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-type": obj.contentType, "content-length": String(obj.body.length) });
      res.end();
      return;
    }
    if (req.headers.range === "bytes=0-1") {
      const slice = obj.body.subarray(0, 2);
      res.writeHead(206, { "content-type": obj.contentType, "content-length": String(slice.length) });
      res.end(slice);
      return;
    }
    res.writeHead(200, { "content-type": obj.contentType, "content-length": String(obj.body.length) });
    res.end(obj.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  return { baseUrl, objects, headCalls };
}

function makeStore(baseUrl: string, objects: Map<string, HostedObject>, missing: string | null = null) {
  const putCalls: string[] = [];
  const store: MediaStore = {
    name: "TestStore",
    missing: () => missing,
    async put(file, pathname, contentType) {
      putCalls.push(pathname);
      const existed = objects.has(pathname);
      const body = existed ? objects.get(pathname)!.body : readFileSync(file);
      if (!existed) objects.set(pathname, { body, contentType });
      return { url: `${baseUrl}/${pathname}`, pathname, size: body.length, existed };
    },
  };
  return { store, putCalls };
}

/** A copy of the example repo with both videos hosted and accepted, plus mediaBaseUrl set. */
function setupRepo(mediaBaseUrl: string | null) {
  const root = join(tempDir(), "repo");
  cpSync(exampleRoot, root, { recursive: true, filter: (s) => !/[\\/](node_modules|renders|dist)([\\/]|$)/.test(s) });
  for (const f of ["registry.json", "versions.json"]) rmSync(join(root, f), { force: true });

  // Clear legal sign-off on search-api so both videos are hosted.
  const searchMetaPath = join(root, "projects/search-api/video.json");
  const searchMeta = JSON.parse(readFileSync(searchMetaPath, "utf8")) as Record<string, unknown>;
  searchMeta.approvals = { product: null, legal: { by: "Legal", date: "2026-12-14" } };
  writeFileSync(searchMetaPath, JSON.stringify(searchMeta, null, 2) + "\n");

  const catPath = join(root, "catalog/catalog.json");
  const cat = JSON.parse(readFileSync(catPath, "utf8")) as Record<string, unknown>;
  cat.mediaBaseUrl = mediaBaseUrl;
  writeFileSync(catPath, JSON.stringify(cat, null, 2) + "\n");

  const ws = new Workspace(root, exampleConfig);
  for (const p of ws.projects()) {
    writeFile(p.output, `mp4-bytes-${p.id}`);
    writeFile(p.poster, `webp-bytes-${p.id}`);
  }
  const u = update(ws, { acceptAll: true, duration: () => 30, transcript: () => ["Line."] });
  writeFileSync(ws.paths.registry, dumps(u.data));
  saveLedger(u.ledger, ws.paths.ledger);

  const byId = new Map(u.data.videos.map((v) => [v.id, v]));
  return { ws, hello: byId.get("hello")!, searchApi: byId.get("search-api")! };
}

test("clean-laptop deploy skips local check and upload for files already returning HTTP 200", async () => {
  const host = await startHost();
  const { ws, hello, searchApi } = setupRepo(host.baseUrl);

  // Seed `hello` on the remote host and delete its local dist/media copies.
  host.objects.set(hello.media.file, { body: readFileSync(join(ws.paths.media, hello.media.file)), contentType: "video/mp4" });
  host.objects.set(hello.media.poster, { body: readFileSync(join(ws.paths.media, hello.media.poster)), contentType: "image/webp" });
  rmSync(join(ws.paths.media, hello.media.file));
  rmSync(join(ws.paths.media, hello.media.poster));

  const { store, putCalls } = makeStore(host.baseUrl, host.objects);
  const logs: string[] = [];
  await deploy(ws, { store, log: (l) => logs.push(l) });

  assert.deepEqual(putCalls.sort(), [searchApi.media.file, searchApi.media.poster].sort());
  assert.deepEqual(host.headCalls.sort(), [hello.media.file, hello.media.poster].sort());
  assert.ok(logs.some((l) => l === `exists   ${hello.media.file}`));
  assert.ok(logs.some((l) => l === `uploaded ${searchApi.media.file}`));
  assert.ok(logs.some((l) => l.includes("verified 4 file(s) for 2 hosted video(s)") && l.includes("(2 new)")));
});

test("missing local file that returns 404 on HEAD fails before uploading anything", async () => {
  const host = await startHost();
  const { ws, hello } = setupRepo(host.baseUrl);
  rmSync(join(ws.paths.media, hello.media.file));

  const { store, putCalls } = makeStore(host.baseUrl, host.objects);
  await assert.rejects(deploy(ws, { store, log: () => {} }), (e: Error) => {
    return e instanceof OncueError && /missing or doesn't match/.test(e.message);
  });
  assert.deepEqual(putCalls, []);
});

test("corrupted local file fails even when the remote file returns HTTP 200", async () => {
  const host = await startHost();
  const { ws, hello } = setupRepo(host.baseUrl);
  host.objects.set(hello.media.file, { body: readFileSync(join(ws.paths.media, hello.media.file)), contentType: "video/mp4" });
  writeFileSync(join(ws.paths.media, hello.media.file), "corrupted");

  const { store, putCalls } = makeStore(host.baseUrl, host.objects);
  await assert.rejects(deploy(ws, { store, log: () => {} }), /missing or doesn't match/);
  assert.deepEqual(putCalls, []);
});

test("non-200/404 HEAD status fails clearly instead of misreporting a missing local file", async () => {
  const { ws, hello } = setupRepo(null);
  const host = await startHost({}, { [hello.media.file]: 503 });
  const catPath = ws.catalogFile;
  const cat = JSON.parse(readFileSync(catPath, "utf8")) as Record<string, unknown>;
  cat.mediaBaseUrl = host.baseUrl;
  writeFileSync(catPath, JSON.stringify(cat, null, 2) + "\n");
  writeFileSync(ws.paths.registry, dumps(update(ws, { writeMedia: false }).data));
  rmSync(join(ws.paths.media, hello.media.file));

  const { store } = makeStore(host.baseUrl, host.objects);
  await assert.rejects(deploy(ws, { store, log: () => {} }), /HEAD .*: HTTP 503/);
});

test("dry-run distinguishes already-hosted files from local files to upload", async () => {
  const host = await startHost();
  const { ws, hello, searchApi } = setupRepo(host.baseUrl);
  host.objects.set(hello.media.file, { body: readFileSync(join(ws.paths.media, hello.media.file)), contentType: "video/mp4" });
  host.objects.set(hello.media.poster, { body: readFileSync(join(ws.paths.media, hello.media.poster)), contentType: "image/webp" });
  rmSync(join(ws.paths.media, hello.media.file));
  rmSync(join(ws.paths.media, hello.media.poster));

  const { store, putCalls } = makeStore(host.baseUrl, host.objects, "missing token");
  const logs: string[] = [];
  await deploy(ws, { dryRun: true, store, log: (l) => logs.push(l) });

  assert.deepEqual(putCalls, []);
  assert.ok(logs.includes(`exists   ${hello.media.file}`));
  assert.ok(logs.includes(`would upload ${searchApi.media.file}`));
  assert.ok(logs.some((l) => l.includes("2 file(s) to upload (2 already hosted) for 2 hosted video(s)")));
});

test("when all files are already hosted, deploy verifies them without needing store credentials", async () => {
  const host = await startHost();
  const { ws, hello, searchApi } = setupRepo(host.baseUrl);
  for (const v of [hello, searchApi]) {
    host.objects.set(v.media.file, { body: readFileSync(join(ws.paths.media, v.media.file)), contentType: "video/mp4" });
    host.objects.set(v.media.poster, { body: readFileSync(join(ws.paths.media, v.media.poster)), contentType: "image/webp" });
    rmSync(join(ws.paths.media, v.media.file));
    rmSync(join(ws.paths.media, v.media.poster));
  }

  const { store, putCalls } = makeStore(host.baseUrl, host.objects, "token not set");
  const logs: string[] = [];
  await deploy(ws, { store, log: (l) => logs.push(l) });

  assert.deepEqual(putCalls, []);
  assert.ok(logs.some((l) => l.includes("verified 4 file(s) for 2 hosted video(s)") && l.includes("(0 new)")));
});

test("already-hosted file with wrong remote bytes still fails post-deploy SHA-256 verification", async () => {
  const host = await startHost();
  const { ws, hello, searchApi } = setupRepo(host.baseUrl);
  host.objects.set(hello.media.file, { body: Buffer.from("tampered-remote-bytes"), contentType: "video/mp4" });
  host.objects.set(hello.media.poster, { body: readFileSync(join(ws.paths.media, hello.media.poster)), contentType: "image/webp" });
  host.objects.set(searchApi.media.file, { body: readFileSync(join(ws.paths.media, searchApi.media.file)), contentType: "video/mp4" });
  host.objects.set(searchApi.media.poster, { body: readFileSync(join(ws.paths.media, searchApi.media.poster)), contentType: "image/webp" });
  rmSync(join(ws.paths.media, hello.media.file));

  const { store } = makeStore(host.baseUrl, host.objects);
  await assert.rejects(deploy(ws, { store, log: () => {} }), /SHA-256 mismatch/);
});
