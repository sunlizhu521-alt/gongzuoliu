#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$SCRIPT_DIR/程序文件"
APP_BUNDLE="$APP_DIR/文件夹直达助手.app"
BIN_PATH="$APP_BUNDLE/Contents/MacOS/QuickFolders"
LOG_DIR="$APP_DIR/logs"
PLIST_PATH="$HOME/Library/LaunchAgents/com.qingtianzhu.quickfolders.plist"

if [ ! -x "$BIN_PATH" ]; then
  echo "未找到程序文件：$BIN_PATH"
  exit 1
fi

if [ "${1:-}" = "--self-test" ]; then
  exec "$BIN_PATH" --self-test
fi

mkdir -p "$LOG_DIR" "$HOME/Library/LaunchAgents"

# 更新开机自启指向当前目录（移动工作流目录后双击一次即可自动修正）
cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.qingtianzhu.quickfolders</string>
    <key>ProgramArguments</key>
    <array>
        <string>$BIN_PATH</string>
    </array>
    <key>WorkingDirectory</key>
    <string>$APP_DIR</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>
    <key>StandardOutPath</key>
    <string>$LOG_DIR/stdout.log</string>
    <key>StandardErrorPath</key>
    <string>$LOG_DIR/stderr.log</string>
</dict>
</plist>
EOF

UID_NUM="$(id -u)"
launchctl bootout "gui/$UID_NUM/com.qingtianzhu.quickfolders" 2>/dev/null || true
pkill -f "文件夹直达助手.app/Contents/MacOS/QuickFolders" 2>/dev/null || true
sleep 0.3
launchctl bootstrap "gui/$UID_NUM" "$PLIST_PATH"

echo "「文件夹直达助手」已启动，请查看屏幕右上角顶部菜单栏的文件夹图标。"
