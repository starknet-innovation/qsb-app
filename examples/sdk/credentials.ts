import { Signer as Bip322 } from "bip322-js";
import type { Credentials } from "@starknet-innovation/qsb-sdk";

export const origin = "http://127.0.0.1:8787";

export async function login(transport: typeof fetch, address: string, wif: string): Promise<Credentials> {
  async function post(path: string, body: object) {
    const response = await transport(origin + "/v1/auth/" + path, {
      method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error("Sign-in failed");
    return response.json();
  }
  const { id, message } = await post("challenge", { address });
  const expiry = /^Expires: ([^\n]+)$/m.exec(message)?.[1];
  const time = Date.parse(expiry ?? "");
  if (!/^[0-9a-f-]{36}$/.test(id) || !(time > Date.now() && time <= Date.now() + 300_000))
    throw new Error("Invalid sign-in challenge");
  const expected = [
    "QSB Vault sign-in", "Origin: " + origin, "Address: " + address, "Network: bitcoin-mainnet",
    "Nonce: " + id, "Expires: " + new Date(time).toISOString(),
    "This signature authorizes this session only. It does not authorize a Bitcoin transaction.",
  ].join("\n");
  if (message !== expected) throw new Error("Unexpected sign-in message");
  const { token } = await post("verify", { id, signature: Bip322.sign(wif, address, expected) });
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("Invalid session");
  return { get: async () => token };
}
