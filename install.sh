#!/bin/bash
# Bootstrap with macOS's system Bash. No admin account or system package manager required.
set -euo pipefail
umask 077

json=0
for arg in "$@"; do
  if [[ "$arg" == --json ]]; then json=1; fi
done
fail() {
  # Only fixed messages and codes are passed here, never raw paths or subprocess output.
  if (( json )); then
    printf '{"ok":false,"code":"%s","message":"%s"}\n' "$1" "$2"
  else
    printf '%s\n' "$2" >&2
  fi
  exit 1
}

action=''
for arg in "$@"; do
  case "$arg" in
    install|upgrade|doctor|uninstall)
      [[ -z "$action" ]] || fail USAGE '请只选一个安装操作。'
      action=$arg ;;
    --json|--no-open) ;;
    -h|--help)
      usage='bash ./install.sh [install|upgrade|doctor|uninstall] [--no-open] [--json]'
      if (( json )); then printf '{"ok":true,"usage":"%s"}\n' "$usage"; else echo "$usage"; fi
      exit 0 ;;
    *) fail USAGE '不支持此参数，请用 bash ./install.sh --help 查看用法。' ;;
  esac
done
action=${action:-install}
[[ "$(/usr/bin/uname -s)" == Darwin ]] || fail PLATFORM '目前只支持 macOS 和 Codex。'
(( EUID != 0 )) || fail ROOT '请在自己的 macOS 图形登录会话中安装，无需 sudo。'
[[ "${HOME:-}" == /* && -d "$HOME" ]] || fail INVALID_HOME '请在自己的 macOS 用户账户中运行安装器。'
unset CDPATH
cd "$(/usr/bin/dirname "$0")" || fail MISSING_SOURCE '无法打开云果安装目录。'
[[ -f bin/install.mjs ]] || fail MISSING_SOURCE '缺少安装程序，请下载完整的云果仓库。'

# Pin both macOS tarballs. Update digests together with the version.
# https://nodejs.org/en/blog/release/v24.24.0
version=v24.24.0
arch=$(/usr/bin/uname -m)
if [[ "$arch" == x86_64 && "$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null || true)" == 1 ]]; then
  arch=arm64  # Rosetta
fi
case "$arch" in
  arm64) sha=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14 ;;
  x86_64) arch=x64; sha=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272 ;;
  *) fail UNSUPPORTED_ARCH '云果仅支持 Apple 芯片和 Intel 64 位 Mac。' ;;
esac
name=node-$version-darwin-$arch
tools="$HOME/Library/Application Support/YunGuo/tools"
managed="$tools/$name"

usable_node() {
  local bin=$1
  [[ "$bin" == /* && -x "$bin/node" ]] || return 1
  "$bin/node" --no-warnings -e '
    const [major, minor] = process.versions.node.split(".").map(Number)
    if (major < 22 || (major === 22 && minor < 14)) process.exit(1)
    require("node:sqlite")
  ' >/dev/null 2>&1
}
usable_npm() {
  local bin=$1
  [[ -x "$bin/npm" ]] && PATH="$bin:$PATH" "$bin/npm" --version >/dev/null 2>&1
}
run() {
  local bin=$1 npm=$2
  shift 2
  export PATH="$bin:$PATH"
  export YUNGUO_NODE_BIN="$bin/node"
  export YUNGUO_NPM_BIN="$npm"
  exec "$bin/node" bin/install.mjs "$@"
}

PATH=${PATH:-/usr/bin:/bin}
standalone=''
IFS=: read -r -a candidates <<< "$PATH"
for dir in "${candidates[@]}" /opt/homebrew/bin /usr/local/bin "$managed/bin"; do
  if usable_node "$dir"; then
    if usable_npm "$dir"; then run "$dir" "$dir/npm" "$@"; fi
    standalone=${standalone:-$dir}
  fi
done
if [[ "$action" == doctor || "$action" == uninstall ]]; then
  if [[ -n "$standalone" ]]; then run "$standalone" '' "$@"; fi
  fail NODE_MISSING '未找到可用的 Node.js 22.14+。本次操作不会下载软件。'
fi

[[ ! -e "$managed" && ! -L "$managed" ]] || fail NODE_INVALID '云果专用 Node.js 无法运行，请检查安装目录或另行安装 Node.js 22.14+ 和 npm。'
/bin/mkdir -p "$tools" || fail TOOLS_FAILED '无法创建云果的工具目录。'
tmp=$(/usr/bin/mktemp -d "$tools/.node.XXXXXXXX") || fail TOOLS_FAILED '无法创建临时目录。'
trap '/bin/rm -rf "$tmp"' EXIT
if (( ! json )); then echo '正在为云果准备独立的 Node.js 和 npm…' >&2; fi
/usr/bin/curl -q --proto '=https' --fail --silent --show-error --connect-timeout 12 --max-time 180 --retry 2 \
  --output "$tmp/node.tar.gz" "https://nodejs.org/dist/$version/$name.tar.gz" ||
  fail NODE_DOWNLOAD '下载 Node.js 失败。请检查与 nodejs.org 的连接后重试。'
actual=$(/usr/bin/shasum -a 256 < "$tmp/node.tar.gz") || fail NODE_CHECKSUM '无法校验 Node.js 下载文件。'
[[ "${actual%% *}" == "$sha" ]] || fail NODE_CHECKSUM 'Node.js 文件与官方校验值不符，已停止安装。'
/usr/bin/tar -xzf "$tmp/node.tar.gz" -C "$tmp" || fail NODE_EXTRACT '无法解压 Node.js 下载文件。'
usable_node "$tmp/$name/bin" && usable_npm "$tmp/$name/bin" || fail NODE_INVALID '下载的 Node.js 无法运行，请检查 macOS 版本。'
# Atomic rename, including when another installer has already published this build.
"$tmp/$name/bin/node" -e '
  try { require("node:fs").renameSync(process.argv[1],process.argv[2]) }
  catch (e) { if (!["EEXIST", "ENOTEMPTY"].includes(e.code)) process.exit(1) }
' "$tmp/$name" "$managed" || fail NODE_INSTALL '无法保存云果专用的 Node.js。'
/bin/rm -rf "$tmp"
trap - EXIT
usable_node "$managed/bin" && usable_npm "$managed/bin" || fail NODE_INVALID '云果专用 Node.js 无法运行。'
run "$managed/bin" "$managed/bin/npm" "$@"
