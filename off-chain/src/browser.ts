// What a browser app needs from Mesh besides the Bollard client, re-exported
// so the app and this package share one copy of Mesh.
export { BlockfrostProvider, BrowserWallet, deserializeAddress, KoiosProvider } from "@meshsdk/core";
export type { UTxO, Wallet as InstalledWallet } from "@meshsdk/core";
