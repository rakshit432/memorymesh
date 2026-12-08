import express, { type NextFunction, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEMO } from "./demo.ts";
import { InputError } from "./extract.ts";
import { ask } from "./query.ts";
import { MemoryStore } from "./store.ts";

if (existsSync(".env")) process.loadEnvFile(".env");

const DAY = 86_400_000;

export function createApp(root: MemoryStore) {
  const app = express();
  app.set("trust proxy", 1); // hosts such as Render end HTTPS at a proxy
  app.disable("x-powered-by");

  // No accounts: a random cookie gives each browser its own memory.
  const mine = (req: Request, res: Response) => {
    let id = req.headers.cookie?.match(/(?:^|;\s*)mm=([0-9a-f-]{36})(?:;|$)/)?.[1];
    if (!id) {
      id = randomUUID();
      res.cookie("mm", id, { httpOnly: true, sameSite: "lax", secure: req.secure, maxAge: DAY });
    }
    return root.forWorkspace(id);
  };
  app.get("/healthz", (_req, res) => { res.send("ok"); });
  app.use(express.json({ limit: "20kb" }));
  app.use(express.static(fileURLToPath(new URL("../public", import.meta.url))));

  const text = (v: unknown, name: string, max: number) => {
    if (typeof v !== "string" || !v.trim() || v.length > max) throw new InputError(`${name} is required (up to ${max} characters).`);
    return v.trim();
  };

  app.get("/api/state", async (req, res) => {
    res.json({ ...(await mine(req, res).snapshot()), extractor: process.env.GEMINI_API_KEY ? "Gemini" : "Built-in rules", demo: DEMO });
  });

  app.post("/api/messages", async (req, res) => {
    const b = req.body ?? {};
    const trust = Number(b.trust);
    if (!(trust > 0 && trust <= 1)) throw new InputError("trust must be between 0 and 1.");
    const observedAt = b.date ? Date.parse(`${b.date}T00:00:00Z`) : Date.now();
    if (Number.isNaN(observedAt)) throw new InputError("date must look like 2026-12-08.");
    res.status(201).json(await mine(req, res).ingest({ text: text(b.text, "text", 1000), source: text(b.source, "source", 80), trust, observedAt }));
  });

  app.post("/api/ask", async (req, res) => {
    res.json(ask(text(req.body?.question, "question", 300), await mine(req, res).memories(), Date.now()));
  });

  app.post("/api/reset", async (req, res) => {
    await mine(req, res).reset();
    res.status(204).end();
  });

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err instanceof InputError ? 400 : err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: status === 500 ? "Something went wrong on the server." : err.message });
  });
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const store = await MemoryStore.open(process.env.DATA_DIR || "./data");
  const prune = () => store.prune(Date.now() - DAY).catch((e) => console.error("Clean-up failed:", e));
  await prune();
  setInterval(prune, 3_600_000).unref();
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || "127.0.0.1";
  const server = createApp(store).listen(port, host, () => console.log(`MemoryMesh is running at http://localhost:${port}`));
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => server.close(async () => { await store.close(); process.exit(0); }));
}
