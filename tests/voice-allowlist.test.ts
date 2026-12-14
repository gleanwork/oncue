/** Interim read-only `build.voice` allowlist: passes check and frozen builds, blocked from `narrate`. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { check, quickCheck } from "../src/checks/checks.ts";
import { OncueError } from "../src/core/errors.ts";
import { sha256File } from "../src/core/files.ts";
import type { SpeechSynthesizer } from "../src/narration/elevenlabs.ts";
import { PLACEHOLDER_VOICE } from "../src/narration/placeholder.ts";
import { readScript, takeText } from "../src/narration/script.ts";
import type { Voice } from "../src/narration/voice.ts";
import { buildProject, narrate } from "../src/pipeline/build.ts";
import { assess } from "../src/release/status.ts";
import { next } from "../src/workflow/next.ts";
import { Workspace } from "../src/workspace/workspace.ts";
import { exampleConfig, exampleRoot, tempDir } from "./helpers.ts";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = join(pkg, "src", "cli", "main.ts");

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
function setupGrandfathered({ withAllowlist = true, extraComment = false, houseVoice = HOUSE_VOICE, linkPkg = false } = {}) {
  const root = join(tempDir(), "repo");
  cpSync(exampleRoot, root, { recursive: true, filter: (s) => !/[\\/](node_modules|renders|dist)([\\/]|$)/.test(s) });
  if (linkPkg) {
    mkdirSync(join(root, "node_modules"));
    symlinkSync(pkg, join(root, "node_modules", "oncue"), "dir");
  }
  for (const f of ["registry.json", "versions.json"]) rmSync(join(root, f), { force: true });

  writeFileSync(join(root, "catalog/voice.json"), JSON.stringify(houseVoice, null, 2) + "\n");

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

test("wrong lock voice with build.voice fails check naming video.json build.voice and removal step", () => {
  const { ws } = setupGrandfathered({ withAllowlist: true });
  const p = ws.projects().find((x) => x.name === "hello")!;
  const lock = JSON.parse(readFileSync(p.lock, "utf8")) as Record<string, unknown>;
  lock.voice = { ...LEGACY_VOICE, voice_id: "someone-else" };
  writeFileSync(p.lock, JSON.stringify(lock, null, 1));

  const r = check(ws, [p]);
  assert.ok(r.errors.some((e) => /different voice than video\.json build\.voice/.test(e)));
  assert.ok(r.errors.some((e) => /remove it and run/.test(e)));
});

const OFFLINE_HOUSE_VOICE: Voice = { voice_id: PLACEHOLDER_VOICE, model_id: PLACEHOLDER_VOICE, settings: {} };

test("stale grandfathered take tells next and check to remove build.voice without asking for ELEVENLABS_API_KEY", async () => {
  const { root, ws } = setupGrandfathered({ withAllowlist: true, houseVoice: OFFLINE_HOUSE_VOICE });
  const p = ws.projects().find((x) => x.name === "hello")!;
  writeFileSync(p.tsv, readFileSync(p.tsv, "utf8").trimEnd() + "\nclosing\tUpdated closing line.\n");

  const prevKey = process.env.ELEVENLABS_API_KEY;
  delete process.env.ELEVENLABS_API_KEY;
  try {
    const chk = check(ws, [p]);
    assert.ok(chk.errors.some((e) => /narration is stale/.test(e) && /Remove build\.voice from video\.json/.test(e)));

    const state = (await assess(ws, { offline: true })).find((s) => s.id === p.id);
    const report = next(ws, p, state);
    assert.equal(report.stage, "narrate");
    const serialized = JSON.stringify(report);
    assert.match(serialized, /Remove build\.voice from projects\/hello\/video\.json/);
    assert.doesNotMatch(serialized, /ELEVENLABS_API_KEY/i);
    assert.doesNotMatch(serialized, /ElevenLabs/i);
    assert.ok(report.steps.every((s) => !s.command?.includes("narrate ")));

    // Following the step (removing build.voice) moves next to the house voice without needing the old voice.
    const metaPath = join(p.dir, "video.json");
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    delete meta.build;
    writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");

    const fresh = new Workspace(root, exampleConfig);
    const pAfter = fresh.projects().find((x) => x.name === "hello")!;
    const after = next(fresh, pAfter, undefined);
    assert.equal(after.stage, "narrate");
    assert.doesNotMatch(JSON.stringify(after), /ELEVENLABS_API_KEY/i);
    assert.ok(after.steps.some((s) => s.command?.includes("narrate hello")));
  } finally {
    if (prevKey !== undefined) process.env.ELEVENLABS_API_KEY = prevKey;
  }
});

test("malformed and falsy build.voice fail with OncueError in build/narrate and reach fix stage in next", async () => {
  for (const badVoice of [{ voice_id: "only-id" }, "", false, null]) {
    const { root } = setupGrandfathered({ withAllowlist: false, linkPkg: true });
    const metaPath = join(root, "projects/hello/video.json");
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    meta.build = { voice: badVoice };
    writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");

    const fresh = new Workspace(root, exampleConfig);
    const p = fresh.projects().find((x) => x.name === "hello")!;

    const r = check(fresh, [p]);
    assert.ok(r.errors.some((e) => /build\.voice must have voice_id, model_id, and settings/.test(e)));

    assert.throws(
      () => fresh.voiceFor(p),
      (e: Error) => e instanceof OncueError && /invalid build\.voice in video\.json/.test(e.message),
    );
    await assert.rejects(
      () => buildProject(fresh, p, { mode: "frozen", log: () => {} }),
      (e: Error) => e instanceof OncueError && /invalid build\.voice in video\.json/.test(e.message),
    );

    let called = false;
    const synth = (): SpeechSynthesizer => ({
      async synthesize() {
        called = true;
        throw new Error("should not be called");
      },
    });
    await assert.rejects(
      () => narrate(fresh, p, { mode: "update", synthesizer: synth }),
      (e: Error) => e instanceof OncueError && /build\.voice is read-only/.test(e.message),
    );
    assert.equal(called, false);

    const report = next(fresh, p, undefined);
    assert.equal(report.stage, "fix");
    assert.ok(report.steps.some((s) => /build\.voice must have voice_id, model_id, and settings/.test(s.what)));
  }

  // Verify the CLI commands fail/report cleanly without an uncaught TypeError.
  const { root } = setupGrandfathered({ withAllowlist: false, linkPkg: true });
  const metaPath = join(root, "projects/hello/video.json");
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
  meta.build = { voice: { voice_id: "only-id" } };
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");

  const nextOut = execFileSync(process.execPath, ["--conditions=oncue-source", cliPath, "next", "hello", "--offline", "--json"], {
    cwd: root,
    encoding: "utf8",
  });
  const parsed = JSON.parse(nextOut) as { stage: string; steps: { what: string }[] }[];
  assert.equal(parsed[0]!.stage, "fix");
  assert.ok(parsed[0]!.steps.some((s) => /build\.voice must have voice_id, model_id, and settings/.test(s.what)));

  const buildRun = spawnSync(process.execPath, ["--conditions=oncue-source", cliPath, "build", "hello"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(buildRun.status, 1);
  assert.match(buildRun.stderr, /invalid build\.voice in video\.json/);
  assert.doesNotMatch(buildRun.stderr, /TypeError/);
});
