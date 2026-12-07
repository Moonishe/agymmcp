import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

export const MAX_SNAPSHOT_FILE_BYTES = 512 * 1024;
export const MAX_SESSION_SNAPSHOT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_DIFF_CHAIN = 4;

export function getMaxDiffChain() {
  const raw = (process.env.EXTERNAL_MODELS_MAX_DIFF_CHAIN || "").trim();
  if (raw === "") return DEFAULT_MAX_DIFF_CHAIN;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : DEFAULT_MAX_DIFF_CHAIN;
}

export function normalizeLf(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function sha256Text(text) {
  return crypto.createHash("sha256").update(normalizeLf(text), "utf8").digest("hex");
}

function splitNormalizedLines(normText) {
  if (normText === "") return [];
  return normText.split("\n");
}

/**
 * Bounded Myers O(ND) diff on string arrays `a` and `b`.
 * Returns null if edit distance exceeds `maxOps`, otherwise an array of ops:
 *   { type: "equal" | "delete" | "insert", oldIdx?, newIdx? }
 */
function myersDiff(a, b, maxOps) {
  const N = a.length;
  const M = b.length;
  if (N === 0 && M === 0) return [];
  if (N === 0) {
    if (M > maxOps) return null;
    const ops = [];
    for (let j = 0; j < M; j += 1) ops.push({ type: "insert", newIdx: j });
    return ops;
  }
  if (M === 0) {
    if (N > maxOps) return null;
    const ops = [];
    for (let i = 0; i < N; i += 1) ops.push({ type: "delete", oldIdx: i });
    return ops;
  }

  const maxD = Math.min(maxOps, N + M);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d += 1) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
        x = v[k + 1 + offset];
      } else {
        x = v[k - 1 + offset] + 1;
      }
      let y = x - k;
      while (x < N && y < M && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[k + offset] = x;
      if (x >= N && y >= M) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
  }

  if (foundD === -1) return null;

  const revOps = [];
  let x = N;
  let y = M;
  for (let d = foundD; d > 0; d -= 1) {
    const prevV = trace[d];
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && prevV[k - 1 + d] < prevV[k + 1 + d])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prevV[prevK + d];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      revOps.push({ type: "equal", oldIdx: x - 1, newIdx: y - 1 });
      x -= 1;
      y -= 1;
    }
    if (x === prevX) {
      revOps.push({ type: "insert", newIdx: y - 1 });
      y -= 1;
    } else {
      revOps.push({ type: "delete", oldIdx: x - 1 });
      x -= 1;
    }
  }
  while (x > 0 && y > 0) {
    revOps.push({ type: "equal", oldIdx: x - 1, newIdx: y - 1 });
    x -= 1;
    y -= 1;
  }
  revOps.reverse();
  return revOps;
}

/**
 * Computes a unified diff with real 1-based line numbers.
 * opts: { contextLines = 3, lineOffset = 1, oldLineOffset, newLineOffset, maxOps }
 */
export function computeUnifiedDiff(oldText, newText, opts = {}) {
  const contextLines = Number.isInteger(opts.contextLines) && opts.contextLines >= 0 ? opts.contextLines : 3;
  const lineOffset = Number.isInteger(opts.lineOffset) && opts.lineOffset >= 1 ? opts.lineOffset : 1;
  const oldLineOffset = Number.isInteger(opts.oldLineOffset) && opts.oldLineOffset >= 1 ? opts.oldLineOffset : lineOffset;
  const newLineOffset = Number.isInteger(opts.newLineOffset) && opts.newLineOffset >= 1 ? opts.newLineOffset : lineOffset;

  const normOld = normalizeLf(oldText);
  const normNew = normalizeLf(newText);
  const oldLines = splitNormalizedLines(normOld);
  const newLines = splitNormalizedLines(normNew);

  if (oldLines.length === 0 || newLines.length === 0) {
    return {
      identical: oldLines.length === 0 && newLines.length === 0,
      fallback: "empty_file",
      hunks: [],
      hunkCount: 0,
      added: newLines.length,
      removed: oldLines.length,
      changedRatio: 1,
      diffText: "",
    };
  }

  // O(N) common prefix/suffix trim
  const minLen = Math.min(oldLines.length, newLines.length);
  let prefixLen = 0;
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1;
  }
  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  if (prefixLen + suffixLen === oldLines.length && prefixLen + suffixLen === newLines.length) {
    return {
      identical: true,
      fallback: null,
      hunks: [],
      hunkCount: 0,
      added: 0,
      removed: 0,
      changedRatio: 0,
      diffText: "",
    };
  }

  const midOld = oldLines.slice(prefixLen, oldLines.length - suffixLen);
  const midNew = newLines.slice(prefixLen, newLines.length - suffixLen);
  const totalLines = Math.max(oldLines.length, newLines.length);
  const defaultMaxOps = Math.min(2000, Math.max(2, Math.ceil(totalLines * 0.65)));
  const maxOps = Number.isInteger(opts.maxOps) && opts.maxOps > 0 ? opts.maxOps : defaultMaxOps;

  const midOps = myersDiff(midOld, midNew, maxOps);
  if (!midOps) {
    return {
      identical: false,
      fallback: "too_many_edits",
      hunks: [],
      hunkCount: 0,
      added: 0,
      removed: 0,
      changedRatio: 1,
      diffText: "",
    };
  }

  // Convert middle ops into contiguous edit blocks anchored in full-file 0-based coordinates.
  // Each edit block covers [oldStart, oldEnd) and [newStart, newEnd) plus its raw diff lines.
  const editBlocks = [];
  let curBlock = null;
  let curOld = prefixLen;
  let curNew = prefixLen;

  for (const op of midOps) {
    if (op.type === "equal") {
      if (curBlock) {
        editBlocks.push(curBlock);
        curBlock = null;
      }
      curOld += 1;
      curNew += 1;
    } else {
      if (!curBlock) {
        curBlock = {
          oldStart: curOld,
          oldEnd: curOld,
          newStart: curNew,
          newEnd: curNew,
          lines: [],
          added: 0,
          removed: 0,
        };
      }
      if (op.type === "delete") {
        curBlock.lines.push(`-${oldLines[curOld]}`);
        curBlock.oldEnd += 1;
        curBlock.removed += 1;
        curOld += 1;
      } else {
        curBlock.lines.push(`+${newLines[curNew]}`);
        curBlock.newEnd += 1;
        curBlock.added += 1;
        curNew += 1;
      }
    }
  }
  if (curBlock) editBlocks.push(curBlock);

  // Group edit blocks into unified hunks, merging blocks separated by <= 2 * contextLines unchanged lines.
  const maxGap = contextLines * 2;
  const groups = [];
  for (const blk of editBlocks) {
    const prevGroup = groups[groups.length - 1];
    if (prevGroup) {
      const prevLast = prevGroup[prevGroup.length - 1];
      const gapOld = blk.oldStart - prevLast.oldEnd;
      if (gapOld <= maxGap) {
        prevGroup.push(blk);
        continue;
      }
    }
    groups.push([blk]);
  }

  const hunks = [];
  const hunkTexts = [];
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const group of groups) {
    const first = group[0];
    const last = group[group.length - 1];
    const hOldStart = Math.max(0, first.oldStart - contextLines);
    const hOldEnd = Math.min(oldLines.length, last.oldEnd + contextLines);
    const hNewStart = Math.max(0, first.newStart - contextLines);
    const hNewEnd = Math.min(newLines.length, last.newEnd + contextLines);

    const bodyLines = [];
    // Leading context
    for (let i = hOldStart; i < first.oldStart; i += 1) {
      bodyLines.push(` ${oldLines[i]}`);
    }
    for (let g = 0; g < group.length; g += 1) {
      const blk = group[g];
      if (g > 0) {
        const prev = group[g - 1];
        for (let i = prev.oldEnd; i < blk.oldStart; i += 1) {
          bodyLines.push(` ${oldLines[i]}`);
        }
      }
      for (const l of blk.lines) bodyLines.push(l);
      totalAdded += blk.added;
      totalRemoved += blk.removed;
    }
    // Trailing context
    for (let i = last.oldEnd; i < hOldEnd; i += 1) {
      bodyLines.push(` ${oldLines[i]}`);
    }

    const oldCount = hOldEnd - hOldStart;
    const newCount = hNewEnd - hNewStart;
    const headerOldStart = oldCount === 0 ? Math.max(0, oldLineOffset + hOldStart - 1) : oldLineOffset + hOldStart;
    const headerNewStart = newCount === 0 ? Math.max(0, newLineOffset + hNewStart - 1) : newLineOffset + hNewStart;
    const header = `@@ -${headerOldStart},${oldCount} +${headerNewStart},${newCount} @@`;

    hunks.push({
      oldStart: headerOldStart,
      oldCount,
      newStart: headerNewStart,
      newCount,
      header,
      lines: bodyLines,
    });
    hunkTexts.push(`${header}\n${bodyLines.join("\n")}`);
  }

  const changedRatio = (totalAdded + totalRemoved) / Math.max(1, oldLines.length + newLines.length);
  return {
    identical: false,
    fallback: null,
    hunks,
    hunkCount: hunks.length,
    added: totalAdded,
    removed: totalRemoved,
    changedRatio,
    diffText: hunkTexts.join("\n"),
  };
}

export function formatDiffBlock({ labelPath, range = null, totalLines, diffResult }) {
  const { added, removed, hunkCount, diffText } = diffResult;
  const header = range
    ? `=== FILE: ${labelPath} (lines ${range.start}-${range.end} of ${totalLines}, UPDATED since earlier turn, unified diff: +${added}/-${removed} lines) ===`
    : `=== FILE: ${labelPath} (UPDATED since earlier turn, unified diff: +${added}/-${removed} lines, ${hunkCount} ${hunkCount === 1 ? "hunk" : "hunks"}; ${totalLines} lines total) ===`;
  return `${header}\n--- a/${labelPath} (earlier in session)\n+++ b/${labelPath} (current on disk)\n${diffText}\n=== END FILE ===`;
}

export function shouldFallbackToFull({
  hasBaseline = false,
  diffResult = null,
  diffBlockBytes = 0,
  fullBlockBytes = 0,
  currentBytes = 0,
  oldLines = 0,
  newLines = 0,
  diffChainLen = 0,
  maxDiffChain = getMaxDiffChain(),
} = {}) {
  if (!hasBaseline) return { fallback: true, reason: "no_baseline" };
  if (oldLines === 0 || newLines === 0) return { fallback: true, reason: "empty_file" };
  if (!diffResult || diffResult.fallback) {
    return { fallback: true, reason: diffResult?.fallback || "no_diff" };
  }
  if (maxDiffChain <= 0 || diffChainLen >= maxDiffChain) {
    return { fallback: true, reason: "diff_chain_limit" };
  }
  if (fullBlockBytes > 0 && diffBlockBytes >= fullBlockBytes * 0.6) {
    return { fallback: true, reason: "diff_too_large" };
  }
  if ((currentBytes <= 1024 || newLines <= 20) && fullBlockBytes > 0 && diffBlockBytes >= fullBlockBytes * 0.5) {
    return { fallback: true, reason: "small_file" };
  }
  if ((diffResult.hunkCount > 12 && diffResult.changedRatio > 0.35) || diffResult.hunkCount > 25) {
    return { fallback: true, reason: "too_fragmented" };
  }
  return { fallback: false, reason: null };
}

export function snapshotFilePath(sessionsDir, sessionId) {
  const baseDir = path.resolve(sessionsDir);
  const fp = path.resolve(baseDir, `${sessionId}.snap.json.gz`);
  if (!fp.startsWith(baseDir + path.sep)) {
    throw new Error(`Invalid session_id path traversal for snapshot: "${sessionId}"`);
  }
  return fp;
}

export async function readSessionSnapshots(sessionsDir, sessionId) {
  try {
    const fp = snapshotFilePath(sessionsDir, sessionId);
    const compressed = await fsp.readFile(fp);
    const raw = (await gunzipAsync(compressed)).toString("utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof k === "string" && k && typeof v === "string") {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export async function deleteSessionSnapshots(sessionsDir, sessionId) {
  try {
    const fp = snapshotFilePath(sessionsDir, sessionId);
    await fsp.unlink(fp);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      // ignore best-effort cleanup errors
    }
  }
}

/**
 * Atomically writes gzipped snapshots with per-file (512 KB) and per-session (4 MB) LRU limits.
 * Key insertion order represents LRU order (oldest first, newest last).
 * If activeKeys (Set<string>) is provided, unreferenced keys are removed first.
 * Returns the Set of snapshotKeys that survived eviction.
 */
export async function writeSessionSnapshots(sessionsDir, sessionId, snapshotsObj, activeKeys = null) {
  const fp = snapshotFilePath(sessionsDir, sessionId);
  const entries = [];
  if (snapshotsObj && typeof snapshotsObj === "object") {
    for (const [k, v] of Object.entries(snapshotsObj)) {
      if (typeof k !== "string" || !k || typeof v !== "string") continue;
      if (activeKeys instanceof Set && !activeKeys.has(k)) continue;
      const bytes = Buffer.byteLength(v, "utf8");
      if (bytes > MAX_SNAPSHOT_FILE_BYTES) continue;
      entries.push([k, v, bytes]);
    }
  }

  let totalBytes = entries.reduce((acc, e) => acc + e[2], 0);
  // Evict oldest (front) entries until totalBytes <= MAX_SESSION_SNAPSHOT_BYTES
  let startIdx = 0;
  while (totalBytes > MAX_SESSION_SNAPSHOT_BYTES && startIdx < entries.length) {
    totalBytes -= entries[startIdx][2];
    startIdx += 1;
  }
  const kept = entries.slice(startIdx);
  const keptKeys = new Set(kept.map((e) => e[0]));

  if (kept.length === 0) {
    await deleteSessionSnapshots(sessionsDir, sessionId);
    return keptKeys;
  }

  const outObj = {};
  for (const [k, v] of kept) {
    outObj[k] = v;
  }
  const compressed = await gzipAsync(Buffer.from(JSON.stringify(outObj), "utf8"));
  await fsp.mkdir(sessionsDir, { recursive: true });
  const tmp = `${fp}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
  await fsp.writeFile(tmp, compressed);
  let renamed = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await fsp.rename(tmp, fp);
      renamed = true;
      break;
    } catch (err) {
      if ((err?.code === "EPERM" || err?.code === "EBUSY") && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 30 * (attempt + 1)));
        continue;
      }
      break;
    }
  }
  if (!renamed) {
    await fsp.writeFile(fp, compressed);
    await fsp.unlink(tmp).catch(() => {});
  }
  return keptKeys;
}
