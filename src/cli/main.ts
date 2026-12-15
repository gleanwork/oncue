#!/usr/bin/env node
/**
 * The oncue CLI. Run it anywhere inside a repo with an oncue.config.ts.
 *
 * Every command is a thin wrapper: the work happens in src/pipeline, src/release, src/checks, and
 * src/media, which take a Workspace and can be called from scripts and tests the same way.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { Command, Option } from "commander";
import { check, quickCheck } from "../checks/checks.ts";
import { findRoot } from "../config/load.ts";
import { OncueError, fail } from "../core/errors.ts";
import { loadEnv } from "../core/files.ts";
import { dumps } from "../core/json.ts";
import { pyFloat } from "../core/numbers.ts";
import { cmd, packageVersion } from "../core/program.ts";
import { padEnd, pyRepr, slice } from "../core/text.ts";
import { scanTails } from "../audio/scan.ts";
import { compare, frameReport, isSame } from "../media/compare.ts";
import { buildProject, narrate } from "../pipeline/build.ts";
import { poster, rendererFor, renderProject } from "../pipeline/render.ts";
import { approve } from "../release/approve.ts";
import { deploy } from "../release/deploy.ts";
import * as registry from "../release/registry.ts";
import { sameAs as sameAsCheck } from "../release/same-as.ts";
import { saveLedger } from "../release/versions.ts";
import { assess, status } from "../release/status.ts";
import { doctor } from "../workspace/doctor.ts";
import { formatNext, next } from "../workflow/next.ts";
import { writeReview } from "../workflow/review.ts";
import { readLock, staleness } from "../narration/lock.ts";
import { kokoroStatus, setupKokoro } from "../narration/kokoro.ts";
import { expectedNarration } from "../checks/checks.ts";
import { openPath } from "../core/open.ts";
import { initRepo, isEsmRepo, newVideo } from "../workspace/scaffold.ts";
import { installSkills, SKILLS_DIR, skillStates } from "../workspace/skills.ts";
import { isValidVoice, Workspace } from "../workspace/workspace.ts";

async function loadRepo(): Promise<Workspace | null> {
  if (!findRoot()) return null;
  try {
    return await Workspace.load();
  } catch (e) {
    if (!(e instanceof OncueError)) throw e;
    console.error(e.message);
    process.exit(1);
  }
}

// The repo, if we're in one. `init` and `doctor` work without it; every other command needs it.
const found = await loadRepo();
// API keys and the experiment-only voice overrides (.env.example). Real environment variables win.
if (found) loadEnv(found.paths.env);
const repo = (): Workspace => found ?? fail(`no oncue.config.ts here or in any parent folder. Run ${cmd("init")} to create one.`);
const rel = (p: string) => relative(found?.root ?? process.cwd(), p);
const heading = (name: string) => console.log(`\n=== ${name}`);
/** A path from the command line (~ expanded), or a URL as is (ffmpeg reads https). */
const home = (p: string) => (/^https?:\/\//.test(p) ? p : resolve(p.replace(/^~(?=\/)/, process.env.HOME ?? "~")));

const program = new Command(found?.config.cli.name ?? "oncue")
  .description(found?.config.cli.description ?? "Narrated developer videos. <video> is a folder under projects/ or a video id.")
  .version(packageVersion())
  .showHelpAfterError()
  .configureHelp({ sortSubcommands: false });

program
  .command("init")
  .description("create a video repo here (or in DIR): config, catalog, house voice, and a first video")
  .argument("[dir]", "where", ".")
  .option("--name <name>", "brand label for the videos (default: the folder name)")
  .action(async (dir: string, o: { name?: string }) => {
    const root = resolve(dir);
    const wrote = initRepo(root, o.name);
    for (const f of wrote) console.log(`wrote ${f}`);
    if (!wrote.length) console.log("nothing to write: every template file is already there");
    const ws = await Workspace.load(root);
    if (!existsSync(join(ws.paths.projects, "hello"))) {
      newVideo(ws, { folder: "hello", id: "hello", title: "Hello", track: "getting-started" });
      console.log("wrote projects/hello/");
    }
    if (!isEsmRepo(root)) console.log("note: add \"type\": \"module\" to package.json, or Node warns each time it loads oncue.config.ts");
    console.log(
      [
        "",
        "Next:",
        "  npm install --save-dev oncue        # if this repo doesn't have it yet",
        "  npx playwright install chromium",
        "  npx oncue doctor",
        "  npx oncue narrate hello && npx oncue render hello",
        "  npx oncue next                      # what each video needs, and who does it",
        "",
        "Working with an AI agent? Open this folder in it and say what video you want. AGENTS.md and",
        `the make-video skill (${SKILLS_DIR}/make-video) tell it how to guide you.`,
        "",
        "The house voice is a placeholder (tones), so that works offline. For a real voice, set",
        "catalog/voice.json to a local Kokoro voice (e.g. af_heart / kokoro-onnx-v1, then run",
        "`npx oncue kokoro setup`) or an ElevenLabs voice with ELEVENLABS_API_KEY in .env.",
      ].join("\n"),
    );
  });

program
  .command("skills")
  .description(`install or refresh the agent skills oncue ships (into ${SKILLS_DIR}); run after upgrading oncue`)
  .option("--dir <dir>", "where to put them, relative to the repo", SKILLS_DIR)
  .option("--check", "exit 1 if a copy is missing or differs from this oncue's; write nothing")
  .action((o: { dir: string; check?: boolean }) => {
    const root = findRoot(process.cwd()) ?? fail("not in an oncue repo (no oncue.config.ts here or above); run `npx oncue init`");
    if (o.check) {
      const states = skillStates(root, o.dir);
      for (const s of states) console.log(`${padEnd(s.state, 8)} ${o.dir}/${s.name}`);
      process.exitCode = states.every((s) => s.state === "current") ? 0 : 1;
      return;
    }
    for (const f of installSkills(root, o.dir)) console.log(`wrote ${f}`);
  });

program
  .command("doctor")
  .description("check this machine and repo: Node, ffmpeg, cwebp, Chromium, narration runtime/keys; says how to fix each")
  .option("--json", "machine-readable findings, each with a `fix` command")
  .action(async (o: { json?: boolean }) => {
    const findings = await doctor();
    process.exitCode = findings.some((f) => !f.ok && !f.optional) ? 1 : 0;
    if (o.json) return console.log(JSON.stringify(findings, null, 2));
    for (const f of findings) {
      console.log(`${f.ok ? "ok     " : f.optional ? "skip   " : "MISSING"} ${padEnd(f.what, 22)} ${f.detail}`);
      if (!f.ok && f.fix) console.log(`        fix: ${f.fix}`);
    }
  });

const kokoro = program.command("kokoro").description("manage the local Kokoro ONNX voice runtime and model files");

kokoro
  .command("setup")
  .description("install the local Kokoro Python environment (via uv) and verified model-files-v1.1 weights")
  .option("--force", "reinstall the Python environment and re-download the model files")
  .option("--json", "machine-readable result")
  .action(async (o: { force?: boolean; json?: boolean }) => {
    const result = await setupKokoro({ force: o.force, log: o.json ? undefined : console.log });
    if (o.json) return console.log(JSON.stringify(result, null, 2));
    console.log(`kokoro ready in ${result.paths.dir}`);
  });

kokoro
  .command("status")
  .description("show whether uv, the Kokoro Python environment, and model files are installed")
  .option("--json", "machine-readable status")
  .action((o: { json?: boolean }) => {
    const s = kokoroStatus();
    process.exitCode = s.ready ? 0 : 1;
    if (o.json) return console.log(JSON.stringify(s, null, 2));
    console.log(`uv       ${s.uv ? "ok" : "MISSING"}`);
    console.log(`runtime  ${s.kokoroPackage ? "ok" : "MISSING"}  ${s.paths.python}`);
    console.log(`model    ${s.model ? "ok" : "MISSING"}  ${s.paths.model}`);
    console.log(`voices   ${s.voices ? "ok" : "MISSING"}  ${s.paths.voices}`);
  });

program
  .command("list")
  .description("every video, its status, and what's blocking it")
  .option("--json", "machine-readable")
  .action((o: { json?: boolean }) => {
    const ws = repo();
    if (o.json) {
      const out = ws.projects().map((p) => {
        const r = quickCheck(ws, p);
        return { folder: p.name, id: p.id, title: p.meta.title, visibility: p.meta.visibility, rendered: existsSync(p.output), errors: r.errors, warnings: r.warnings };
      });
      return console.log(JSON.stringify(out, null, 2));
    }
    console.log(`${padEnd("folder", 24)} ${padEnd("id", 18)} ${padEnd("vis", 8)} ${padEnd("render", 7)} status`);
    for (const p of ws.projects()) {
      const r = quickCheck(ws, p);
      let line = r.errors.length ? slice(r.errors[0]!.slice(r.errors[0]!.indexOf(": ") + 2), 0, 70) : "ok";
      if (p.meta.visibility === "preview" && !r.errors.length) line = slice(p.meta.previewReason ?? "", 0, 70);
      const vis = padEnd(String(p.meta.visibility ?? "?"), 8);
      console.log(`${padEnd(p.name, 24)} ${padEnd(p.id, 18)} ${vis} ${padEnd(existsSync(p.output) ? "yes" : "-", 7)} ${line}`);
    }
  });

program
  .command("new")
  .description("scaffold a video from the video template")
  .argument("<folder>", "folder name under projects/")
  .requiredOption("--id <id>", "video id (stable; the site's URL)")
  .requiredOption("--title <title>", "video title")
  .requiredOption("--track <track>", "track id from catalog/catalog.json")
  .action((folder: string, o: { id: string; title: string; track: string }) => {
    const ws = repo();
    const dst = newVideo(ws, { folder, ...o });
    console.log(`created ${rel(dst)}. Next: write narration.tsv, update build.ts cues to match, then ${cmd(`narrate ${folder}`)}.`);
  });

const videosCommand = (name: string, description: string) =>
  program.command(name).description(description).argument("[videos...]", "folders or ids").option("--all", "every video");

videosCommand("narrate", "(re)generate the narration take with the house voice (Kokoro runs locally; ElevenLabs needs ELEVENLABS_API_KEY)").action(async (videos: string[], o: { all?: boolean }) => {
  const ws = repo();
  for (const p of ws.resolve(videos, o.all)) {
    heading(p.name);
    await narrate(ws, p, { mode: "update" });
    for (const f of scanTails(p.lock)) console.log(`  ${f.segment}: sound after the aligned end (${pyFloat(f.from)}-${pyFloat(f.to)}s) -> ${f.verdict}`);
    console.log(`  locked take: ${rel(p.take)}. Listen to it before you commit it.`);
    try {
      await buildProject(ws, p, { mode: "frozen" });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      fail(
        `${p.name}: narration take was recorded and locked (${rel(p.take)}), but building ${rel(p.buildScript)} failed: ${msg}\n` +
          `Fix ${rel(p.buildScript)}, then run ${cmd(`build ${p.name}`)} (no need to re-narrate).`,
      );
    }
  }
});

videosCommand("build", "narration lock -> props (frozen: never calls the voice)").action(async (videos: string[], o: { all?: boolean }) => {
  const ws = repo();
  for (const p of ws.resolve(videos, o.all)) {
    heading(p.name);
    await buildProject(ws, p, { mode: "frozen" });
  }
});

videosCommand("render", "build + render + loudness + QA sheet + poster")
  .addOption(new Option("--workers <n>", "browser pages rendering in parallel").argParser(Number))
  .action(async (videos: string[], o: { all?: boolean; workers?: number }) => {
    const ws = repo();
    const done = [];
    for (const p of ws.resolve(videos, o.all)) {
      heading(p.name);
      await renderProject(ws, p, { renderer: rendererFor(ws, p), workers: o.workers });
      done.push(p);
    }
    heading("rendered");
    for (const p of done) console.log(`${padEnd(p.name, 24)} ${rel(p.output)}  QA: ${rel(join(p.qaDir, "sheet.png"))}`);
  });

videosCommand("poster", "just the poster (from the current props)").action(async (videos: string[], o: { all?: boolean }) => {
  const ws = repo();
  for (const p of ws.resolve(videos, o.all)) console.log(rel(await poster(p, rendererFor(ws, p))));
});

program
  .command("compare")
  .description("same video? (SSIM >= 0.999, identical audio, same length); exits 1 if not")
  .argument("<video>", "folder or id: compares its current render")
  .argument("<other>", "the MP4 (path or URL) to compare against: an accepted version, say")
  .option("--frames <dir>", "list visibly different frames and save side-by-sides to DIR")
  .action((video: string, other: string, o: { frames?: string }) => {
    const p = repo().resolve([video])[0]!;
    const against = home(other);
    const r = compare(p.output, against);
    let same = isSame(r);
    console.log(
      `SSIM ${r.ssim.toFixed(6)}  audio ${r.audioIdentical ? "identical" : "DIFFERENT"}  ` +
        `duration delta ${pyFloat(r.durationDelta)}s  ->  ${same ? "same video" : "DIFFERENT"}`,
    );
    if (o.frames) {
      const events = frameReport(p.output, against, o.frames);
      console.log(`${events.length} stretch(es) of visibly different frames (SSIM < 0.99). Top = this render, bottom = other:`);
      for (const e of events.slice(0, 8)) {
        console.log(`  ${e.time!.toFixed(2).padStart(7)}s  frames ${e.first}-${e.last}  worst SSIM ${e.ssim.toFixed(3)}  ${e.image}`);
      }
      same &&= events.length === 0;
    }
    process.exitCode = same ? 0 : 1;
  });

program
  .command("check")
  .description("metadata, narration locks, and the redaction gate; errors exit 1")
  .argument("[videos...]", "folders or ids (default: every video)")
  .option("--all", "the default when no videos are named")
  .option("--media", "also check renders (resolution, duration, loudness)")
  .option("--release", "also require recorded approvals for public videos")
  .option("--json", "machine-readable: {errors, warnings}")
  .action((videos: string[], o: { media?: boolean; release?: boolean; json?: boolean }) => {
    const ws = repo();
    const ps = ws.resolve(videos, videos.length === 0);
    const r = check(ws, ps, { media: o.media, release: o.release });
    process.exitCode = r.errors.length ? 1 : 0;
    if (o.json) return console.log(JSON.stringify({ videos: ps.length, errors: r.errors, warnings: r.warnings }, null, 2));
    for (const w of r.warnings) console.log(`warn   ${w}`);
    for (const e of r.errors) console.log(`ERROR  ${e}`);
    console.log(`\n${ps.length} video(s): ${r.errors.length} error(s), ${r.warnings.length} warning(s)`);
    process.exitCode = r.errors.length ? 1 : 0;
  });

program
  .command("registry")
  .description("update registry.json (what the site pulls); --accept approves renders")
  .option("--accept <videos...>", "approve these videos' current renders (folders or ids)", [])
  .option("--accept-all", "approve every video's current render")
  .option("--media-from <dir>", "accept <DIR>/videos/<id>.mp4 + <DIR>/posters/<id>.webp instead of renders")
  .option("--check", "fail if registry.json is stale (CI); writes nothing")
  .option("--note <text>", "why this version (recorded in the ledger)")
  .option("--same-as <dir>", "record that renders matching <DIR>'s (a checkout of sources known to produce the accepted versions) are current; no new versions")
  .action(async (o: { accept: string[]; acceptAll?: boolean; mediaFrom?: string; check?: boolean; note?: string; sameAs?: string }) => {
    const ws = repo();
    if (o.sameAs) {
      if (o.accept.length || o.acceptAll || o.mediaFrom || o.check) fail("--same-as doesn't combine with --accept, --accept-all, --media-from, or --check");
      for (const p of ws.projects()) await buildProject(ws, p, { mode: "frozen", log: () => {} });
      const { ledger, results } = sameAsCheck(ws, home(o.sameAs));
      const width = Math.max(0, ...results.map((r) => r.id.length));
      for (const r of results) {
        const ver = r.version ? `v${r.version}` : "-";
        const what = { recorded: `same as ${ver}: recorded`, current: `already current with ${ver}`, skipped: `skipped: ${r.reason}` }[r.outcome];
        console.log(`${r.id.padEnd(width)}  ${what}`);
      }
      const recorded = results.filter((r) => r.outcome === "recorded").length;
      if (recorded) {
        saveLedger(ledger, ws.paths.ledger);
        console.log(`\nrecorded ${recorded} in ${rel(ws.paths.ledger)} (no new versions). Commit it.`);
      } else console.log("\nnothing recorded");
      return;
    }
    const u = registry.update(ws, {
      accept: new Set(o.accept),
      acceptAll: o.acceptAll,
      mediaFrom: o.mediaFrom ? home(o.mediaFrom) : null,
      writeMedia: !o.check,
      note: o.note ?? null,
    });
    const next = registry.dumps(u.data);
    const old = existsSync(ws.paths.registry) ? readFileSync(ws.paths.registry, "utf8") : "";
    for (const i of u.pending) console.log(`pending  ${i}: render differs from the approved one (kept). Compare, then ${cmd(`registry --accept ${i}`)}.`);
    for (const i of u.unlisted) console.log(`unlisted ${i}: never approved, so not in the registry. ${cmd(`registry --accept ${i}`)} when it is.`);
    for (const i of u.removed) console.log(`removed  ${i}: no longer in catalog/catalog.json order`);
    if (o.check) {
      if (next !== old) fail(`registry.json is out of date with video.json/catalog. Run ${cmd("registry")} and commit it.`);
      console.log(`registry.json is up to date (${u.data.videos.length} videos)`);
      return;
    }
    if (next !== old) registry.writeRegistry(u.data, ws.paths.registry);
    saveLedger(u.ledger, ws.paths.ledger);
    const byId = new Map(u.data.videos.map((v) => [v.id, v]));
    for (const i of u.accepted) console.log(`accepted ${i}: v${byId.get(i)!.version}`);
    if (u.accepted.length) console.log(`next: ${cmd("deploy")}, then commit ${rel(ws.paths.registry)} and ${rel(ws.paths.ledger)}`);
    console.log(`${next !== old ? "wrote" : "unchanged"} registry.json (${u.data.videos.length} videos)`);
    const note = registry.missingMediaNote(ws, u.data, rel(ws.paths.media));
    if (note) console.log(note);
  });

program
  .command("approve")
  .description("record a sign-off in video.json and refresh registry.json")
  .argument("<video>", "folder or id")
  .argument("<kind>", "approval kind from config metadata.approvals")
  .requiredOption("--by <name>", "who gave the sign-off")
  .option("--note <text>", "context or scope of the sign-off")
  .option("--date <YYYY-MM-DD>", "date of the sign-off (default: today)")
  .option("--json", "machine-readable result")
  .action((video: string, kind: string, o: { by: string; note?: string; date?: string; json?: boolean }) => {
    const ws = repo();
    const r = approve(ws, video, kind, { by: o.by, note: o.note, date: o.date });
    if (o.json) return console.log(JSON.stringify(r, null, 2));
    console.log(`approved ${r.folder} (${r.kind}) by ${r.approval.by} on ${r.approval.date}`);
    if (r.registryUpdated) console.log(`updated ${rel(ws.paths.registry)} (hosted: ${r.hosted})`);
    if (r.remaining.length) console.log(`remaining sign-offs: ${r.remaining.join(", ")}`);
  });

program
  .command("deploy")
  .description("put hosted videos' accepted versions on the media host, then verify them")
  .option("--dry-run", "list what would be uploaded; needs no token")
  .action((o: { dryRun?: boolean }) => deploy(repo(), { dryRun: o.dryRun }));

program
  .command("status")
  .description("per video: version, and whether it needs re-render / accept / deploy")
  .option("--site", "also show which version the live site has (needs gh and config `site`)")
  .option("--no-build", "don't rebuild props first (source column may be stale)")
  .option("--check", "CI: fail if a hosted version isn't deployed")
  .option("--json", "machine-readable state per video")
  .action(async (o: { site?: boolean; build: boolean; check?: boolean; json?: boolean }) => {
    const ws = repo();
    const states = await status(ws, {
      log: o.json ? () => {} : undefined,
      site: o.site,
      check: o.check,
      rebuild:
        o.build && !o.check
          ? async () => {
              try {
                for (const p of ws.projects()) await buildProject(ws, p, { mode: "frozen", log: () => {} });
              } catch (e) {
                fail(`${cmd("build --all")} failed (${(e as Error).message}); fix it, or run ${cmd("status --no-build")}.`);
              }
            }
          : undefined,
    });
    if (o.json) console.log(JSON.stringify(states, null, 2));
  });

program
  .command("next")
  .description("what each video needs now, in plain words, and who does it (start here)")
  .argument("[videos...]", "folders or ids (default: every video)")
  .option("--json", "machine-readable steps, for agents")
  .option("--offline", "don't check the media store")
  .action(async (videos: string[], o: { json?: boolean; offline?: boolean }) => {
    const ws = repo();
    const ps = ws.resolve(videos, videos.length === 0);
    const buildErrors = new Map<string, string>();
    for (const p of ps) {
      // Rebuild only once the take is current (a build needs it), so the state below is fresh.
      if (p.build.voice !== undefined && !isValidVoice(p.build.voice)) continue;
      const { text, voice } = expectedNarration(ws, p);
      if (staleness(readLock(p.lock), text, voice, existsSync(p.take))) continue;
      try {
        await buildProject(ws, p, { mode: "frozen", log: () => {} });
      } catch (e) {
        buildErrors.set(p.id, (e as Error).message.split("\n")[0]!);
      }
    }
    const states = new Map((await assess(ws, { offline: o.offline })).map((s) => [s.id, s]));
    const reports = ps.map((p) => next(ws, p, states.get(p.id), buildErrors.get(p.id)));
    if (o.json) return console.log(JSON.stringify(reports, null, 2));
    console.log(reports.map(formatNext).join("\n\n"));
  });

program
  .command("review")
  .description("a review page for the person approving a video: the render, the script, words to listen for")
  .argument("<video>", "folder or id")
  .option("--no-open", "write the page without opening it")
  .action((video: string, o: { open: boolean }) => {
    const ws = repo();
    const page = writeReview(ws, ws.resolve([video])[0]!);
    console.log(`review page: ${rel(page)}`);
    if (o.open) openPath(page);
  });

const capture = program.command("capture").description("record real assets: CLI output in a TTY, 2x page captures");
const collect = (v: string, prev: string[]) => [...prev, v];

capture
  .command("cli")
  .description("run a command in a real TTY, with the replay server up for anything it calls; save its exact output")
  .requiredOption("--cwd <dir>", "where to run the command")
  .option("--scenario <file>", "replay server routes, for a command that calls a service (see `capture serve`)")
  .requiredOption("--out <file>", "where the output goes; with a scenario, requests go to <out>.requests.log")
  .requiredOption("--cmd <command>", "the command to run (bash -c)")
  .option("--answer <PROMPT=REPLY>", "type REPLY after PROMPT appears (repeatable)", collect, [])
  .option("--port <port>", "replay server port", "8787")
  .option("--env <KEY=VALUE>", "extra environment for the CLI (repeatable)", collect, [])
  .option("--timeout <seconds>", "give up after this long", Number, 60)
  .action(async (o: { cwd: string; scenario?: string; out: string; cmd: string; answer: string[]; port: string; env: string[]; timeout: number }) => {
    const { captureCli } = await import("../capture/cli.ts");
    const r = await captureCli({ ...o, answers: o.answer, timeoutMs: o.timeout * 1000 });
    console.log(r.text);
    console.log(`[exit ${r.exitCode}]${r.log ? ` requests logged to ${r.log}` : ""}`);
  });

capture
  .command("serve")
  .description("run the loopback replay server by hand (for a browser or a receiver); logs requests to stderr")
  .argument("<scenario>", "scenario.json: routes and canned responses")
  .argument("[port]", "port", "8787")
  .action(async (scenario: string, port: string) => {
    const { replayServer } = await import("../capture/cli.ts");
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, [replayServer(), resolve(scenario), port], { stdio: "inherit" });
    await new Promise<void>((r) => child.on("exit", () => r()));
  });

capture
  .command("fetch-preload")
  .description("print the path of the fetch() redirect preload, for NODE_OPTIONS=--import")
  .action(async () => {
    const { fetchPreload } = await import("../capture/cli.ts");
    console.log(fetchPreload());
  });

capture
  .command("page")
  .description("a region of a public page at 2x, with boxes for target strings (<out>.targets.json)")
  .argument("<url>")
  .argument("<out>", "PNG path")
  .option("--top-text <text>", "start just above this text")
  .option("--bottom-text <text>", "end at this text")
  .option("--height <px>", "CSS px when there's no bottom text", Number, 1400)
  .option("--clip-x <px>", "left edge, CSS px", Number, 300)
  .option("--clip-w <px>", "width, CSS px", Number, 880)
  .option("--target <text>", "box this string (repeatable)", collect, [])
  .option("--dark", "dark color scheme")
  .action(async (url: string, out: string, o: { topText?: string; bottomText?: string; height: number; clipX: number; clipW: number; target: string[]; dark?: boolean }) => {
    const { captureRegion } = await import("../capture/pages.ts");
    console.log(dumps(await captureRegion({ url, out, ...o, targets: o.target }), { indent: 1 }));
  });

capture
  .command("pages")
  .description("viewport captures of public pages from a spec file (see docs/capture.md)")
  .argument("<spec>", "spec.json")
  .action(async (spec: string) => {
    const { capturePages } = await import("../capture/pages.ts");
    await capturePages(spec);
  });

capture
  .command("browser-shot")
  .description("decode a browser-automation screenshot log (JSON with a base64 PNG) into a PNG")
  .argument("<log>")
  .argument("<out>", "PNG path")
  .action(async (log: string, out: string) => {
    const { saveBrowserShot } = await import("../capture/pages.ts");
    console.log(saveBrowserShot(log, out));
  });

try {
  await program.parseAsync();
} catch (e) {
  if (!(e instanceof OncueError)) throw e;
  console.error(e.message);
  process.exitCode = 1;
}
