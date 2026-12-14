/** `approve`: validates sign-off kind, stamps YYYY-MM-DD in video.json, and refreshes registry.json. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { OncueError } from "../src/core/errors.ts";
import { approve } from "../src/release/approve.ts";
import { dumps, loadRegistry, update } from "../src/release/registry.ts";
import { saveLedger } from "../src/release/versions.ts";
import type { VideoMeta } from "../src/workspace/types.ts";
import { Workspace } from "../src/workspace/workspace.ts";
import { exampleConfig, exampleRoot, tempDir, writeFile } from "./helpers.ts";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = join(pkg, "src", "cli", "main.ts");

function setupRepo({ withRegistry = true } = {}) {
  const root = join(tempDir(), "repo");
  cpSync(exampleRoot, root, { recursive: true, filter: (s) => !/[\\/](node_modules|renders|dist)([\\/]|$)/.test(s) });
  mkdirSync(join(root, "node_modules"));
  symlinkSync(pkg, join(root, "node_modules", "oncue"), "dir");
  for (const f of ["registry.json", "versions.json"]) rmSync(join(root, f), { force: true });
  const ws = new Workspace(root, exampleConfig);
  if (withRegistry) {
    for (const p of ws.projects()) {
      writeFile(p.output, `mp4-${p.id}`);
      writeFile(p.poster, `webp-${p.id}`);
    }
    const u = update(ws, { acceptAll: true, duration: () => 30, transcript: () => ["Line."] });
    writeFileSync(ws.paths.registry, dumps(u.data));
    saveLedger(u.ledger, ws.paths.ledger);
  }
  return { root, ws };
}

test("records a sign-off in video.json and flips hosted in registry.json", () => {
  const { root, ws } = setupRepo();
  assert.equal(loadRegistry(ws.paths.registry)!.videos.find((v) => v.id === "search-api")!.hosted, false);

  const res = approve(ws, "search-api", "legal", { by: "Ada Lovelace", note: "Cleared for public docs", date: "2026-12-14" });
  assert.deepEqual(res, {
    id: "search-api",
    folder: "search-api",
    kind: "legal",
    approval: { by: "Ada Lovelace", date: "2026-12-14", note: "Cleared for public docs" },
    hosted: true,
    remaining: ["product"],
    registryUpdated: true,
  });

  const meta = JSON.parse(readFileSync(join(root, "projects/search-api/video.json"), "utf8")) as VideoMeta;
  assert.deepEqual(meta.approvals, {
    product: null,
    legal: { by: "Ada Lovelace", date: "2026-12-14", note: "Cleared for public docs" },
  });
  assert.equal(loadRegistry(ws.paths.registry)!.videos.find((v) => v.id === "search-api")!.hosted, true);
});

test("defaults date to YYYY-MM-DD and omits note when not given", () => {
  const { root, ws } = setupRepo({ withRegistry: false });
  const res = approve(ws, "hello", "product", { by: "Grace Hopper" });
  assert.match(res.approval.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal("note" in res.approval, false);
  assert.deepEqual(res.remaining, []);
  assert.equal(res.registryUpdated, false);
  assert.equal(existsSync(ws.paths.registry), false);

  const meta = JSON.parse(readFileSync(join(root, "projects/hello/video.json"), "utf8")) as VideoMeta;
  assert.deepEqual(meta.approvals.product, { by: "Grace Hopper", date: res.approval.date });
});

test("rejects unknown approval kinds, prototype keys, blank --by, and invalid dates", () => {
  const { ws } = setupRepo({ withRegistry: false });
  for (const kind of ["marketing", "toString", "constructor"]) {
    assert.throws(() => approve(ws, "hello", kind, { by: "Ada" }), (e: Error) => {
      return e instanceof OncueError && new RegExp(`unknown approval kind '${kind}'; use product, legal`).test(e.message);
    });
  }
  assert.throws(() => approve(ws, "hello", "product", { by: "   " }), /--by must not be empty/);
  assert.throws(() => approve(ws, "hello", "product", { by: "Ada", date: "12/14/2026" }), /must be YYYY-MM-DD/);
});

test("CLI approve command supports --json and updates video.json and registry.json", () => {
  const { root, ws } = setupRepo();
  const stdout = execFileSync(
    process.execPath,
    ["--conditions=oncue-source", cliPath, "approve", "search-api", "legal", "--by", "Ada", "--note", "OK", "--date", "2026-12-14", "--json"],
    { cwd: root, encoding: "utf8" },
  );
  const parsed = JSON.parse(stdout) as { id: string; kind: string; hosted: boolean; registryUpdated: boolean };
  assert.deepEqual({ id: parsed.id, kind: parsed.kind, hosted: parsed.hosted, registryUpdated: parsed.registryUpdated }, {
    id: "search-api",
    kind: "legal",
    hosted: true,
    registryUpdated: true,
  });
  assert.equal(loadRegistry(ws.paths.registry)!.videos.find((v) => v.id === "search-api")!.hosted, true);
});
