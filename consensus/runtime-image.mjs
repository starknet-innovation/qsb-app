import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The runtime image's base, from server/Dockerfile's FROM line, pinned by digest. The adapter is
 * built and tested on it, so it links against the glibc it runs with.
 */
export function runtimeImage() {
  const dockerfile = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "../server/Dockerfile"),
    "utf8",
  );
  const image = /^FROM\s+(\S+)/m.exec(dockerfile)?.[1];
  if (!image || !/@sha256:[a-f0-9]{64}$/.test(image))
    throw Error("server/Dockerfile must name its base image by digest");
  return image;
}
