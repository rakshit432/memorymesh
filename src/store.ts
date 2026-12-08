// Persistence and the write path: message -> claims -> verdicts -> graph.
// Storage is PGlite: real Postgres running inside the Node process.
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { decide, decay, MARGIN, norm, pool } from "./engine.ts";
import { extract, InputError } from "./extract.ts";
import type { Claim, EdgeType, Evidence, Memory, Status, Verdict } from "./types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS observations (      -- provenance: exactly what was said
  id SERIAL PRIMARY KEY, source TEXT NOT NULL, trust REAL NOT NULL,
  text TEXT NOT NULL, extractor TEXT NOT NULL,
  observed_at BIGINT NOT NULL, recorded_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS memories (          -- graph nodes
  id SERIAL PRIMARY KEY, subject TEXT NOT NULL, attribute TEXT NOT NULL,
  subject_key TEXT NOT NULL, value TEXT NOT NULL, context TEXT NOT NULL,
  valid_from BIGINT NOT NULL, valid_to BIGINT, status TEXT NOT NULL,
  multi_valued BOOLEAN NOT NULL, needs_review BOOLEAN NOT NULL DEFAULT FALSE);
CREATE INDEX IF NOT EXISTS memories_slot ON memories (subject_key, attribute);
CREATE TABLE IF NOT EXISTS evidence (          -- which observation supports which memory
  memory_id INT NOT NULL REFERENCES memories, observation_id INT NOT NULL REFERENCES observations,
  strength REAL NOT NULL, PRIMARY KEY (memory_id, observation_id));
CREATE TABLE IF NOT EXISTS edges (
  from_id INT NOT NULL REFERENCES memories, to_id INT NOT NULL REFERENCES memories,
  type TEXT NOT NULL, PRIMARY KEY (from_id, to_id, type));
CREATE TABLE IF NOT EXISTS decisions (         -- audit log
  id SERIAL PRIMARY KEY, observation_id INT NOT NULL REFERENCES observations,
  memory_id INT NOT NULL REFERENCES memories, target_id INT REFERENCES memories,
  action TEXT NOT NULL, reason TEXT NOT NULL, new_belief REAL, old_belief REAL);
`;

type Tx = Transaction | PGlite;
const MEMORY_SQL = `
SELECT m.*, COALESCE(json_agg(json_build_object(
  'memoryId', m.id, 'observationId', o.id, 'source', o.source,
  'strength', e.strength, 'observedAt', o.observed_at) ORDER BY o.observed_at) FILTER (WHERE o.id IS NOT NULL), '[]') AS ev
FROM memories m LEFT JOIN evidence e ON e.memory_id = m.id LEFT JOIN observations o ON o.id = e.observation_id`;

export type MemoryWithEvidence = Memory & { evidence: Evidence[] };

function toMemory(r: any): MemoryWithEvidence {
  const evidence: Evidence[] = r.ev;
  return {
    id: r.id, subject: r.subject, attribute: r.attribute, value: r.value, context: r.context,
    validFrom: Number(r.valid_from), validTo: r.valid_to === null ? null : Number(r.valid_to),
    status: r.status as Status, multiValued: r.multi_valued, needsReview: r.needs_review,
    confidence: pool(evidence), lastConfirmed: Math.max(0, ...evidence.map((e) => e.observedAt)), evidence,
  };
}

export interface Incoming { text: string; source: string; trust: number; observedAt: number }
export interface Outcome extends Verdict { memoryId: number; claim: Claim; alsoChanged: string[] }

export class MemoryStore {
  private constructor(private db: PGlite) {}

  static async open(dir?: string): Promise<MemoryStore> {
    const db = dir ? new PGlite(dir) : new PGlite();
    await db.exec(SCHEMA);
    return new MemoryStore(db);
  }
  close() { return this.db.close(); }
  async reset() {
    await this.db.exec("TRUNCATE decisions, edges, evidence, memories, observations RESTART IDENTITY");
  }

  async memories(): Promise<MemoryWithEvidence[]> {
    return (await this.db.query(`${MEMORY_SQL} GROUP BY m.id ORDER BY m.id`)).rows.map(toMemory);
  }

  async snapshot() {
    const [memories, edges, decisions, observations] = await Promise.all([
      this.memories(),
      this.db.query(`SELECT from_id AS "from", to_id AS "to", type FROM edges`),
      this.db.query(`SELECT d.id, d.action, d.reason, d.memory_id AS "memoryId", d.target_id AS "targetId",
        d.new_belief AS "newBelief", d.old_belief AS "oldBelief", d.observation_id AS "observationId"
        FROM decisions d ORDER BY d.id DESC`),
      this.db.query(`SELECT id, source, trust, text, extractor, observed_at AS "observedAt" FROM observations ORDER BY id`),
    ]);
    return { memories, edges: edges.rows, decisions: decisions.rows, observations: observations.rows };
  }

  /** The write path. Everything for one message commits together or not at all. */
  async ingest(msg: Incoming): Promise<{ extractor: string; outcomes: Outcome[] }> {
    const known = (await this.db.query<{ k: string }>(
      `SELECT DISTINCT subject || ' / ' || attribute AS k FROM memories LIMIT 200`)).rows.map((r) => r.k);
    const { claims, extractor } = await extract(msg.text, msg.observedAt, known);
    for (const c of claims)
      if (c.validTo !== null && c.validTo <= (c.validFrom ?? msg.observedAt))
        throw new InputError("The end date must be after the start date.");
    if (claims.length === 0) return { extractor, outcomes: [] };

    return this.db.transaction(async (tx) => {
      const obs = await tx.query<{ id: number }>(
        `INSERT INTO observations (source, trust, text, extractor, observed_at, recorded_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [msg.source, msg.trust, msg.text, extractor, msg.observedAt, Date.now()]);
      const outcomes: Outcome[] = [];
      for (const claim of claims) outcomes.push(await this.apply(tx, claim, msg, obs.rows[0].id));
      return { extractor, outcomes };
    });
  }

  private async slot(tx: Tx, subject: string, attribute: string) {
    const r = await tx.query(`${MEMORY_SQL} WHERE m.subject_key = $1 AND m.attribute = $2 GROUP BY m.id ORDER BY m.id`, [norm(subject), norm(attribute)]);
    return r.rows.map(toMemory);
  }

  private async apply(tx: Tx, claim: Claim, msg: Incoming, obsId: number): Promise<Outcome> {
    const stored = await this.slot(tx, claim.subject, claim.attribute);
    const strength = msg.trust * claim.certainty;
    const from = claim.validFrom ?? msg.observedAt;
    const alsoChanged: string[] = [];

    // A value rejected earlier gets a second hearing when a new source backs it.
    const quarantined = stored.find((m) => m.status === "rejected" && norm(m.value) === norm(claim.value) && norm(m.context) === norm(claim.context));
    const pooled = pool([...(quarantined?.evidence ?? []), { source: msg.source, strength }]);

    const verdict = decide(claim, from, msg.observedAt, pooled, stored);
    const target = stored.find((m) => m.id === verdict.targetId);
    let memoryId: number;

    const support = (id: number) => tx.query(
      `INSERT INTO evidence VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [id, obsId, strength]);
    const inherit = (to: number, source: number) => tx.query(
      `INSERT INTO evidence SELECT $1, observation_id, strength FROM evidence WHERE memory_id = $2 ON CONFLICT DO NOTHING`, [to, source]);

    if (verdict.action === "REINFORCE") {
      memoryId = target!.id;
      await support(memoryId);
      if (target!.status === "disputed") alsoChanged.push(...(await this.settle(tx, memoryId, msg.observedAt)));
    } else if (verdict.action === "REJECT" && quarantined) {
      memoryId = quarantined.id; // still not enough: keep collecting evidence in one place
      await support(memoryId);
    } else {
      const start = verdict.action === "MODIFY" ? Math.min(from, target!.validFrom) : from;
      const end = verdict.validTo === undefined ? claim.validTo : verdict.validTo;
      const status: Status = verdict.action === "REJECT" ? "rejected" : verdict.disputed ? "disputed" : "accepted";
      const r = await tx.query<{ id: number }>(
        `INSERT INTO memories (subject, attribute, subject_key, value, context, valid_from, valid_to, status, multi_valued)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [claim.subject, norm(claim.attribute), norm(claim.subject), claim.value, claim.context, start, end, status, claim.multiValued]);
      memoryId = r.rows[0].id;
      await support(memoryId);
      if (quarantined) {
        await inherit(memoryId, quarantined.id);
        verdict.reason += ` Earlier rejected evidence from ${quarantined.evidence.map((e) => e.source).join(", ")} was counted too.`;
      }

      const t = target?.id;
      switch (verdict.action) {
        case "REPLACE":
          await tx.query(`UPDATE memories SET valid_to = $1 WHERE id = $2`, [from, t]);
          await this.link(tx, memoryId, t!, "supersedes");
          alsoChanged.push(...(await this.flagDependents(tx, t!)));
          break;
        case "MODIFY":
          await tx.query(`UPDATE memories SET status = $1 WHERE id = $2`, [verdict.correction ? "retracted" : "refined", t]);
          await this.link(tx, memoryId, t!, verdict.correction ? "corrects" : "refines");
          if (verdict.correction) alsoChanged.push(...(await this.flagDependents(tx, t!)));
          else {
            // Extra detail keeps old support, and facts built on it stay valid.
            await inherit(memoryId, t!);
            await tx.query(`UPDATE edges SET to_id = $1 WHERE to_id = $2 AND type = 'depends_on'`, [memoryId, t]);
          }
          break;
        case "REJECT":
          await this.link(tx, memoryId, t!, "contradicts");
          break;
        case "COEXIST":
          if (verdict.disputed) await tx.query(`UPDATE memories SET status = 'disputed' WHERE id = $1`, [t]);
          await this.link(tx, memoryId, t!, verdict.disputed ? "contradicts" : "coexists");
          break;
      }
    }

    for (const d of claim.dependsOn) {
      const parents = (await this.slot(tx, d.subject, d.attribute)).filter((m) => m.status === "accepted" && m.validTo === null && m.id !== memoryId);
      if (parents.length) await this.link(tx, memoryId, parents[parents.length - 1].id, "depends_on");
    }

    await tx.query(
      `INSERT INTO decisions (observation_id, memory_id, target_id, action, reason, new_belief, old_belief) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [obsId, memoryId, verdict.targetId, verdict.action, [verdict.reason, ...alsoChanged].join(" "), verdict.newBelief ?? null, verdict.oldBelief ?? null]);
    return { ...verdict, memoryId, claim, alsoChanged };
  }

  private link(tx: Tx, from: number, to: number, type: EdgeType) {
    return tx.query(`INSERT INTO edges VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [from, to, type]);
  }

  /** When a fact stops being true, everything built on it needs a second look. */
  private async flagDependents(tx: Tx, id: number): Promise<string[]> {
    const r = await tx.query<{ subject: string; attribute: string }>(
      `WITH RECURSIVE hit(id) AS (
         SELECT from_id FROM edges WHERE to_id = $1 AND type = 'depends_on'
         UNION SELECT e.from_id FROM edges e JOIN hit ON e.to_id = hit.id WHERE e.type = 'depends_on')
       UPDATE memories SET needs_review = TRUE WHERE id IN (SELECT id FROM hit) AND status IN ('accepted','disputed')
       RETURNING subject, attribute`, [id]);
    return r.rows.map((m) => `Flagged for review: ${m.subject} ${m.attribute} depended on the old value.`);
  }

  /** New support for one side of a dispute may be enough to end it. */
  private async settle(tx: Tx, winnerId: number, now: number): Promise<string[]> {
    const rows = (await tx.query(
      `${MEMORY_SQL} WHERE m.status = 'disputed' AND (m.id = $1 OR m.id IN (
         SELECT to_id FROM edges WHERE from_id = $1 AND type = 'contradicts'
         UNION SELECT from_id FROM edges WHERE to_id = $1 AND type = 'contradicts')) GROUP BY m.id`, [winnerId])).rows.map(toMemory);
    const winner = rows.find((m) => m.id === winnerId)!;
    const rivals = rows.filter((m) => m.id !== winnerId);
    const belief = (m: Memory) => decay(m.confidence, m.attribute, m.lastConfirmed, now);
    if (!rivals.every((r) => belief(winner) - belief(r) >= MARGIN)) return ["The dispute is still open."];
    const notes: string[] = [];
    for (const r of rivals) {
      await tx.query(`UPDATE memories SET status = 'rejected' WHERE id = $1`, [r.id]);
      notes.push(`Dispute settled: "${winner.value}" wins over "${r.value}".`, ...(await this.flagDependents(tx, r.id)));
    }
    await tx.query(`UPDATE memories SET status = 'accepted', valid_from = $1 WHERE id = $2`,
      [Math.min(winner.validFrom, ...rivals.map((r) => r.validFrom)), winnerId]);
    return notes;
  }
}
