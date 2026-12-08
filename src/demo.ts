// Intentionally conflicting messages. `expect` is what the engine should decide.
import type { Action } from "./types.ts";

export interface DemoStep { date: string; source: string; trust: number; text: string; expect: Action; shows: string }

export const DEMO: DemoStep[] = [
  { date: "2026-01-10", source: "Ops wiki", trust: 0.8, text: "Server A uses Python 3.10", expect: "CREATE", shows: "First fact" },
  { date: "2026-01-12", source: "CI bot", trust: 0.9, text: "Server A uses Python 3.10", expect: "REINFORCE", shows: "Duplicate becomes evidence" },
  { date: "2026-01-20", source: "Deploy docs", trust: 0.8, text: "Since Server A uses Python 3.10, Billing API base image is python:3.10-slim", expect: "CREATE", shows: "A fact that depends on another" },
  { date: "2026-06-01", source: "Ops team", trust: 0.9, text: "Server A migrated to Python 3.12", expect: "REPLACE", shows: "Old value becomes history, dependent is flagged" },
  { date: "2026-06-05", source: "CI bot", trust: 0.9, text: "Server A uses Python 3.12.4", expect: "MODIFY", shows: "Same fact, more precise" },
  { date: "2026-06-08", source: "Ops team", trust: 0.9, text: "Server A uses Python 3.13 in staging", expect: "COEXIST", shows: "Different context" },
  { date: "2026-06-20", source: "Anonymous chat", trust: 0.3, text: "Server A migrated to Python 2.7", expect: "REJECT", shows: "Weak source cannot overwrite" },
  { date: "2026-07-01", source: "HR system", trust: 0.9, text: "Priya lives in Ranchi", expect: "CREATE", shows: "New subject" },
  { date: "2026-08-01", source: "Calendar", trust: 0.85, text: "Priya is in Bengaluru until 2026-08-15", expect: "COEXIST", shows: "Temporary exception" },
  { date: "2026-09-01", source: "Project manager", trust: 0.7, text: "The deadline of Project Orion is 2026-12-10", expect: "CREATE", shows: "One side of a dispute" },
  { date: "2026-09-02", source: "Tech lead", trust: 0.7, text: "The deadline of Project Orion is 2026-12-17", expect: "COEXIST", shows: "Too close to call: disputed" },
  { date: "2026-09-05", source: "Client email", trust: 0.85, text: "The deadline of Project Orion is 2026-12-17", expect: "REINFORCE", shows: "New evidence settles the dispute" },
  { date: "2026-09-06", source: "Project manager", trust: 0.7, text: "The owner of Project Orion is Arjun", expect: "CREATE", shows: "A mistake, as it turns out" },
  { date: "2026-09-08", source: "Project manager", trust: 0.7, text: "Correction: the owner of Project Orion is Meera", expect: "MODIFY", shows: "Correction: the old value was never true" },
];
