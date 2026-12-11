@echo off
@chcp 65001 >nul
setlocal
reg delete "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.ruf.native_host" /f >nul 2>&1
reg delete "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.ruf.native_host" /f >nul 2>&1
if exist "%~dp0com.ruf.native_host.json" del /f /q "%~dp0com.ruf.native_host.json"
echo [完成] 已卸载“上传目录记忆助手”本地助手注册信息。
pause
