// The network a local devnet runs. A devnet has its own slot clock, derived
// from its genesis and latest block through its Blockfrost-compatible API, so
// this works in Node and in the browser alike.

import { customNetwork, type NetworkInput } from "@meshsdk/core";
import type { ChainProvider } from "./contract.js";

export type { NetworkInput };

export async function devnetNetwork(provider: Pick<ChainProvider, "get">): Promise<NetworkInput> {
  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  let fromGenesis = false;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) {
      slotLengthMs = Number(genesis.slot_length) * 1000;
      fromGenesis = true;
    }
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint: measure the slot length from two blocks below.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  const height = Number(block?.height);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  if (!fromGenesis && height > 10) {
    try {
      const earlier = await provider.get(`blocks/${height - 10}`);
      const dSlot = slot - Number(earlier?.slot);
      const dTime = time - Number(earlier?.time);
      if (dSlot > 0 && dTime > 0) slotLengthMs = Math.round((dTime * 1000) / dSlot);
    } catch {
      // keep 1 s slots
    }
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}
