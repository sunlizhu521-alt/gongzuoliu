#!/bin/bash

export PATH="${PATH:-/usr/bin:/bin}:/opt/homebrew/bin:/usr/local/bin:/opt/homebrew/opt/node@24/bin:/opt/homebrew/opt/node@22/bin:/usr/local/opt/node@24/bin:/usr/local/opt/node@22/bin"

fail() {
  printf '\n%s\n' "$1" >&2
  read -r -p '按回车关闭窗口。' _
  exit 1
}

cd -- "$(dirname -- "$0")" || fail '打不开程序文件夹，请解压后再启动。'
if [ ! -f contract-assistant.mjs ] || [ ! -f package-lock.json ]; then
  fail '程序文件不完整，请解压整个压缩包后再启动。'
fi

if ! command -v node >/dev/null || ! command -v npm >/dev/null ||
    ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' >/dev/null 2>&1; then
  fail '请先从 https://nodejs.org/ 安装 Node.js 22 或更新的 LTS 版本，再双击启动。'
fi

if ! cmp -s package-lock.json node_modules/.oa-installed-lock.json ||
    ! node -e 'const fs = require("node:fs"); process.exit(Object.keys(require("./package.json").dependencies).every(name => fs.existsSync("node_modules/" + name + "/package.json")) ? 0 : 1)'; then
  printf '%s\n' '首次启动或程序已更新，正在安装依赖。'
  npm ci --ignore-scripts --no-fund --no-audit || fail '依赖安装失败，请检查网络后重新启动。'
  cp package-lock.json node_modules/.oa-installed-lock.json || fail '写入依赖状态失败，请检查文件夹权限。'
fi

node contract-assistant.mjs || fail '启动失败，请查看上方提示后重新启动。'
