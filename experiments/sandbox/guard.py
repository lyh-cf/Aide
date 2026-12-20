import subprocess
import sys


mode, probe = sys.argv[1:]
assert mode in ('hold', 'stalled', 'check')
try:
    result = subprocess.run([sys.executable, '-I', '-B', '-S', '-c', probe, mode], timeout=2)
except subprocess.TimeoutExpired:
    sys.exit(124)
sys.exit(0 if result.returncode == 0 else 1)
