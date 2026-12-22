// The memory store against the store contract.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryVaultStore } from "./memory-store.ts";
import { runStoreContract } from "./store-contract.mjs";

runStoreContract("memory", async () => createMemoryVaultStore(), { test, assert });
