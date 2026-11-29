@echo off
rem Lets you type ".\p2pshare <command>" in PowerShell (or "p2pshare <command>" in cmd) from this folder.
node "%~dp0src\cli.js" %*
