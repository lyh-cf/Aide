import errno
import hashlib
import json
import os
from pathlib import Path
import socket
import sys
import time


def denied(path):
    try:
        with path.open('ab'):
            return False
    except OSError as error:
        return error.errno == errno.EROFS


def read(name):
    return (Path('/sys/fs/cgroup') / name).read_text().strip()


def throttles():
    return int(dict(row.split() for row in read('cpu.stat').splitlines())['nr_throttled'])


source = Path('/input')
work = Path('/work')
status = dict(line.split(':', 1) for line in Path('/proc/self/status').read_text().splitlines() if ':' in line)
mounts = {row.split()[1]: row.split()[3].split(',') for row in Path('/proc/mounts').read_text().splitlines()}
space = os.statvfs(work)
file = work / 'result'
empty = not any(work.iterdir())
assert empty
digest = hashlib.sha256(source.read_bytes()).hexdigest()
file.write_text(digest)
interfaces = sorted(name for _, name in socket.if_nameindex())
active = [name for name in interfaces if int(Path('/sys/class/net', name, 'flags').read_text(), 16) & 1]
ipv4 = Path('/proc/net/route').read_text().splitlines()[1:]
ipv6 = Path('/proc/net/ipv6_route').read_text().splitlines()
report = {
    'python': sys.version.split()[0],
    'digest': digest,
    'scratchInitiallyEmpty': empty,
    'scratchReadBack': file.read_text() == digest,
    'uid': os.getuid(),
    'gid': os.getgid(),
    'noNewPrivileges': int(status['NoNewPrivs']),
    'effectiveCaps': int(status['CapEff'], 16),
    'interfaces': interfaces,
    'active': active,
    'externalRoutes': sum(row.split()[0] != 'lo' for row in ipv4) + sum(row.split()[-1] != 'lo' for row in ipv6),
    'rootReadOnly': 'ro' in mounts['/'] and denied(Path('/tmp/attempt')),
    'inputReadOnly': 'ro' in mounts['/input'] and denied(source),
    'neighborVisible': Path('/neighbor').exists(),
    'scratchBytes': space.f_frsize * space.f_blocks,
    'scratchRestricted': all(flag in mounts['/work'] for flag in ['noexec', 'nosuid', 'nodev']),
    'cpu': read('cpu.max'),
    'memory': int(read('memory.max')),
    'swap': int(read('memory.swap.max')),
    'pids': int(read('pids.max')),
}
if sys.argv[1] == 'stalled':
    import signal
    (work / 'pid').write_text(str(os.getpid()))
    os.kill(os.getpid(), signal.SIGSTOP)
    sys.exit(1)
if sys.argv[1] == 'hold':
    print(json.dumps(report), flush=True)
    time.sleep(30)
    sys.exit(1)

try:
    (work / 'extra').write_bytes(bytes(1048577))
    report['full'] = False
except OSError as error:
    report['full'] = error.errno == errno.ENOSPC
assert file.read_text() == digest
before = throttles()
end = time.process_time() + 0.2
while time.process_time() < end:
    hashlib.sha256(digest.encode()).digest()
report['throttledPeriods'] = throttles() - before
print(json.dumps(report))
