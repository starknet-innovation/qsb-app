#!/usr/bin/env node
// Builds consensus/eval-trace.cpp against Bitcoin Core 27.2's own script interpreter, compiled
// from the v27.2 tag (commit checked below). Test-only: tests/pqb-selection-indices.test.ts runs
// it when QSB_TEST_EVAL_TRACE names the result. Needs git, a C++ compiler, autotools,
// libtool and pkg-config.
//   node consensus/build-eval-trace.mjs OUTPUT_FILE
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2] ?? "eval-trace");
// v27.2's commit, an upstream identity (git ls-remote https://github.com/bitcoin/bitcoin refs/tags/v27.2^{}).
const commit = "bf03c458e994abab9be85486ed8a6d8813313579";
const work = mkdtempSync(path.join(tmpdir(), "qsb-eval-trace-"));
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: "inherit" });
try {
  const src = path.join(work, "bitcoin");
  run("git", ["clone", "--quiet", "--depth", "1", "--branch", "v27.2", "https://github.com/bitcoin/bitcoin", src]);
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: src }).toString().trim();
  if (head !== commit) throw new Error(`v27.2 resolved to ${head}, expected ${commit}`);
  run("./autogen.sh", [], src);
  run("./configure", ["--disable-wallet", "--without-gui", "--with-libs", "--disable-tests", "--disable-bench",
    "--disable-fuzz-binary", "--without-daemon", "--without-utils", "--disable-zmq", "--without-miniupnpc",
    "--without-natpmp"], src);
  run("make", ["-j4", "-C", "src", "libbitcoinconsensus.la"], src);
  const s = path.join(src, "src");
  run("g++", ["-O2", "-std=c++20", "-DHAVE_CONFIG_H", `-I${s}`, `-I${s}/config`, `-I${s}/secp256k1/include`,
    path.join(root, "eval-trace.cpp"), `${s}/.libs/libbitcoinconsensus.a`, `${s}/secp256k1/.libs/libsecp256k1.a`,
    "-o", path.join(work, "eval-trace")]);
  copyFileSync(path.join(work, "eval-trace"), out);
} finally {
  rmSync(work, { recursive: true, force: true });
}
