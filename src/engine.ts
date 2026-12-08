// The contradiction engine. Pure functions only: no database, no LLM.
// The LLM reads language; this file decides what to believe. That keeps
// every decision repeatable, testable and explainable.
import type { Claim, Evidence, Memory, Verdict } from "./types.ts";

const DAY = 86_400_000;
export const MARGIN = 0.15; // beliefs closer than this are "too close to call"
const CHANGE_MIN_STRENGTH = 0.5; // a weak source cannot force a change by saying "migrated"

/** How many days until an unconfirmed fact is worth half as much. */
const HALF_LIFE_DAYS: [RegExp, number][] = [
  [/birth|born|blood/, 36_500],
  [/version|status|deadline/, 365],
  [/location|owner|role/, 540],
];
export function halfLife(attribute: string): number {
  return HALF_LIFE_DAYS.find(([re]) => re.test(attribute))?.[1] ?? 720;
}

export const norm = (s: string) =>
  s.toLowerCase().replace(/^(the|a|an)\s+/, "").replace(/\s+/g, " ").trim();

/**
 * Combine evidence with noisy-OR: 1 - product(1 - strength).
 * Only the strongest statement per source counts, so one source repeating
 * itself never raises confidence. Independent sources do.
 */
export function pool(evidence: Pick<Evidence, "source" | "strength">[]): number {
  const best = new Map<string, number>();
  for (const e of evidence) best.set(e.source, Math.max(best.get(e.source) ?? 0, e.strength));
  let miss = 1;
  for (const s of best.values()) miss *= 1 - s;
  return Math.min(0.99, 1 - miss);
}

/** Confidence fades with the time since a fact was last confirmed. */
export function decay(confidence: number, attribute: string, from: number, to: number): number {
  const days = Math.max(0, (to - from) / DAY);
  return confidence * 0.5 ** (days / halfLife(attribute));
}

/** True if `fine` is a more precise form of `coarse`: 3.12 -> 3.12.4 */
export function isRefinement(coarse: string, fine: string): boolean {
  const a = norm(coarse), b = norm(fine);
  return b.length > a.length && b.startsWith(a) && /^[.,\s(]/.test(b.slice(a.length));
}

export const covers = (m: Pick<Memory, "validFrom" | "validTo">, t: number) =>
  m.validFrom <= t && (m.validTo === null || t < m.validTo);

/**
 * Judge one claim against what is already stored for the same
 * subject + attribute.
 *
 * @param strength  belief in the claim, already pooled with any earlier
 *                  rejected evidence for the same value
 */
export function decide(claim: Claim, from: number, observedAt: number, strength: number, stored: Memory[]): Verdict {
  const live = stored.filter((m) => m.status === "accepted" || m.status === "disputed");
  if (live.length === 0)
    return { action: "CREATE", targetId: null, reason: "Nothing is stored about this yet." };

  // 1. Context: a fact about staging does not contradict one about production.
  const sameCtx = live.filter((m) => norm(m.context) === norm(claim.context));
  if (sameCtx.length === 0) {
    const other = live[live.length - 1];
    const label = (c: string) => (c ? `"${c}"` : "the general case");
    return {
      action: "COEXIST", targetId: other.id,
      reason: `Different context: this is about ${label(claim.context)}, the stored fact is about ${label(other.context)}.`,
    };
  }

  // 2. Duplicate, or a vaguer restatement of something already known.
  const here = sameCtx.filter((m) => covers(m, from));
  const same = here.find((m) => norm(m.value) === norm(claim.value) || isRefinement(claim.value, m.value));
  if (same && !claim.cue?.startsWith("correction"))
    return { action: "REINFORCE", targetId: same.id, reason: `Agrees with the stored value "${same.value}", so it counts as evidence, not a new memory.` };

  // 3. Attributes that can hold several values at once (skills, tools).
  if (claim.multiValued)
    return { action: "COEXIST", targetId: sameCtx[0].id, reason: `"${claim.attribute}" can hold several values at once.` };

  // 4. The claim describes a period no stored fact covers.
  if (here.length === 0) {
    const next = sameCtx.filter((m) => m.validFrom > from).sort((a, b) => a.validFrom - b.validFrom)[0];
    const prev = sameCtx.filter((m) => m.validFrom <= from).sort((a, b) => b.validFrom - a.validFrom)[0];
    const end = next ? Math.min(claim.validTo ?? Infinity, next.validFrom) : claim.validTo;
    return {
      action: "COEXIST", targetId: (next ?? prev).id, validTo: end,
      reason: next
        ? "Describes an earlier period, so it is added as history without touching the newer fact."
        : "The stored fact had already ended, so both are true at different times.",
    };
  }

  // Prefer the narrowest fact in force (a temporary one, if there is one).
  const old = [...here].sort((a, b) => span(a) - span(b))[0];

  // Compare beliefs at the same moment, so stale facts are easier to unseat.
  const at = Math.max(observedAt, old.lastConfirmed);
  const newBelief = decay(strength, claim.attribute, observedAt, at);
  const oldBelief = decay(old.confidence, claim.attribute, old.lastConfirmed, at);
  const beliefs = { newBelief, oldBelief };
  const gap = newBelief - oldBelief;
  const versus = `(new ${pct(newBelief)} vs stored ${pct(oldBelief)})`;
  const credible = strength >= CHANGE_MIN_STRENGTH;

  // 5. An explicit correction: the old value was never true.
  if (claim.cue === "correction" && credible)
    return { action: "MODIFY", correction: true, targetId: old.id, validTo: claim.validTo ?? old.validTo, reason: `Explicit correction: "${old.value}" is withdrawn for its whole period.`, ...beliefs };

  // 6. Same fact, more detail.
  if (isRefinement(old.value, claim.value) && credible)
    return { action: "MODIFY", targetId: old.id, validTo: claim.validTo ?? old.validTo, reason: `"${claim.value}" is a more precise form of "${old.value}".`, ...beliefs };

  // 7. A bounded exception inside a longer-running fact.
  if (claim.validTo !== null && (old.validTo === null || claim.validTo < old.validTo) && credible)
    return { action: "COEXIST", targetId: old.id, reason: `Temporary: applies only until its end date, then "${old.value}" holds again.`, ...beliefs };

  // 8. A real contradiction.
  const replace = (reason: string): Verdict => ({ action: "REPLACE", targetId: old.id, validTo: claim.validTo ?? old.validTo, reason, ...beliefs });
  if (claim.cue === "change" && credible && gap > -2 * MARGIN)
    return replace(`The message describes a change, so "${old.value}" becomes history ${versus}.`);
  if (gap >= MARGIN)
    return replace(`Clearly stronger evidence ${versus}, so "${old.value}" becomes history.`);
  if (gap <= -MARGIN)
    return { action: "REJECT", targetId: old.id, reason: `Contradicts "${old.value}" on clearly weaker evidence ${versus}. Quarantined, not deleted.`, ...beliefs };
  return { action: "COEXIST", disputed: true, targetId: old.id, reason: `Contradicts "${old.value}", but the evidence is too close to call ${versus}. Both kept as disputed.`, ...beliefs };
}

const span = (m: Memory) => (m.validTo ?? Infinity) - m.validFrom;
const pct = (n: number) => `${Math.round(n * 100)}%`;
