/**
 * The worker that parses one note body. It holds decrypted text, so it does
 * nothing else: no request, no storage, no cache, no log.
 */

import { noteTree } from "@/lib/vault/note-tree";

const page = self as unknown as {
  onmessage: ((event: { data: string }) => void) | null;
  postMessage(message: unknown): void;
};

page.onmessage = ({ data }) => {
  page.postMessage({ tree: noteTree(data) });
};
page.postMessage({ ready: true });
