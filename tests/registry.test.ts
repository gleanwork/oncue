/** The registry gate: an approved render is never replaced without --accept. */
import assert from "node:assert/strict";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { OncueError } from "../src/core/errors.ts";
import { sha256File } from "../src/core/files.ts";
import { hashedName, heldBy, missingMediaNote, type Registry, type RegistryVideo, update, type UpdateOptions } from "../src/release/registry.ts";
import { Workspace } from "../src/workspace/workspace.ts";
import { exampleConfig, exampleRoot, repo, sandbox, tempDir, writeFile } from "./helpers.ts";

const order = repo.catalog().order;
const kinds = exampleConfig.metadata.approvals;

/** A fake approved-renders dir (videos/<id>.mp4, posters/<id>.webp). */
function renders(dir: string, name: string, changed: Set<string> = new Set()): string {
  const d = join(dir, name);
  for (const id of order) {
    const tag = changed.has(id) ? name : "v1";
    writeFile(join(d, "videos", `${id}.mp4`), `mp4 ${id} ${tag}`);
    writeFile(join(d, "posters", `${id}.webp`), `webp ${id} ${tag}`);
  }
  return d;
}

const empty = { videos: [] } as unknown as Registry;
const byId = (data: Registry) => new Map<string, RegistryVideo>(data.videos.map((v) => [v.id, v]));

function setup() {
  const { ws, dir } = sandbox();
  const run = (o: UpdateOptions) => update(ws, { duration: () => 60, ...o });
  return { ws, dir, run };
}

test("new videos are unlisted until accepted", () => {
  const { dir, run } = setup();
  const u = run({ mediaFrom: renders(dir, "v1"), prior: empty });
  assert.deepEqual(u.data.videos, []);
  assert.deepEqual([...u.unlisted].sort(), [...order].sort());
});

test("accept-all pins and stages media", () => {
  const { ws, dir, run } = setup();
  const u = run({ mediaFrom: renders(dir, "v1"), acceptAll: true, prior: empty });
  assert.equal(u.data.videos.length, order.length);
  for (const v of u.data.videos) {
    const m = v.media;
    assert.equal(m.file, `${v.id}.${m.sha256.slice(0, 10)}.mp4`);
    assert.equal(readFileSync(join(ws.paths.media, m.file), "utf8"), `mp4 ${v.id} v1`);
    assert.equal(sha256File(join(ws.paths.media, m.poster)), m.posterSha256);
    assert.ok(v.transcript.length);
    assert.equal(v.durationSeconds, 60);
    assert.ok(!("build" in v) && !("approvals" in v));
  }
});

test("a changed render is held until accepted", () => {
  const { ws, dir, run } = setup();
  const approved = run({ mediaFrom: renders(dir, "v1"), acceptAll: true, prior: empty }).data;
  const target = order[0]!;
  const v2 = renders(dir, "v2", new Set([target]));

  const held = run({ mediaFrom: v2, prior: approved }).data;
  assert.deepEqual(byId(held).get(target)!.media, byId(approved).get(target)!.media);

  const accepted = run({ mediaFrom: v2, accept: new Set([target]), prior: approved });
  assert.deepEqual(accepted.accepted, [target]);
  const next = byId(accepted.data);
  assert.notEqual(next.get(target)!.media.sha256, byId(approved).get(target)!.media.sha256);
  for (const id of order.filter((i) => i !== target)) assert.deepEqual(next.get(id)!.media, byId(approved).get(id)!.media);
  // Append-only: the approved file is still there to compare against.
  assert.ok(existsSync(join(ws.paths.media, byId(approved).get(target)!.media.file)));
});

test("a held entry keeps its transcript", () => {
  // A narration edit doesn't rewrite the transcript of the video that's still published.
  const { dir, run } = setup();
  const approved = run({ mediaFrom: renders(dir, "v1"), acceptAll: true, prior: empty }).data;
  const target = order[0]!;
  const held = byId(run({ mediaFrom: renders(dir, "v2"), prior: approved, transcript: () => ["edited"] }).data).get(target)!;
  assert.deepEqual(held.transcript, byId(approved).get(target)!.transcript);
});

test("metadata always follows video.json", () => {
  const { dir, run } = setup();
  const approved = run({ mediaFrom: renders(dir, "v1"), acceptAll: true, prior: empty }).data;
  const stale = JSON.parse(JSON.stringify(approved)) as Registry;
  stale.videos[0]!.title = "Stale title";
  const fresh = run({ mediaFrom: renders(dir, "v2"), prior: stale }).data;
  const p = repo.projects().find((x) => x.id === stale.videos[0]!.id)!;
  assert.equal(byId(fresh).get(p.id)!.title, p.meta.title);
});

test("the media folder is never overwritten", () => {
  const { ws, dir, run } = setup();
  const d = renders(dir, "v1");
  const id = order[0]!;
  const name = hashedName(id, sha256File(join(d, "videos", `${id}.mp4`)), "mp4");
  writeFile(join(ws.paths.media, name), "other bytes under the same name");
  assert.throws(() => run({ mediaFrom: d, accept: new Set([id]), prior: empty }), /append-only/);
  assert.equal(readFileSync(join(ws.paths.media, name), "utf8"), "other bytes under the same name");
});

test("accepting an unknown id fails", () => {
  const { dir, run } = setup();
  assert.throws(() => run({ mediaFrom: renders(dir, "v1"), accept: new Set(["nope"]), prior: empty }), (e: Error) => {
    return e instanceof OncueError && /no such video/.test(e.message);
  });
});

test("an open hosting sign-off holds a video off the host", () => {
  assert.deepEqual(heldBy({ approvals: { product: null } } as never, kinds), []);
  assert.deepEqual(heldBy({ approvals: { product: { by: "x" }, legal: null } } as never, kinds), ["legal"]);
  // A sign-off the config doesn't know holds hosting, to be safe.
  assert.deepEqual(heldBy({ approvals: { product: null, captures: null, legal: { by: "x" } } } as never, kinds), ["captures"]);
});

test("hosted follows the sign-offs", () => {
  const { dir, run } = setup();
  const videos = byId(run({ mediaFrom: renders(dir, "v1"), acceptAll: true, prior: empty }).data);
  for (const p of repo.projects()) assert.equal(videos.get(p.id)!.hosted, heldBy(p.meta, kinds).length === 0, p.id);
  assert.equal(videos.get("hello")!.hosted, true);
  assert.equal(videos.get("search-api")!.hosted, false);
});

test("accept resolves either the project folder name or the video.json id", () => {
  const root = join(tempDir(), "repo");
  cpSync(exampleRoot, root, { recursive: true, filter: (s) => !/[\\/](node_modules|renders|dist)([\\/]|$)/.test(s) });
  // Give folder `hello` a distinct video.json id (`hello-video`), like numbered project folders.
  const metaPath = join(root, "projects/hello/video.json");
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
  meta.id = "hello-video";
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");
  const catPath = join(root, "catalog/catalog.json");
  const cat = JSON.parse(readFileSync(catPath, "utf8")) as { order: string[] };
  cat.order = cat.order.map((id) => (id === "hello" ? "hello-video" : id));
  writeFileSync(catPath, JSON.stringify(cat, null, 2) + "\n");

  const ws = new Workspace(root, exampleConfig);
  const p = ws.resolve(["hello"])[0]!;
  assert.equal(p.name, "hello");
  assert.equal(p.id, "hello-video");
  writeFile(p.output, "mp4-v1");
  writeFile(p.poster, "webp-v1");

  const byFolder = update(ws, { accept: new Set(["hello"]), prior: empty, duration: () => 45, transcript: () => ["Line."] });
  assert.deepEqual(byFolder.accepted, ["hello-video"]);
  assert.ok(byId(byFolder.data).has("hello-video"));

  writeFile(p.output, "mp4-v2");
  const byVideoId = update(ws, { accept: new Set(["hello-video"]), prior: byFolder.data, duration: () => 45, transcript: () => ["Line."] });
  assert.deepEqual(byVideoId.accepted, ["hello-video"]);
});

test("accept fails loudly when a name collides between one video's folder and another's id", () => {
  const root = join(tempDir(), "repo");
  cpSync(exampleRoot, root, { recursive: true, filter: (s) => !/[\\/](node_modules|renders|dist)([\\/]|$)/.test(s) });
  // Folder `hello` gets id `hello-v2`, while folder `search-api` gets id `hello`.
  const helloMetaPath = join(root, "projects/hello/video.json");
  const helloMeta = JSON.parse(readFileSync(helloMetaPath, "utf8")) as Record<string, unknown>;
  helloMeta.id = "hello-v2";
  writeFileSync(helloMetaPath, JSON.stringify(helloMeta, null, 2) + "\n");

  const searchMetaPath = join(root, "projects/search-api/video.json");
  const searchMeta = JSON.parse(readFileSync(searchMetaPath, "utf8")) as Record<string, unknown>;
  searchMeta.id = "hello";
  writeFileSync(searchMetaPath, JSON.stringify(searchMeta, null, 2) + "\n");

  const catPath = join(root, "catalog/catalog.json");
  const cat = JSON.parse(readFileSync(catPath, "utf8")) as { order: string[] };
  cat.order = ["hello-v2", "hello"];
  writeFileSync(catPath, JSON.stringify(cat, null, 2) + "\n");

  const ws = new Workspace(root, exampleConfig);
  assert.throws(
    () => update(ws, { accept: new Set(["hello"]), prior: empty, duration: () => 45, transcript: () => ["Line."] }),
    (e: Error) => e instanceof OncueError && /matches multiple videos: hello \(id: hello-v2\), search-api \(id: hello\)/.test(e.message),
  );
});

test("missingMediaNote scopes the message to local site previews when mediaBaseUrl is set", () => {
  const { ws, dir, run } = setup();
  const data = run({ mediaFrom: renders(dir, "v1"), acceptAll: true, writeMedia: false, prior: empty }).data;

  const withoutBase = missingMediaNote(ws, { ...data, mediaBaseUrl: null }, "dist/media");
  assert.match(withoutBase ?? "", /so a local site sync will fail/);

  const withBase = missingMediaNote(ws, { ...data, mediaBaseUrl: "https://media.example.com" }, "dist/media");
  assert.match(withBase ?? "", /expected on a clean checkout/);
  assert.match(withBase ?? "", /local site previews, not .*deploy/);
  assert.doesNotMatch(withBase ?? "", /will fail/);

  // Returns null once the approved files are present locally.
  const staged = run({ mediaFrom: renders(dir, "v1"), acceptAll: true, writeMedia: true, prior: empty }).data;
  assert.equal(missingMediaNote(ws, { ...staged, mediaBaseUrl: "https://media.example.com" }, "dist/media"), null);
});
