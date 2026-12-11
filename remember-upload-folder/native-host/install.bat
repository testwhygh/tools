@echo off
@chcp 65001 >nul
setlocal EnableDelayedExpansion

set "HOST_DIR=%~dp0"
if "%HOST_DIR:~-1%"=="\" set "HOST_DIR=%HOST_DIR:~0,-1%"
set "HOST_EXE=%HOST_DIR%\ruf-host.exe"
set "MANIFEST=%HOST_DIR%\com.ruf.native_host.json"
set "EXT_ID=gonkcledimnhndebfaodcjihkpfgpnhg"

if not exist "%HOST_EXE%" (
  echo [信息] 正在编译 ruf-host.exe...
  call "%HOST_DIR%\build.bat"
  if errorlevel 1 exit /b 1
)

set "ESCAPED_EXE=%HOST_EXE:\=\\%"

(
  echo {
  echo   "name": "com.ruf.native_host",
  echo   "description": "上传目录记忆助手 - Windows 本地文件选择程序",
  echo   "path": "%ESCAPED_EXE%",
  echo   "type": "stdio",
  echo   "allowed_origins": [
  echo     "chrome-extension://%EXT_ID%/"
  echo   ]
  echo }
) > "%MANIFEST%"

reg add "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.ruf.native_host" /ve /t REG_SZ /d "%MANIFEST%" /f >nul
reg add "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.ruf.native_host" /ve /t REG_SZ /d "%MANIFEST%" /f >nul

echo.
echo ============================================================
echo   [安装成功] 上传目录记忆助手本地程序已注册完成！
echo ============================================================
echo.
echo   配置文件：%MANIFEST%
echo   扩展 ID ：%EXT_ID%
echo.
echo 请关闭此窗口，在 Edge 中加载扩展后刷新网页即可使用。
echo.
pause
