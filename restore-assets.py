#!/usr/bin/env python3
"""Restore pinned BO1 Kino assets from the public GitHub repository."""

import argparse
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import tempfile
import time
import urllib.error
import urllib.request
from urllib.parse import quote

LOCK_PATH = Path(__file__).with_name("assets.lock.json")
RAW_ROOT = "https://raw.githubusercontent.com"
MAX_WORKERS = 4
MAX_ATTEMPTS = 4
CHUNK_SIZE = 1024 * 1024


def load_lock():
    with LOCK_PATH.open(encoding="utf-8") as stream:
        lock = json.load(stream)
    repository = lock.get("repository")
    commit = lock.get("commit")
    files = lock.get("files")
    if not isinstance(repository, str) or not repository or "/" not in repository:
        raise ValueError("lockfile repository must be an owner/repository string")
    if not isinstance(commit, str) or len(commit) != 40 or any(c not in "0123456789abcdefABCDEF" for c in commit):
        raise ValueError("lockfile commit must be a 40-character hexadecimal SHA")
    if not isinstance(files, list):
        raise ValueError("lockfile files must be a list")
    checked = []
    seen = set()
    for item in files:
        if not isinstance(item, dict):
            raise ValueError("each lockfile entry must be an object")
        path = item.get("path")
        size = item.get("size")
        digest = item.get("sha")
        if not isinstance(path, str) or not path:
            raise ValueError("each file entry needs a path")
        rel = PurePosixPath(path)
        if rel.is_absolute() or any(part in ("", ".", "..") for part in rel.parts) or "\\" in path:
            raise ValueError("unsafe file path in lockfile: {!r}".format(path))
        if path in seen:
            raise ValueError("duplicate path in lockfile: {}".format(path))
        seen.add(path)
        if not isinstance(size, int) or isinstance(size, bool) or size < 0:
            raise ValueError("invalid size for {}".format(path))
        if not isinstance(digest, str) or len(digest) != 40 or any(c not in "0123456789abcdefABCDEF" for c in digest):
            raise ValueError("invalid Git blob SHA-1 for {}".format(path))
        checked.append((path, size, digest.lower()))
    return repository, commit, checked


def git_blob_hash(path):
    size = path.stat().st_size
    digest = hashlib.sha1()
    digest.update(b"blob " + str(size).encode("ascii") + b"\0")
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(CHUNK_SIZE), b""):
            digest.update(chunk)
    return digest.hexdigest()


def matches(path, size, digest):
    try:
        return path.is_file() and path.stat().st_size == size and git_blob_hash(path) == digest
    except OSError:
        return False


def target_path(root, relative):
    result = root.joinpath(*PurePosixPath(relative).parts)
    # Resolve existing parent symlinks and refuse escaping the project root.
    if not result.resolve().is_relative_to(root.resolve()):
        raise ValueError("asset path escapes project root: {}".format(relative))
    return result


def temp_for(target):
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix="." + target.name + ".restore-", dir=str(target.parent))
    os.close(fd)
    return Path(name)


def install_verified(temp_path, target, size, digest):
    if temp_path.stat().st_size != size or git_blob_hash(temp_path) != digest:
        raise ValueError("verification failed for {}".format(target))
    os.replace(str(temp_path), str(target))


def restore_offline(source_root, relative, size, digest, target):
    source = target_path(source_root, relative)
    if not matches(source, size, digest):
        raise ValueError("offline source missing or does not match lock: {}".format(relative))
    temp_path = temp_for(target)
    try:
        shutil.copyfile(str(source), str(temp_path))
        install_verified(temp_path, target, size, digest)
    finally:
        try:
            temp_path.unlink()
        except FileNotFoundError:
            pass
    return "copied"


def download_one(repository, commit, relative, size, digest, target):
    if matches(target, size, digest):
        return "already verified"
    target.parent.mkdir(parents=True, exist_ok=True)
    # Keep one unique same-directory temporary file so interrupted downloads can
    # resume on the next run without sharing partial state between workers.
    fd, name = tempfile.mkstemp(prefix="." + target.name + ".restore-", dir=str(target.parent))
    os.close(fd)
    temp_path = Path(name)
    try:
        for attempt in range(MAX_ATTEMPTS):
            offset = temp_path.stat().st_size
            if offset > size:
                temp_path.unlink()
                temp_path.touch()
                offset = 0
            url = "{}/{}/{}/{}".format(RAW_ROOT, repository, commit, quote(relative, safe="/"))
            headers = {"User-Agent": "kino-asset-restorer/1.0"}
            if offset:
                headers["Range"] = "bytes={}-".format(offset)
            request = urllib.request.Request(url, headers=headers)
            try:
                with urllib.request.urlopen(request, timeout=30) as response:
                    status = getattr(response, "status", response.getcode())
                    if offset and status != 206:
                        # Server ignored Range; restart rather than append a full body.
                        temp_path.unlink()
                        temp_path.touch()
                        offset = 0
                        if status != 200:
                            raise ValueError("unexpected HTTP status {}".format(status))
                    mode = "ab" if offset and status == 206 else "wb"
                    with temp_path.open(mode) as output:
                        while True:
                            chunk = response.read(CHUNK_SIZE)
                            if not chunk:
                                break
                            output.write(chunk)
                install_verified(temp_path, target, size, digest)
                return "downloaded"
            except (urllib.error.URLError, TimeoutError, OSError) as error:
                if attempt + 1 == MAX_ATTEMPTS:
                    raise RuntimeError("download failed for {} after {} attempts: {}".format(relative, MAX_ATTEMPTS, error))
                time.sleep(min(2 ** attempt, 8))
        raise RuntimeError("download failed for {}".format(relative))
    finally:
        try:
            temp_path.unlink()
        except FileNotFoundError:
            pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, help="copy and verify files from this pristine directory instead of downloading")
    args = parser.parse_args()
    root = Path(__file__).resolve().parent / "web"
    repository, commit, files = load_lock()
    failures = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
        futures = {}
        for relative, size, digest in files:
            target = target_path(root, relative)
            if args.source:
                future = pool.submit(restore_offline, args.source.resolve(), relative, size, digest, target)
            else:
                future = pool.submit(download_one, repository, commit, relative, size, digest, target)
            futures[future] = relative
        for future in concurrent.futures.as_completed(futures):
            relative = futures[future]
            try:
                print("{}: {}".format(relative, future.result()))
            except Exception as error:  # report all failed assets before returning
                failures.append((relative, str(error)))
                print("{}: ERROR: {}".format(relative, error))
    if failures:
        raise SystemExit("{} asset(s) failed".format(len(failures)))


if __name__ == "__main__":
    main()
