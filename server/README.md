# 彩绘飞翔 / Sketch Flight 后端（骨架）

- **安装**：`python -m venv .venv && .venv\Scripts\python -m pip install -r requirements.txt`（或直接 `.\run-dev.ps1`）
- **运行**：`.venv\Scripts\python -m uvicorn app.main:app --host 0.0.0.0 --port 8000`；SPA/`/media` 由同一进程托管，数据落 `data/sketch_flight.db`（WAL）。
- **接口**：`GET /api/health`、`GET /api/planes?profile_id=`、`POST /api/planes`（client_id 幂等）、`WS /ws/sky`（广播 + hello/ping）、`/media/*`、SPA fallback。
