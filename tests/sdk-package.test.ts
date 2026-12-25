import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const json = (file: string) => JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
const root = json("../package.json");
const sdk = json("../sdk/package.json");

describe("SDK workspace package", () => {
  it("publishes only the MIT SDK workspace", () => {
    expect(root.private).toBe(true);
    expect(sdk.private).toBeUndefined();
    expect(sdk.publishConfig.access).toBe("public");
    expect(sdk.license).toBe("MIT");
    expect(root.workspaces).toEqual(["sdk"]);
  });

  it("depends on exactly the versions the repository pins", () => {
    for (const [name, version] of Object.entries(sdk.dependencies)) expect(root.dependencies[name]).toBe(version);
  });

  it("ships only the bundles, declarations, pinned Python sources, PQB notices and README", () => {
    expect(sdk.files).toEqual(["dist", "public/qsb", "public/pqb", "README.md"]);
    expect(sdk.bin).toEqual({ qsb: "./dist/cli.js" });
    expect(sdk.exports).toEqual({ ".": { types: "./dist/types/sdk/index.d.ts", default: "./dist/index.js" } });
  });
});
