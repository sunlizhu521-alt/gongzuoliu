@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul

pushd "%~dp0" || goto directory_error
if not exist "contract-assistant.mjs" goto files_error
if not exist "package-lock.json" goto files_error

set "OA_RUNTIME=%~dp0runtime\windows-x64"
set "OA_WINDOWS_LOCK=node_modules\.oa-installed-lock.win.json"
if not exist "%OA_RUNTIME%\node.exe" goto installed_node
if not exist "%OA_RUNTIME%\npm.cmd" goto installed_node
set "OA_NODE=%OA_RUNTIME%\node.exe"
set "OA_NPM=%OA_RUNTIME%\npm.cmd"
set "PATH=%OA_RUNTIME%;%PATH%"
goto check_node

:installed_node
set "PATH=%PATH%;%ProgramFiles%\nodejs"
where node.exe >nul 2>&1 || goto node_error
where npm.cmd >nul 2>&1 || goto node_error
set "OA_NODE=node.exe"
set "OA_NPM=npm.cmd"

:check_node
"%OA_NODE%" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)" >nul 2>&1 || goto node_error

fc /b "package-lock.json" "%OA_WINDOWS_LOCK%" >nul 2>&1 || goto install
"%OA_NODE%" -e "const fs = require('node:fs'); process.exit(Object.keys(require('./package.json').dependencies).every(name => fs.existsSync('node_modules/' + name + '/package.json')) ? 0 : 1)" || goto install
goto start

:install
echo 首次启动或程序已更新，正在安装依赖。
call "%OA_NPM%" ci --ignore-scripts --no-fund --no-audit || goto package_error
copy /y "package-lock.json" "%OA_WINDOWS_LOCK%" >nul || goto write_error

:start
"%OA_NODE%" contract-assistant.mjs || goto start_error
popd
exit /b 0

:files_error
echo 程序文件不完整，请解压整个压缩包后再启动。
goto error

:node_error
echo 请完整解压 Windows 免安装版，或从 https://nodejs.org/ 安装 Node.js 22 或更新的 LTS 版本，再双击启动。
goto error

:package_error
echo 依赖安装失败，请检查网络后重新启动。
goto error

:write_error
echo 写入依赖状态失败，请检查文件夹权限。
goto error

:start_error
echo 启动失败，请查看上方提示后重新启动。
goto error

:directory_error
echo 打不开程序文件夹，请解压后再启动。
pause
exit /b 1

:error
popd
pause
exit /b 1
