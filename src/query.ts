// Context-aware, time-aware retrieval. Answers are assembled only from stored
// memories and always carry their sources, so nothing here can be invented.
import { covers, decay, norm } from "./engine.ts";
import type { MemoryWithEvidence } from "./store.ts";

const SYNONYMS: Record<string, string[]> = {
  location: ["where", "live", "lives", "living", "lived", "based", "staying"],
  owner: ["who", "owns", "owned", "responsible"],
  deadline: ["when", "due"],
  skill: ["skills", "know", "knows"],
};
const MONTHS = "january february march april may june july august september october november december".split(" ");
const DAY = 86_400_000;
const words = (s: string) => norm(s).replace(/[^\p{L}\p{N}.\s-]/gu, " ").replace(/[.-](?=\s|$)/g, " ").split(/\s+/).filter(Boolean);

export interface Answer {
  text: string;
  asOf: number;
  context: string;
  state: "known" | "disputed" | "unknown";
  memories: (MemoryWithEvidence & { belief: number })[];
  warnings: string[];
}

/** "on 2026-03-01" and "in March 2026" move the question to that date. */
export function readDate(q: string): number | null {
  const iso = q.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso) { const t = Date.parse(`${iso[1]}T12:00:00Z`); return Number.isNaN(t) ? null : t; }
  const my = q.toLowerCase().match(new RegExp(`\\b(${MONTHS.join("|")}) (\\d{4})\\b`));
  return my ? Date.UTC(Number(my[2]), MONTHS.indexOf(my[1]), 15, 12) : null;
}

export function ask(question: string, all: MemoryWithEvidence[], now: number): Answer {
  const asOf = readDate(question) ?? now;
  const q = new Set(words(question));
  if (["i", "my", "me"].some((w) => q.has(w))) q.add("user");
  const context = [...new Set(all.map((m) => m.context))].find((c) => c && words(c).every((w) => q.has(w))) ?? "";
  const none = (text: string): Answer => ({ text, asOf, context, state: "unknown", memories: [], warnings: [] });

  // 1. Which subject? Every word of its name must be in the question; longest name wins.
  const subject = [...new Set(all.map((m) => norm(m.subject)))]
    .filter((s) => words(s).every((w) => q.has(w)))
    .sort((a, b) => b.length - a.length)[0];
  if (!subject) return none("I have no memory about that.");
  const about = all.filter((m) => norm(m.subject) === subject);

  // 2. Which attribute? Best word overlap, with a few everyday synonyms.
  const score = (attr: string) =>
    words(attr).filter((w) => q.has(w)).length / words(attr).length + (SYNONYMS[attr]?.some((w) => q.has(w)) ? 0.8 : 0);
  const ranked = [...new Set(about.map((m) => m.attribute))].map((a) => ({ a, s: score(a) })).sort((x, y) => y.s - x.s);
  if (ranked[0].s === 0) return none(`I know about ${about[0].subject}, but not that. I have: ${ranked.map((r) => r.a).join(", ")}.`);
  const attribute = ranked[0].a;

  // 3. Only usable facts that were true on the date asked about.
  const valid = about.filter((m) => m.attribute === attribute && (m.status === "accepted" || m.status === "disputed") && covers(m, asOf));
  // 4. The asked-for context first, then the general fact.
  const inCtx = valid.filter((m) => m.context === context);
  const general = valid.filter((m) => m.context === "");
  const usable = inCtx.length ? inCtx : general;
  const name = about[0].subject;
  const date = new Date(asOf).toISOString().slice(0, 10);
  if (!usable.length) return none(`I have no ${attribute} for ${name} on ${date}${context ? ` in ${context}` : ""}.`);

  const warnings: string[] = [];
  if (context && !inCtx.length) warnings.push(`Nothing specific to ${context}, so this is the general value.`);
  const believed = usable.map((m) => ({ ...m, belief: decay(m.confidence, m.attribute, m.lastConfirmed, asOf) }));

  // 5. The narrowest window wins: a two-week trip overrides a home city.
  const width = (m: MemoryWithEvidence) => (m.validTo ?? Infinity) - m.validFrom;
  const bounded = believed.filter((m) => m.validTo !== null).sort((a, b) => width(a) - width(b));
  const disputed = believed.filter((m) => m.status === "disputed");
  let picked = believed.sort((a, b) => b.belief - a.belief);
  if (!believed[0].multiValued) picked = disputed.length > 1 ? disputed : bounded.length ? [bounded[0]] : [picked[0]];

  for (const m of picked) {
    if (m.needsReview) warnings.push(`"${m.value}" may be outdated: a fact it depends on has changed.`);
    if (m.belief < 0.5) warnings.push(`"${m.value}" has low confidence. It has not been confirmed recently or its source is weak.`);
  }
  const when = asOf === now ? "" : ` on ${date}`;
  const where = picked[0].context ? ` in ${picked[0].context}` : "";
  const isDispute = !picked[0].multiValued && picked.length > 1;
  return {
    asOf, context, warnings, memories: picked, state: isDispute ? "disputed" : "known",
    text: isDispute
      ? `Sources disagree on ${name}'s ${attribute}${where}${when}: ${picked.map((m) => `${m.value} (${Math.round(m.belief * 100)}%)`).join(" or ")}.`
      : `${name}'s ${attribute}${where}${when}: ${picked.map((m) => m.value).join(", ")}.`,
  };
}
