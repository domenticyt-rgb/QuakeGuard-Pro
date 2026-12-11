@echo off
cd /d "%~dp0"
echo Uploading QuakeGuard Pro to GitHub...
echo If a browser window pops up, click "Sign in with your browser" and Authorize GitHub.
echo.
git push -u origin main
echo.
if %errorlevel%==0 (
  echo Upload complete! Opening GitHub Actions page...
  start "" https://github.com/domenticyt-rgb/QuakeGuard-Pro/actions
) else (
  echo Push failed or cancelled. Please check your GitHub login and try again.
)
pause
