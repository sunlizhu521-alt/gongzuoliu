#!/bin/bash
set -euo pipefail

src="$(cd "$(dirname "$0")" && pwd)"
dest="${1:-$src/../local}/文件夹直达助手"
stage="$(mktemp -d "${TMPDIR:-/tmp}/quickfolders.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT
files="$stage/程序文件"
app="$files/文件夹直达助手.app"

mkdir -p "$app/Contents/MacOS"
cp "$src/Info.plist" "$app/Contents/"
plutil -lint "$app/Contents/Info.plist"
xcrun swiftc -O "$src/QuickFolders.swift" -o "$app/Contents/MacOS/QuickFolders"
codesign --force --sign - "$app"
codesign --verify --strict "$app"
cp "$src/QuickFolders.swift" "$src/使用说明.txt" "$files/"
install -m 755 "$src/启动文件夹直达助手.command" "$stage/"

# 仅同步本次构建的程序文件，保留目标目录的个人清单和日志。
mkdir -p "$dest"
rsync -rc "$stage/" "$dest/"
codesign --verify --strict "$dest/程序文件/文件夹直达助手.app"
echo "已构建 $dest"
