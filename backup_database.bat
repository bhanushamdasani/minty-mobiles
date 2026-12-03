@echo off
title Minty Mobiles WAL-Safe Database Backup
cd /d "%~dp0"
echo Running WAL checkpoint and online SQLite backup...
"engine\node.exe" -e "const { initDatabase, createDatabaseBackup } = require('./db'); initDatabase(); createDatabaseBackup('manual').then(r => { console.log('Backup created:', r.destPath); process.exit(0); });"
pause
