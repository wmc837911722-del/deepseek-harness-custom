@echo off
setlocal DisableDelayedExpansion
set "NODE_OPTIONS="
set "NODE_PATH="
set "ELECTRON_RUN_AS_NODE="
set "DSH_ROOT=%DSH_DESKTOP_DIR%"
if not defined DSH_ROOT set "DSH_ROOT=%LOCALAPPDATA%\Programs\DeepSeek Harness"
if not exist "%DSH_ROOT%\DeepSeek Harness.exe" if not defined DSH_DESKTOP_DIR set "DSH_ROOT=%ProgramFiles%\DeepSeek Harness"
set "DSH_NODE=%DSH_ROOT%\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
if not exist "%DSH_NODE%" (
  echo Cannot find DeepSeek Harness. Install the Windows desktop app first.
  echo For a custom install, set DSH_DESKTOP_DIR to the installation directory.
  pause
  exit /b 1
)
"%DSH_NODE%" "%~dp0setup.mjs"
set "DSH_RESULT=%ERRORLEVEL%"
pause
exit /b %DSH_RESULT%
