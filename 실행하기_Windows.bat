@echo off
chcp 65001 >nul
where node >nul 2>nul
if %errorlevel% neq 0 (
  echo [오류] Node.js가 설치되어 있지 않습니다.
  echo https://nodejs.org 에서 LTS 버전을 먼저 설치해 주세요.
  pause
  exit /b
)
if not exist node_modules (
  echo 필요한 패키지를 설치 중입니다... (처음 1회만 진행)
  call npm install
)
start http://localhost:3000
echo 서버를 실행합니다. 이 창을 닫으면 게임 서버가 종료됩니다.
call npm start
pause
