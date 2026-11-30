import contextlib
import errno
import hashlib
import shutil
import socket
import sys
import tempfile
from pathlib import Path
import json
import os
import re
import stat
import time

MIN_AGE = 7 * 86400
DIR_FLAGS = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
SCOPE = 2
LOCKFILES = ('package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb')
PROJECT_DEPTH = 8
PROJECT_ENTRIES = 200000

def busy_tools():
    names = set()
    for pid in os.listdir('/proc'):
        if pid.isdecimal():
            try:
                with open(f'/proc/{pid}/comm') as f:
                    names.add(f.read().strip().lower())
            except (PermissionError, FileNotFoundError, ProcessLookupError):
                pass
    return names

def process_paths():
    paths = []
    for pid in os.listdir('/proc'):
        if not pid.isdecimal() or int(pid) == os.getpid():
            continue
        try:
            paths.append(os.readlink(f'/proc/{pid}/cwd'))
        except OSError:
            pass
        try:
            with open(f'/proc/{pid}/cmdline', 'rb') as f:
                paths.extend(part.decode(errors='ignore') for part in f.read().split(b'\0') if part.startswith(b'/'))
        except OSError:
            pass
    return paths


def newest_change(project, device):
    newest = 0
    seen = 0
    for path, children, files, fd in os.fwalk(project, follow_symlinks=False):
        if os.fstat(fd).st_dev != device:
            children.clear()
            continue
        here = Path(path)
        if here.name == '.git':
            children.clear()
            files = [name for name in files if name in ('HEAD', 'index', 'FETCH_HEAD', 'ORIG_HEAD')]
        else:
            children[:] = [child for child in children if child != 'node_modules']
        for name in children + files:
            seen += 1
            if seen > PROJECT_ENTRIES:
                return None
            try:
                st = os.stat(name, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            newest = max(newest, st.st_mtime)
    return newest


def tree_usage(target, device):
    files = size = allocated = 0
    for _, _, names, fd in os.fwalk(target, follow_symlinks=False):
        for name in names:
            try:
                st = os.stat(name, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            if st.st_dev != device:
                continue
            files += 1
            size += st.st_size
            if st.st_nlink == 1:
                allocated += st.st_blocks * 512
    return files, size, allocated


def dependency_folders(home, device):
    root = home / 'work'
    if root.is_symlink() or not root.is_dir():
        return
    for path, children, files, fd in os.fwalk(root, follow_symlinks=False):
        if os.fstat(fd).st_dev != device or len(Path(path).relative_to(root).parts) > PROJECT_DEPTH:
            children.clear()
            continue
        found = 'node_modules' in children
        children[:] = [child for child in children if child != 'node_modules' and not child.startswith('.')]
        if found and 'package.json' in files and any(lock in files for lock in LOCKFILES):
            yield Path(path)


def clean_dependencies(home, apply, stats):
    home = Path(home)
    device = os.lstat(home).st_dev
    cutoff = time.time() - MIN_AGE
    running = process_paths()
    for project in list(dependency_folders(home, device)):
        modules = project / 'node_modules'
        try:
            st = os.lstat(modules)
            if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_dev != device or st.st_mtime >= cutoff:
                continue
            prefix = str(project) + os.sep
            if any(path == str(project) or path.startswith(prefix) for path in running):
                stats['busy'] += 1
                continue
            newest = newest_change(project, device)
            if newest is None or newest >= cutoff:
                continue
            files, size, allocated = tree_usage(modules, device)
            if apply:
                doomed = project / f'.node_modules.cora-removing-{os.getpid()}'
                os.rename(modules, doomed)
                shutil.rmtree(doomed, ignore_errors=True)
                if doomed.exists():
                    continue
            stats['projects'] += 1
            stats['files'] += files
            stats['bytes'] += size
            stats['allocated'] += allocated
        except (FileNotFoundError, NotADirectoryError, PermissionError):
            continue


def clean(root, apply, processes):
    cutoff = time.time() - MIN_AGE
    result = {}
    with contextlib.ExitStack() as stack:
        def directory(parent, name):
            fd = os.open(name, DIR_FLAGS, dir_fd=parent)
            stack.callback(os.close, fd)
            return fd
        base = directory(None, root)
        device = os.fstat(base).st_dev
        def walk(fd, levels, stats):
            if os.fstat(fd).st_dev != device:
                return
            for name in os.listdir(fd):
                if not levels[0].fullmatch(name):
                    continue
                try:
                    if len(levels) > 1:
                        child = os.open(name, DIR_FLAGS, dir_fd=fd)
                        try:
                            walk(child, levels[1:], stats)
                        finally:
                            os.close(child)
                        continue
                    st = os.stat(name, dir_fd=fd, follow_symlinks=False)
                    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_uid != os.getuid() or st.st_dev != device or max(st.st_atime, st.st_mtime) >= cutoff:
                        continue
                    if apply:
                        os.unlink(name, dir_fd=fd)
                    stats['files'] += 1
                    stats['bytes'] += st.st_size
                    stats['allocated'] += st.st_blocks * 512
                except (FileNotFoundError, NotADirectoryError, PermissionError):
                    continue
        go = result['go'] = dict(files=0, bytes=0, allocated=0, busy=bool(processes & {'go', 'compile', 'link', 'gopls'}))
        if not go['busy']:
            try:
                go_cache = directory(directory(base, '.cache'), 'go-build')
                walk(go_cache, [re.compile('[0-9a-f]{2}'), re.compile('[0-9a-f]{64}-[ad]')], go)
            except (FileNotFoundError, NotADirectoryError):
                pass

        babel = result['babel'] = dict(files=0, bytes=0, allocated=0)
        work = Path(root) / 'work'
        if not work.is_symlink() and work.is_dir():
            excluded = {'.git', '.venv', '.cache', '.next', 'dist', 'build', 'vendor', 'node_modules'}
            for path, children, files, parent in os.fwalk(work, follow_symlinks=False):
                if os.fstat(parent).st_dev != device or len(Path(path).relative_to(work).parts) > 10:
                    children.clear()
                    continue
                has_modules = 'node_modules' in children
                children[:] = [child for child in children if child not in excluded and not child.startswith('.')]
                if not has_modules or 'package.json' not in files:
                    continue
                try:
                    with contextlib.ExitStack() as project:
                        fd = parent
                        for component in ('node_modules', '.cache', 'babel-loader'):
                            fd = os.open(component, DIR_FLAGS, dir_fd=fd)
                            project.callback(os.close, fd)
                        walk(fd, [re.compile(r'(?:[0-9a-f]{32}|[0-9a-f]{64})\.json(?:\.gz)?')], babel)
                except (FileNotFoundError, NotADirectoryError, PermissionError):
                    continue
    modules = result['node_modules'] = dict(projects=0, files=0, bytes=0, allocated=0, busy=0)
    clean_dependencies(root, apply, modules)
    return result

INTERVAL = 86400
CONTROL = '\0cora-desktop-cache-v1'


def source_hash(path=__file__):
    try:
        return hashlib.sha256(Path(path).read_bytes()).hexdigest()
    except OSError:
        return ''


def run_daily(home, listener, policy=None):
    state = home / '.local/state/cora'
    state.mkdir(parents=True, exist_ok=True)
    receipt = state / 'desktop-cache.json'
    loaded = source_hash()
    if policy is not None:
        (state / 'desktop-cache.version').write_text(loaded)
    while True:
        if policy is not None and source_hash() not in (loaded, ''):
            return
        try:
            previous = json.loads(receipt.read_text())
            remaining = 0 if previous.get('scope') != SCOPE else max(0, min(INTERVAL, previous['completed'] + INTERVAL - time.time()))
        except (FileNotFoundError, ValueError, KeyError, TypeError, AttributeError):
            remaining = 0
        enabled = True
        if policy is not None:
            try:
                enabled = policy.read_text().strip() == 'on'
            except OSError:
                enabled = False
        timeout = remaining
        if policy is not None:
            timeout = min(remaining, 5) if enabled else 5
        listener.settimeout(max(0.05, timeout))
        try:
            conn, _ = listener.accept()
            with conn:
                conn.settimeout(2)
                if conn.recv(8) == b'stop':
                    conn.sendall(b'ok')
                    return
        except socket.timeout:
            if remaining > 0 or not enabled:
                continue
            try:
                stats = clean(home, True, busy_tools())
            except OSError:
                time.sleep(60)
                continue
            with tempfile.NamedTemporaryFile(mode='w', dir=state, delete=False) as out:
                json.dump(dict(completed=int(time.time()), scope=SCOPE, categories=stats), out)
            os.replace(out.name, receipt)


def stop_running():
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as channel:
        try:
            channel.settimeout(30)
            channel.connect(CONTROL)
        except ConnectionRefusedError:
            return
        channel.sendall(b'stop')
        if channel.recv(2) != b'ok':
            raise RuntimeError('Desktop worker did not stop')


def receipt_scope(home):
    try:
        return json.loads((home / '.local/state/cora/desktop-cache.json').read_text()).get('scope')
    except (OSError, ValueError, AttributeError):
        return None


def configure(mode):
    if mode == 'off':
        stop_running()
        return
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as channel:
        try:
            channel.bind(CONTROL)
        except OSError as error:
            if error.errno != errno.EADDRINUSE:
                raise
            if mode != 'desktop' and receipt_scope(Path.home()) == SCOPE:
                return
            stop_running()
            time.sleep(0.2)
            channel.bind(CONTROL)
        channel.listen(4)
        if mode == 'desktop':
            run_daily(Path.home(), channel, Path('/opt/cora/desktop-cache/policy'))
            return
        if os.fork():
            return
        os.setsid()
        with open(os.devnull, 'r+b', buffering=0) as sink:
            for fd in range(3):
                os.dup2(sink.fileno(), fd)
        run_daily(Path.home(), channel)


if __name__ == '__main__':
    if sys.argv[1:] not in (['on'], ['off'], ['desktop']):
        raise SystemExit(2)
    configure(sys.argv[1])
