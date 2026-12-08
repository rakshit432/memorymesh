import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { DEMO } from "../src/demo.ts";
import { isRefinement, pool } from "../src/engine.ts";
import { extractWithGemini, extractWithRules } from "../src/extract.ts";
import { ask } from "../src/query.ts";
import { createApp } from "../src/server.ts";
import { MemoryStore } from "../src/store.ts";

delete process.env.GEMINI_API_KEY; // tests never touch the network
let store: MemoryStore;
before(async () => { store = await MemoryStore.open(); });
beforeEach(() => store.reset());
after(() => store.close());

const NOW = Date.parse("2026-12-08T12:00:00Z");
const tell = async (date: string, source: string, trust: number, text: string) =>
  (await store.ingest({ text, source, trust, observedAt: Date.parse(`${date}T00:00:00Z`) })).outcomes[0];
const answer = async (q: string) => ask(q, await store.memories(), NOW);

test("demo: every step gets the expected decision", async () => {
  for (const s of DEMO) assert.equal((await tell(s.date, s.source, s.trust, s.text))?.action, s.expect, s.text);

  assert.match((await answer("What Python version does Server A use?")).text, /: 3\.12\.4\.$/);
  assert.match((await answer("What Python version did Server A use in March 2026?")).text, /: 3\.10\.$/);
  assert.match((await answer("Python version of Server A in staging?")).text, /: 3\.13\.$/);
  assert.match((await answer("Where was Priya on 2026-08-05?")).text, /Bengaluru/);
  assert.match((await answer("Where does Priya live?")).text, /Ranchi/);
  assert.match((await answer("What is the deadline of Project Orion?")).text, /2026-12-17\.$/);
  assert.match((await answer("Who is the owner of Project Orion on 2026-09-07?")).text, /Meera/);
  const image = await answer("What base image does Billing API use?");
  assert.match(image.warnings.join(), /may be outdated/);
});

test("one source repeating itself does not raise confidence", () => {
  assert.equal(pool([{ source: "a", strength: 0.6 }, { source: "a", strength: 0.6 }]), 0.6);
  assert.ok(Math.abs(pool([{ source: "a", strength: 0.6 }, { source: "b", strength: 0.6 }]) - 0.84) < 1e-9);
});

test("refinement needs a real boundary", () => {
  assert.ok(isRefinement("3.12", "3.12.4"));
  assert.ok(!isRefinement("3.1", "3.12"));
});

test("a rejected claim wins once independent sources back it", async () => {
  await tell("2026-01-01", "Wiki", 0.7, "The owner of Atlas is Ravi");
  assert.equal((await tell("2026-01-02", "Chat 1", 0.45, "The owner of Atlas is Sara"))?.action, "REJECT");
  assert.equal((await tell("2026-01-03", "Chat 1", 0.45, "The owner of Atlas is Sara"))?.action, "REJECT");
  const later = await tell("2026-01-04", "Manager", 0.8, "The owner of Atlas is Sara");
  assert.equal(later.action, "REPLACE");
  assert.match((await answer("Who is the owner of Atlas?")).text, /Sara/);
});

test("an open dispute is reported as a dispute", async () => {
  await tell("2026-11-01", "A", 0.7, "The deadline of Orion is 2026-12-10");
  await tell("2026-11-02", "B", 0.7, "The deadline of Orion is 2026-12-17");
  const a = await answer("deadline of Orion?");
  assert.equal(a.state, "disputed");
  assert.equal(a.memories.length, 2);
});

test("late news about the past is filed as history", async () => {
  await tell("2026-06-01", "Ops", 0.9, "Server A uses Python 3.12");
  assert.equal((await tell("2026-06-10", "Ops", 0.9, "Server A used Python 3.8 from 2025-01-01"))?.action, "COEXIST");
  assert.match((await answer("Python version of Server A on 2025-05-01")).text, /3\.8/);
  assert.match((await answer("Python version of Server A")).text, /3\.12/);
});

test("review flags travel through a chain of dependents", async () => {
  await tell("2026-01-01", "Ops", 0.9, "Server A uses Python 3.10");
  await tell("2026-01-02", "Ops", 0.9, "Since Server A uses Python 3.10, Billing base image is slim-310");
  await tell("2026-01-03", "Ops", 0.9, "Since Billing base image is slim-310, Billing region is Mumbai");
  await tell("2026-05-01", "Ops", 0.9, "Server A migrated to Python 3.12");
  assert.equal((await store.memories()).filter((m) => m.needsReview).length, 2);
});

test("unknown things are not guessed", async () => {
  assert.equal((await answer("Where is Nobody?")).state, "unknown");
  await tell("2026-06-01", "Ops", 0.9, "Server A uses Python 3.12");
  assert.equal((await answer("Python version of Server A on 2020-01-01")).state, "unknown");
  assert.deepEqual(extractWithRules("hello there"), []);
});

test("Gemini output is checked and clamped (stubbed network)", async () => {
  const reply = [{ subject: "Server A", attribute: "Python Version", value: "3.12", context: "", validFrom: "2026-06-01", certainty: 7, cue: "change", multiValued: false, dependsOn: [] }, { subject: "broken" }];
  const stub = (async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }] }))) as typeof fetch;
  const claims = await extractWithGemini("x", NOW, [], "key", stub);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].attribute, "python version");
  assert.equal(claims[0].certainty, 1);
  assert.equal(claims[0].validFrom, Date.UTC(2026, 5, 1));
});

test("HTTP: valid, invalid and unreadable input", async () => {
  const server = createApp(store).listen(0);
  try {
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const cookie = (await fetch(base + "/api/state")).headers.get("set-cookie")!.split(";")[0];
    const post = (p: string, body: unknown) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) });
    assert.equal((await post("/api/messages", { text: "Server A uses Python 3.10", source: "Wiki", trust: 0.8, date: "2026-01-10" })).status, 201);
    assert.equal((await post("/api/messages", { text: "x", source: "Wiki", trust: 5 })).status, 400);
    assert.equal((await post("/api/messages", { text: "Priya is in Pune until 2025-01-01", source: "W", trust: 0.8, date: "2026-01-10" })).status, 400);
    assert.deepEqual((await (await post("/api/messages", { text: "hello there", source: "W", trust: 0.8 })).json()).outcomes, []);
    assert.equal((await (await fetch(base + "/api/state", { headers: { cookie } })).json()).memories.length, 1);
    assert.equal((await (await fetch(base + "/api/state")).json()).memories.length, 0, "another visitor sees nothing");
  } finally { server.close(); }
});

test("workspaces are separate, and old ones are removed", async () => {
  const a = store.forWorkspace("a"), b = store.forWorkspace("b");
  const say = (s: MemoryStore, text: string) => s.ingest({ text, source: "Ops", trust: 0.9, observedAt: NOW });
  await say(a, "Server A uses Python 3.10");
  assert.equal((await say(b, "Server A uses Python 3.12")).outcomes[0].action, "CREATE");
  for (const s of [a, b]) {
    const snap = await s.snapshot();
    assert.deepEqual([snap.memories.length, snap.decisions.length, snap.observations.length], [1, 1, 1]);
  }
  await a.reset();
  assert.equal((await a.memories()).length, 0);
  assert.equal((await b.memories()).length, 1);
  await store.prune(Date.now() + 1000);
  assert.equal((await b.memories()).length, 0);
});
