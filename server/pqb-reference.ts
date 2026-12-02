import { z } from "zod";
import { checkPqbHit, pqbPacket, pqbSelection } from "../src/lib/pqb";
import { withdrawalSchema, type Job } from "../src/lib/model";
import { comb, PACKET_VERSION, problemFromPacket, problemTxt } from "../src/pqb-core/grind";
import { pinFields, PIN_NONCE_SPACE } from "../src/pqb-core/spend";
import { hex, sha256 } from "../src/pqb-core/primitives";

/** Called on the coordinator's CPU, without a provider or a secret-bearing state. */
export function pqbReference(input: unknown) {
  const e = z.object({ action: z.enum(["export", "verify"]), publicStateJson: z.string().max(60000),
    manifest: withdrawalSchema, stage: z.enum(["pinning", "round1", "round2"]),
    solution: z.unknown().optional(), candidates: z.array(z.string().max(200)).max(32).optional(),
  }).strict().parse(input);
  const stage = e.stage === "pinning" ? 0 : e.stage === "round1" ? 1 : 2;
  const solution = e.solution as Job["solution"];
  const packet = pqbPacket(e.publicStateJson, e.manifest, stage, solution);
  if (e.action === "export") {
    const raw = new TextEncoder().encode(problemTxt(problemFromPacket(packet)));
    return { problemBase64: Buffer.from(raw).toString("base64"), problemSha256: hex(sha256(raw)),
      // With what upstream's packet reader and problem check need beyond the fields read here:
      // the layout number and the size of the stage's nonce space.
      packetJson: JSON.stringify({ pqb_packet: PACKET_VERSION, ...packet,
        nonce_space: (stage ? comb(packet.table_n!, packet.t!) : PIN_NONCE_SPACE).toString() }) };
  }
  // Re-derive every line. Any refusal invalidates the batch, even when another line is a
  // full solution, so the coordinator holds the unit for review.
  const checked = (e.candidates ?? []).map(line => {
    try { return { line, hit: checkPqbHit(packet, line) }; } catch { return { line, hit: null }; }
  });
  const [selected, ...remaining] = checked;
  if (!selected?.hit || remaining.some(({ hit }) => hit === null)) return { valid: false };
  const [locktime, sequence] = stage === 0 ? pinFields(selected.hit.nonce) : [solution!.locktime, solution!.sequence];
  return { valid: true, sequence, locktime, candidate: selected.line,
    ...(stage ? { indices: pqbSelection(packet, selected.line) } : {}) };
}
