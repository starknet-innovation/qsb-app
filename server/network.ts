import { NETWORK_CONFIG } from "../src/lib/network";

export const transactionsEnabled = process.env.QSB_MAINNET_ENABLED === "true";
/** The chain providers, in the order they are asked. `ESPLORA_URL` replaces them with one. */
export const chainBases: readonly string[] = process.env.ESPLORA_URL ? [process.env.ESPLORA_URL] : NETWORK_CONFIG.chainUrls;
export const minerBase = NETWORK_CONFIG.minerUrl;
