// Mock-plan fixtures derived from the real build.
// These are test inputs, never attestations or deployment manifests.
import { readFileSync, writeFileSync } from 'node:fs';
const root = new URL('../.build/', import.meta.url);
const save = (name, value) => writeFileSync(new URL(name, root), JSON.stringify(value, null, 2) + '\n');
const build = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'));
const badSolver = structuredClone(build);
badSolver.identities.solver = { id: 'override-must-not-select-a-solver' };
save('test-bad-solver.json', badSolver);
