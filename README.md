# MemoryMesh

Long-term memory for AI agents that notices when facts conflict. Built for SNH'26, AI track, problem **SNH-AI-03**.

Most agent memories store everything and retrieve whatever looks similar. MemoryMesh decides what each new message does to what it already knows: **replace**, **modify**, **coexist** or **reject**. It keeps the history, the sources and the reason.

**Live demo:** https://memorymesh-n3fu.onrender.com (free hosting, so the first load can take a minute; then press **Play all**)

**Video:** https://youtu.be/Ujan4AxiQho

## Run it

Needs Node 20.12 or newer. There is no database to install.

```bash
npm install
npm start        # http://localhost:3000
npm test         # 11 tests
npm run eval     # comparison with a "last write wins" memory
```

To read free-form language, copy `.env.example` to `.env` and add a Gemini key. Without one, built-in patterns understand sentences like "Server A uses Python 3.10", "Priya is in Pune until 2026-12-20" and "Correction: the owner of Atlas is Sara".

With a key set, message text is sent to Google's Gemini API.

### Deploy

`render.yaml` sets up a free Render web service. The free plan has no permanent disk, so stored memories are lost when the service restarts. No Gemini key is set, so the hosted version uses the built-in patterns.

## How it works

```
message -> extract claims -> decide -> update graph -> ask
           extract.ts        engine.ts  store.ts       query.ts
           (Gemini or rules) (pure code) (Postgres)    (no LLM)
```

The LLM only turns language into structured claims. Plain code decides what to believe, so the same claims always give the same decision and each one has a reason.

| Expected output | Where |
| --- | --- |
| Memory graph | `memories` and `edges` in `src/store.ts`, drawn in `public/app.js` |
| Contradiction engine | `decide()` in `src/engine.ts` |
| Temporal reasoning | `validFrom` / `validTo` on each memory, date handling in `src/query.ts` |
| Provenance tracker | `observations`, `evidence` and `decisions` tables |
| Context-aware retrieval | `ask()` in `src/query.ts` |
| Conflicting-data demo | `src/demo.ts` |

### The decision, in order

1. Nothing stored: **create**.
2. Different context, such as staging: **coexist**.
3. Same value: **reinforce** the existing memory.
4. Attribute can hold several values, such as skills: **coexist**.
5. A period no stored fact covers: **coexist** as history.
6. Explicit correction: **modify**. The old value was never true.
7. More precise value, 3.12 to 3.12.4: **modify**.
8. Has an end date inside a longer fact: **coexist** as a temporary exception.
9. A real contradiction: compare beliefs. Stronger evidence or a credible "migrated to" means **replace**, clearly weaker means **reject**, and a gap under 15 points means both stay as **disputed**.

### Belief

- `strength = source trust x certainty` ("maybe" lowers certainty to 0.6).
- Sources combine as `1 - (1 - s1)(1 - s2)...`. Only the best statement per source counts, so repeating a claim does not make it truer.
- Belief halves over a set number of days without confirmation: 365 for versions, 540 for locations.

### Two ideas worth showing

- **Rejected is not deleted.** Weak claims are quarantined. If an independent source later agrees, the old evidence counts and the claim can win.
- **Dependencies.** When Server A leaves Python 3.10, the Billing API image built on 3.10 is flagged for review, and so is anything built on that.

## Benchmark

`npm run eval` feeds the 14 demo messages to both memories and asks 8 questions. MemoryMesh answers 8 correctly and "last write wins" answers 4. These are the project's own demo cases, so this shows the behaviour and is **not** a measure of general accuracy.

## Limits

- The trust of a source is set by whoever adds the message. It is not learned, and source names are not authenticated.
- The half-lives and the 15-point margin are hand-chosen.
- Questions are matched by words and a few synonyms, not embeddings.
- PGlite runs Postgres inside one Node process. The SQL is standard Postgres, but moving to a shared server needs a different driver and locking per subject and attribute.
- There are no accounts. A random cookie gives each browser its own memory, which is deleted about a day after its last message. A memory holds up to 200 messages.
- It listens on localhost only by default. Set `HOST=0.0.0.0` to host it.

## Disclosure

- Libraries: Express, PGlite (Postgres), tsx, TypeScript.
- Model: Google Gemini, optional, for claim extraction only.
- Development: built with help from Claude, an AI assistant by Anthropic.
- Data: the demo messages are invented.
