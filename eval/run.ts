// Same messages, same extractor, two memories: MemoryMesh vs "last write wins".
// The cases are the project's own demo, so this shows behaviour, not general accuracy.
import { DEMO } from "../src/demo.ts";
import { norm } from "../src/engine.ts";
import { extractWithRules } from "../src/extract.ts";
import { ask } from "../src/query.ts";
import { MemoryStore } from "../src/store.ts";

delete process.env.GEMINI_API_KEY;
const CASES = [
  { q: "What Python version does Server A use?", slot: "server a/python version", want: "3.12.4" },
  { q: "What Python version did Server A use in March 2026?", slot: "server a/python version", want: "3.10" },
  { q: "Python version of Server A in staging?", slot: "server a/python version", want: "3.13" },
  { q: "Where was Priya on 2026-08-05?", slot: "priya/location", want: "Bengaluru" },
  { q: "Where does Priya live?", slot: "priya/location", want: "Ranchi" },
  { q: "What is the deadline of Project Orion?", slot: "project orion/deadline", want: "2026-12-17" },
  { q: "Who is the owner of Project Orion?", slot: "project orion/owner", want: "Meera" },
  { q: "Who was the owner of Project Orion on 2026-09-07?", slot: "project orion/owner", want: "Meera" },
];

const store = await MemoryStore.open();
const last = new Map<string, string>();
for (const s of DEMO) {
  await store.ingest({ ...s, observedAt: Date.parse(`${s.date}T00:00:00Z`) });
  for (const c of extractWithRules(s.text)) last.set(`${norm(c.subject)}/${c.attribute}`, c.value);
}
const memories = await store.memories();
const now = Date.parse("2026-12-08T12:00:00Z");
let mesh = 0, lww = 0;
const rows = CASES.map(({ q, slot, want }) => {
  const a = ask(q, memories, now).memories.map((m) => m.value).join(" or ") || "unknown";
  const b = last.get(slot) ?? "unknown";
  mesh += +(a === want); lww += +(b === want);
  return { question: q, expected: want, MemoryMesh: a, "last write wins": b };
});
console.table(rows);
console.log(`MemoryMesh ${mesh}/${CASES.length}, last write wins ${lww}/${CASES.length}`);
await store.close();
