@echo off
setlocal
chcp 65001 >nul
set "PATH=%PATH%;%ProgramFiles%\nodejs"

pushd "%~dp0" || goto directory_error
if not exist "contract-assistant.mjs" goto files_error
if not exist "package-lock.json" goto files_error

where node.exe >nul 2>&1 || goto node_error
where npm.cmd >nul 2>&1 || goto node_error
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)" >nul 2>&1 || goto node_error

fc /b "package-lock.json" "node_modules\.oa-installed-lock.json" >nul 2>&1 || goto install
node -e "const fs = require('node:fs'); process.exit(Object.keys(require('./package.json').dependencies).every(name => fs.existsSync('node_modules/' + name + '/package.json')) ? 0 : 1)" || goto install
goto start

:install
echo 首次启动或程序已更新，正在安装依赖。
call npm.cmd ci --ignore-scripts --no-fund --no-audit || goto package_error
copy /y "package-lock.json" "node_modules\.oa-installed-lock.json" >nul || goto write_error

:start
node contract-assistant.mjs || goto start_error
popd
exit /b 0

:files_error
echo 程序文件不完整，请解压整个压缩包后再启动。
goto error

:node_error
echo 请先从 https://nodejs.org/ 安装 Node.js 22 或更新的 LTS 版本，再双击启动。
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
