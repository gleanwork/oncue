/** Local Kokoro ONNX synthesizer: speed policy, <break> silences, exact CharAlignment, and Python word aligner. */
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { scanStarts, scanTails } from "../src/audio/scan.ts";
import { run } from "../src/core/exec.ts";
import { packageRoot } from "../src/core/program.ts";
import { alignWords, segmentWords } from "../src/narration/alignment.ts";
import {
  buildCharAlignment,
  extractSpokenTokens,
  isKokoro,
  Kokoro,
  KOKORO_DEFAULT_LANG,
  KOKORO_DEFAULT_SPEED,
  KOKORO_VERSION,
  kokoroCacheDir,
  kokoroPaths,
  kokoroStatus,
  narrationProvider,
  parseTakeParts,
  resolveKokoroLang,
  resolveKokoroSpeed,
  type KokoroWorkerRequest,
  type KokoroWorkerResponse,
} from "../src/narration/kokoro.ts";
import { lockedTake } from "../src/narration/narrator.ts";
import { readScript, takeText } from "../src/narration/script.ts";
import type { Voice } from "../src/narration/voice.ts";
import { synthesizerFor } from "../src/pipeline/build.ts";
import { tempDir, writeFile } from "./helpers.ts";

const KOKORO_VOICE: Voice = { voice_id: "af_heart", model_id: "kokoro-onnx-v1", settings: {} };

/** Write deterministic mono 16-bit PCM with gentle tones on each word and pure silence on breaks. */
function fakeWorker(req: KokoroWorkerRequest): KokoroWorkerResponse {
  const sr = 24000;
  const wordDur = 0.25;
  const lead = 0.25;
  const trail = 0.25;
  let t = lead;
  const segments: [number, number][][] = [];
  const breaks: [number, number][] = [];
  const tones: [number, number][] = [];

  req.segments.forEach((seg, sIdx) => {
    const spans: [number, number][] = [];
    for (let i = 0; i < seg.words.length; i++) {
      const start = t;
      const end = t + wordDur;
      spans.push([start, end]);
      tones.push([start, end]);
      t = end;
    }
    segments.push(spans);
    if (sIdx < req.breaks.length) {
      const bStart = t;
      const bEnd = t + req.breaks[sIdx]!;
      breaks.push([bStart, bEnd]);
      t = bEnd;
    }
  });

  const totalSamples = Math.ceil((t + trail) * sr);
  const pcm = new Int16Array(totalSamples);
  const fade = Math.round(0.01 * sr);
  tones.forEach(([s, e], idx) => {
    const freq = 220 + (idx % 4) * 30;
    const a = Math.round(s * sr);
    const b = Math.min(totalSamples, Math.round(e * sr));
    for (let i = a; i < b; i++) {
      const env = Math.min(1, (i - a) / fade, (b - i) / fade);
      pcm[i] = Math.round(Math.sin((2 * Math.PI * freq * (i - a)) / sr) * 0.25 * env * 32767);
    }
  });
  writeFileSync(req.output_pcm, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  return { sample_rate: sr, duration: totalSamples / sr, segments, breaks };
}

test("provider detection separates placeholder, Kokoro, and ElevenLabs voices", () => {
  assert.equal(isKokoro(KOKORO_VOICE), true);
  assert.equal(isKokoro({ model_id: "eleven_v3" }), false);
  assert.equal(narrationProvider({ voice_id: "oncue-placeholder", model_id: "oncue-placeholder" }), "placeholder");
  assert.equal(narrationProvider(KOKORO_VOICE), "kokoro");
  assert.equal(narrationProvider({ voice_id: "abc", model_id: "eleven_v3" }), "elevenlabs");
  assert.ok(synthesizerFor(KOKORO_VOICE)() instanceof Kokoro);
});

test("speed policy defaults to 0.83 when settings is empty and validates explicit overrides", () => {
  assert.equal(resolveKokoroSpeed({}), KOKORO_DEFAULT_SPEED);
  assert.equal(KOKORO_DEFAULT_SPEED, 0.83);
  assert.equal(resolveKokoroSpeed({ speed: 1.0 }), 1.0);
  assert.equal(resolveKokoroSpeed({ speed: 0.5 }), 0.5);
  assert.equal(resolveKokoroSpeed({ speed: 2.0 }), 2.0);
  assert.throws(() => resolveKokoroSpeed({ speed: 0.2 }), /between 0\.5 and 2\.0/);
  assert.throws(() => resolveKokoroSpeed({ speed: 2.5 }), /between 0\.5 and 2\.0/);
  assert.throws(() => resolveKokoroSpeed({ speed: "0.83" }), /between 0\.5 and 2\.0/);
  assert.equal(resolveKokoroLang({}), KOKORO_DEFAULT_LANG);
  assert.equal(resolveKokoroLang({ lang: "en-gb" }), "en-gb");
  assert.throws(() => resolveKokoroLang({ lang: "  " }), /non-empty string/);
});

test("parseTakeParts splits <break> joiners and round-trips exact text", () => {
  const rows = [
    { id: "s0", text: "Meet the Agents API." },
    { id: "s1", text: "We’ll create a Release-Note agent." },
    { id: "s2", text: "Pass version 2." },
  ];
  const text = takeText(rows, KOKORO_VOICE.model_id);
  const parts = parseTakeParts(text);
  assert.equal(parts.length, 5);
  assert.equal(parts.filter((p) => p.kind === "speech").length, 3);
  assert.equal(parts.filter((p) => p.kind === "break").length, 2);
  assert.deepEqual(
    parts.filter((p) => p.kind === "break").map((p) => p.seconds),
    [0.9, 0.9],
  );
  assert.equal(parts.map((p) => (p.kind === "speech" ? p.text : p.raw)).join(""), text);
});

test("buildCharAlignment preserves exact text, unicode, audio tags, and <break> silences", () => {
  const text = '[upbeat] We’ll call the API. <break time="0.9s" /> Done.';
  const parts = parseTakeParts(text);
  assert.deepEqual(extractSpokenTokens(parts[0]!.kind === "speech" ? parts[0]!.text : ""), ["We’ll", "call", "the", "API."]);
  const alignment = buildCharAlignment(text, parts, {
    segments: [
      [
        [0.25, 0.45],
        [0.45, 0.65],
        [0.65, 0.8],
        [0.8, 1.3],
      ],
      [[2.2, 2.55]],
    ],
    breaks: [[1.3, 2.2]],
  });
  assert.equal(alignment.characters.join(""), text);
  assert.equal(alignment.starts.length, alignment.characters.length);
  assert.equal(alignment.ends.length, alignment.characters.length);
  for (let i = 1; i < alignment.starts.length; i++) {
    assert.ok(alignment.starts[i]! >= alignment.starts[i - 1]!, `non-monotonic at char ${i}`);
    assert.ok(alignment.ends[i]! >= alignment.starts[i]!, `end < start at char ${i}`);
  }
  const words = alignWords(alignment);
  assert.deepEqual(words, [
    { word: "We’ll", start: 0.25, end: 0.45 },
    { word: "call", start: 0.45, end: 0.65 },
    { word: "the", start: 0.65, end: 0.8 },
    { word: "API.", start: 0.8, end: 1.3 },
    { word: "Done.", start: 2.2, end: 2.55 },
  ]);
  const segs = segmentWords(
    [
      { id: "s0", text: "[upbeat] We’ll call the API." },
      { id: "s1", text: "Done." },
    ],
    words,
  );
  assert.deepEqual(segs, [
    { id: "s0", start: 0.25, end: 1.3 },
    { id: "s1", start: 2.2, end: 2.55 },
  ]);
});

test("Kokoro.synthesize() runs through lockedTake(), inserts <break> silences, encodes MP3, and passes audio scans", async () => {
  const root = tempDir();
  const script = writeFile(
    join(root, "narration.tsv"),
    "s0\tMeet the Agents API.\ns1\tWe’ll check version 2.\ns2\tAll CRUD routes stay clean.\n",
  );
  const take = join(root, "assets/audio/narration.mp3");
  const lockPath = join(root, "assets/audio/narration_words.json");

  let seenReq: KokoroWorkerRequest | undefined;
  const synth = new Kokoro({
    runner(req) {
      seenReq = req;
      return fakeWorker(req);
    },
  });

  const lock = await lockedTake({
    folder: "demo",
    script,
    take,
    lock: lockPath,
    voice: KOKORO_VOICE,
    mode: "update",
    synthesizer: () => synth,
  });

  assert.ok(seenReq);
  assert.equal(seenReq.voice, "af_heart");
  assert.equal(seenReq.speed, 0.83);
  assert.equal(seenReq.lang, "en-us");
  assert.deepEqual(seenReq.breaks, [0.9, 0.9]);
  assert.equal(lock.text, takeText(readScript(script), KOKORO_VOICE.model_id));
  assert.deepEqual(lock.voice, KOKORO_VOICE);
  assert.equal(lock.segments.length, 3);
  assert.equal(lock.words.length, 13);
  assert.ok(existsSync(take));
  assert.ok(lock.audioSha256);

  // Inter-segment silences match the 0.9s <break> joiners.
  assert.equal(Math.round((lock.segments[1]!.start - lock.segments[0]!.end) * 1000), 900);
  assert.equal(Math.round((lock.segments[2]!.start - lock.segments[1]!.end) * 1000), 900);

  // Audio scans report no AT RISK starts or tails.
  assert.equal(scanTails(lockPath).filter((f) => f.verdict.startsWith("AT RISK")).length, 0);
  assert.equal(scanStarts(lockPath).filter((f) => f.verdict.startsWith("AT RISK")).length, 0);

  // Frozen mode loads the lock without invoking the synthesizer again.
  const frozen = await lockedTake({
    folder: "demo",
    script,
    take,
    lock: lockPath,
    voice: KOKORO_VOICE,
    mode: "frozen",
    synthesizer: () => {
      throw new Error("frozen mode must not call synthesizer");
    },
  });
  assert.deepEqual(frozen, lock);
});

test("kokoroCacheDir, kokoroPaths, and missing-setup error use consumer-safe setup hints", async () => {
  const env = { ONCUE_KOKORO_DIR: "/custom/kokoro" };
  assert.equal(kokoroCacheDir(env), "/custom/kokoro");
  const p = kokoroPaths({ ...env, ONCUE_KOKORO_MODEL: "/m.onnx", ONCUE_KOKORO_VOICES: "/v.bin", ONCUE_KOKORO_PYTHON: "/py" });
  assert.equal(p.model, "/m.onnx");
  assert.equal(p.voices, "/v.bin");
  assert.equal(p.python, "/py");

  const emptyCache = tempDir();
  const synth = new Kokoro({ env: { ...process.env, ONCUE_KOKORO_DIR: emptyCache } });
  await assert.rejects(synth.synthesize("Hello.", KOKORO_VOICE), (err: unknown) => {
    const msg = (err as Error).message;
    return msg.includes("kokoro setup") && !msg.includes("mise run setup-kokoro");
  });
});

test("kokoroStatus checks the exact pinned kokoro-onnx package version", () => {
  const dir = tempDir();
  const site = join(dir, "site");
  writeFile(join(dir, "kokoro-v1.0.onnx"), "model");
  writeFile(join(dir, "voices-v1.0.bin"), "voices");
  const py = run("python3", ["-B", "-c", "import sys; print(sys.executable)"]).stdout.trim();
  const baseEnv = {
    ...process.env,
    ONCUE_KOKORO_DIR: dir,
    ONCUE_KOKORO_PYTHON: py,
    PYTHONPATH: site,
  };

  // Wrong version fails kokoroPackage check so setup upgrades it without --force.
  writeFile(join(site, "kokoro_onnx-0.5.0.dist-info", "METADATA"), "Metadata-Version: 2.1\nName: kokoro-onnx\nVersion: 0.5.0\n");
  assert.equal(kokoroStatus(baseEnv).kokoroPackage, false);
  assert.equal(kokoroStatus(baseEnv).ready, false);

  // Exact pinned version passes.
  const exactSite = join(dir, "site-exact");
  writeFile(
    join(exactSite, `kokoro_onnx-${KOKORO_VERSION}.dist-info`, "METADATA"),
    `Metadata-Version: 2.1\nName: kokoro-onnx\nVersion: ${KOKORO_VERSION}\n`,
  );
  const exactStatus = kokoroStatus({ ...baseEnv, PYTHONPATH: exactSite });
  assert.equal(exactStatus.kokoroPackage, true);
  assert.equal(exactStatus.ready, true);
});

test("Python worker align_words_to_timings handles 1-to-1, multi-group hyphens/numbers, and SequenceMatcher inserts", () => {
  const scriptDir = join(packageRoot(), "assets", "kokoro");
  const py = `
import json, sys
sys.path.insert(0, ${JSON.stringify(scriptDir)})
from synthesize import PhonemeTiming, align_words_to_timings

# 1. Multi-group words ("Release-Note" -> 2 groups, "400" -> 2 groups) + standalone punctuation ("—")
words = ["Release-Note", "—", "400", "agents."]
raw = [
    ("ɹ", 0.0, 0.1), ("i", 0.1, 0.2), (" ", 0.2, 0.2),
    ("n", 0.2, 0.3), ("o", 0.3, 0.4), (" ", 0.4, 0.4),
    ("f", 0.4, 0.5), ("ɔ", 0.5, 0.6), (" ", 0.6, 0.6),
    ("h", 0.6, 0.7), ("ʌ", 0.7, 0.8), (" ", 0.8, 0.8),
    ("e", 0.8, 0.9), ("d", 0.9, 1.0),
]
timings = [PhonemeTiming(p, s, e) for p, s, e in raw]
table = {"Release-Note": "ɹi no", "—": "", "400": "fɔ hʌ", "agents.": "ed"}
spans1 = align_words_to_timings(words, timings, 1.0, lambda w: table[w])

# 2. SequenceMatcher fallback when sentence context merges two groups into one
raw2 = [
    ("ɹ", 0.0, 0.1), ("i", 0.1, 0.2), ("n", 0.2, 0.3), ("o", 0.3, 0.4), (" ", 0.4, 0.4),
    ("e", 0.4, 0.7), ("d", 0.7, 1.0),
]
timings2 = [PhonemeTiming(p, s, e) for p, s, e in raw2]
spans2 = align_words_to_timings(["Release", "Note", "agents"], timings2, 1.0, lambda w: {"Release": "ɹi", "Note": "no", "agents": "ed"}[w])

# 3. Regression: trailing, leading, and mid-string SequenceMatcher "insert" opcodes must not raise IndexError
raw_trailing = [
    ("h", 0.0, 0.1), ("ə", 0.1, 0.2), ("l", 0.2, 0.3), ("o", 0.3, 0.4),
    ("w", 0.4, 0.5), ("ɜ", 0.5, 0.6), ("l", 0.6, 0.7), ("d", 0.7, 0.8),
    ("!", 0.8, 0.9),
]
spans_trailing = align_words_to_timings(
    ["Hello", "world."],
    [PhonemeTiming(p, s, e) for p, s, e in raw_trailing],
    0.9,
    lambda w: {"Hello": "həlo", "world.": "wɜld"}[w],
)

raw_leading_mid = [
    ("x", 0.0, 0.1),
    ("a", 0.1, 0.2), ("b", 0.2, 0.3),
    ("y", 0.3, 0.4),
    ("c", 0.4, 0.5), ("d", 0.5, 0.6),
]
spans_leading_mid = align_words_to_timings(
    ["one", "two"],
    [PhonemeTiming(p, s, e) for p, s, e in raw_leading_mid],
    0.6,
    lambda w: {"one": "ab", "two": "cd"}[w],
)

print(json.dumps({
    "spans1": spans1,
    "spans2": spans2,
    "spans_trailing": spans_trailing,
    "spans_leading_mid": spans_leading_mid,
}))
`;
  const r = run("python3", ["-B", "-c", py]);
  const parsed = JSON.parse(r.stdout) as {
    spans1: [number, number][];
    spans2: [number, number][];
    spans_trailing: [number, number][];
    spans_leading_mid: [number, number][];
  };
  assert.deepEqual(parsed.spans1, [
    [0.0, 0.4],
    [0.4, 0.4],
    [0.4, 0.8],
    [0.8, 1.0],
  ]);
  assert.deepEqual(parsed.spans2, [
    [0.0, 0.2],
    [0.2, 0.4],
    [0.4, 1.0],
  ]);
  assert.deepEqual(parsed.spans_trailing, [
    [0.0, 0.4],
    [0.4, 0.9],
  ]);
  assert.deepEqual(parsed.spans_leading_mid, [
    [0.1, 0.4],
    [0.4, 0.6],
  ]);
});
