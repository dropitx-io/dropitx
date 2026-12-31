import type { ParseWorker } from "@/lib/vault/note-prepare";

/** The bundler turns this into a script of the app's own origin (CSP: worker-src 'self'). */
export function createNoteWorker(): ParseWorker {
  return new Worker(new URL("./note-parse.worker.ts", import.meta.url), { type: "module" }) as unknown as ParseWorker;
}
