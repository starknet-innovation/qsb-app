// Checks the built SDK as a consumer would get it: `npm pack`, then install the tarball into an empty
// project outside this repository and use it there. Run `npm run build -w @starknet-innovation/qsb-sdk` first.
// It publishes nothing. The install fetches the SDK's npm dependencies from the registry.
import { execFileSync } from "node:child_process";
import { constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sdk = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(sdk, "..");
const name = "@starknet-innovation/qsb-sdk";
const fail = (message) => {
  console.error(`SDK package check failed: ${message}`);
  process.exit(1);
};
const run = (cmd, args, options = {}) => execFileSync(cmd, args, { encoding: "utf8", ...options });

const work = mkdtempSync(path.join(tmpdir(), "qsb-sdk-check-"));
try {
  // 1. What the tarball holds: the bundles, their declarations, the pinned Python sources and their licence.
  const [packed] = JSON.parse(run("npm", ["pack", "--json", "--pack-destination", work, "-w", name], { cwd: root }));
  const files = packed.files.map((f) => f.path).sort();
  const manifest = JSON.parse(readFileSync(path.join(root, "public", "qsb", "manifest.json"), "utf8"));
  const required = ["package.json", "README.md", "CHANGELOG.md", "LICENSE", "dist/index.js", "dist/cli.js", "dist/types/sdk/index.d.ts",
    "public/pqb/LICENSE", "public/pqb/THIRD_PARTY_NOTICES.md", "public/pqb/provenance.json",
    "public/qsb/manifest.json", "public/qsb/LICENSE", ...Object.keys(manifest).map((f) => `public/qsb/${f}`)];
  for (const file of required) if (!files.includes(file)) fail(`the tarball lacks ${file}`);
  // Exactly those files, plus the generated declarations; anything else fails.
  const stray = files.filter((f) => !required.includes(f) && !/^dist\/types\/.+\.d\.ts$/.test(f));
  if (stray.length) fail(`the tarball holds unexpected files: ${stray.join(", ")}`);

  // 2. The bundles reach nothing outside the package. Every import is a node: builtin or a declared
  // dependency, and the only literal URL is the runtime's ../public/qsb/ (computed URLs build on it or on
  // the caller's base URL).
  const dependencies = Object.keys(JSON.parse(readFileSync(path.join(sdk, "package.json"), "utf8")).dependencies);
  const declared = (spec) => spec.startsWith("node:") || dependencies.some((d) => spec === d || spec.startsWith(`${d}/`));
  for (const bundle of ["dist/index.js", "dist/cli.js"]) {
    const text = readFileSync(path.join(sdk, bundle), "utf8");
    const imports = [...text.matchAll(/(?:\bfrom|\bimport\s*\(|^\s*import)\s*["'`]([^"'`]+)["'`]/gm)].map((m) => m[1]);
    const undeclared = imports.filter((spec) => !declared(spec));
    if (undeclared.length) fail(`${bundle} imports ${[...new Set(undeclared)].join(", ")}`);
    const urls = [...text.matchAll(/new URL\(\s*(["'`])((?:(?!\1).)*)\1/g)].map((m) => m[2]);
    if (urls.some((u) => u !== "../public/qsb/")) fail(`${bundle} resolves ${urls.join(", ")}`);
  }

  // 3. Install the tarball into an empty project outside the repository.
  const consumer = path.join(work, "consumer");
  mkdirSync(consumer);
  writeFileSync(path.join(consumer, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", path.join(work, packed.filename)],
    { cwd: consumer, stdio: "ignore" });

  // 4. The public SDK loads from the package; its Config A facade validates public commitments only.
  const env = { ...process.env, QSB_NETWORK: "mainnet" };
  const fixture = run("node", ["--import", "tsx", "--input-type=module", "-e", `
    import { nodeQsb } from "./tests/recovery-runtime.ts";
    import { createHash } from "node:crypto";
    const commitments = [0,1].map(r => Array.from({length:150}, (_, i) => createHash("ripemd160").update(r+":"+i).digest("hex")));
    const qsb = nodeQsb();
    console.log(JSON.stringify({ config: "A", ...await qsb.setupFromCommitments(commitments) }));
    qsb.lockQsb();`], { cwd: root, env }).trim().split("\n").pop();
  writeFileSync(path.join(consumer, "public-vault.json"), fixture);
  const smoke = `
    import * as sdk from "${name}";
    import { readFileSync } from "node:fs";
    const vault = JSON.parse(readFileSync("public-vault.json", "utf8"));
    await sdk.publicRuntime().validate(vault);
    const exported = [sdk.ApiRequestError, sdk.QsbClient, sdk.preparedDepositSchema].every(Boolean);
    const absent = ["nodeQsb", "RefusedState", "loopbackTestSigner"].every(k => !(k in sdk));
    console.log(JSON.stringify({ exported, absent }));`;
  const result = JSON.parse(run("node", ["--input-type=module", "-e", smoke], { cwd: consumer, env }).trim().split("\n").pop());
  if (!result.exported || !result.absent)
    fail("the installed public SDK exports secret-handling APIs or lacks its public exports");
  for (const bundle of ["dist/index.js", "dist/cli.js"]) {
    const source = readFileSync(path.join(sdk, bundle), "utf8");
    for (const forbidden of ["function generatePqb(", "function adoptPqb(", "function decryptRecovery(", "function encryptRecovery(", "function loopbackTestSigner("])
      if (source.includes(forbidden)) fail(`${bundle} bundles ${forbidden}`);
  }

  // 5. The qsb bin runs, and refuses to guess a network.
  const help = run(path.join(consumer, "node_modules", ".bin", "qsb"), ["--help"], { cwd: consumer, env });
  if (!help.includes("Usage: qsb ")) fail("qsb --help doesn't describe the installed qsb command");
  const { QSB_NETWORK: _omit, ...noNetwork } = process.env;
  try {
    run(path.join(consumer, "node_modules", ".bin", "qsb"), ["--help"], { cwd: consumer, env: noNetwork, stdio: "pipe" });
    fail("qsb ran without QSB_NETWORK");
  } catch (error) {
    if (error.status === 0) throw error;
  }

  // 6. The declarations type-check for TypeScript consumers: a bundler, and a strict Node ESM project
  // (NodeNext, declaration files checked, Node's types only, no DOM).
  writeFileSync(path.join(consumer, "use.ts"), `
    import { QsbClient, type AuthorizationStore, type ExternalCustody, type Credentials, type Signer, type VaultDescriptor } from "${name}";
    declare const signer: Signer;
    declare const authorizations: AuthorizationStore;
    declare const custody: ExternalCustody;
    declare const credentials: Credentials;
    declare const descriptor: VaultDescriptor;
    const client = new QsbClient({ baseUrl: "https://app.example", signer, authorizations, custody, credentials });
    void client.vaults.create({ name: "external", descriptor });
    // @ts-expect-error recovery secrets do not enter this API
    void client.vaults.create({ name: "secret", passphrase: "p", stateJson: "{}" });`);
  const examples = ["quote.ts", "wallet.ts"];
  for (const file of examples)
    copyFileSync(path.join(root, "examples", "sdk", file), path.join(consumer, file));
  const consumers = {
    bundler: { module: "ESNext", moduleResolution: "Bundler", skipLibCheck: true },
    nodenext: { module: "NodeNext", moduleResolution: "NodeNext", skipLibCheck: false },
  };
  for (const [label, options] of Object.entries(consumers)) {
    writeFileSync(path.join(consumer, `tsconfig.${label}.json`), JSON.stringify({
      compilerOptions: { target: "ES2022", lib: ["ES2022"], strict: true, noEmit: true, ...options,
        types: ["node"], typeRoots: [path.join(root, "node_modules", "@types")] },
      files: ["use.ts", ...examples],
    }));
    try {
      run(path.join(root, "node_modules", ".bin", "tsc"), ["-p", `tsconfig.${label}.json`], { cwd: consumer, stdio: "pipe" });
    } catch (error) {
      fail(`a ${label} TypeScript consumer doesn't type-check:\n${String(error.stdout || error.message).slice(0, 2000)}`);
    }
  }

  if (process.argv[2]) copyFileSync(path.join(work, packed.filename), path.resolve(process.argv[2], packed.filename), constants.COPYFILE_EXCL);
  console.log(`SDK package check passed: ${files.length} files, ${(packed.size / 1024).toFixed(0)} KiB packed. ` +
    "Installed outside the repository, it validated a public vault in Pyodide without exposing secret APIs, ran qsb, and type-checked for " +
    "bundler and NodeNext consumers.");
} finally {
  rmSync(work, { recursive: true, force: true });
}
