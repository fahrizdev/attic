import { Database } from "bun:sqlite";
import { baselineCostUSD, runCost } from "./pricing.ts";
import type { DecisionRecord } from "./stepRouter.ts";
import type { Pricing, RouteResult } from "./types.ts";

export interface RequestRow {
  id: string;
  ts: number;
  prompt_preview: string;
  prompt_chars: number;
  output_chars: number;
  tiers: string; // JSON: [{tier, provider, model, outChars, reported?, delivered?}]
  escalated: number;
  reason: string | null;
  ttft_ms: number | null;
  total_ms: number | null;
  /** Actual cost from provider-reported tokens. null = no tier could be costed (no price or no reported usage). */
  cost_usd: number | null;
  /** 1 if every tier that ran was costed. 0 means cost_usd is a lower bound. */
  cost_complete: number;
  /** ESTIMATED cost had the strongest model answered alone (listed price, same token counts). */
  baseline_usd: number | null;
  baseline_model: string | null;
  in_tokens: number;
  out_tokens: number;
  reasoning_tokens: number;
  status: string;
  /** JSON: why this ran step by step or on one model (step mode only). */
  gate_json: string | null;
  /** JSON: RouteEvent[] (null for rows written before the live inspector existed). */
  events: string | null;
}

export interface RecordInput {
  id: string;
  prompt: string;
  promptChars: number;
  result: RouteResult;
  /** Price of each tier, aligned with result.tierUsage[].tier */
  tierPricing: (Pricing | undefined)[];
  /** Price and name of the strongest model on the user's keys: the baseline. */
  topPricing?: Pricing;
  topModel?: string;
  /** One row per routed step (step mode only). */
  decisions?: DecisionRecord[];
  gate?: unknown;
}

/** A row of the decision log, as stored. */
export interface DecisionRow {
  id: number;
  request_id: string;
  ts: number;
  step_idx: number;
  step_of: number;
  title: string;
  kind: string;
  role: string;
  planner: string;
  prev_model: string | null;
  chosen_model: string;
  final_model: string | null;
  action: string;
  reason: string;
  expected_out_tokens: number;
  reread_cost_usd: number | null;
  in_tokens: number | null;
  out_tokens: number | null;
  reasoning_tokens: number | null;
  cost_usd: number | null;
  cost_complete: number;
  latency_ms: number;
  ttft_ms: number | null;
  escalated: number;
  attempts: number;
  retry_reason: string | null;
  waited_ms: number;
  ctx_sent_tokens: number | null;
  ctx_if_full_tokens: number | null;
}

/** Columns added after v0.1. Existing databases are migrated in place. */
const NEW_COLUMNS: [string, string][] = [
  ["events", "TEXT"],
  ["cost_usd", "REAL"],
  ["cost_complete", "INTEGER DEFAULT 0"],
  ["baseline_usd", "REAL"],
  ["baseline_model", "TEXT"],
  ["in_tokens", "INTEGER DEFAULT 0"],
  ["out_tokens", "INTEGER DEFAULT 0"],
  ["reasoning_tokens", "INTEGER DEFAULT 0"],
  ["gate_json", "TEXT"],
];

export class Telemetry {
  private db: Database;

  constructor(path = ":memory:") {
    this.db = new Database(path, { create: true });
    this.db.run(`CREATE TABLE IF NOT EXISTS requests (
      id TEXT PRIMARY KEY, ts INTEGER NOT NULL, prompt_preview TEXT, prompt_chars INTEGER,
      output_chars INTEGER, tiers TEXT, escalated INTEGER, reason TEXT, ttft_ms REAL, total_ms REAL, status TEXT
    )`);
    this.db.run(`CREATE TABLE IF NOT EXISTS decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, ts INTEGER NOT NULL,
      step_idx INTEGER, step_of INTEGER, title TEXT, kind TEXT, role TEXT, planner TEXT,
      prev_model TEXT, chosen_model TEXT, final_model TEXT, action TEXT, reason TEXT,
      expected_out_tokens INTEGER, reread_cost_usd REAL, in_tokens INTEGER, out_tokens INTEGER, reasoning_tokens INTEGER,
      cost_usd REAL, cost_complete INTEGER, latency_ms INTEGER, ttft_ms INTEGER, escalated INTEGER
    )`);
    this.db.run(`CREATE INDEX IF NOT EXISTS decisions_request ON decisions(request_id)`);
    const dcols = new Set((this.db.query(`PRAGMA table_info(decisions)`).all() as { name: string }[]).map((c) => c.name));
    for (const [name, type] of [["attempts", "INTEGER DEFAULT 1"], ["retry_reason", "TEXT"], ["waited_ms", "INTEGER DEFAULT 0"], ["ctx_sent_tokens", "INTEGER"], ["ctx_if_full_tokens", "INTEGER"]] as const) {
      if (!dcols.has(name)) this.db.run(`ALTER TABLE decisions ADD COLUMN ${name} ${type}`);
    }
    const have = new Set((this.db.query(`PRAGMA table_info(requests)`).all() as { name: string }[]).map((c) => c.name));
    for (const [name, type] of NEW_COLUMNS) if (!have.has(name)) this.db.run(`ALTER TABLE requests ADD COLUMN ${name} ${type}`);
  }

  record(i: RecordInput): void {
    const { result } = i;
    const rc = runCost(result.tierUsage, i.tierPricing);
    const status = result.aborted ? "aborted" : result.error ? "error" : "ok";
    this.db
      .query(
        `INSERT INTO requests (id, ts, prompt_preview, prompt_chars, output_chars, tiers, escalated, reason, ttft_ms, total_ms,
           cost_usd, cost_complete, baseline_usd, baseline_model, in_tokens, out_tokens, reasoning_tokens, status, events, gate_json)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        i.id,
        Date.now(),
        i.prompt.replace(/\s+/g, " ").slice(0, 80),
        i.promptChars,
        result.text.length,
        JSON.stringify(result.tierUsage),
        result.handedOff ? 1 : 0,
        result.failures[0] ? `${result.failures[0].kind}: ${result.failures[0].message}` : null,
        result.timing.ttftMs ?? null,
        result.timing.totalMs ?? null,
        rc.costUSD,
        rc.complete ? 1 : 0,
        baselineCostUSD(i.topPricing, result.tierUsage),
        i.topModel ?? null,
        rc.inputTokens,
        rc.outputTokens,
        rc.reasoningTokens,
        status,
        JSON.stringify(result.events),
        i.gate ? JSON.stringify(i.gate) : null,
      );
    if (i.decisions?.length) {
      const ins = this.db.query(
        `INSERT INTO decisions (request_id, ts, step_idx, step_of, title, kind, role, planner, prev_model, chosen_model, final_model, action, reason,
           expected_out_tokens, reread_cost_usd, in_tokens, out_tokens, reasoning_tokens, cost_usd, cost_complete, latency_ms, ttft_ms, escalated,
           attempts, retry_reason, waited_ms, ctx_sent_tokens, ctx_if_full_tokens)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      );
      const ts = Date.now();
      for (const d of i.decisions) {
        ins.run(i.id, ts, d.step, d.of, d.title, d.kind, d.role, d.planner, d.prevModel, d.model, d.finalModel, d.action, d.reason,
          d.expectedOutTokens, d.rereadCostUSD, d.inputTokens, d.outputTokens, d.reasoningTokens, d.costUSD, d.costComplete ? 1 : 0,
          d.latencyMs, d.ttftMs, d.escalated ? 1 : 0, d.attempts, d.retryReason, d.waitedMs, d.ctxSentTokens, d.ctxIfFullTokens);
      }
    }
  }

  /** Newest first. Titles are the planner's short step names, never the full prompt. */
  decisions(limit = 200): DecisionRow[] {
    return this.db.query(`SELECT * FROM decisions ORDER BY id DESC LIMIT ?`).all(limit) as DecisionRow[];
  }

  recent(limit = 50): RequestRow[] {
    return this.db.query(`SELECT * FROM requests ORDER BY ts DESC LIMIT ?`).all(limit) as RequestRow[];
  }

  /**
   * Savings are computed only over requests that finished OK with a complete cost and a baseline;
   * everything else is counted but kept out of the comparison, so a missing number never looks like savings.
   */
  stats() {
    const cmp = `status='ok' AND cost_complete=1 AND cost_usd IS NOT NULL AND baseline_usd IS NOT NULL`;
    const r = this.db
      .query(
        `SELECT COUNT(*) n, COALESCE(SUM(escalated),0) esc, COALESCE(SUM(status='error'),0) errors,
                COALESCE(SUM(cost_usd),0) cost, COALESCE(SUM(cost_usd IS NOT NULL),0) costed,
                COALESCE(SUM(CASE WHEN ${cmp} THEN 1 ELSE 0 END),0) cmpN,
                COALESCE(SUM(CASE WHEN ${cmp} THEN cost_usd END),0) cmpCost,
                COALESCE(SUM(CASE WHEN ${cmp} THEN baseline_usd END),0) cmpBase,
                COALESCE(SUM(in_tokens),0) inTok, COALESCE(SUM(out_tokens),0) outTok, COALESCE(SUM(reasoning_tokens),0) reasonTok,
                AVG(ttft_ms) ttft, AVG(total_ms) total
         FROM requests`,
      )
      .get() as any;
    return {
      requests: r.n as number,
      escalated: r.esc as number,
      errors: r.errors as number,
      /** Real spend from reported tokens, over requests that could be costed (a lower bound if some tiers reported nothing). */
      costUSD: r.cost as number,
      requestsCosted: r.costed as number,
      /** Requests included in the savings comparison below. */
      requestsCompared: r.cmpN as number,
      comparedCostUSD: r.cmpCost as number,
      /** ESTIMATE: what the same requests would have cost on the strongest model at its listed price. */
      baselineUSD: r.cmpBase as number,
      savedUSD: r.cmpN ? ((r.cmpBase - r.cmpCost) as number) : null,
      savingsPct: r.cmpN && r.cmpBase > 0 ? Math.round((1 - r.cmpCost / r.cmpBase) * 1000) / 10 : null,
      inputTokens: r.inTok as number,
      outputTokens: r.outTok as number,
      reasoningTokens: r.reasonTok as number,
      avgTtftMs: r.ttft as number | null,
      avgTotalMs: r.total as number | null,
    };
  }
}
