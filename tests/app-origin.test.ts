import { afterEach, beforeEach, expect, it } from "vitest";
import * as btc from "@scure/btc-signer";
import { createApp } from "../server/app";
import { MemoryStore } from "../server/store";
import { BITCOIN_NETWORK } from "../src/lib/network";

const owner = btc.Address(BITCOIN_NETWORK).encode({ type: "wpkh", hash: new Uint8Array(20) });
const deployed = "https://qsb-one.example";
let previous: { origin?: string; service?: string };
beforeEach(() => {
  previous = { origin: process.env.APP_ORIGIN, service: process.env.K_SERVICE };
  delete process.env.APP_ORIGIN;
  delete process.env.K_SERVICE;
});
afterEach(() => {
  for (const [key, value] of [["APP_ORIGIN", previous.origin], ["K_SERVICE", previous.service]] as const)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

const request = (app: ReturnType<typeof createApp>) =>
  app.request("/api/auth/challenge", {
    method: "POST",
    headers: { "content-type": "application/json", origin: deployed },
    body: JSON.stringify({ address: owner }),
  });
const challenge = async (app: ReturnType<typeof createApp>) => {
  const r = await request(app);
  return { origin: (await r.json()).message.split("\n")[1], cors: r.headers.get("access-control-allow-origin") };
};

it("names the deployment's origin from APP_ORIGIN, which Terraform sets", async () => {
  process.env.K_SERVICE = "qsb-api";
  process.env.APP_ORIGIN = deployed;
  expect(await challenge(createApp(new MemoryStore()))).toEqual({ origin: `Origin: ${deployed}`, cors: deployed });
});

it("off Cloud Run without APP_ORIGIN, names the local dev origin", async () => {
  expect((await challenge(createApp(new MemoryStore()))).origin).toBe("Origin: http://127.0.0.1:5173");
});

it("on Cloud Run without APP_ORIGIN, refuses sign-in with no CORS origin, and keeps other routes up", async () => {
  process.env.K_SERVICE = "qsb-api";
  const store = new MemoryStore();
  const app = createApp(store);
  const refused = await request(app);
  expect(refused.status).toBe(503);
  expect(await refused.json()).toMatchObject({ code: "app_origin_unavailable" });
  expect(refused.headers.get("access-control-allow-origin")).toBeNull();
  expect([...store.rows.keys()].some((key) => key.startsWith("CHALLENGE#"))).toBe(false);
  expect((await app.request("/api/health")).status).toBe(200);
});

it("allows the GitHub Pages origin for CORS with or without APP_ORIGIN, but names only the app's origin", async () => {
  process.env.K_SERVICE = "qsb-api";
  const pages = "https://starknet-innovation.github.io";
  const preflight = (app: ReturnType<typeof createApp>, origin: string) =>
    app.request("/v1/auth/challenge", {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
    });
  const early = createApp(new MemoryStore(), { versionedAlias: true });
  expect((await preflight(early, pages)).headers.get("access-control-allow-origin")).toBe(pages);
  expect((await preflight(early, deployed)).headers.get("access-control-allow-origin")).toBeNull();
  process.env.APP_ORIGIN = deployed;
  const app = createApp(new MemoryStore(), { versionedAlias: true });
  expect((await preflight(app, pages)).headers.get("access-control-allow-origin")).toBe(pages);
  expect((await preflight(app, deployed)).headers.get("access-control-allow-origin")).toBe(deployed);
  expect((await preflight(app, "https://evil.github.io")).headers.get("access-control-allow-origin")).toBeNull();
  const signIn = await app.request("/v1/auth/challenge", {
    method: "POST",
    headers: { "content-type": "application/json", origin: pages },
    body: JSON.stringify({ address: owner }),
  });
  expect(signIn.headers.get("access-control-allow-origin")).toBe(pages);
  expect((await signIn.json()).message.split("\n")[1]).toBe(`Origin: ${deployed}`);
});
