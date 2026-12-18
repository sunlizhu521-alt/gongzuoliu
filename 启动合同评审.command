#!/bin/bash

export PATH="${PATH:-/usr/bin:/bin}:/opt/homebrew/bin:/usr/local/bin:/opt/homebrew/opt/node@24/bin:/opt/homebrew/opt/node@22/bin:/usr/local/opt/node@24/bin:/usr/local/opt/node@22/bin"

fail() {
  printf '\n%s\n' "$1" >&2
  if [ -t 0 ]; then
    read -r -p '按回车关闭窗口。' _
  fi
  exit 1
}

validate_node() {
  "$1" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' >/dev/null 2>&1
}

cd -- "$(dirname -- "$0")" || fail '打不开程序文件夹，请解压后再启动。'
if [ -d 程序文件 ]; then
  cd -- 程序文件 || fail '打不开程序文件夹，请解压后再启动。'
fi
if [ ! -f contract-assistant.mjs ] || [ ! -f package-lock.json ]; then
  fail '程序文件不完整，请解压整个压缩包后再启动。'
fi

oa_runtime="$PWD/runtime/macos-$(uname -m)"
oa_node="$oa_runtime/node"
if [ ! -x "$oa_node" ] && [ -f "$oa_runtime/node-macos.tar.xz" ]; then
  printf '%s\n' '首次启动，正在准备运行环境。'
  oa_staged_node=$(mktemp "$oa_runtime/.node.XXXXXX") || fail '无法写入程序文件夹，请检查文件夹权限。'
  trap 'rm -f -- "$oa_staged_node"' EXIT
  if ! /usr/bin/tar -xOf "$oa_runtime/node-macos.tar.xz" node > "$oa_staged_node" ||
      ! chmod +x "$oa_staged_node" || ! validate_node "$oa_staged_node" || ! mv -f -- "$oa_staged_node" "$oa_node"; then
    fail 'Node.js 运行环境解包失败，请从原始 ZIP 完整解压后重试。'
  fi
  trap - EXIT
fi

if [ -x "$oa_node" ]; then
  export PATH="$oa_runtime:$PATH"
else
  oa_node=node
fi
if ! validate_node "$oa_node"; then
  fail '请先从 https://nodejs.org/ 安装 Node.js 22 或更新的 LTS 版本，再双击启动。'
fi

if ! cmp -s package-lock.json node_modules/.oa-installed-lock.json ||
    ! "$oa_node" -e 'const fs = require("node:fs"); process.exit(Object.keys(require("./package.json").dependencies).every(name => fs.existsSync("node_modules/" + name + "/package.json")) ? 0 : 1)'; then
  command -v npm >/dev/null || fail '程序依赖不完整，请从原始 ZIP 完整解压后重试，或安装自带 npm 的 Node.js 后启动。'
  printf '%s\n' '首次启动或程序已更新，正在安装依赖。'
  npm ci --ignore-scripts --no-fund --no-audit || fail '依赖安装失败，请检查网络后重新启动。'
  cp package-lock.json node_modules/.oa-installed-lock.json || fail '写入依赖状态失败，请检查文件夹权限。'
fi

"$oa_node" contract-assistant.mjs || fail '启动失败，请查看上方提示后重新启动。'
if [ -t 0 ]; then
  read -r -p '按回车关闭窗口。' _ || true
fi
