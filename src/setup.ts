// Creates the database ahead of time. Optional locally: the server creates it when missing.
import { MemoryStore } from "./store.ts";

const store = await MemoryStore.open(process.env.DATA_DIR || "./data");
await store.close();
console.log("Database ready.");
