@echo off
chcp 65001 >nul
cd /d "%~dp0"
node -v >nul 2>nul
if errorlevel 1 (
  echo Node.js 20+가 필요합니다.
  echo Node.js를 설치한 뒤 다시 실행해 주세요.
  pause
  exit /b 1
)
echo 아르덴의 모험 온라인 서버를 시작합니다.
echo 브라우저 주소: http://localhost:3000
node server.js
pause
