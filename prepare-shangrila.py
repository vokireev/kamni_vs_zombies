#!/usr/bin/env python3
"""Patch verified Shangri-La files in runtime/shangrila-stage for local co-op."""
import hashlib
import importlib.util
import json
from pathlib import Path
import shutil

ROOT = Path(__file__).resolve().parent
STAGE = ROOT / 'runtime/shangrila-stage'
FASTFILE = 'zone/Common/common_zombie_patch.ff'
MAPFILE = 'zone/Common/zombie_temple.ff'
spec = importlib.util.spec_from_file_location('kino_patch', ROOT / 'patch-kino.py')
kino = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kino)


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def patch_temple(text):
    # The original ignores the argument supplied by the common viewmodel code.
    # Use the remapped character argument, while keeping self.entity_num intact.
    return kino.once(text, 'switch( self.entity_num )\t//this is not GetEntityNumber() it can be randomized',
                     'switch( entity_num )\t// character selection from common loadout')


def patch_file(path, operations):
    raw = bytearray(path.read_bytes())
    if raw[:8] != b'IWffr100':
        raise ValueError(f'Unexpected fastfile format: {path}')
    for name, patcher in operations:
        kino.replace_asset(raw, name, patcher)
    path.write_bytes(raw)


def main():
    manifest_path = STAGE / 'manifest.json'
    m = json.loads(manifest_path.read_text())
    files = {e['path']: e for e in m['files']}
    for rel in (FASTFILE, MAPFILE):
        path = STAGE / 'pack' / rel
        if path.stat().st_size != files[rel]['size'] or digest(path) != files[rel]['sha256']:
            raise ValueError(f'Unverified source: {rel}')
    patch_file(STAGE / 'pack' / FASTFILE, [
        ('maps/_callbackglobal.gsc', kino.patch_callback),
        ('maps/_zombiemode.gsc', kino.patch_zombies),
        ('maps/_zombiemode_load.gsc', kino.patch_zombie_load),
        ('maps/_loadout.gsc', kino.patch_loadout),
        ('maps/_laststand.gsc', kino.patch_laststand),
    ])
    patch_file(STAGE / 'pack' / MAPFILE, [('maps/zombie_temple.gsc', patch_temple)])
    for rel in (FASTFILE, MAPFILE):
        p = STAGE / 'pack' / rel
        files[rel]['sha256'] = digest(p)
        files[rel].pop('br', None)
    # The locally stored files are raw, including the sound-pack fallback.
    m['class_bytes'] = {name: sum(e['size'] for e in m['files'] if e['class'] == name) for name in m['class_bytes']}
    m['total_bytes'] = sum(e['size'] for e in m['files'])
    m['version'] = hashlib.sha256(json.dumps(m['files'], sort_keys=True).encode()).hexdigest()
    manifest_path.write_text(json.dumps(m, indent=1) + '\n')
    print(f'Shangri-La staged and patched: {m["version"]}')


if __name__ == '__main__':
    main()
