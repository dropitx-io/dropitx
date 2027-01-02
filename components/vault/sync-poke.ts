/**
 * A component-level poke between the sync provider and the delete flow (fix
 * N-1): a delete that commits asks for its vault's sync at once, instead of
 * waiting for the two-minute interval, the next move in the vault — or, when
 * the person has left the vault section, the next vault visit. The provider
 * registers its live runner while it is mounted; with no runner registered
 * (the person is outside the vault), the poke runs the engine's own sync for
 * that vault, which is queue-safe against the runner's next run. Keyed by
 * client: an account change gets its own set, and a locked or changed
 * account refuses the sync the way it refuses any run.
 */
import type { VaultClient } from "@/lib/vault/client";

type Poke = (vaultId: string) => void;
const pokes = new Map<VaultClient, Set<Poke>>();

export function registerPoke(client: VaultClient, poke: Poke): () => void {
  let set = pokes.get(client);
  if (set === undefined) {
    set = new Set();
    pokes.set(client, set);
  }
  set.add(poke);
  return () => {
    const current = pokes.get(client);
    if (current === undefined) return;
    current.delete(poke);
    if (current.size === 0) pokes.delete(client);
  };
}

export function pokeSync(client: VaultClient, vaultId: string): void {
  const set = pokes.get(client);
  if (set !== undefined && set.size > 0) {
    for (const poke of set) poke(vaultId);
    return;
  }
  void client.engine.syncVault(vaultId).catch(() => {});
}

/**
 * The mounted screen's reload, the same client-keyed registry (NEX-163): an
 * undo's toast outlives the pane that showed the delete, and offline no sync
 * can carry the re-read — a failed run never fires onSynced — so the undo
 * runs the reload of the screen that is open now itself. With no screen
 * mounted there is nothing to reload: the next visit reads fresh anyway.
 */
type Reload = () => void;
const reloads = new Map<VaultClient, Set<Reload>>();

export function registerReload(client: VaultClient, reload: Reload): () => void {
  let set = reloads.get(client);
  if (set === undefined) {
    set = new Set();
    reloads.set(client, set);
  }
  set.add(reload);
  return () => {
    const current = reloads.get(client);
    if (current === undefined) return;
    current.delete(reload);
    if (current.size === 0) reloads.delete(client);
  };
}

export function pokeReload(client: VaultClient): void {
  const set = reloads.get(client);
  if (set !== undefined) for (const reload of set) reload();
}
