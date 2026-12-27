import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import provenance from "../src/pqb-core/provenance.json";

// The vendored PQB generator, file by file, against the hashes provenance.json records for it and for
// upstream's files at its commit. A change to a vendored file must update its recorded hash in the same review.
const dir = "src/pqb-core";
const sha256 = (file: string) => createHash("sha256").update(readFileSync(`${dir}/${file}`)).digest("hex");
const hashes = provenance.fileHashes as Record<string, { sha256: string; upstreamSha256: string | null }>;
const upstreamNames = provenance.files.map((f) => f.split("/").pop()!);

describe("vendored pqb-core file hashes", () => {
  it("records every file, and only those", () => {
    const files = readdirSync(dir).filter((f) => f !== "provenance.json").sort();
    expect(Object.keys(hashes).sort()).toEqual(files);
  });

  it("matches each file's recorded hash", () => {
    for (const [file, { sha256: recorded }] of Object.entries(hashes)) expect(sha256(file), file).toBe(recorded);
  });

  it("keeps every file not listed as adapted byte-identical to upstream", () => {
    const adapted = new Set(Object.keys(provenance.adaptations));
    for (const [file, { sha256: local, upstreamSha256 }] of Object.entries(hashes)) {
      if (!upstreamNames.includes(file)) {
        // A QSB addition, named under adaptations, with no upstream file.
        expect(upstreamSha256, file).toBeNull();
        expect(adapted.has(file), file).toBe(true);
        continue;
      }
      expect(upstreamSha256, file).toMatch(/^[0-9a-f]{64}$/);
      if (adapted.has(file)) expect(local, file).not.toBe(upstreamSha256);
      else expect(local, file).toBe(upstreamSha256);
    }
  });
});
