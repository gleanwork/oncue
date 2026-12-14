/**
 * Local Kokoro ONNX text-to-speech (`kokoro-onnx-v1`).
 *
 * Uses `kokoro-onnx` (installed in an isolated `uv` virtualenv) with the `model-files-v1.1`
 * weights that expose a `duration` output, producing exact per-character timings and real
 * silences at `<break time="...s" />` joiners.
 *
 * Speed policy: defaults to `0.83` when `voice.settings.speed` is omitted, keeping locks recorded
 * with `settings: {}` valid while documenting the default speed in code.
 */
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { OncueError } from "../core/errors.ts";
import { run } from "../core/exec.ts";
import { sha256File } from "../core/files.ts";
import { round } from "../core/numbers.ts";
import { cmd, packageRoot } from "../core/program.ts";
import { ffmpeg } from "../media/ffmpeg.ts";
import type { CharAlignment } from "./alignment.ts";
import type { SpeechSynthesizer } from "./elevenlabs.ts";
import { isPlaceholder } from "./placeholder.ts";
import type { Voice } from "./voice.ts";

export const KOKORO_MODEL_PREFIX = "kokoro-";
export const KOKORO_DEFAULT_SPEED = 0.83;
export const KOKORO_DEFAULT_LANG = "en-us";
export const KOKORO_VERSION = "0.6.1";
export const KOKORO_PACKAGE = `kokoro-onnx==${KOKORO_VERSION}`;
export const KOKORO_PYTHON_VERSION = "3.12";
export const KOKORO_RELEASE_TAG = "model-files-v1.1";

export interface KokoroModelFile {
  name: string;
  url: string;
  sha256: string;
}

const RELEASE_BASE = `https://github.com/thewh1teagle/kokoro-onnx/releases/download/${KOKORO_RELEASE_TAG}`;

export const KOKORO_FILES: { readonly model: KokoroModelFile; readonly voices: KokoroModelFile } = {
  model: {
    name: "kokoro-v1.0.onnx",
    url: `${RELEASE_BASE}/kokoro-v1.0.onnx`,
    sha256: "beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a",
  },
  voices: {
    name: "voices-v1.0.bin",
    url: `${RELEASE_BASE}/voices-v1.0.bin`,
    sha256: "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d",
  },
};

export type NarrationProvider = "placeholder" | "kokoro" | "elevenlabs";

export const isKokoro = (v: Pick<Voice, "model_id">): boolean => v.model_id.startsWith(KOKORO_MODEL_PREFIX);

export function narrationProvider(v: Pick<Voice, "voice_id" | "model_id">): NarrationProvider {
  if (isPlaceholder(v)) return "placeholder";
  if (isKokoro(v)) return "kokoro";
  return "elevenlabs";
}

/** Speed from `voice.settings.speed`, defaulting to 0.83 when omitted (keeping `{}` locks valid). */
export function resolveKokoroSpeed(settings: Record<string, unknown>): number {
  const raw = settings.speed;
  if (raw === undefined) return KOKORO_DEFAULT_SPEED;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0.5 || raw > 2.0) {
    throw new OncueError(`Kokoro speed must be a number between 0.5 and 2.0 (got ${JSON.stringify(raw)}).`);
  }
  return raw;
}

/** Language code from `voice.settings.lang`, defaulting to `"en-us"`. */
export function resolveKokoroLang(settings: Record<string, unknown>): string {
  const raw = settings.lang;
  if (raw === undefined) return KOKORO_DEFAULT_LANG;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new OncueError(`Kokoro lang must be a non-empty string (got ${JSON.stringify(raw)}).`);
  }
  return raw.trim();
}

export type TakePart =
  | { kind: "speech"; text: string }
  | { kind: "break"; raw: string; seconds: number };

const BREAK_RE = /<break\s+time="([\d.]+)s"\s*\/>/g;

/**
 * Split take text into alternating `speech` and `break` parts.
 * Always yields `speechParts.length === breakParts.length + 1` and joins back to `text` verbatim.
 */
export function parseTakeParts(text: string): TakePart[] {
  const parts: TakePart[] = [];
  let pos = 0;
  for (const m of text.matchAll(BREAK_RE)) {
    parts.push({ kind: "speech", text: text.slice(pos, m.index) });
    parts.push({ kind: "break", raw: m[0], seconds: Number(m[1]) });
    pos = m.index + m[0].length;
  }
  parts.push({ kind: "speech", text: text.slice(pos) });
  return parts;
}

type SpeechRun =
  | { kind: "space"; chars: string[] }
  | { kind: "tag"; chars: string[] }
  | { kind: "word"; chars: string[]; text: string };

/** Split a speech chunk into whitespace, `[...]` audio tags, and spoken words, matching `alignWords()`. */
function tokenizeSpeech(text: string): SpeechRun[] {
  const chars = [...text];
  const runs: SpeechRun[] = [];
  let i = 0;
  let inTag = false;
  while (i < chars.length) {
    if (/\s/.test(chars[i]!)) {
      const space: string[] = [];
      while (i < chars.length && /\s/.test(chars[i]!)) space.push(chars[i++]!);
      runs.push({ kind: "space", chars: space });
      continue;
    }
    const token: string[] = [];
    while (i < chars.length && !/\s/.test(chars[i]!)) token.push(chars[i++]!);
    const word = token.join("");
    if (word.startsWith("[") || inTag) {
      inTag = !word.endsWith("]");
      runs.push({ kind: "tag", chars: token });
    } else {
      runs.push({ kind: "word", chars: token, text: word });
    }
  }
  return runs;
}

/** Spoken word tokens in a speech chunk, matching the order `alignWords()` extracts. */
export function extractSpokenTokens(text: string): string[] {
  return tokenizeSpeech(text)
    .filter((r): r is Extract<SpeechRun, { kind: "word" }> => r.kind === "word")
    .map((r) => r.text);
}

export interface KokoroSpans {
  segments: [number, number][][];
  breaks: [number, number][];
}

/**
 * Convert word- and break-level timing spans back into exact per-character `CharAlignment`.
 * Guarantees `alignment.characters.join("") === text` and preserves every word's exact start/end.
 */
export function buildCharAlignment(text: string, parts: TakePart[], spans: KokoroSpans): CharAlignment {
  const characters: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let cursor = 0;
  let segIdx = 0;
  let brkIdx = 0;

  const pushSpan = (cs: string[], rawStart: number, rawEnd: number) => {
    const start = Math.max(cursor, rawStart);
    const end = Math.max(start, rawEnd);
    const n = cs.length;
    const step = n > 0 ? (end - start) / n : 0;
    for (let k = 0; k < n; k++) {
      characters.push(cs[k]!);
      starts.push(round(start + k * step, 3));
      ends.push(round(k === n - 1 ? end : start + (k + 1) * step, 3));
    }
    cursor = end;
  };

  for (let p = 0; p < parts.length; p++) {
    const part = parts[p]!;
    if (part.kind === "break") {
      const span = spans.breaks[brkIdx++];
      if (!span) throw new OncueError(`Kokoro alignment is missing timing for break #${brkIdx}.`);
      pushSpan([...part.raw], span[0], span[1]);
      continue;
    }

    const wordSpans = spans.segments[segIdx++];
    if (!wordSpans) throw new OncueError(`Kokoro alignment is missing timings for segment #${segIdx}.`);
    const runs = tokenizeSpeech(part.text);
    const wordCount = runs.filter((r) => r.kind === "word").length;
    if (wordSpans.length !== wordCount) {
      throw new OncueError(`Kokoro returned ${wordSpans.length} word timing(s) for segment #${segIdx}, expected ${wordCount}.`);
    }

    const nextBreak = p + 1 < parts.length ? spans.breaks[brkIdx] : undefined;
    let wIdx = 0;
    for (const r of runs) {
      if (r.kind === "word") {
        const [ws, we] = wordSpans[wIdx++]!;
        pushSpan(r.chars, ws, we);
      } else if (r.kind === "tag") {
        pushSpan(r.chars, cursor, cursor);
      } else {
        const nextWord = wordSpans[wIdx];
        const target = nextWord ? nextWord[0] : nextBreak ? nextBreak[0] : cursor;
        pushSpan(r.chars, cursor, Math.max(cursor, target));
      }
    }
  }

  if (characters.join("") !== text) {
    throw new Error("Kokoro alignment does not match input text");
  }
  return { characters, starts, ends };
}

export interface KokoroPaths {
  dir: string;
  model: string;
  voices: string;
  venv: string;
  python: string;
}

/** Where Kokoro runtime and model files live on this machine. */
export function kokoroCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.ONCUE_KOKORO_DIR) return env.ONCUE_KOKORO_DIR;
  const cacheHome = env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(cacheHome, "oncue", "kokoro");
}

function venvPythonPath(venvDir: string): string {
  return join(venvDir, process.platform === "win32" ? "Scripts" : "bin", process.platform === "win32" ? "python.exe" : "python");
}

export function kokoroPaths(env: NodeJS.ProcessEnv = process.env): KokoroPaths {
  const dir = kokoroCacheDir(env);
  const venv = join(dir, "venv");
  return {
    dir,
    model: env.ONCUE_KOKORO_MODEL || join(dir, KOKORO_FILES.model.name),
    voices: env.ONCUE_KOKORO_VOICES || join(dir, KOKORO_FILES.voices.name),
    venv,
    python: env.ONCUE_KOKORO_PYTHON || venvPythonPath(venv),
  };
}

export interface KokoroStatus {
  uv: boolean;
  python: boolean;
  kokoroPackage: boolean;
  model: boolean;
  voices: boolean;
  ready: boolean;
  paths: KokoroPaths;
}

function hasCommand(name: string, args: string[], env: NodeJS.ProcessEnv): boolean {
  try {
    return run(name, args, { check: false, env }).status === 0;
  } catch {
    return false;
  }
}

/** Check whether this machine has `uv`, the Kokoro Python environment, and model weights. */
export function kokoroStatus(env: NodeJS.ProcessEnv = process.env): KokoroStatus {
  const paths = kokoroPaths(env);
  const uv = hasCommand("uv", ["--version"], env);
  const python = existsSync(paths.python);
  const kokoroPackage =
    python &&
    hasCommand(
      paths.python,
      [
        "-c",
        `import importlib.metadata as m, sys
try:
    sys.exit(0 if m.version("kokoro-onnx") == ${JSON.stringify(KOKORO_VERSION)} else 1)
except m.PackageNotFoundError:
    sys.exit(1)`,
      ],
      env,
    );
  const model = existsSync(paths.model);
  const voices = existsSync(paths.voices);
  return {
    uv,
    python,
    kokoroPackage,
    model,
    voices,
    ready: kokoroPackage && model && voices,
    paths,
  };
}

export interface KokoroSetupOptions {
  env?: NodeJS.ProcessEnv;
  force?: boolean;
  log?: (line: string) => void;
}

export interface KokoroSetupResult {
  paths: KokoroPaths;
  downloaded: string[];
  installedVenv: boolean;
}

async function downloadVerified(spec: KokoroModelFile, dest: string, force: boolean, log?: (line: string) => void): Promise<boolean> {
  if (!force && existsSync(dest) && sha256File(dest) === spec.sha256) {
    log?.(`kokoro: ${spec.name} already verified`);
    return false;
  }
  mkdirSync(dirname(dest), { recursive: true });
  log?.(`kokoro: downloading ${spec.name} (${KOKORO_RELEASE_TAG})...`);
  const res = await fetch(spec.url, { redirect: "follow" });
  if (!res.ok || !res.body) {
    throw new OncueError(`Failed to download ${spec.url}: ${res.status} ${res.statusText}`);
  }
  const tmp = `${dest}.tmp-${process.pid}`;
  const hash = createHash("sha256");
  try {
    const hasher = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body as WebReadableStream), hasher, createWriteStream(tmp));
    const actual = hash.digest("hex");
    if (actual !== spec.sha256) {
      throw new OncueError(`${spec.name} SHA-256 mismatch: expected ${spec.sha256}, got ${actual}`);
    }
    renameSync(tmp, dest);
    log?.(`kokoro: verified ${spec.name}`);
    return true;
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Install the Kokoro Python environment (`uv` + `kokoro-onnx`) and download verified
 * `model-files-v1.1` weights into the cache directory. Safe to re-run (idempotent).
 */
export async function setupKokoro(opts: KokoroSetupOptions = {}): Promise<KokoroSetupResult> {
  const env = opts.env ?? process.env;
  const force = opts.force ?? false;
  const log = opts.log;
  const paths = kokoroPaths(env);
  mkdirSync(paths.dir, { recursive: true });

  let installedVenv = false;
  const status = kokoroStatus(env);
  if (force || !status.kokoroPackage) {
    if (!status.uv) {
      throw new OncueError("uv isn't installed (or isn't on PATH). Run `mise install` or install uv from https://docs.astral.sh/uv/.");
    }
    if (force || !existsSync(paths.python)) {
      log?.(`kokoro: creating Python ${KOKORO_PYTHON_VERSION} environment at ${paths.venv}...`);
      run("uv", ["venv", "--clear", "--python", KOKORO_PYTHON_VERSION, paths.venv], { env });
    }
    log?.(`kokoro: installing ${KOKORO_PACKAGE}...`);
    run("uv", ["pip", "install", "--python", paths.python, KOKORO_PACKAGE], { env });
    installedVenv = true;
  } else {
    log?.(`kokoro: runtime ready at ${paths.python}`);
  }

  const downloaded: string[] = [];
  if (await downloadVerified(KOKORO_FILES.model, paths.model, force, log)) downloaded.push(KOKORO_FILES.model.name);
  if (await downloadVerified(KOKORO_FILES.voices, paths.voices, force, log)) downloaded.push(KOKORO_FILES.voices.name);

  return { paths, downloaded, installedVenv };
}

export interface KokoroWorkerRequest {
  segments: { text: string; words: string[] }[];
  breaks: number[];
  voice: string;
  speed: number;
  lang: string;
  model_path: string;
  voices_path: string;
  output_pcm: string;
}

export interface KokoroWorkerResponse extends KokoroSpans {
  sample_rate: number;
  duration: number;
}

export type KokoroWorkerRunner = (req: KokoroWorkerRequest) => KokoroWorkerResponse | Promise<KokoroWorkerResponse>;

export interface KokoroOptions {
  env?: NodeJS.ProcessEnv;
  /** Override the worker execution (used by tests to run without model weights). */
  runner?: KokoroWorkerRunner;
}

const workerScript = () => join(packageRoot(), "assets", "kokoro", "synthesize.py");

function runPythonWorker(req: KokoroWorkerRequest, env: NodeJS.ProcessEnv): KokoroWorkerResponse {
  const status = kokoroStatus(env);
  if (!status.ready) {
    const missing: string[] = [];
    if (!status.kokoroPackage) missing.push(`Python runtime (${status.paths.python})`);
    if (!status.model) missing.push(`model (${status.paths.model})`);
    if (!status.voices) missing.push(`voices (${status.paths.voices})`);
    throw new OncueError(`Kokoro isn't set up yet (missing ${missing.join(", ")}). Run ${cmd("kokoro setup")}.`);
  }
  const r = run(status.paths.python, ["-B", workerScript()], { input: JSON.stringify(req), env });
  try {
    return JSON.parse(r.stdout) as KokoroWorkerResponse;
  } catch (err) {
    throw new OncueError(`Kokoro worker returned invalid JSON: ${(err as Error).message}`);
  }
}

/** Local Kokoro ONNX synthesizer: MP3 (mono, 44.1 kHz, 160 kbps) with exact character timings. */
export class Kokoro implements SpeechSynthesizer {
  readonly #env: NodeJS.ProcessEnv;
  readonly #runner?: KokoroWorkerRunner;

  constructor(opts: KokoroOptions = {}) {
    this.#env = opts.env ?? process.env;
    this.#runner = opts.runner;
  }

  async synthesize(text: string, voice: Voice): Promise<{ audio: Buffer; alignment: CharAlignment }> {
    const speed = resolveKokoroSpeed(voice.settings);
    const lang = resolveKokoroLang(voice.settings);
    const parts = parseTakeParts(text);
    const segments: { text: string; words: string[] }[] = [];
    const breaks: number[] = [];

    for (const part of parts) {
      if (part.kind === "speech") {
        const words = extractSpokenTokens(part.text);
        segments.push({ text: words.join(" "), words });
      } else {
        breaks.push(part.seconds);
      }
    }

    const paths = kokoroPaths(this.#env);
    const dir = mkdtempSync(join(tmpdir(), "oncue-kokoro-"));
    try {
      const pcm = join(dir, "take.pcm");
      const mp3 = join(dir, "take.mp3");
      const req: KokoroWorkerRequest = {
        segments,
        breaks,
        voice: voice.voice_id,
        speed,
        lang,
        model_path: paths.model,
        voices_path: paths.voices,
        output_pcm: pcm,
      };
      const res = this.#runner ? await this.#runner(req) : runPythonWorker(req, this.#env);
      const alignment = buildCharAlignment(text, parts, res);
      ffmpeg([
        "-f",
        "s16le",
        "-ar",
        String(res.sample_rate),
        "-ac",
        "1",
        "-i",
        pcm,
        "-ar",
        "44100",
        "-ac",
        "1",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "160k",
        "-map_metadata",
        "-1",
        "-fflags",
        "+bitexact",
        mp3,
      ]);
      return { audio: readFileSync(mp3), alignment };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
