#!/bin/sh
set -e
mkdir -p /home/agent/Desktop /home/agent/work /var/log/supervisor /var/lib/cora/tailscale /var/lib/cora/ssh /run/sshd /run/tailscale
chmod 700 /var/lib/cora/ssh
[ -f /var/lib/cora/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N "" -f /var/lib/cora/ssh/ssh_host_ed25519_key
[ -f /etc/ssh/cora_authorized_keys ] || install -m 644 /dev/null /etc/ssh/cora_authorized_keys
printf '%s\n' "${CORA_BOX_CAMERA:-auto}" > /run/cora-camera-mode
chmod 644 /run/cora-camera-mode
for dev in /dev/video[0-9]*; do
  suffix="${dev#/dev/video}"
  case "$suffix" in
    ""|*[!0-9]*) continue ;;
  esac
  [ -c "$dev" ] || continue
  dev_gid="$(stat -c '%g' "$dev" 2>/dev/null || true)"
  case "$dev_gid" in
    ""|0|*[!0-9]*) continue ;;
  esac
  grp_name="$(getent group "$dev_gid" 2>/dev/null | cut -d: -f1 || true)"
  if [ -z "$grp_name" ]; then
    grp_name="cora-video-$dev_gid"
    groupadd -g "$dev_gid" "$grp_name" 2>/dev/null || true
  fi
  [ -n "$grp_name" ] && usermod -aG "$grp_name" agent 2>/dev/null || true
done
if [ ! -f /home/agent/.profile ]; then
  cp -rn /etc/skel/. /home/agent/ 2>/dev/null || true
fi
chown -R agent:agent /home/agent
rm -f /tmp/.X1-lock /tmp/.X11-unix/X1
exec /usr/bin/supervisord -c /etc/supervisor/cora.conf
