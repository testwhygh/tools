@echo off
@chcp 65001 >nul
setlocal
set CSC=C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" (
  echo [错误] 未找到 .NET Framework C# 编译器：%CSC%
  exit /b 1
)
"%CSC%" /nologo /utf8output /codepage:65001 /target:exe /optimize+ /win32manifest:"%~dp0ruf-host.manifest" /out:"%~dp0ruf-host.exe" /r:System.Web.Extensions.dll "%~dp0ruf-host.cs"
if errorlevel 1 (
  echo [错误] 编译失败。
  exit /b 1
)
echo [完成] 已编译生成 %~dp0ruf-host.exe
