import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import {
  fingerprint,
  assertPaidSolverContract,
  assertSolverPin,
  assertVaultConfiguration,
  pinSolver,
  solverRelease,
  currentSolverId,
  vaultConfiguration,
  externalSolverDescriptorSchema,
  solverRegistry,
  solverReleases,
} from "../src/lib/provenance";
const vault = () => ({
  network: "mainnet",
  config: "A",
  scriptHex: "51",
  scriptHash: createHash("sha256")
    .update(Buffer.from("51", "hex"))
    .digest("hex"),
  publicStateJson: JSON.stringify({
    config: "A",
    full_script_hex: "51",
    n: 150,
  }),
});
describe("immutable vault and solver provenance", () => {
  it("pins exact parameters and preserves legacy vault readability", () => {
    const v = vault();
    const p = pinSolver(v);
    expect(assertSolverPin(p, v).id).toBe(currentSolverId);
    expect(
      assertVaultConfiguration({ ...v, configuration: vaultConfiguration(v) }),
    ).toEqual(vaultConfiguration(v));
  });
  it("rejects changed public parameters", () => {
    const v = vault();
    const p = pinSolver(v);
    v.publicStateJson = '{"n":151}';
    expect(() => assertSolverPin(p, v)).toThrow("SolverVaultMismatch");
  });
  it("rejects script changes", () => {
    const v = vault();
    const p = pinSolver(v);
    v.scriptHex = "52";
    expect(() => assertSolverPin(p, v)).toThrow("VaultScriptHashMismatch");
  });
  it("rejects a vault that omits its network", () => {
    const { network: _network, ...v } = vault();
    expect(() => vaultConfiguration(v)).toThrow(
      "Unsupported QSB network configuration",
    );
  });
  it("rejects changed network", () => {
    const v = vault();
    const p = pinSolver(v);
    v.network = "testnet4";
    expect(() => assertSolverPin(p, v)).toThrow("SolverVaultMismatch");
  });
  it("rejects modified flags even with retained release id", () => {
    const v = vault();
    const p = pinSolver(v);
    if (!("flags" in p.descriptor)) throw new Error("Expected archive");
    p.descriptor.flags.pinning.push("-DUNSAFE=1");
    expect(() => assertSolverPin(p, v)).toThrow("SolverReleaseMismatch");
  });
  it("rejects unknown release instead of choosing latest", () => {
    expect(() => solverRelease("future")).toThrow("UnsupportedSolverRelease");
  });
  it("returns isolated descriptors so callers cannot mutate registry", () => {
    const d = solverRelease(currentSolverId);
    d.kernelCommit = "changed";
    expect(solverRelease(currentSolverId).kernelCommit).not.toBe("changed");
  });
  it("rejects a forged configuration snapshot", () => {
    const v = vault();
    expect(() =>
      assertVaultConfiguration({
        ...v,
        configuration: { ...vaultConfiguration(v), generatorCommit: "changed" },
      }),
    ).toThrow("VaultConfigurationMismatch");
  });
  it("canonicalizes public object key order", () => {
    const v = vault();
    const p = pinSolver(v);
    v.publicStateJson = '{"n":150,"full_script_hex":"51","config":"A"}';
    expect(() => assertSolverPin(p, v)).not.toThrow();
  });
});

it("preserves the archived descriptor byte-for-byte without requiring CUDA sources", async () => {
  const { readFileSync } = await import("node:fs");
  expect(
    createHash("sha256")
      .update(readFileSync("src/lib/releases/qsb-config-a-ranked-v2.json"))
      .digest("hex"),
  ).toBe("76cec4ab084e3c40501ecb8245a7b2968dadc7d587840a82adc5382544255c59");
});
import publishedV2 from "../src/lib/releases/qsb-solver-v0-1-0.json";
import rankedContract from "../contracts/ranked-v2.json";
const external = () => ({
  schemaVersion: 3,
  searchContract: fingerprint(rankedContract),
  id: "qsb-external-test",
  protocol: "qsb-config-a-v1",
  generatorCommit: "2c9172051d5c150ef0a994ca6b988a08a3ef9e85",
  searchVersion: "ranked-v2",
  solverRepository: "https://github.com/starknet-innovation/qsb-solver",
  solverCommit: "a".repeat(40),
  kernelCommit: "b".repeat(40),
  image: "ghcr.io/starknet-innovation/qsb-solver@sha256:" + "c".repeat(64),
});
it("registers a source-independent immutable external release", () => {
  const descriptor = externalSolverDescriptorSchema.parse(external());
  expect(descriptor).not.toHaveProperty("sourceHashes");
  const registered = solverRegistry([descriptor]);
  expect(JSON.parse(registered.get(descriptor.id)!)).toEqual(descriptor);
  expect(registered.has(currentSolverId)).toBe(true);
});
it.each([
  { searchVersion: "ranked-v3" },
  { searchContract: "d".repeat(64) },
  { searchContract: undefined },
  { schemaVersion: 2 },
  { solverCommit: "main" },
  { image: "ghcr.io/starknet-innovation/qsb-solver:latest" },
  { image: "123456789012.dkr.ecr.eu-west-2.amazonaws.com/qsb-solver@sha256:" + "c".repeat(64) },
  { image: "123456789012.dkr.ecr.eu-west-1.amazonaws.com/qsb-solver@sha256:" + "c".repeat(64) },
  { solverRepository: "https://example.com/solver" },
  { sourceHashes: {} },
  { protocol: "other" },
])("rejects incompatible or unpinned external descriptors %j", (change) => {
  expect(() => solverRegistry([{ ...external(), ...change }])).toThrow();
});
it("refuses duplicate releases and archived ID replacement", () => {
  expect(() => solverRegistry([external(), external()])).toThrow(
    "DuplicateSolverRelease",
  );
  expect(() =>
    solverRegistry([{ ...external(), id: currentSolverId }]),
  ).toThrow("DuplicateSolverRelease");
});

it("pins published Config A releases while retaining the archived default", () => {
  const releases = solverReleases().filter((release) => "schemaVersion" in release && release.protocol === "qsb-config-a-v1");
  expect(releases.length).toBeGreaterThan(0);
  for (const release of releases) {
    const v = vault();
    const pin = pinSolver(v, release.id);
    expect(assertSolverPin(pin, v)).toEqual(release);
    expect(pin.descriptor).not.toHaveProperty("sourceHashes");
    expect(pinSolver(v).descriptor.id).toBe(currentSolverId);
  }
});

it("retains published v2 verbatim but refuses new paid work without a tested contract", () => {
  const old = solverRelease(publishedV2.id);
  expect(() => assertPaidSolverContract(old)).toThrow("SolverSearchContractRequired");
  expect(() => assertPaidSolverContract(externalSolverDescriptorSchema.parse(external()))).not.toThrow();
});

import publishedPqb from "../src/lib/releases/qsb-solver-pqb-aws-sm86-v0-1-0.json";
import publicPqbFixture from "./fixtures/pqb-reference.json";
import { adoptPqb } from "../src/lib/pqb";

it("pins the enrolled PQB release only to PQB vaults and requires explicit selection", () => {
  const generated = adoptPqb(JSON.stringify({ config: "PQB", seed: publicPqbFixture.seed }));
  const v = {
    network: "mainnet", config: "PQB", scriptHex: generated.scriptHex,
    scriptHash: createHash("sha256").update(Buffer.from(generated.scriptHex, "hex")).digest("hex"),
    publicStateJson: generated.publicStateJson,
  };
  const release = solverRelease(publishedPqb.id);
  expect(release).toEqual(publishedPqb);
  expect(() => assertPaidSolverContract(release)).not.toThrow();
  expect(assertSolverPin(pinSolver(v, release.id), v)).toEqual(release);
  expect(() => pinSolver(v)).toThrow("SolverVaultProtocolMismatch");
  expect(() => pinSolver(vault(), release.id)).toThrow("SolverVaultProtocolMismatch");
});

import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import publishedPqbPick2 from "../src/lib/releases/qsb-solver-pqb-aws-sm86-v0-2-0.json";
import publicPqbFixtureV1 from "./fixtures/pqb-reference-v1.json";
import { grinderRelease } from "../src/lib/releases/registry.generated";
import { solverSearchContracts } from "../src/lib/search-contracts.generated";
import { grinderDescriptorSchema, solverServesVault } from "../src/lib/provenance";
import { assertSolverRuntime } from "../server/search-protocol";

const pqbVault = (seed: string, version?: "v1") => {
  const generated = adoptPqb(JSON.stringify({ config: "PQB", seed, ...(version ? { version } : {}) }));
  return { network: "mainnet", config: "PQB", scriptHex: generated.scriptHex, scriptHash: generated.scriptHash,
    publicStateJson: generated.publicStateJson };
};
/** Sorted-key JSON without whitespace: what the generator hashes for a contract of strings and integers. */
const sortedJson = (value: unknown): string => Array.isArray(value) ? `[${value.map(sortedJson).join(",")}]`
  : value !== null && typeof value === "object"
    ? `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${sortedJson((value as Record<string, unknown>)[k])}`).join(",")}}`
    : JSON.stringify(value);
const grinderContractHash = () => createHash("sha256")
  .update(sortedJson(JSON.parse(readFileSync("contracts/pqb-grinder-v1.json", "utf8")))).digest("hex");
const grinderReleaseId = (commit: string, searchContract: string) => "pqb-grinder-v1-" +
  createHash("sha256").update(JSON.stringify([commit, searchContract])).digest("hex");
const grinder = () => structuredClone(grinderRelease) as Record<string, unknown>;

describe("the grinder release", () => {
  it("is derived from the vendored pqb commit and the pqb-grinder-v1 contract", () => {
    const pqb = JSON.parse(readFileSync("src/pqb-core/provenance.json", "utf8"));
    expect(grinderRelease).toEqual({
      schemaVersion: 4,
      id: grinderReleaseId(pqb.commit, grinderContractHash()),
      protocol: "pqb-v1",
      generatorCommit: pqb.constructions.v1,
      searchVersion: "pqb-grinder-v1",
      searchContract: grinderContractHash(),
      grinderRepository: pqb.repository,
      grinderCommit: pqb.commit,
      kernelCommit: pqb.commit,
    });
    expect(grinderRelease.id).toMatch(/^pqb-grinder-v1-[0-9a-f]{64}$/);
    expect(grinderRelease).not.toHaveProperty("image");
    expect(grinderRelease.kernelCommit).toBe(grinderRelease.grinderCommit);
    expect(solverSearchContracts["pqb-grinder-v1"]).toBe(grinderContractHash());
    expect(grinderDescriptorSchema.parse(grinderRelease)).toEqual(grinderRelease);
    expect(solverRelease(grinderRelease.id)).toEqual(grinderRelease);
    expect(() => assertPaidSolverContract(solverRelease(grinderRelease.id))).not.toThrow();
    expect(() => assertSolverRuntime(solverRelease(grinderRelease.id))).not.toThrow();
  });

  it("is the only schema-4 release in the registry", () => {
    expect(solverReleases().filter((release) => "schemaVersion" in release && release.schemaVersion === 4))
      .toEqual([grinderRelease]);
  });

  it("is what the generator writes from the committed sources, with the same contract hashes", () => {
    const root = mkdtempSync(join(tmpdir(), "qsb-registry-"));
    try {
      for (const dir of ["scripts", "server", "contracts", "src/lib/releases", "src/pqb-core"]) mkdirSync(join(root, dir), { recursive: true });
      cpSync("scripts/generate-solver-registry.mjs", join(root, "scripts/generate-solver-registry.mjs"));
      cpSync("server/grinder-identifiers.json", join(root, "server/grinder-identifiers.json"));
      cpSync("src/pqb-core/provenance.json", join(root, "src/pqb-core/provenance.json"));
      for (const name of readdirSync("contracts")) cpSync(join("contracts", name), join(root, "contracts", name));
      for (const name of readdirSync("src/lib/releases").filter((name) => name.endsWith(".json")))
        cpSync(join("src/lib/releases", name), join(root, "src/lib/releases", name));
      execFileSync("node", ["scripts/generate-solver-registry.mjs"], { cwd: root });
      for (const file of ["src/lib/releases/registry.generated.ts", "src/lib/search-contracts.generated.ts"])
        expect(readFileSync(join(root, file), "utf8"), file).toBe(readFileSync(file, "utf8"));

      const contractPath = join(root, "contracts/pqb-grinder-v1.json");
      const contract = JSON.parse(readFileSync(contractPath, "utf8"));
      // Editing only the contract must not replace the descriptor under the existing ID.
      contract.shapes.pinning.seconds += 1;
      writeFileSync(contractPath, JSON.stringify(contract));
      execFileSync("node", ["scripts/generate-solver-registry.mjs"], { cwd: root });
      const updated = readFileSync(join(root, "src/lib/releases/registry.generated.ts"), "utf8");
      const updatedContract = createHash("sha256").update(sortedJson(contract)).digest("hex");
      expect(updated).toContain(`"id": "${grinderReleaseId(grinderRelease.grinderCommit, updatedContract)}"`);
      expect(updated).not.toContain(`"id": "${grinderRelease.id}"`);
      expect(updated).toContain(`"grinderCommit": "${grinderRelease.grinderCommit}"`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    { extra: true },
    { image: "ghcr.io/starknet-innovation/qsb-solver@sha256:" + "c".repeat(64) },
    { solverCommit: "a".repeat(40) },
    { grinderRepository: "https://github.com/starknet-innovation/qsb-solver" },
    { grinderRepository: "https://github.com/fireblocks-labs/pqb.git" },
    { kernelCommit: "b".repeat(40) },
    { grinderCommit: "b".repeat(40) },
    { grinderCommit: "main", kernelCommit: "main" },
    { generatorCommit: "2c9172051d5c150ef0a994ca6b988a08a3ef9e85" },
    { generatorCommit: "ab".repeat(20) },
    { protocol: "qsb-config-a-v1" },
    { searchVersion: "pqb-ranked-v2" },
    { searchContract: undefined },
    { id: "Latest" },
  ])("rejects a grinder descriptor changed by %j", (change) => {
    expect(() => grinderDescriptorSchema.parse({ ...grinder(), ...change })).toThrow();
    expect(() => solverRegistry([{ ...grinder(), ...change }])).toThrow();
  });

  it("accepts a grinder descriptor naming either PQB construction as its generator", () => {
    const pqb = JSON.parse(readFileSync("src/pqb-core/provenance.json", "utf8"));
    for (const generatorCommit of Object.values(pqb.constructions))
      expect(() => grinderDescriptorSchema.parse({ ...grinder(), generatorCommit })).not.toThrow();
  });

  it.each([solverSearchContracts["pqb-ranked-v2"], solverSearchContracts["ranked-v2"], "d".repeat(64)])(
    "is not registered or paid under search contract %s", (searchContract) => {
      expect(() => solverRegistry([{ ...grinder(), searchContract }])).toThrow("SolverSearchContractMismatch");
      expect(() => assertPaidSolverContract({ ...grinderRelease, searchContract } as never)).toThrow("SolverSearchContractRequired");
    });

  it("refuses a second release under its id", () => {
    expect(() => solverRegistry([grinder(), grinder()])).toThrow("DuplicateSolverRelease");
  });

  it("serves and pins PQB vaults of both constructions", () => {
    for (const v of [pqbVault(publicPqbFixture.seed), pqbVault(publicPqbFixtureV1.seed, "v1")]) {
      const configuration = vaultConfiguration(v);
      expect(solverServesVault(grinderRelease, configuration)).toBe(true);
      const pin = pinSolver(v, grinderRelease.id);
      expect(pin.descriptor).toEqual(grinderRelease);
      expect(pin.releaseHash).toBe(fingerprint(grinderRelease));
      expect(pin.vaultConfigurationHash).toBe(fingerprint(configuration));
      expect(assertSolverPin(pin, v)).toEqual(grinderRelease);
      expect(() => assertSolverRuntime(assertSolverPin(pin, v))).not.toThrow();
      // The pin names the release as registered and the vault as configured.
      expect(() => assertSolverPin({ ...pin, descriptor: { ...pin.descriptor, kernelCommit: "b".repeat(40) } as never }, v))
        .toThrow("SolverReleaseMismatch");
      expect(() => assertSolverPin({ ...pin, releaseHash: "0".repeat(64) }, v)).toThrow("SolverReleaseMismatch");
      expect(() => assertSolverPin(pin, { ...v, network: "testnet4" })).toThrow("SolverVaultMismatch");
    }
    const v0 = pqbVault(publicPqbFixture.seed), v1 = pqbVault(publicPqbFixtureV1.seed, "v1");
    expect(() => assertSolverPin(pinSolver(v0, grinderRelease.id), v1)).toThrow("SolverVaultMismatch");
  });

  it("serves no Config A vault", () => {
    const v = vault(), configuration = vaultConfiguration(v);
    const grinders = solverReleases().filter((release) => "schemaVersion" in release && release.schemaVersion === 4);
    expect(grinders.length).toBeGreaterThan(0);
    for (const release of grinders) {
      expect(solverServesVault(release, configuration)).toBe(false);
      expect(() => pinSolver(v, release.id)).toThrow("SolverVaultProtocolMismatch");
    }
    // A pin forged from another vault's grinder pin does not verify for a Config A vault either.
    const pin = pinSolver(pqbVault(publicPqbFixtureV1.seed, "v1"), grinderRelease.id);
    expect(() => assertSolverPin(pin, v)).toThrow("SolverVaultProtocolMismatch");
  });
});

describe("pins to qsb-solver releases", () => {
  it("still verify for the vaults they served, and are never searched", () => {
    const configA = vault(), v0 = pqbVault(publicPqbFixture.seed), v1 = pqbVault(publicPqbFixtureV1.seed, "v1");
    const retired = solverReleases().filter((release) => !("grinderCommit" in release));
    expect(retired.map((release) => release.id)).toEqual(expect.arrayContaining([currentSolverId, publishedV2.id, publishedPqb.id, publishedPqbPick2.id]));
    let verified = 0;
    for (const release of retired) {
      expect(() => assertSolverRuntime(release), release.id).toThrow("SolverRuntimeMismatch");
      for (const v of [configA, v0, v1]) {
        if (!solverServesVault(release, vaultConfiguration(v))) {
          expect(() => pinSolver(v, release.id)).toThrow("SolverVaultProtocolMismatch");
          continue;
        }
        expect(assertSolverPin(pinSolver(v, release.id), v)).toEqual(release);
        verified++;
      }
    }
    // Four Config A releases and the archive on the Config A vault; v0.1.0 on v0; v0.2.0 on v0 and v1.
    expect(verified).toBe(5 + 1 + 2);
  });
});
