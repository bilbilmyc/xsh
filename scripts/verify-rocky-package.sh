#!/usr/bin/env bash
# Run under xvfb-run on a Linux Docker host to check both the RPM and its UI.
set -euo pipefail
rpm_path=$(realpath "$1")
probe=$(realpath "$(dirname "$0")/verify-linux-install.py")
container=$(docker run -d --hostname "$(hostname)" -e DISPLAY \
  --mount "type=bind,src=$rpm_path,dst=/tmp/xsh.rpm,readonly" \
  --mount "type=bind,src=$probe,dst=/tmp/verify.py,readonly" \
  --mount "type=bind,src=/tmp/.X11-unix,dst=/tmp/.X11-unix,readonly" \
  --mount "type=bind,src=${XAUTHORITY:?},dst=/tmp/display.auth,readonly" \
  quay.io/rockylinux/rockylinux:10 sleep infinity)
trap 'docker rm -f "$container" >/dev/null' EXIT

docker exec "$container" bash -euc '
  dnf -y install epel-release
  dnf -y --enablerepo=crb install python3 dbus-daemon shadow-utils /tmp/xsh.rpm
  python3 /tmp/verify.py
  useradd -m xsh-test
  install -d -m 0700 -o xsh-test -g xsh-test /tmp/xsh-runtime
  install -m 0600 -o xsh-test -g xsh-test /tmp/display.auth /tmp/xsh-runtime/Xauthority
'
docker exec -d -u xsh-test -e HOME=/home/xsh-test -e GDK_BACKEND=x11 \
  -e XDG_RUNTIME_DIR=/tmp/xsh-runtime -e XAUTHORITY=/tmp/xsh-runtime/Xauthority \
  -e WEBKIT_DISABLE_DMABUF_RENDERER=1 "$container" \
  sh -c 'exec dbus-run-session -- /usr/bin/xsh >/tmp/xsh-runtime/window.log 2>&1'
if ! timeout 45 xdotool search --sync --onlyvisible --name '^XSH$'; then
  docker exec "$container" cat /tmp/xsh-runtime/window.log
  exit 1
fi
