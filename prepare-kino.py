"""Reconstruct the tested Kino web tree at the pinned revision."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
WEB = ROOT / 'web'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, help='local copy of the pinned, unmodified game files')
    args = parser.parse_args()
    source = ['--source', str(args.source.resolve())] if args.source else []
    subprocess.run([sys.executable, 'restore-assets.py', *source], cwd=ROOT, check=True)
    subprocess.run(['git', 'apply', '--whitespace=nowarn', 'scripts/kino-download.patch'], cwd=ROOT, check=True)

    # These two text files ship with LF in Git, but the engine manifest hashes CRLF bytes.
    kino = WEB / 'kino'
    manifest = json.loads((kino / 'manifest.json').read_text(encoding='utf-8'))
    hashes = {item['path']: item['sha256'] for item in manifest['files']}
    for name in ['localization.txt', 'main/playlists_sp.info']:
        path = kino / 'pack' / name
        data = path.read_bytes().replace(b'\r\n', b'\n').replace(b'\n', b'\r\n')
        if hashlib.sha256(data).hexdigest() != hashes[name]:
            raise ValueError(f'Unexpected data in {name}')
        path.write_bytes(data)

    tag = b'<script src="/bo1z/coop-local.js"></script>'
    for name in ['index.html', 'kino.html', 'shangrila.html']:
        path = WEB / name
        data = path.read_bytes()
        if data.count(b'<head>') != 1:
            raise ValueError(f'Missing head in {name}')
        path.write_bytes(data.replace(b'<head>', b'<head>\n  ' + tag, 1))

    shutil.copyfile(ROOT / 'extension' / 'coop.js', WEB / 'coop-local.js')
    subprocess.run([sys.executable, 'patch-kino.py'], cwd=ROOT, check=True)
    print('Kino is ready. Start npm run kino:site and npm run kino:relay in separate terminals.')


if __name__ == '__main__':
    main()
