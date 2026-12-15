/** `doctor`: what this machine is missing, and which gaps only some commands care about. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "vitest";
import { doctor, installHint } from "../src/workspace/doctor.ts";
import { tempDir, writeFile } from "./helpers.ts";

test("a missing ElevenLabs key never fails doctor, even with a real voice: only narrate needs it", async () => {
  const dir = tempDir();
  writeFile(join(dir, "oncue.config.ts"), "export default {};\n");
  writeFile(join(dir, "catalog", "voice.json"), JSON.stringify({ voice_id: "a-real-voice", model_id: "eleven_v3" }));
  const saved = process.env.ELEVENLABS_API_KEY;
  delete process.env.ELEVENLABS_API_KEY;
  try {
    const key = (await doctor(dir)).find((f) => f.what === "ELEVENLABS_API_KEY")!;
    assert.equal(key.ok, false);
    assert.equal(key.optional, true);
    assert.match(key.detail, /needed to record narration/);
  } finally {
    if (saved !== undefined) process.env.ELEVENLABS_API_KEY = saved;
  }
});

test("a Kokoro house voice checks runtime and model optionally and never asks for ELEVENLABS_API_KEY", async () => {
  const dir = tempDir();
  const cache = tempDir();
  writeFile(join(dir, "oncue.config.ts"), "export default {};\n");
  writeFile(join(dir, "catalog", "voice.json"), JSON.stringify({ voice_id: "af_heart", model_id: "kokoro-onnx-v1", settings: {} }));
  const savedDir = process.env.ONCUE_KOKORO_DIR;
  const savedKey = process.env.ELEVENLABS_API_KEY;
  process.env.ONCUE_KOKORO_DIR = cache;
  delete process.env.ELEVENLABS_API_KEY;
  try {
    const findings = await doctor(dir);
    assert.equal(findings.find((f) => f.what === "ELEVENLABS_API_KEY"), undefined);
    const uv = findings.find((f) => f.what === "Kokoro runtime (uv)")!;
    const model = findings.find((f) => f.what === "Kokoro model")!;
    assert.equal(uv.optional, true);
    assert.equal(model.ok, false);
    assert.equal(model.optional, true);
    assert.equal(model.fix, "npx oncue kokoro setup");
    assert.doesNotMatch(model.fix ?? "", /mise run setup-kokoro/);
  } finally {
    if (savedDir === undefined) delete process.env.ONCUE_KOKORO_DIR;
    else process.env.ONCUE_KOKORO_DIR = savedDir;
    if (savedKey !== undefined) process.env.ELEVENLABS_API_KEY = savedKey;
  }
});

test("Linux apt-get install fix hints are prefixed with sudo apt-get update &&", async () => {
  assert.equal(installHint({ brew: "ffmpeg", apt: "ffmpeg" }, "linux"), "sudo apt-get update && sudo apt-get install -y ffmpeg");
  assert.equal(installHint({ brew: "webp", apt: "webp" }, "linux"), "sudo apt-get update && sudo apt-get install -y webp");
  if (process.platform === "linux") {
    const dir = tempDir();
    const findings = await doctor(dir);
    for (const what of ["ffmpeg", "ffprobe", "cwebp"]) {
      const f = findings.find((x) => x.what === what)!;
      assert.match(f.fix ?? "", /^sudo apt-get update && sudo apt-get install -y /);
    }
  }
});
