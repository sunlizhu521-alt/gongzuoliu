@echo off
setlocal
chcp 65001 >nul
set "PATH=%PATH%;%ProgramFiles%\nodejs"
pushd "%~dp0" || exit /b 1
node -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit(major > 22 || major === 22 && minor >= 13 ? 0 : 1)" >nul 2>&1 || goto node_error
where npm.cmd >nul 2>&1 || goto node_error
fc /b "package-lock.json" "node_modules\.payment-installed-lock.json" >nul 2>&1 || goto install
node -e "for (const name of ['playwright','pdfjs-dist/package.json','fflate','saxes','xlsx']) require.resolve(name)" >nul 2>&1 && goto start

:install
echo 正在安装启动依赖。首次运行需要联网。
call npm.cmd ci --ignore-scripts --no-audit --no-fund || goto error
copy /y "package-lock.json" "node_modules\.payment-installed-lock.json" >nul || goto error

:start
node payment-assistant.mjs %* || goto error
popd
exit /b 0

:node_error
echo 请安装 Node.js 22.13 或更新的 LTS 版本。https://nodejs.org/
:error
popd
pause
exit /b 1
