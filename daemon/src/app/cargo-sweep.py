"""Sweep one Cargo debug profile while holding Cargo's build-directory lock."""

import errno
import fcntl
import os
import re
import signal
import stat
import sys
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass, field

DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
HASH = re.compile(r"-([0-9a-f]{16})(?:\.|$)")
stopping = False


def interrupt(*_):
    global stopping
    stopping = True


@contextmanager
def directory(parent, name):
    fd = os.open(name, DIR, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def measure(parent, name):
    st = os.stat(name, dir_fd=parent, follow_symlinks=False)
    size, newest = st.st_size, st.st_mtime
    if stat.S_ISDIR(st.st_mode):
        with directory(parent, name) as fd:
            for child in os.listdir(fd):
                if stopping:
                    break
                n, stamp = measure(fd, child)
                size += n
                newest = max(newest, stamp)
    return size, newest


def remove(parent, name):
    st = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if stat.S_ISDIR(st.st_mode):
        with directory(parent, name) as fd:
            for child in os.listdir(fd):
                remove(fd, child)
        os.rmdir(name, dir_fd=parent)
    else:
        os.unlink(name, dir_fd=parent)


@dataclass
class Unit:
    size: int = 0
    newest: float = 0
    entries: list = field(default_factory=list)


def sweep(debug, stack, cutoff, budget):
    # The legacy lock also identifies a Cargo profile. New Cargo versions use
    # separate build and artifact locks; contend with either version.
    for name in (".cargo-lock", ".cargo-build-lock", ".cargo-artifact-lock"):
        flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
        if name != ".cargo-lock":
            flags |= os.O_CREAT
        lock = os.open(name, flags, 0o600, dir_fd=debug)
        stack.callback(os.close, lock)
        if not stat.S_ISREG(os.fstat(lock).st_mode):
            return
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return

    units = {}
    total = 0
    # Invalidate the fingerprint before removing any output of its build unit.
    buckets = (".fingerprint", "deps", "build", "examples", "incremental")
    for name in os.listdir(debug):
        if name not in buckets:
            size, _ = measure(debug, name)
            total += size
    for bucket in buckets:
        try:
            fd = stack.enter_context(directory(debug, bucket))
        except OSError as err:
            if err.errno in (errno.ENOENT, errno.ELOOP, errno.ENOTDIR):
                continue
            raise
        for name in os.listdir(fd):
            if stopping:
                return
            size, stamp = measure(fd, name)
            total += size
            match = HASH.search(name)
            key = match[1] if match and bucket != "incremental" else (bucket, name)
            unit = units.setdefault(key, Unit())
            unit.size += size
            unit.newest = max(stamp, unit.newest)
            unit.entries.append((fd, name))

    for unit in sorted(units.values(), key=lambda unit: unit.newest):
        if stopping or (unit.newest > cutoff and total <= budget):
            break
        for fd, name in unit.entries:
            remove(fd, name)
        total -= unit.size
    if not stopping and total > budget:
        print(f"retained outputs exceed budget ({total} bytes)", file=sys.stderr)


def main(root, relative, now_ms, max_age_ms, budget):
    signal.signal(signal.SIGTERM, interrupt)
    with ExitStack() as stack:
        fd = stack.enter_context(directory(None, root))
        for name in relative.split("/"):
            if name in ("", ".", ".."):
                raise ValueError("invalid workspace directory")
            fd = stack.enter_context(directory(fd, name))
        sweep(fd, stack, (int(now_ms) - int(max_age_ms)) / 1000, int(budget))


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except FileNotFoundError:
        pass
