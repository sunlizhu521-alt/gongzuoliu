#!/bin/bash

export PATH="/opt/homebrew/opt/node@24/bin:/opt/homebrew/opt/node@22/bin:/opt/homebrew/bin:/usr/local/bin:${PATH:-/usr/bin:/bin}"

fail() {
  printf '\n%s\n' "$1" >&2
  read -r -p '按回车关闭窗口。' _
  exit 1
}

cd -- "$(dirname -- "$0")" || fail '请先解压整个程序文件夹。'
if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || major === 22 && minor >= 13 ? 0 : 1)' >/dev/null 2>&1 || ! command -v npm >/dev/null; then
  fail '请安装 Node.js 22.13 或更新的 LTS 版本，再双击启动。https://nodejs.org/'
fi
if ! cmp -s package-lock.json node_modules/.payment-installed-lock.json ||
    ! node -e 'for (const name of ["playwright","pdfjs-dist/package.json","fflate","saxes","xlsx"]) require.resolve(name)' >/dev/null 2>&1; then
  printf '%s\n' '正在安装启动依赖。首次运行需要联网。'
  npm ci --ignore-scripts --no-audit --no-fund || fail '依赖安装失败，请检查网络后重试。'
  cp package-lock.json node_modules/.payment-installed-lock.json || fail '请检查程序文件夹的写入权限。'
fi
node payment-assistant.mjs "$@" || fail '启动失败，请查看上方提示。'
