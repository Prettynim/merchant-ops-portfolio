/**
 * tools/modules/mcp-census.ts — 2026-12-18 (ops: "how we can collect the MCP number on each run … if we need different
 * state configuration, we need new plans").
 *
 * THE MCP CENSUS: on every pull, the whole MCP list (list pages only — no readiness read) counted BY STATE. Each pull
 * reads one slice (§2d), so without it the day had an MCP total only when MCP Only ran, and nothing said which MCP
 * states no pull reads (Ready for Merchant fell out of every pull with #130 and its Today card went empty).
 *
 * COVERAGE: which daily pull reads each MCP state, derived from LIVE_DATASETS (`onlyStates`, else `statuses`;
 * `sideStatuses` are side lists, never scope). A state read by several pulls is owned by the MCP-only one (the mixed
 * All Processing pull reads the Blocked states and Bug Fixing for non-MCP too — "also read"); a state no pull reads is
 * NOT READ — counted, never a gap hidden as zero. PURE: no I/O.
 */

export interface McpCensus {
  /** When the list was read (ISO). */
  at: string;
  /** The pull whose run took it. */
  takenBy: string;
  total: number;
  /** State → merchants. A blank state is "(blank)" — UNKNOWN, never folded into another. */
  byState: Record<string, number>;
}

/** What one daily pull reads, for the coverage check. */
export interface PullReads { key: string; label: string; mcpOnly: boolean; states: string[]; /** Reads every state BUT these (exceptStates). */ except?: string[] }

/** The LIVE_DATASETS fields this module reads (kept structural so it never imports mcp-validation). */
export interface DatasetLike {
  label: string; daily?: boolean; experience?: string; excludeMcp?: boolean;
  onlyStates?: readonly string[]; exceptStates?: readonly string[]; statuses?: readonly string[];
}

export const BLANK_STATE = "(blank)";
const norm = (s: string) => s.trim().toLowerCase();

/** The census of a listed MCP population (rows carry `status`). */
export function censusOf(rows: ReadonlyArray<{ adID?: string; status?: string }>, takenBy: string, at = new Date().toISOString()): McpCensus {
  const byState: Record<string, number> = {};
  const seen = new Set<string>();
  for (const r of rows) {
    const ad = (r.adID ?? "").trim().toLowerCase();
    if (!ad || seen.has(ad)) continue;
    seen.add(ad);
    const st = (r.status ?? "").trim() || BLANK_STATE;
    byState[st] = (byState[st] ?? 0) + 1;
  }
  return { at, takenBy, total: seen.size, byState };
}

/** The states each DAILY pull reads as scope. */
export function pullReads(datasets: Readonly<Record<string, DatasetLike>>): PullReads[] {
  // A non-MCP pull (excludeMcp) reads no MCP merchant, so it claims no MCP state (2026-12-28).
  return Object.entries(datasets).filter(([, d]) => d.daily && !d.excludeMcp).map(([key, d]) => ({
    key, label: d.label, mcpOnly: d.experience === "MCP",
    states: [...(d.onlyStates ?? d.statuses ?? [])],
    ...(d.exceptStates?.length && !d.onlyStates?.length ? { except: [...d.exceptStates] } : {}),
  }));
}

export type CoverageStatus = "read" | "not_read" | "unknown_state";
export interface CoverageRow {
  state: string;
  count: number;
  /** The pull whose numbers count for this MCP state; null = no pull reads it. */
  owner: string | null;
  /** Other pulls that also read it (never counted twice). */
  alsoReadBy: string[];
  status: CoverageStatus;
  /** not_read only: the pull that leaves this state out ON PURPOSE (its exceptStates) — out of scope, not a gap. */
  skippedBy?: string;
}

/**
 * Every MCP state in the census, with the pull that reads it. Sorted: most merchants first.
 * `unknown_state` = a blank state (no pull can claim it). A pull that whole-reads MCP (no states) claims nothing.
 */
export function censusCoverage(census: Pick<McpCensus, "byState">, reads: readonly PullReads[]): CoverageRow[] {
  return Object.entries(census.byState).map(([state, count]): CoverageRow => {
    if (state === BLANK_STATE) return { state, count, owner: null, alsoReadBy: [], status: "unknown_state" };
    const by = reads.filter(p => p.except ? !p.except.some(s => norm(s) === norm(state)) : p.states.some(s => norm(s) === norm(state)));
    const ordered = [...by.filter(p => p.mcpOnly), ...by.filter(p => !p.mcpOnly)];
    const skip = ordered.length ? undefined : reads.find(p => p.except?.some(s => norm(s) === norm(state)))?.label;
    return { state, count, owner: ordered[0]?.label ?? null, alsoReadBy: ordered.slice(1).map(p => p.label),
      status: ordered.length ? "read" : "not_read", ...(skip ? { skippedBy: skip } : {}) };
  }).sort((a, b) => b.count - a.count || a.state.localeCompare(b.state));
}

/** One line for logs and the Summary: "MCP 4,849 · read 4,601 · NOT READ 248 (Store Unavailable 120, …)". */
export function censusLine(census: McpCensus, rows: readonly CoverageRow[]): string {
  const n = (x: number) => x.toLocaleString("en-US");
  const notRead = rows.filter(r => r.status !== "read");
  const read = rows.filter(r => r.status === "read").reduce((t, r) => t + r.count, 0);
  return `MCP ${n(census.total)} · read by a pull ${n(read)}`
    + (notRead.length ? ` · NOT READ by any pull ${n(census.total - read)} (${notRead.map(r => `${r.state} ${n(r.count)}`).join(", ")})` : " · every state has a pull");
}
