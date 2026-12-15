/** The redaction gate and the release rules. */
import assert from "node:assert/strict";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { check, checkRelease, Report, scanText } from "../src/checks/checks.ts";
import type { VideoMeta } from "../src/workspace/types.ts";
import { Workspace } from "../src/workspace/workspace.ts";
import { exampleConfig, exampleRoot, tempDir, writeFile } from "./helpers.ts";

const rules = exampleConfig.checks.redact;
const scan = (rel: string, text: string) => {
  const r = new Report();
  scanText(rel, text, r, rules);
  return r.errors;
};

test("placeholders and the demo tenant pass", () => {
  assert.deepEqual(scan("capture/x.txt", "https://{tenant}.acme-cloud.dev/mcp and https://demo.acme-cloud.dev"), []);
  assert.deepEqual(scan("capture/x.txt", "redirect=https%3A%2F%2F{tenant}.acme-cloud.dev%2Fcb"), []);
});

test("a real tenant host fails in data, but not in provenance notes", () => {
  assert.equal(scan("capture/x.txt", "https://bigco.acme-cloud.dev/api").length, 1);
  assert.match(scan("capture/x.txt", "https://bigco.acme-cloud.dev/api")[0]!, /bigco\.acme-cloud\.dev/);
  assert.deepEqual(scan("build.ts", "// captured on bigco.acme-cloud.dev"), []);
});

test("a rule can cover notes too", () => {
  const r = new Report();
  scanText("build.ts", "ACME-1234", r, [{ pattern: /ACME-\d+/, dataFilesOnly: false, message: (f) => `ticket ${f.join(", ")}` }]);
  assert.deepEqual(r.errors, ["build.ts: ticket ACME-1234"]);
});

test("without rules, only secrets are checked", () => {
  const r = new Report();
  scanText("capture/x.txt", "https://bigco.acme-cloud.dev/api", r);
  assert.deepEqual(r.errors, []);
});

test("credentials fail everywhere, notes included", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  for (const text of [
    jwt,
    "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456",
    '"access_token": "abcdefghijklmnop"',
    "-----BEGIN RSA PRIVATE KEY-----",
    "xi-api-key: abcdefghijklmnopqrstuvwxyz",
  ]) {
    assert.ok(scan("build.ts", text).length, text);
  }
});

test("raw agent sessions fail", () => {
  assert.ok(scan("capture/s.jsonl", '{"type":"system","subtype":"hook_started","session_id":"x"}').length);
});

test("a search cursor is not a JWT", () => {
  // Search cursors are base64 JSON ("eyJ...") without the three-part JWT shape.
  assert.deepEqual(scan("capture/s.jsonl", 'cursor="eyJSZXN1bHRTdGFydCI6NTAsIlJhbmRvbUNhY2hlS2V5IjoiMzc5"'), []);
});

test("the release gate needs every required and every listed sign-off", () => {
  const errors = (approvals: Record<string, unknown>) => {
    const r = new Report();
    checkRelease({ name: "x", meta: { visibility: "public", approvals } as unknown as VideoMeta }, exampleConfig.metadata.approvals, r);
    return r.errors.join(" ");
  };
  const ok = { by: "x", date: "2026-10-06" };
  assert.equal(errors({ product: ok }), "");
  assert.match(errors({}), /product/);
  assert.match(errors({ product: ok, legal: null }), /legal/);
  assert.match(errors({ product: ok, marketing: ok }), /unknown approvals/);
});

test("scanFiles fails on binary Git LFS pointers", () => {
  const root = join(tempDir(), "repo");
  cpSync(exampleRoot, root, { recursive: true, filter: (s) => !/[\\/](node_modules|renders|dist)([\\/]|$)/.test(s) });
  writeFile(join(root, "projects/hello/capture/screen.png"), "version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 123\n");
  const ws = new Workspace(root, exampleConfig);
  const p = ws.projects().find((x) => x.name === "hello")!;
  const r = check(ws, [p]);
  assert.ok(r.errors.some((e) => e.includes("projects/hello/capture/screen.png") && /git lfs pull/.test(e)));
});

test("check fails on untouched scaffold placeholders from the workspace video template", () => {
  const root = join(tempDir(), "repo");
  cpSync(exampleRoot, root, { recursive: true, filter: (s) => !/[\\/](node_modules|renders|dist)([\\/]|$)/.test(s) });

  // Custom repo template (like glean-developer-videos) overrides placeholder strings.
  const tplDir = join(root, "templates/video");
  writeFile(
    join(tplDir, "video.json"),
    JSON.stringify({
      summary: "Custom template summary placeholder.",
      related: { doc: "/custom/placeholder/doc", docLabel: "Custom Doc Label" },
    }),
  );
  writeFile(
    join(tplDir, "STORYBOARD.md"),
    [
      "# Title",
      "",
      "**Build:** `npx oncue render <folder>`",
      "**Attaches to:** the custom site page in video.json `related.doc`",
      "",
      "| Scene | Visual | Real or illustrative |",
      "|---|---|---|",
      "| s1 | Title card | Stylized |",
      "| s2 | ... | **Real** (`capture/...`, captured YYYY-MM-DD from ...) |",
      "",
      "## Claims",
      "",
      "- ...",
      "",
    ].join("\n"),
  );

  const ws = new Workspace(root, { ...exampleConfig, paths: { ...exampleConfig.paths, videoTemplate: "templates/video" } });
  const hello = () => ws.projects().find((x) => x.name === "hello")!;
  // Existing non-placeholder project still passes, even with standard table rows and ## Claims heading.
  assert.deepEqual(check(ws, [hello()]).errors, []);

  // Each video.json placeholder trips check individually.
  const metaPath = join(root, "projects/hello/video.json");
  const origMeta = readFileSync(metaPath, "utf8");
  for (const [patch, pat] of [
    [{ summary: "Custom template summary placeholder." }, /summary still has the template placeholder/],
    [{ related: { doc: "/custom/placeholder/doc", docLabel: "Real label" } }, /related\.doc still has the template placeholder/],
    [{ related: { doc: "/real/doc", docLabel: "Custom Doc Label" } }, /related\.docLabel still has the template placeholder/],
  ] as const) {
    const m = { ...JSON.parse(origMeta), ...patch };
    writeFileSync(metaPath, JSON.stringify(m, null, 2) + "\n");
    const r = check(ws, [hello()]);
    assert.ok(r.errors.some((e) => pat.test(e)), `expected ${pat} in ${JSON.stringify(r.errors)}`);
  }
  writeFileSync(metaPath, origMeta);

  // Partial STORYBOARD.md placeholder (only `- ...` left behind) still trips check.
  const sbPath = join(root, "projects/hello/STORYBOARD.md");
  writeFileSync(sbPath, "# Real Title\n\n## Claims\n\n- ...\n");
  assert.ok(check(ws, [hello()]).errors.some((e) => /STORYBOARD\.md still has untouched template placeholder/.test(e)));
});

test("custom STORYBOARD.md template with __FOLDER__/__TITLE__ and kept boilerplate passes once completed", () => {
  const root = join(tempDir(), "repo");
  cpSync(exampleRoot, root, { recursive: true, filter: (s) => !/[\\/](node_modules|renders|dist)([\\/]|$)/.test(s) });

  const tplDir = join(root, "templates/video");
  writeFile(
    join(tplDir, "STORYBOARD.md"),
    [
      "# __TITLE__",
      "",
      "**Build:** `npx oncue render __FOLDER__`",
      "---",
      "## Claims",
      "",
      "- ...",
      "",
      "## Captures",
      "",
      "No captures.",
      "",
    ].join("\n"),
  );

  const ws = new Workspace(root, { ...exampleConfig, paths: { ...exampleConfig.paths, videoTemplate: "templates/video" } });
  const hello = () => ws.projects().find((x) => x.name === "hello")!;
  const sbPath = join(root, "projects/hello/STORYBOARD.md");

  // Exact substituted template (still containing `- ...`) fails check.
  writeFileSync(
    sbPath,
    "# Acme in one minute\n\n**Build:** `npx oncue render hello`\n---\n## Claims\n\n- ...\n\n## Captures\n\nNo captures.\n",
  );
  assert.ok(check(ws, [hello()]).errors.some((e) => /STORYBOARD\.md still has untouched template placeholder/.test(e)));

  // Replacing `- ...` while keeping substituted lines and boilerplate (`---`, `No captures.`) passes.
  writeFileSync(
    sbPath,
    "# Acme in one minute\n\n**Build:** `npx oncue render hello`\n---\n## Claims\n\n- Verified against Acme docs.\n\n## Captures\n\nNo captures.\n",
  );
  assert.deepEqual(check(ws, [hello()]).errors, []);
});
