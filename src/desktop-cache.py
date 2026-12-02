import contextlib
import errno
import hashlib
import shutil
import socket
import subprocess
import sys
import tempfile
from pathlib import Path
import json
import os
import re
import stat
import time

DAY = 86400
MIN_AGE = 7 * DAY
DIR_FLAGS = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
SCOPE = 3
DEFAULTS = dict(enabled=True, cacheDays=7, workDays=14)
KEEP_MARK = '.cora-keep'
BROWSER_PROFILE = ('Local State', 'Default/Cookies', 'Default/Network/Cookies', 'cookies.sqlite')
PLAYWRIGHT_BUILD = re.compile(r'([a-z_]+)-(\d+)')
GIT_MARKERS = ('rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG')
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

def process_paths(open_files=False):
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
        if open_files:
            try:
                for fd in os.listdir(f'/proc/{pid}/fd'):
                    with contextlib.suppress(OSError):
                        target = os.readlink(f'/proc/{pid}/fd/{fd}')
                        if target.startswith('/'):
                            paths.append(target)
            except OSError:
                pass
    return paths


def in_use(path, running):
    prefix = str(path) + os.sep
    return any(item == str(path) or item.startswith(prefix) for item in running)


def read_policy(source):
    policy = dict(DEFAULTS)
    if source is None:
        return policy
    text = source.strip()
    if text in ('on', 'off'):
        policy['enabled'] = text == 'on'
        return policy
    try:
        given = json.loads(text)
    except ValueError:
        return dict(policy, enabled=False)
    if not isinstance(given, dict):
        return dict(policy, enabled=False)
    policy['enabled'] = given.get('enabled') is True
    number = lambda value: isinstance(value, int) and not isinstance(value, bool)
    if number(given.get('cacheDays')) and 1 <= given['cacheDays'] <= 365:
        policy['cacheDays'] = given['cacheDays']
    if number(given.get('workDays')) and (given['workDays'] == 0 or 7 <= given['workDays'] <= 365):
        policy['workDays'] = given['workDays']
    return policy


def newest_mtime(target, device, limit=PROJECT_ENTRIES, skip_modules=True):
    """Newest modification time of a tree and of every directory in it (a folder that gained entries counts as changed).
    ctime is useless here: the desktop chowns the whole home at every start."""
    st = os.lstat(target)
    newest = st.st_mtime
    if not stat.S_ISDIR(st.st_mode):
        return newest
    seen = 0
    for path, children, files, fd in os.fwalk(target, follow_symlinks=False):
        if os.fstat(fd).st_dev != device:
            children.clear()
            continue
        if Path(path).name == '.git':
            children.clear()
            files = [name for name in files if name in ('HEAD', 'index', 'FETCH_HEAD', 'ORIG_HEAD')]
        elif skip_modules:
            children[:] = [child for child in children if child != 'node_modules']
        for name in children + files:
            seen += 1
            if seen > limit:
                return None
            try:
                newest = max(newest, os.stat(name, dir_fd=fd, follow_symlinks=False).st_mtime)
            except FileNotFoundError:
                continue
    return newest


def remove_entry(target, apply):
    """Rename first so a folder is never left half deleted under its own name."""
    if not apply:
        return True
    st = os.lstat(target)
    if not stat.S_ISDIR(st.st_mode):
        os.unlink(target)
        return True
    doomed = target.parent / f'.cora-removing-{os.getpid()}-{target.name}'
    os.rename(target, doomed)
    shutil.rmtree(doomed, ignore_errors=True)
    return not doomed.exists()


def git_clean(repo):
    """True when everything in this repository is on GitHub: no changes, no stash, no operation in progress, no commit missing from a GitHub remote."""
    env = dict(os.environ, GIT_TERMINAL_PROMPT='0', GIT_OPTIONAL_LOCKS='0', LC_ALL='C')
    def git(*args):
        try:
            done = subprocess.run(['git', '-C', str(repo), *args], capture_output=True, text=True, timeout=180, env=env)
        except (OSError, subprocess.TimeoutExpired):
            return None
        return done.stdout if done.returncode == 0 else None
    folder = git('rev-parse', '--absolute-git-dir')
    if folder is None:
        return False
    folder = Path(folder.strip())
    if any((folder / marker).exists() for marker in GIT_MARKERS):
        return False
    status = git('status', '--porcelain', '--untracked-files=normal')
    if status is None or status.strip():
        return False
    stash = git('stash', 'list')
    if stash is None or stash.strip():
        return False
    remotes = git('remote', '-v')
    github = sorted({line.split()[0] for line in (remotes or '').splitlines() if 'github.com' in line})
    if not github:
        return False
    missing = git('rev-list', '-n1', '--branches', '--tags', 'HEAD', '--not', *[f'--remotes={name}' for name in github])
    if missing is None or missing.strip():
        return False
    worktrees = git('worktree', 'list', '--porcelain')
    if worktrees is None:
        return False
    top = git('rev-parse', '--show-toplevel')
    top = top.strip() if top else str(repo)
    for line in worktrees.splitlines():
        if line.startswith('worktree '):
            other = line[9:]
            if other != top and Path(other).exists() and not other.startswith(str(repo) + os.sep):
                return False
    return True


def repositories(unit, device):
    for path, children, files, fd in os.fwalk(unit, follow_symlinks=False):
        if os.fstat(fd).st_dev != device:
            children.clear()
            continue
        if '.git' in children or '.git' in files:
            yield Path(path)
        children[:] = [child for child in children if child not in ('.git', 'node_modules')]


def routine_folders(home):
    """Names Cora wrote from the agent's routines and reminders; None when the list is missing or unreadable."""
    try:
        names = json.loads((Path(home) / '.local/state/cora/keep-work.json').read_text())
    except (OSError, ValueError):
        return None
    return set(names) if isinstance(names, list) and all(isinstance(name, str) for name in names) else None


def clean_work(home, apply, stats, days, details=None):
    """Each top-level entry of ~/work untouched for `days` goes, unless a routine or reminder names it, a repository in it
    holds work that is not on GitHub, a running process uses it, or it holds a .cora-keep file. Without the routine list
    from Cora nothing goes."""
    work = Path(home) / 'work'
    if days <= 0 or work.is_symlink() or not work.is_dir():
        return
    routines = routine_folders(home)
    if routines is None:
        stats['skipped'] = 'routine list missing'
        return
    device = os.lstat(work).st_dev
    cutoff = time.time() - days * DAY
    running = process_paths(open_files=True)
    for entry in sorted(work.iterdir()):
        try:
            st = os.lstat(entry)
            if stat.S_ISLNK(st.st_mode) or st.st_uid != os.getuid() or st.st_dev != device:
                continue
            if entry.name.startswith('.cora-removing-'):
                remove_entry(entry, apply)
                continue
            newest = newest_mtime(entry, device, limit=2000000, skip_modules=False) if stat.S_ISDIR(st.st_mode) else st.st_mtime
            if newest is None or newest >= cutoff:
                continue
            reason = None
            if entry.name in routines:
                reason = 'routine'
            elif in_use(entry, running):
                reason = 'busy'
            elif stat.S_ISDIR(st.st_mode):
                if (entry / KEEP_MARK).exists():
                    reason = 'keep'
                elif not all(git_clean(repo) for repo in repositories(entry, device)):
                    reason = 'git'
            files, size, allocated = tree_usage(entry, device) if stat.S_ISDIR(st.st_mode) else (1, st.st_size, st.st_blocks * 512)
            if details is not None:
                details.append(dict(name=entry.name, idle=round((time.time() - newest) / DAY, 1), allocated=allocated, kept=reason))
            if reason:
                stats['kept'] += 1
                stats['kept_allocated'] += allocated
                continue
            if not remove_entry(entry, apply):
                continue
            stats['entries'] += 1
            stats['files'] += files
            stats['bytes'] += size
            stats['allocated'] += allocated
        except (FileNotFoundError, NotADirectoryError, PermissionError):
            continue


def cache_units(home):
    cache = Path(home) / '.cache'
    if cache.is_symlink() or not cache.is_dir():
        return
    for entry in cache.iterdir():
        if entry.name == 'go-build' or entry.name.startswith('.cora-removing-'):
            continue
        if entry.name == 'ms-playwright' and entry.is_dir() and not entry.is_symlink():
            builds = {}
            for build in entry.iterdir():
                match = PLAYWRIGHT_BUILD.fullmatch(build.name)
                if match:
                    builds.setdefault(match[1], []).append((int(match[2]), build))
            for revisions in builds.values():
                yield from (build for _, build in sorted(revisions)[:-1])
        elif entry.name == 'huggingface' and entry.is_dir() and not entry.is_symlink():
            for item in entry.iterdir():
                if item.name == 'hub' and item.is_dir() and not item.is_symlink():
                    yield from (model for model in item.iterdir() if model.name != 'CACHEDIR.TAG')
                elif item.name != 'token' and not item.name.startswith('stored_tokens'):
                    yield item
        else:
            yield entry


def browser_profile(unit):
    for path, children, files in os.walk(unit):
        here = Path(path)
        if any((here / marker).exists() for marker in BROWSER_PROFILE):
            return True
        if len(here.relative_to(unit).parts) >= 3:
            children.clear()
    return False


def clean_cache(home, apply, stats, days):
    """Entries under ~/.cache untouched for `days`: re-downloadable by definition. Browser profiles (they hold logins) and
    entries in use stay; Playwright keeps the newest revision of each browser."""
    cutoff = time.time() - days * DAY
    device = os.lstat(home).st_dev
    running = process_paths(open_files=True)
    for unit in list(cache_units(home)):
        try:
            st = os.lstat(unit)
            if stat.S_ISLNK(st.st_mode) or st.st_uid != os.getuid() or st.st_dev != device:
                continue
            newest = newest_mtime(unit, device, limit=2000000, skip_modules=False) if stat.S_ISDIR(st.st_mode) else st.st_mtime
            if newest is None or newest >= cutoff:
                continue
            if in_use(unit, running):
                stats['busy'] += 1
                continue
            if stat.S_ISDIR(st.st_mode) and browser_profile(unit):
                continue
            files, size, allocated = tree_usage(unit, device) if stat.S_ISDIR(st.st_mode) else (1, st.st_size, st.st_blocks * 512)
            if not remove_entry(unit, apply):
                continue
            stats['entries'] += 1
            stats['files'] += files
            stats['bytes'] += size
            stats['allocated'] += allocated
        except (FileNotFoundError, NotADirectoryError, PermissionError):
            continue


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
                before = os.lstat(project)
                doomed = project / f'.node_modules.cora-removing-{os.getpid()}'
                os.rename(modules, doomed)
                shutil.rmtree(doomed, ignore_errors=True)
                if doomed.exists():
                    continue
                with contextlib.suppress(OSError):
                    os.utime(project, ns=(before.st_atime_ns, before.st_mtime_ns), follow_symlinks=False)
            stats['projects'] += 1
            stats['files'] += files
            stats['bytes'] += size
            stats['allocated'] += allocated
        except (FileNotFoundError, NotADirectoryError, PermissionError):
            continue


def clean(root, apply, processes, policy=None, details=None):
    policy = policy or DEFAULTS
    cutoff = time.time() - MIN_AGE
    result = {}
    work_stats = result['work'] = dict(entries=0, files=0, bytes=0, allocated=0, kept=0, kept_allocated=0)
    clean_work(root, apply, work_stats, policy['workDays'], details)
    cache_stats = result['cache'] = dict(entries=0, files=0, bytes=0, allocated=0, busy=0)
    clean_cache(Path(root), apply, cache_stats, policy['cacheDays'])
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


def run_daily(home, listener, policy=None, fixed=None):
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
        settings = read_policy(fixed)
        if policy is not None:
            try:
                settings = read_policy(policy.read_text())
            except OSError:
                settings = dict(DEFAULTS, enabled=False)
        enabled = settings['enabled']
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
                stats = clean(home, True, busy_tools(), settings)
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


def configure(mode, fixed=None):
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
        run_daily(Path.home(), channel, fixed=fixed)


def preview(source):
    """What one run would remove now, without removing anything."""
    policy = read_policy(source)
    details = []
    categories = clean(str(Path.home()), False, busy_tools(), policy, details)
    print(json.dumps(dict(policy=policy, categories=categories, work=details)))


if __name__ == '__main__':
    args = sys.argv[1:]
    if args[:1] == ['preview'] and len(args) <= 2:
        preview(args[1] if len(args) == 2 else 'on')
    elif args in (['on'], ['off'], ['desktop']) or (len(args) == 2 and args[0] == 'on'):
        configure(args[0], args[1] if len(args) == 2 else None)
    else:
        raise SystemExit(2)
