# 彩绘飞翔后端 —— 开发启动脚本（Windows / pwsh）
# 用法：在 server/ 目录执行  .\run-dev.ps1
$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $PSScriptRoot

$python = if (Test-Path ".\.venv\Scripts\python.exe") { ".\.venv\Scripts\python.exe" } else { "python" }

if (-not (Test-Path ".\.venv\Scripts\python.exe")) {
    Write-Host "[run-dev] 创建虚拟环境 .venv ..."
    python -m venv .venv
}

Write-Host "[run-dev] 安装依赖（requirements.txt）..."
& $python -m pip install -r requirements.txt

Write-Host "[run-dev] 启动 uvicorn：http://0.0.0.0:8000  （Ctrl+C 停止）"
& $python -m uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload
