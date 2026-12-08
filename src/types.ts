// All times are epoch milliseconds. `validTo: null` means "still true".

export type Action = "CREATE" | "REINFORCE" | "REPLACE" | "MODIFY" | "COEXIST" | "REJECT";

/**
 * accepted  - believed for its validity window (the window may be in the past)
 * disputed  - rival claims are too close to call, so both are kept
 * rejected  - quarantined: never used in answers, but kept as evidence
 * retracted - a correction said this was never true
 * refined   - absorbed into a more precise version of the same fact
 */
export type Status = "accepted" | "disputed" | "rejected" | "retracted" | "refined";

export type EdgeType = "supersedes" | "refines" | "corrects" | "contradicts" | "coexists" | "depends_on";

/** One fact pulled out of a message, before the engine judges it. */
export interface Claim {
  subject: string;
  attribute: string;
  value: string;
  context: string; // "" = general
  validFrom: number | null;
  validTo: number | null;
  certainty: number; // 0..1, lowered by words like "maybe"
  cue: "change" | "correction" | null; // "migrated to" / "correction:"
  multiValued: boolean; // can several values be true together?
  dependsOn: { subject: string; attribute: string }[];
}

export interface Memory {
  id: number;
  subject: string;
  attribute: string;
  value: string;
  context: string;
  validFrom: number;
  validTo: number | null;
  status: Status;
  multiValued: boolean;
  needsReview: boolean;
  confidence: number; // derived from evidence
  lastConfirmed: number; // derived from evidence
}

export interface Evidence {
  memoryId: number;
  observationId: number;
  source: string;
  strength: number; // source trust x certainty
  observedAt: number;
}

export interface Verdict {
  action: Action;
  targetId: number | null;
  reason: string;
  disputed?: boolean;
  correction?: boolean;
  /** Engine-computed end of validity, when it differs from the claim's own. */
  validTo?: number | null;
  newBelief?: number;
  oldBelief?: number;
}
