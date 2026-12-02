import { solverSearchContracts } from "./search-contracts.generated";
import { PQB_CONSTRUCTION_COMMITS, PQB_PROTOCOL, PQB_SEARCH_VERSION, isPqbGeneratorCommit, pqbConstructionOf } from "./pqb-identity";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import publishedV2 from "./releases/qsb-solver-v0-1-0.json";
import archived from "./releases/qsb-config-a-ranked-v2.json";
import pqbPick2Release from "./releases/qsb-solver-pqb-aws-sm86-v0-2-0.json";
import { z } from "zod";
import externalDescriptors from "./releases/registry.generated";
import type { PublicVault } from "./model";

const commit = z.string().regex(/^[a-f0-9]{40}$/);
const releaseId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,127}$/);
const contractHash = z.string().regex(/^[a-f0-9]{64}$/);
/** A qsb-solver release. Registered so the jobs that pinned one stay readable; none is served. */
export const externalSolverDescriptorSchema = z
  .object({
    schemaVersion: z.literal(3),
    searchContract: contractHash,
    id: releaseId,
    protocol: z.enum(["qsb-config-a-v1", "pqb-v1"]),
    generatorCommit: commit,
    searchVersion: z.enum(["ranked-v2", "pqb-ranked-v2"]),
    solverRepository: z.literal(
      "https://github.com/starknet-innovation/qsb-solver",
    ),
    solverCommit: commit,
    // Wire identity is separate from the external repository's release commit.
    kernelCommit: commit,
    image: z
      .string()
      .regex(/^ghcr\.io\/starknet-innovation\/qsb-solver@sha256:[a-f0-9]{64}$/),
  })
  .strict().superRefine((d, ctx) => {
    if (!(d.protocol === "pqb-v1" ? isPqbGeneratorCommit(d.generatorCommit) : d.generatorCommit === "2c9172051d5c150ef0a994ca6b988a08a3ef9e85")
      || d.searchVersion !== (d.protocol === "pqb-v1" ? "pqb-ranked-v2" : "ranked-v2"))
      ctx.addIssue({ code: "custom", message: "Incompatible solver protocol, generator or search version" });
  });
/**
 * The upstream PQB grinder at one commit, searched under the pqb-grinder-v1 contract. It names no
 * image: the worker image is a deployment setting the compute provider checks (server/runpod.ts).
 */
export const grinderDescriptorSchema = z
  .object({
    schemaVersion: z.literal(4),
    id: releaseId,
    protocol: z.literal(PQB_PROTOCOL),
    generatorCommit: commit,
    searchVersion: z.literal(PQB_SEARCH_VERSION),
    searchContract: contractHash,
    grinderRepository: z.literal("https://github.com/fireblocks-labs/pqb"),
    grinderCommit: commit,
    kernelCommit: commit,
  })
  .strict().superRefine((d, ctx) => {
    if (!isPqbGeneratorCommit(d.generatorCommit) || d.kernelCommit !== d.grinderCommit)
      ctx.addIssue({ code: "custom", message: "Incompatible grinder generator or kernel commit" });
  });
export type GrinderDescriptor = z.infer<typeof grinderDescriptorSchema>;
export type SolverDescriptor =
  | typeof archived
  | typeof publishedV2
  | z.infer<typeof externalSolverDescriptorSchema>
  | GrinderDescriptor;
const versioned = z.discriminatedUnion("schemaVersion", [externalSolverDescriptorSchema, grinderDescriptorSchema]);
export function solverRegistry(descriptors: unknown[]) {
  const registry = new Map<string, string>([
    [archived.id, canonical(archived)],
  ]);
  for (const input of descriptors) {
    // Preserve the exact published legacy descriptor, never broaden legacy enrollment.
    const descriptor =
      canonical(input) === canonical(publishedV2)
        ? publishedV2
        : versioned.parse(input);
    if (
      "searchContract" in descriptor &&
      descriptor.searchContract !== solverSearchContracts[descriptor.searchVersion as keyof typeof solverSearchContracts]
    )
      throw new Error("SolverSearchContractMismatch");
    if (registry.has(descriptor.id)) throw new Error("DuplicateSolverRelease");
    registry.set(descriptor.id, canonical(descriptor));
  }
  return registry;
}

// Append releases; never edit an archived descriptor or resolve through 'latest'.
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map(
        (k) =>
          `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value);
}
export const fingerprint = (value: unknown) =>
  bytesToHex(sha256(new TextEncoder().encode(canonical(value))));
export function assertPaidSolverContract(descriptor: SolverDescriptor): void {
  if (
    "schemaVersion" in descriptor &&
    (!("searchContract" in descriptor) ||
      descriptor.searchContract !== solverSearchContracts[descriptor.searchVersion as keyof typeof solverSearchContracts])
  )
    throw new Error("SolverSearchContractRequired");
}
const registry = solverRegistry(externalDescriptors);
export const currentSolverId = archived.id;
export function solverRelease(id: string): SolverDescriptor {
  const json = registry.get(id);
  if (!json) throw new Error("UnsupportedSolverRelease");
  return JSON.parse(json) as SolverDescriptor;
}
export function solverReleases(): SolverDescriptor[] {
  return [...registry.keys()].map(solverRelease);
}
type VaultInput = {
  network?: string;
  config: string;
  scriptHex: string;
  scriptHash: string;
  publicStateJson: string;
};
export function vaultConfiguration(v: VaultInput) {
  if (v.config !== "A" && v.config !== "PQB") throw new Error("UnsupportedVaultProtocol");
  if (typeof v.network !== "string" || v.network === "")
    throw new Error("Unsupported QSB network configuration");
  const network = v.network;
  return {
    protocol: v.config === "PQB" ? "pqb-v1" as const : "qsb-config-a-v1" as const,
    // A PQB vault's generator is the commit of its own construction.
    generatorCommit: v.config === "PQB"
      ? PQB_CONSTRUCTION_COMMITS[pqbConstructionOf(JSON.parse(v.publicStateJson))]
      : "2c9172051d5c150ef0a994ca6b988a08a3ef9e85",
    network,
    config: v.config as "A" | "PQB",
    scriptHash: v.scriptHash,
    scriptBytesHash: bytesToHex(
      sha256(
        Uint8Array.from(v.scriptHex.match(/../g) ?? [], (x) => parseInt(x, 16)),
      ),
    ),
    publicStateHash: fingerprint(JSON.parse(v.publicStateJson)),
  };
}
/** A vault's public record with its configuration, which every vault carries. */
export function withVaultConfiguration(
  record: Omit<PublicVault, "configuration">,
): PublicVault {
  return { ...record, configuration: vaultConfiguration(record) };
}
export function assertVaultConfiguration(
  v: VaultInput & { configuration?: unknown },
) {
  const expected = vaultConfiguration(v);
  if (expected.scriptBytesHash !== v.scriptHash)
    throw new Error("VaultScriptHashMismatch");
  if (v.configuration && canonical(v.configuration) !== canonical(expected))
    throw new Error("VaultConfigurationMismatch");
  return expected;
}
/**
 * PQB kernels that search the v1 pick2 table, whose deletion boundaries are 21 bytes apart. The
 * kernel of an eccdd09-only release assumes at least 22 and would skip work on a v1 vault. A
 * release naming v1's generator qualifies too, as the grinder descriptor does: it serves v0 and
 * v1 vaults. The v0.2.0 qsb-solver release carries the 82c7cba CUDA import.
 */
const PICK2_KERNELS: ReadonlySet<string> = new Set([pqbPick2Release.kernelCommit]);
/**
 * Whether a solver release can search a vault: the same protocol and, for PQB, any generator of
 * the compatible set (pqb-identity.ts), with a pick2-capable kernel for a v1 vault; for Config A,
 * the same generator.
 */
export function solverServesVault(
  descriptor: Pick<SolverDescriptor, "protocol" | "generatorCommit"> & { kernelCommit?: string },
  configuration: { protocol: string; generatorCommit: string },
): boolean {
  if (descriptor.protocol !== configuration.protocol) return false;
  if (descriptor.protocol !== "pqb-v1") return descriptor.generatorCommit === configuration.generatorCommit;
  if (!isPqbGeneratorCommit(descriptor.generatorCommit) || !isPqbGeneratorCommit(configuration.generatorCommit))
    return false;
  return configuration.generatorCommit !== PQB_CONSTRUCTION_COMMITS.v1
    || descriptor.generatorCommit === PQB_CONSTRUCTION_COMMITS.v1
    || (descriptor.kernelCommit !== undefined && PICK2_KERNELS.has(descriptor.kernelCommit));
}
export function pinSolver(
  v: VaultInput & { configuration?: unknown },
  solverId = currentSolverId,
) {
  const configuration = assertVaultConfiguration(v);
  if (v.config !== "A" && v.config !== "PQB") throw new Error("UnsupportedVaultProtocol");
  const descriptor = solverRelease(solverId);
  if (!solverServesVault(descriptor, configuration))
    throw new Error("SolverVaultProtocolMismatch");
  return {
    descriptor,
    releaseHash: fingerprint(descriptor),
    vaultConfigurationHash: fingerprint(configuration),
  };
}
export type SolverPin = ReturnType<typeof pinSolver>;
export function assertSolverPin(
  pin: SolverPin,
  v: VaultInput & { configuration?: unknown },
) {
  const descriptor = solverRelease(pin.descriptor.id);
  if (
    canonical(pin.descriptor) !== canonical(descriptor) ||
    pin.releaseHash !== fingerprint(descriptor)
  )
    throw new Error("SolverReleaseMismatch");
  const config = assertVaultConfiguration(v);
  if (!solverServesVault(descriptor, config))
    throw new Error("SolverVaultProtocolMismatch");
  if (pin.vaultConfigurationHash !== fingerprint(config))
    throw new Error("SolverVaultMismatch");
  return descriptor;
}
