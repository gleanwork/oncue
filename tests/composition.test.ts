/** Per-project `build.composition` and per-project `rendererFingerprint`. */
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { check } from "../src/checks/checks.ts";
import { compositionFor, rendererFor } from "../src/pipeline/render.ts";
import { dumps, update } from "../src/release/registry.ts";
import { sameAs } from "../src/release/same-as.ts";
import { assess } from "../src/release/status.ts";
import { rendererFingerprint, saveLedger, writeSidecar } from "../src/release/versions.ts";
import { bundle, explainerEntry } from "../src/render/page.ts";
import { Workspace } from "../src/workspace/workspace.ts";
import { exampleConfig, exampleRoot, tempDir, writeFile } from "./helpers.ts";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");

function setupRepo() {
  const root = join(tempDir(), "repo");
  cpSync(exampleRoot, root, { recursive: true, filter: (s) => !/[\\/](node_modules|renders|dist)([\\/]|$)/.test(s) });
  mkdirSync(join(root, "node_modules"));
  symlinkSync(pkg, join(root, "node_modules", "oncue"), "dir");
  for (const f of ["registry.json", "versions.json"]) rmSync(join(root, f), { force: true });
  return root;
}

function setComposition(root: string, folder: string, relComp: string) {
  const metaPath = join(root, "projects", folder, "video.json");
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
  meta.build = { ...((meta.build as Record<string, unknown>) ?? {}), composition: relComp };
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");
}

test("build.composition selects a per-project composition and bundles it", async () => {
  const root = setupRepo();
  const compRel = "review/composition/custom.tsx";
  const compAbs = writeFile(
    join(root, "projects/hello", compRel),
    'import React from "react";\nimport { useCurrentFrame } from "oncue/composition/runtime/index.tsx";\n' +
      "export default function Custom() { const f = useCurrentFrame(); return <div>project-custom-comp {f}</div>; }\n",
  );
  setComposition(root, "hello", compRel);

  const ws = new Workspace(root, exampleConfig);
  const hello = ws.projects().find((p) => p.name === "hello")!;
  const search = ws.projects().find((p) => p.name === "search-api")!;

  assert.equal(hello.composition, compAbs);
  assert.equal(search.composition, null);
  assert.equal(compositionFor(ws, hello), compAbs);
  assert.equal(compositionFor(ws, search), undefined);
  assert.equal(rendererFor(ws, hello).composition, compAbs);
  assert.equal(rendererFor(ws, search).composition, explainerEntry());

  const out = join(tempDir(), "bundle");
  await bundle(out, compositionFor(ws, hello));
  assert.match(readFileSync(join(out, "_render", "bundle.js"), "utf8"), /project-custom-comp/);
});

test("rendererFingerprint hashes build.composition per project without affecting other projects", async () => {
  const root = setupRepo();
  const compRel = "review/composition/custom.tsx";
  const compAbs = writeFile(join(root, "projects/hello", compRel), "export default () => null;\n");
  setComposition(root, "hello", compRel);

  const ws = new Workspace(root, exampleConfig);
  const hello = ws.projects().find((p) => p.name === "hello")!;
  const search = ws.projects().find((p) => p.name === "search-api")!;

  const baseFp = rendererFingerprint(ws);
  assert.equal(rendererFingerprint(ws, search), baseFp);
  const helloFp1 = rendererFingerprint(ws, hello);
  assert.notEqual(helloFp1, baseFp);

  // Accept both videos with sidecars recording their per-project fingerprints.
  for (const p of [hello, search]) {
    writeFile(p.propsPath, `{"id":"${p.id}"}`);
    writeFile(p.output, `mp4-${p.id}`);
    writeFile(p.poster, `webp-${p.id}`);
    writeSidecar(ws, p);
  }
  const u = update(ws, { acceptAll: true, duration: () => 30, transcript: () => ["Line."] });
  writeFileSync(ws.paths.registry, dumps(u.data));
  saveLedger(u.ledger, ws.paths.ledger);

  const before = new Map((await assess(ws, { offline: true })).map((s) => [s.id, s]));
  assert.equal(before.get("hello")!.source, "up-to-date");
  assert.equal(before.get("search-api")!.source, "up-to-date");

  // Mutating hello's custom composition invalidates only hello's renderer fingerprint.
  writeFileSync(compAbs, "export default () => 'v2';\n");
  assert.notEqual(rendererFingerprint(ws, hello), helloFp1);
  assert.equal(rendererFingerprint(ws, search), baseFp);

  const after = new Map((await assess(ws, { offline: true })).map((s) => [s.id, s]));
  assert.equal(after.get("hello")!.source, "re-render");
  assert.deepEqual(after.get("hello")!.changed, ["renderer"]);
  assert.equal(after.get("search-api")!.source, "up-to-date");

  // sameAs also compares per-project fingerprints cleanly.
  const old = join(tempDir(), "old");
  for (const p of [hello, search]) {
    const at = (f: string) => join(old, relative(root, f));
    writeFile(at(p.output), readFileSync(p.output));
    writeFile(at(p.poster), readFileSync(p.poster));
    writeFile(at(p.sidecar), readFileSync(p.sidecar));
  }
  writeSidecar(ws, hello);
  const res = sameAs(ws, old);
  assert.equal(res.results.find((r) => r.id === "hello")!.outcome, "recorded");
  assert.equal(res.results.find((r) => r.id === "search-api")!.outcome, "current");
});

test("build.composition directly inside the project dir hashes only that file, not renders/", () => {
  const root = setupRepo();
  writeFile(join(root, "projects/hello/custom.tsx"), "export default () => null;\n");
  setComposition(root, "hello", "custom.tsx");

  const ws = new Workspace(root, exampleConfig);
  const hello = ws.projects().find((p) => p.name === "hello")!;
  const before = rendererFingerprint(ws, hello);
  writeFile(hello.output, "big mp4 render bytes");
  assert.equal(rendererFingerprint(ws, hello), before);
});

test("missing, directory, and non-string build.composition fail check without crashing", () => {
  const root = setupRepo();
  setComposition(root, "hello", "review/composition/missing.tsx");
  const ws = new Workspace(root, exampleConfig);
  const hello = ws.projects().find((p) => p.name === "hello")!;
  const r = check(ws, [hello]);
  assert.ok(r.errors.some((e) => /build\.composition not found/.test(e)));

  // Directory directly inside project dir fails check and does not crash rendererFingerprint.
  mkdirSync(join(root, "projects/hello/compdir"), { recursive: true });
  setComposition(root, "hello", "compdir");
  const wsDir = new Workspace(root, exampleConfig);
  const helloDir = wsDir.projects().find((p) => p.name === "hello")!;
  assert.ok(check(wsDir, [helloDir]).errors.some((e) => /build\.composition not found/.test(e)));
  assert.equal(typeof rendererFingerprint(wsDir, helloDir), "string");

  // Non-string build.composition fails check cleanly.
  const metaPath = join(root, "projects/hello/video.json");
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
  meta.build = { composition: 123 };
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");
  const wsNum = new Workspace(root, exampleConfig);
  const helloNum = wsNum.projects().find((p) => p.name === "hello")!;
  assert.equal(helloNum.composition, null);
  assert.ok(check(wsNum, [helloNum]).errors.some((e) => /build\.composition not found/.test(e)));
});
