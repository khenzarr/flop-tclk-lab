@echo off
cd /d "%~dp0"
if not exist node_modules\@flop-labs\client\package.json (
  call pnpm install --frozen-lockfile
  if errorlevel 1 exit /b 1
)
node blackbox\agent\start.mjs
pause
