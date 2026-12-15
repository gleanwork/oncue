/** `next` (what a video needs, and who does it) and `review` (the approver's page). */
import assert from "node:assert/strict";
import { appendFileSync, cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { check } from "../src/checks/checks.ts";
import { dumps, update } from "../src/release/registry.ts";
import { assess } from "../src/release/status.ts";
import { saveLedger, writeSidecar } from "../src/release/versions.ts";
import { next } from "../src/workflow/next.ts";
import { reviewPage, wordsToCheck } from "../src/workflow/review.ts";
import { newVideo } from "../src/workspace/scaffold.ts";
import { Workspace } from "../src/workspace/workspace.ts";
import { exampleConfig, exampleRoot, tempDir, writeFile } from "./helpers.ts";

/** A copy of the example repo with no renders and no release state. */
function copy(): Workspace {
  const root = join(tempDir(), "repo");
  cpSync(exampleRoot, root, { recursive: true, filter: (s) => !/[\\/](node_modules|renders)([\\/]|$)/.test(s) });
  for (const f of ["registry.json", "versions.json"]) rmSync(join(root, f), { force: true });
  return new Workspace(root, exampleConfig);
}
const hello = (ws: Workspace) => ws.projects().find((p) => p.name === "hello")!;
const stageOf = async (ws: Workspace, name: string) => {
  const p = ws.projects().find((x) => x.name === name)!;
  const state = (await assess(ws, { offline: true })).find((s) => s.id === p.id);
  return next(ws, p, state);
};

test("a new video starts with the person describing it and approving a script", async () => {
  const ws = copy();
  newVideo(ws, { folder: "intro", id: "intro", title: "Intro", track: ws.catalog().tracks[0]!.id });
  const r = await stageOf(ws, "intro");
  assert.equal(r.stage, "script");
  assert.deepEqual(r.steps.map((s) => s.who), ["person", "agent", "person"]);

  // Once narration.tsv is drafted, next advances to narrate without blocking on STORYBOARD.md or card placeholders,
  // while `check` still rejects those untouched placeholders before review/CI.
  const intro = ws.projects().find((p) => p.name === "intro")!;
  writeFileSync(intro.tsv, "s1\tIntro line.\ns2\tCore idea.\ns3\tDocs link.\n");
  assert.equal((await stageOf(ws, "intro")).stage, "narrate");
  assert.ok(check(ws, [intro]).errors.some((e) => /STORYBOARD\.md still has untouched template placeholder/.test(e)));
});

test("a changed script needs a new take; the placeholder voice needs no OK or key", async () => {
  const ws = copy();
  appendFileSync(hello(ws).tsv, "s9\tOne more line.\n");
  const r = await stageOf(ws, "hello");
  assert.equal(r.stage, "narrate");
  assert.match(r.summary, /the script changed/);
  const narrate = r.steps.find((s) => s.command?.includes("narrate hello"))!;
  assert.equal(narrate.command, "npx oncue narrate hello"); // as is, no backticks
  assert.ok(!narrate.ask);
  assert.ok(!r.steps.some((s) => s.what.includes("ELEVENLABS_API_KEY")));
  assert.ok(r.later.some((l) => l.includes("placeholder")));
});

test("a Kokoro house voice never asks for ELEVENLABS_API_KEY or credits, and still asks a person to listen", async () => {
  const ws = copy();
  writeFile(join(ws.root, "catalog", "voice.json"), JSON.stringify({ voice_id: "af_heart", model_id: "kokoro-onnx-v1", settings: {} }));
  const savedDir = process.env.ONCUE_KOKORO_DIR;
  process.env.ONCUE_KOKORO_DIR = tempDir();
  try {
    const r = await stageOf(ws, "hello");
    assert.equal(r.stage, "narrate");
    assert.ok(!r.steps.some((s) => /ELEVENLABS_API_KEY|ElevenLabs/i.test(s.what)));
    assert.ok(r.steps.some((s) => s.command === "npx oncue kokoro setup" && s.ask === true));
    const narrate = r.steps.find((s) => s.command === "npx oncue narrate hello")!;
    assert.equal(narrate.ask, false);
    assert.ok(r.steps.some((s) => s.who === "person" && /Listen to the new take/.test(s.what)));
    assert.ok(!r.later.some((l) => l.includes("placeholder")));
  } finally {
    if (savedDir === undefined) delete process.env.ONCUE_KOKORO_DIR;
    else process.env.ONCUE_KOKORO_DIR = savedDir;
  }
});

test("an unrendered video renders next; a render then goes to the person for review", async () => {
  const ws = copy();
  assert.equal((await stageOf(ws, "hello")).stage, "render");
  const p = hello(ws);
  writeFile(p.output, "mp4");
  writeFile(p.poster, "webp");
  const r = await stageOf(ws, "hello");
  assert.equal(r.stage, "review");
  assert.ok(r.steps.some((s) => s.who === "person" && /Watch and listen/.test(s.what)));
  const accept = r.steps.find((s) => s.command?.includes("registry --accept hello"))!;
  assert.equal(accept.ask, true);
});

test("words a voice often gets wrong are listed for the reviewer", () => {
  const words = wordsToCheck("[upbeat] Use the X A A flow with the ID-JAG profile. OAuth and the API are next. Hello there.");
  for (const w of ["X A A", "ID-JAG", "OAuth", "API"]) assert.ok(words.includes(w), w);
  for (const w of ["upbeat", "Hello", "Use"]) assert.ok(!words.includes(w), w);
});

test("the review page has the render, each scene, and a way to send feedback", () => {
  const ws = copy();
  const p = hello(ws);
  writeFile(p.output, "mp4");
  const html = reviewPage(ws, p);
  assert.match(html, /<video[^>]+src="hello-final\.mp4"/);
  for (const row of readFileSync(p.tsv, "utf8").trim().split("\n")) assert.ok(html.includes(`data-scene="${row.split("\t")[0]}"`));
  assert.match(html, /Copy feedback/);
  assert.ok(existsSync(p.tsv));
});

test("sign-off stage emits oncue approve commands instead of manual JSON edits", async () => {
  const ws = copy();
  const p = hello(ws);
  writeFile(p.propsPath, '{"id":"hello"}');
  writeFile(p.output, "mp4");
  writeFile(p.poster, "webp");
  writeSidecar(ws, p);
  const u = update(ws, { accept: new Set(["hello"]), duration: () => 30, transcript: () => ["Hello."] });
  writeFileSync(ws.paths.registry, dumps(u.data));
  saveLedger(u.ledger, ws.paths.ledger);

  const r = await stageOf(ws, "hello");
  assert.equal(r.stage, "sign-off");
  const step = r.steps.find((s) => s.who === "agent")!;
  assert.equal(step.command, 'npx oncue approve hello product --by "<who>" --note "<note>"');
  assert.equal(step.ask, true);
});
