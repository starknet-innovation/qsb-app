import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as btc from "@scure/btc-signer";
import { createApp } from "../server/app";
import { MemoryStore } from "../server/store";
import { BITCOIN_NETWORK } from "../src/lib/network";
import { CREDENTIAL_HEADER, createSessionClient } from "../src/lib/session";

// Synthetic owners and sessions only; no wallet, chain or network.
const owner = btc.Address(BITCOIN_NETWORK).encode({ type: "wpkh", hash: new Uint8Array(20) });
const token = "A".repeat(43);
const other = "C".repeat(43);

async function setup() {
  const store = new MemoryStore();
  for (const t of [token, other])
    await store.put({
      pk: `SESSION#${createHash("sha256").update(t).digest("hex")}`,
      sk: "AUTH",
      version: 0,
      owner,
      network: "mainnet",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
  const server = createApp(store, { enabled: true, versionedAlias: true });
  const vaults = (t: string) => server.request("/api/vaults", { headers: { [CREDENTIAL_HEADER]: `Bearer ${t}` } });
  const signOut = (headers: Record<string, string>, body?: string) =>
    server.request("/api/auth/sign-out", { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
  return { store, server, vaults, signOut };
}

describe("sign-out", () => {
  it("ends that session at once and leaves the owner's other sessions", async () => {
    const { vaults, signOut } = await setup();
    expect((await vaults(token)).status).toBe(200);
    const ended = await signOut({ [CREDENTIAL_HEADER]: `Bearer ${token}` }, "{}");
    expect(ended.status).toBe(200);
    expect(await ended.json()).toEqual({ signedOut: true });
    expect(ended.headers.get("cache-control")).toBe("no-store");
    const after = await vaults(token);
    expect(after.status).toBe(401);
    expect(await after.json()).toMatchObject({ code: "session_expired" });
    expect((await vaults(other)).status).toBe(200);
  });

  it("takes no body, reads an Authorization bearer, and then refuses the ended session", async () => {
    const { vaults, signOut } = await setup();
    expect((await signOut({ Authorization: `Bearer ${token}` })).status).toBe(200);
    const again = await signOut({ Authorization: `Bearer ${token}` });
    expect(again.status).toBe(401);
    expect(await again.json()).toMatchObject({ code: "session_expired" });
    expect((await vaults(token)).status).toBe(401);
  });

  it("needs a session token, refuses a body with fields, and is on the versioned alias", async () => {
    const { server, vaults, signOut } = await setup();
    const none = await signOut({});
    expect(none.status).toBe(401);
    expect(await none.json()).toMatchObject({ code: "auth_required" });
    // An API key is revoked instead (api_keys_disabled here, api_key_not_allowed with keys on).
    expect((await signOut({ [CREDENTIAL_HEADER]: "Bearer qsb_mainnet_" + "B".repeat(43) })).status).not.toBe(200);
    expect((await signOut({ [CREDENTIAL_HEADER]: `Bearer ${token}` }, JSON.stringify({ all: true }))).status).toBe(400);
    expect((await vaults(token)).status).toBe(200);
    const v1 = await server.request("/v1/auth/sign-out", { method: "POST", headers: { [CREDENTIAL_HEADER]: `Bearer ${token}` } });
    expect(v1.status).toBe(200);
    expect((await vaults(token)).status).toBe(401);
  });

  it("the session client drops its token first and ends it on the service", async () => {
    const { server, vaults } = await setup();
    const fetcher = ((input: RequestInfo | URL, init?: RequestInit) =>
      server.request(String(input), init)) as typeof fetch;
    const client = createSessionClient(fetcher, "/api");
    client.restoreSession(token);
    await client.signOut();
    expect(client.currentToken()).toBeUndefined();
    expect((await vaults(token)).status).toBe(401);
    // An ended session counts as signed out; with no session it sends nothing.
    client.restoreSession(token);
    await client.signOut();
    await client.signOut();
  });
});
