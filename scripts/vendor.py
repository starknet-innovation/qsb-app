"""Fetch immutable upstream sources, preserving licenses. Does not execute them."""
import hashlib
import json
import pathlib
import shutil
import tempfile
import subprocess

ROOT = pathlib.Path(__file__).resolve().parents[1]
SOURCES = {
    'qsb': ('avihu28/Quantum-Safe-Bitcoin-Transactions', '2c9172051d5c150ef0a994ca6b988a08a3ef9e85'),
}
# Vendor only the generator Python and its license (the PQB files are fetched to a temporary
# directory for comparison only): never download CUDA archives.
FILES = (
    'LICENSE',
    'config_a/pipeline/bitcoin_tx.py',
    'config_a/pipeline/secp256k1.py',
    'config_a/pipeline/qsb_pipeline.py',
)
for name, (repo, commit) in SOURCES.items():
    dest = ROOT / 'vendor' / name
    marker = json.dumps({'commit': commit, 'files': FILES}, sort_keys=True)
    if not (dest / '.scope').exists() or (dest / '.scope').read_text() != marker or any(not (dest / f).is_file() for f in FILES):
        dest.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=dest.parent) as temporary:
            staging = pathlib.Path(temporary) / name
            staging.mkdir()
            for filename in FILES:
                target = staging / filename
                target.parent.mkdir(parents=True, exist_ok=True)
                subprocess.run(['curl', '--fail', '--silent', '--show-error', '--location', '--retry', '4', '--max-time', '60',
                    f'https://raw.githubusercontent.com/{repo}/{commit}/{filename}', '--output', str(target)], check=True)
            (staging / '.commit').write_text(commit)
            (staging / '.scope').write_text(marker)
            if dest.exists():
                shutil.rmtree(dest)
            staging.rename(dest)

from patch_upstream import apply
apply(ROOT / 'vendor/qsb')
public = ROOT / 'public/qsb'
public.mkdir(parents=True, exist_ok=True)
manifest = {}
for filename in ('bitcoin_tx.py', 'secp256k1.py', 'qsb_pipeline.py'):
    source = ROOT / 'vendor/qsb/config_a/pipeline' / filename
    shutil.copyfile(source, public / filename)
    manifest[filename] = hashlib.sha256(source.read_bytes()).hexdigest()
shutil.copyfile(ROOT / 'vendor/qsb/LICENSE', public / 'LICENSE')
manifest['bridge.py'] = hashlib.sha256((public / 'bridge.py').read_bytes()).hexdigest()
(public / 'manifest.json').write_text(json.dumps(manifest, indent=2))
pyodide = ROOT / 'node_modules/pyodide'
if pyodide.exists():
    shutil.copytree(pyodide, ROOT / 'public/pyodide', dirs_exist_ok=True, ignore=shutil.ignore_patterns('node_modules', '*.d.ts', '*.map'))
print('Pinned QSB generator and local Python runtime prepared.')

# The vendored PQB generator against upstream at its pinned commit: every listed file not named under
# adaptations must be byte-identical, and an adapted one must differ. Fetched for the comparison only.
pqb = json.loads((ROOT / 'src/pqb-core/provenance.json').read_text())
repository = pqb['repository'].removeprefix('https://github.com/')
with tempfile.TemporaryDirectory() as temporary:
    for upstream_path in pqb['files']:
        name = upstream_path.rsplit('/', 1)[-1]
        fetched = pathlib.Path(temporary) / name
        subprocess.run(['curl', '--fail', '--silent', '--show-error', '--location', '--retry', '4', '--max-time', '60',
            f'https://raw.githubusercontent.com/{repository}/{pqb["commit"]}/{upstream_path}', '--output', str(fetched)], check=True)
        same = fetched.read_bytes() == (ROOT / 'src/pqb-core' / name).read_bytes()
        if same == (name in pqb['adaptations']):
            raise SystemExit(f'src/pqb-core/{name} ' + ('is listed under adaptations but matches upstream'
                if same else f'differs from upstream {upstream_path} at {pqb["commit"]} and is not listed under adaptations'))
print('Vendored PQB generator matches upstream, apart from its listed adaptations.')

# The bundled PQB generator/reference is MIT; its notices travel with web distributions.
pqb_notices = ROOT / 'public/pqb'
pqb_notices.mkdir(parents=True, exist_ok=True)
for filename in ('LICENSE', 'THIRD_PARTY_NOTICES.md', 'provenance.json'):
    shutil.copyfile(ROOT / 'src/pqb-core' / filename, pqb_notices / filename)
