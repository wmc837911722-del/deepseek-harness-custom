@echo off
setlocal DisableDelayedExpansion
set "NODE_OPTIONS="
set "NODE_PATH="
set "ELECTRON_RUN_AS_NODE="
if defined DSH_DESKTOP_DIR goto launch
set "DSH_DESKTOP_DIR=%LOCALAPPDATA%\Programs\DeepSeek Harness"
if not exist "%DSH_DESKTOP_DIR%\DeepSeek Harness.exe" set "DSH_DESKTOP_DIR=%ProgramFiles%\DeepSeek Harness"
:launch
set "DSH_NODE=%DSH_DESKTOP_DIR%\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
if not exist "%DSH_NODE%" (
  echo Install and run DeepSeek Harness Desktop once, then exit and try again.
  echo For a custom install set DSH_DESKTOP_DIR to the application directory.
  pause
  exit /b 1
)
"%DSH_NODE%" "%~dp0installer\launch.mjs" @ACTION@
set "DSH_RESULT=%ERRORLEVEL%"
pause
exit /b %DSH_RESULT%
