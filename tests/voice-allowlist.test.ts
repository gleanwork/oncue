/** Interim read-only `build.voice` allowlist: passes check and frozen builds, blocked from `narrate`. */
import assert from "node:assert/strict";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { check, quickCheck } from "../src/checks/checks.ts";
import { OncueError } from "../src/core/errors.ts";
import { sha256File } from "../src/core/files.ts";
import type { SpeechSynthesizer } from "../src/narration/elevenlabs.ts";
import { readScript, takeText } from "../src/narration/script.ts";
import type { Voice } from "../src/narration/voice.ts";
import { narrate } from "../src/pipeline/build.ts";
import { assess } from "../src/release/status.ts";
import { next } from "../src/workflow/next.ts";
import { Workspace } from "../src/workspace/workspace.ts";
import { exampleConfig, exampleRoot, tempDir } from "./helpers.ts";

const HOUSE_VOICE: Voice = { voice_id: "af_heart", model_id: "kokoro-onnx-v1", settings: {} };
const LEGACY_VOICE: Voice = {
  voice_id: "legacy-voice-id",
  model_id: "eleven_v3",
  settings: { stability: 0.5, similarity_boost: 0.75 },
};

/**
 * Copy the example repo, switch catalog/voice.json to HOUSE_VOICE (SSML break joiner), and lock
 * `hello` to LEGACY_VOICE (newline joiner, like a grandfathered eleven_v3 take).
 */
function setupGrandfathered({ withAllowlist = true, extraComment = false } = {}) {
  const root = join(tempDir(), "repo");
  cpSync(exampleRoot, root, { recursive: true, filter: (s) => !/[\\/](node_modules|renders|dist)([\\/]|$)/.test(s) });
  for (const f of ["registry.json", "versions.json"]) rmSync(join(root, f), { force: true });

  writeFileSync(join(root, "catalog/voice.json"), JSON.stringify(HOUSE_VOICE, null, 2) + "\n");

  const ws = new Workspace(root, exampleConfig);
  const p = ws.projects().find((x) => x.name === "hello")!;
  const rows = readScript(p.tsv);
  const lock = JSON.parse(readFileSync(p.lock, "utf8")) as Record<string, unknown>;
  lock.voice = LEGACY_VOICE;
  lock.text = takeText(rows, LEGACY_VOICE.model_id);
  lock.audioSha256 = sha256File(p.take);
  writeFileSync(p.lock, JSON.stringify(lock, null, 1));

  const metaPath = join(p.dir, "video.json");
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
  if (withAllowlist) {
    meta.build = {
      voice: extraComment ? { $comment: "grandfathered take", ...LEGACY_VOICE } : LEGACY_VOICE,
    };
    writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");
  }

  return { root, ws: new Workspace(root, exampleConfig) };
}

test("grandfathered take fails check without build.voice, and passes check + frozen narrate + next with it", async () => {
  const without = setupGrandfathered({ withAllowlist: false });
  const pWithout = without.ws.projects().find((x) => x.name === "hello")!;
  const bad = check(without.ws, [pWithout]);
  assert.ok(bad.errors.some((e) => /different voice than catalog\/voice\.json/.test(e)));
  assert.ok(bad.errors.some((e) => /narration is stale/.test(e)));

  const withAllow = setupGrandfathered({ withAllowlist: true, extraComment: true });
  const p = withAllow.ws.projects().find((x) => x.name === "hello")!;
  assert.deepEqual(check(withAllow.ws, [p]).errors, []);
  assert.deepEqual(quickCheck(withAllow.ws, p).errors, []);

  const lock = await narrate(withAllow.ws, p, { mode: "frozen" });
  assert.deepEqual(lock.voice, LEGACY_VOICE);

  const state = (await assess(withAllow.ws, { offline: true })).find((s) => s.id === p.id);
  assert.equal(next(withAllow.ws, p, state).stage, "render");
});

test("build.voice is read-only: narrate in update mode fails without calling the synthesizer", async () => {
  const { ws } = setupGrandfathered({ withAllowlist: true });
  const p = ws.projects().find((x) => x.name === "hello")!;
  let called = false;
  const synth = (): SpeechSynthesizer => ({
    async synthesize() {
      called = true;
      throw new Error("should not be called");
    },
  });

  await assert.rejects(
    () => narrate(ws, p, { mode: "update", synthesizer: synth }),
    (e: Error) => e instanceof OncueError && /build\.voice is read-only/.test(e.message),
  );
  assert.equal(called, false);
});

test("wrong lock voice with build.voice fails check naming video.json build.voice", () => {
  const { ws } = setupGrandfathered({ withAllowlist: true });
  const p = ws.projects().find((x) => x.name === "hello")!;
  const lock = JSON.parse(readFileSync(p.lock, "utf8")) as Record<string, unknown>;
  lock.voice = { ...LEGACY_VOICE, voice_id: "someone-else" };
  writeFileSync(p.lock, JSON.stringify(lock, null, 1));

  const r = check(ws, [p]);
  assert.ok(r.errors.some((e) => /different voice than video\.json build\.voice/.test(e)));
});

test("malformed build.voice reports a metadata error instead of crashing", () => {
  const { ws } = setupGrandfathered({ withAllowlist: false });
  const p = ws.projects().find((x) => x.name === "hello")!;
  const metaPath = join(p.dir, "video.json");
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
  meta.build = { voice: { voice_id: "only-id" } };
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");

  const fresh = new Workspace(ws.root, exampleConfig);
  const r = check(fresh, [fresh.projects().find((x) => x.name === "hello")!]);
  assert.ok(r.errors.some((e) => /build\.voice must have voice_id, model_id, and settings/.test(e)));
});
