@echo off
where node >nul 2>nul || (echo Install Node.js 22.15 or newer and put it on PATH. 1>&2 & exit /b 1)
node "%~dp0abacat.js" %*
exit /b %errorlevel%
