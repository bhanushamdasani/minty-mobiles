@echo off
title Minty Mobiles - Resale Management System
cd /d "D:\Minty Mobiles"
echo ======================================================
echo Starting Minty Mobiles Resale Management System...
echo PC Dashboard:     http://localhost:8080
echo ======================================================
start http://localhost:8080
node server.js
pause
