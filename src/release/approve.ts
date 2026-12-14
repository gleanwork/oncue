/**
 * `approve`: record a sign-off in a project's video.json and refresh registry.json.
 *
 * Validates the sign-off kind against config `metadata.approvals`, stamps YYYY-MM-DD, writes
 * video.json, and updates registry.json when it exists so `hosted` reflects the new approval.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../core/errors.ts";
import { dumps as jsonDumps, readJson } from "../core/json.ts";
import { pyRepr } from "../core/text.ts";
import type { VideoMeta } from "../workspace/types.ts";
import type { Workspace } from "../workspace/workspace.ts";
import { dumps as registryDumps, heldBy, update, writeRegistry } from "./registry.ts";

const today = () => new Date().toLocaleDateString("sv-SE");
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface ApproveOptions {
  by: string;
  note?: string;
  date?: string;
}

export type ApprovalRecord = {
  by: string;
  date: string;
  note?: string;
};

export interface ApproveResult {
  id: string;
  folder: string;
  kind: string;
  approval: ApprovalRecord;
  hosted: boolean;
  remaining: string[];
  registryUpdated: boolean;
}

export function approve(ws: Workspace, video: string, kind: string, opts: ApproveOptions): ApproveResult {
  const p = ws.resolve([video])[0]!;
  const kinds = ws.config.metadata.approvals;
  const known = Object.keys(kinds);
  if (!Object.hasOwn(kinds, kind)) {
    fail(`unknown approval kind ${pyRepr(kind)}; use ${known.join(", ") || "none (the config lists no sign-offs)"}`);
  }
  const by = opts.by.trim();
  if (!by) fail("--by must not be empty");
  const date = opts.date ?? today();
  if (!DATE_RE.test(date)) fail(`date ${pyRepr(date)} must be YYYY-MM-DD`);
  const note = opts.note?.trim();
  const record: ApprovalRecord = note ? { by, date, note } : { by, date };

  const metaPath = join(p.dir, "video.json");
  const meta = readJson<VideoMeta>(metaPath);
  const approvals = { ...(meta.approvals ?? {}), [kind]: record };
  const updated: VideoMeta = { ...meta, approvals };
  writeFileSync(metaPath, jsonDumps(updated, { indent: 2, ensureAscii: false }) + "\n");
  p.meta = updated;

  let registryUpdated = false;
  if (existsSync(ws.paths.registry)) {
    const u = update(ws, { writeMedia: false });
    const next = registryDumps(u.data);
    const old = readFileSync(ws.paths.registry, "utf8");
    if (next !== old) {
      writeRegistry(u.data, ws.paths.registry);
      registryUpdated = true;
    }
  }

  const required = known.filter((k) => kinds[k]!.required);
  const remaining = [...new Set([...required, ...Object.keys(approvals)])].filter((k) => !approvals[k]).sort();
  return {
    id: p.id,
    folder: p.name,
    kind,
    approval: record,
    hosted: heldBy(updated, kinds).length === 0,
    remaining,
    registryUpdated,
  };
}
