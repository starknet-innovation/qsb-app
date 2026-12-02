import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { buildIdentities } from "../server/build-identities";
import { fingerprint, solverRelease, solverReleases } from "../src/lib/provenance";
import { grinderRelease } from "../src/lib/releases/registry.generated";
it("binds the grinder release to its descriptor", () => {
  const identities = buildIdentities(grinderRelease.id);
  expect(identities).toEqual({
    solver: { id: grinderRelease.id, grinderCommit: grinderRelease.grinderCommit, descriptorHash: fingerprint(solverRelease(grinderRelease.id)) },
  });
  expect(identities.solver).not.toBeNull();
  expect(identities.solver!.descriptorHash).toBe(fingerprint(grinderRelease));
});
it("accepts the release id the build script derives from the vendored pqb commit", () => {
  const commit = JSON.parse(readFileSync("src/pqb-core/provenance.json", "utf8")).commit as string;
  const ids = JSON.parse(readFileSync("server/grinder-identifiers.json", "utf8"));
  const id = ids.releaseIdPrefix + commit.slice(0, ids.releaseIdCommitLength);
  expect(readFileSync("terraform/scripts/build.mjs", "utf8")).toContain("ids.releaseIdPrefix + JSON.parse(readFileSync('src/pqb-core/provenance.json','utf8')).commit.slice(0,ids.releaseIdCommitLength)");
  expect(buildIdentities(id).solver).toMatchObject({ id, grinderCommit: commit });
});
it("keeps an unconfigured build explicitly without a solver", () => {
  expect(buildIdentities("").solver).toBeNull();
});
it("refuses every registered release that is not a grinder release", () => {
  const others = solverReleases().filter((release) => !("grinderCommit" in release));
  // The archived Config A release, the schema-2 release and the five schema-3 qsb-solver releases.
  expect(others).toHaveLength(7);
  for (const release of others)
    expect(() => buildIdentities(release.id), release.id).toThrow("SolverDeploymentContractRequired");
});
it("refuses an unenrolled release id", () => {
  expect(() => buildIdentities("unknown")).toThrow("UnsupportedSolverRelease");
  expect(() => buildIdentities(grinderRelease.id + "0")).toThrow("UnsupportedSolverRelease");
});
