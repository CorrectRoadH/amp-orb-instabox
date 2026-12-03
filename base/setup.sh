#!/usr/bin/env bash
# Rebuild Amp's orb image on top of an instabox template (default: minimal).
#
# Runs as root on a throwaway builder sandbox created with `--user user`.
# Input: AOI_IMAGE, a digest-pinned image reference.
# Exit 3: the image cannot be replayed on this template (different distribution);
# the caller falls back to `instabox snapshot import`.
set -euo pipefail

: "${AOI_IMAGE:?AOI_IMAGE is required}"
CRANE_VERSION=0.22.1
export DEBIAN_FRONTEND=noninteractive

log() { printf '[aoi-base] %s\n' "$*"; }

work=$(mktemp -d /data/aoi-base.XXXXXX)
trap 'rm -rf "$work"' EXIT

log "fetching crane ${CRANE_VERSION}"
curl -fsSL "https://github.com/google/go-containerregistry/releases/download/v${CRANE_VERSION}/go-containerregistry_Linux_x86_64.tar.gz" \
  | tar -xz -C "$work" crane

log "exporting ${AOI_IMAGE}"
"$work/crane" export --platform linux/amd64 "$AOI_IMAGE" "$work/fs.tar"
mkdir -p "$work/meta"
tar -xf "$work/fs.tar" -C "$work/meta" usr/lib/os-release var/lib/dpkg/status
tar -xf "$work/fs.tar" -C "$work/meta" --wildcards 'etc/apt/sources.list.d/*' 'etc/apt/keyrings/*' 2>/dev/null || true

image_os=$(. "$work/meta/usr/lib/os-release" && echo "${ID}-${VERSION_ID:-}")
host_os=$(. /etc/os-release && echo "${ID}-${VERSION_ID:-}")
if [ "$image_os" != "$host_os" ]; then
  log "image is ${image_os}, template is ${host_os}: cannot replay"
  exit 3
fi

log "adding the image's third-party apt sources"
mkdir -p /etc/apt/keyrings
for path in "$work"/meta/etc/apt/sources.list.d/* "$work"/meta/etc/apt/keyrings/*; do
  [ -e "$path" ] || continue
  target=${path#"$work"/meta}
  [ -e "$target" ] || cp -a "$path" "$target"
done
apt-get update -q

log "installing the image's packages"
awk -v RS= '/\nStatus: install ok installed/ { if (match($0, /^Package: [^\n]+/)) print substr($0, 10, RLENGTH - 9) }' \
  "$work/meta/var/lib/dpkg/status" | sort -u > "$work/wanted"
apt-cache pkgnames | sort -u > "$work/available"
comm -12 "$work/wanted" "$work/available" > "$work/install"
comm -23 "$work/wanted" "$work/available" > "$work/missing"
if ! xargs -a "$work/install" apt-get install -y -q --no-install-recommends; then
  log "bulk install failed; installing one by one"
  while read -r package; do
    apt-get install -y -q --no-install-recommends "$package" || echo "$package" >> "$work/missing"
  done < "$work/install"
fi
if [ -s "$work/missing" ]; then
  log "not installed from apt: $(tr '\n' ' ' < "$work/missing")"
fi

log "copying Amp's files"
# Trees the image owns outright.
tar -xf "$work/fs.tar" -C / --numeric-owner --overwrite usr/local opt nix
# Config the template lacks; the template's own files (passwd, hosts, ssh, ...) win.
tar -xf "$work/fs.tar" -C / --numeric-owner --skip-old-files etc
# The image's home, under instabox's persistent home.
mkdir -p /data/home
tar -xf "$work/fs.tar" -C /data/home --numeric-owner --skip-old-files --strip-components=2 home/user

uid=$(id -u user)
gid=$(id -g user)
if [ "$uid" != 1000 ] || [ "$gid" != 1000 ]; then
  log "mapping image uid/gid 1000 to user ${uid}:${gid}"
  find /usr/local /opt /nix /data/home -xdev \( -uid 1000 -o -gid 1000 \) -exec chown -h "$uid:$gid" {} +
fi
chown -R "$uid:$gid" /data/home

log "binding /data/home to /home/user"
mkdir -p /home/user
cat > /etc/systemd/system/home-user.mount <<'EOF'
[Unit]
Description=Amp orb home (/data/home at /home/user)
RequiresMountsFor=/data/home

[Mount]
What=/data/home
Where=/home/user
Type=none
Options=bind

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable home-user.mount
mountpoint -q /home/user || systemctl start home-user.mount

apt-get clean
rm -rf /var/lib/apt/lists/*
log "done"
