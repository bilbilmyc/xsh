"""Check the Linux package after installing it with apt or dnf."""
import ctypes
import os
import subprocess
from pathlib import Path


binary = Path("/usr/bin/xsh")
library = Path("/usr/lib/xsh/libxsh-rdp-native.so")
desktop = Path("/usr/share/applications/XSH.desktop").read_text()
if not any(line.split() and line.split()[0] == "Exec=xsh" for line in desktop.splitlines()):
    raise SystemExit("The desktop entry does not launch xsh")

env = {**os.environ, "LC_ALL": "C"}
env.pop("LD_LIBRARY_PATH", None)
linked = subprocess.check_output(["ldd", "-r", binary], text=True, env=env)
if "not found" in linked or "undefined symbol" in linked:
    raise SystemExit(linked)
for line in linked.splitlines():
    fields = line.split()
    if fields[:2] == [library.name, "=>"] and Path(fields[2]).resolve() == library:
        break
else:
    raise SystemExit("The installed binary did not resolve its packaged RDP library")

rdp = ctypes.CDLL(str(library))
if hasattr(rdp, "xsh_rdp_test_peer_run") or rdp.xsh_rdp_global_init() != 1:
    raise SystemExit("The installed RDP library failed release validation")
print("Installed launcher, ELF dependencies and bundled RDP initialization verified.")
