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

  it("documents and links the version it ships", () => {
    const text = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
    // The newest released entry; unreleased changes may sit above it.
    expect(/^## (\d\S*)$/m.exec(text("../sdk/CHANGELOG.md"))?.[1]).toBe(sdk.version);
    for (const file of ["../sdk/README.md", "../examples/sdk/README.md"]) {
      const versions = [...text(file).matchAll(/sdk-v(\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?)/g)].map(m => m[1]);
      expect(new Set(versions)).toEqual(new Set([sdk.version]));
    }
    expect(text("../sdk/README.md")).toContain(`/sdk-v${sdk.version}/starknet-innovation-qsb-sdk-${sdk.version}.tgz\n`);
    // npm shows this README outside the repository, where a relative link leads nowhere.
    expect(text("../sdk/README.md")).not.toMatch(/\]\(\.\.?\//);
  });

  it("depends on exactly the versions the repository pins", () => {
    for (const [name, version] of Object.entries(sdk.dependencies)) expect(root.dependencies[name]).toBe(version);
  });

  it("ships only the bundles, declarations, pinned Python sources, PQB notices, README and changelog", () => {
    expect(sdk.files).toEqual(["dist", "public/qsb", "public/pqb", "README.md", "CHANGELOG.md"]);
    expect(sdk.bin).toEqual({ qsb: "./dist/cli.js" });
    expect(sdk.exports).toEqual({ ".": { types: "./dist/types/sdk/index.d.ts", default: "./dist/index.js" } });
  });
});
