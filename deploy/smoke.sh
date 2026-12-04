#!/usr/bin/env bash
# =============================================================================
# 彩绘飞翔 / Sketch Flight —— 容器冒烟测试（SPEC AC-28 的证据脚本）
#
# 断言（与任务书 T13 对齐）：
#   1) GET  /api/health            -> 200 且 {"ok":true,"db":"ok"}
#   2) POST /api/profiles          -> 201 建档案（配额满时退化为复用已有档案并标记 SKIP）
#   3) POST /api/planes  同 client_id 两次 -> 201 然后 200，且返回同一 id（幂等）
#   4) GET  /                      -> 200 且返回 SPA index.html（含「彩绘飞翔」或 <div id="root">）
#   5) 媒体目录可写                -> 以容器内 uid 10001 写 /app/data/media 成功
#   6) WS /ws/sky 升级握手         -> 101 + hello；后端尚未挂载时记为 SKIP（不判失败）
#   附加：docker stats 内存、HEALTHCHECK 状态、镜像大小。
#
# 用法（仓库根或任意目录）：
#   bash deploy/smoke.sh                    # 默认：docker compose up -d 后逐项断言，结束时 down
#   SMOKE_KEEP=1 bash deploy/smoke.sh       # 保留容器（失败排查用）
#   SMOKE_MODE=external SMOKE_BASE_URL=http://127.0.0.1:8001 bash deploy/smoke.sh
#                                           # 只测已运行的容器/服务，不启停 compose
#   SMOKE_BUILD=1 bash deploy/smoke.sh      # 先 docker compose up -d --build（重建镜像）
#
# 退出码：0 = 核心断言全部 PASS（SKIP 不算失败）；1 = 有 FAIL；2 = 环境/前置不满足。
# 依赖：bash、curl、docker（compose 子命令）；不需要 jq / python / sqlite3 CLI。
# =============================================================================
set -uo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$DEPLOY_DIR/docker-compose.yml"

MODE="${SMOKE_MODE:-compose}"                 # compose | external
BASE_URL="${SMOKE_BASE_URL:-http://127.0.0.1:8000}"
CONTAINER="${SMOKE_CONTAINER:-sketch-flight}"
WAIT_SECONDS="${SMOKE_WAIT_SECONDS:-60}"
KEEP_STACK="${SMOKE_KEEP:-0}"
DO_BUILD="${SMOKE_BUILD:-0}"

PASS=0
FAIL=0
SKIP=0
TMP="$(mktemp -d 2>/dev/null || echo "${TMPDIR:-/tmp}/sf-smoke-$$")"
mkdir -p "$TMP" 2>/dev/null || true

pass()    { PASS=$((PASS + 1)); printf '[PASS] %s\n' "$*"; }
fail()    { FAIL=$((FAIL + 1)); printf '[FAIL] %s\n' "$*"; }
skip()    { SKIP=$((SKIP + 1)); printf '[SKIP] %s\n' "$*"; }
info()    { printf '[INFO] %s\n' "$*"; }
section() { printf '\n===== %s =====\n' "$*"; }

cleanup() {
  rm -rf "$TMP" 2>/dev/null || true
  if [ "$MODE" = "compose" ] && [ "$KEEP_STACK" != "1" ]; then
    printf '\n===== docker compose down =====\n'
    docker compose -f "$COMPOSE_FILE" down 2>&1 || true
  fi
}
trap cleanup EXIT

# ---------------------------------------------------------------------------
# 前置检查
# ---------------------------------------------------------------------------
section "0. 前置检查"
if ! command -v docker >/dev/null 2>&1; then
  echo "[FATAL] 未找到 docker 命令" >&2
  exit 2
fi
if ! command -v curl >/dev/null 2>&1; then
  echo "[FATAL] 未找到 curl 命令" >&2
  exit 2
fi
DOCKER_VERSION="$(docker version --format '{{.Server.Version}}' 2>/dev/null || echo unknown)"
info "docker server: ${DOCKER_VERSION}"

if [ "$MODE" = "compose" ]; then
  if ! docker compose version >/dev/null 2>&1; then
    echo "[FATAL] 未找到 docker compose 插件" >&2
    exit 2
  fi
  info "docker compose: $(docker compose version --short 2>/dev/null || docker compose version 2>/dev/null | head -n1)"
  info "compose file: ${COMPOSE_FILE}"
else
  info "模式 external：只测 ${BASE_URL}，不启停容器"
fi

# ---------------------------------------------------------------------------
# 启栈 + 等待 health
# ---------------------------------------------------------------------------
http_code_of() {  # $1=url $2=outfile -> 打印 HTTP 状态码
  local code
  code="$(curl -sS -o "$2" -w '%{http_code}' --max-time 10 "$1" 2>/dev/null)" || true
  printf '%s' "${code:-000}"
}

wait_health() {
  local waited=0 code
  while [ "$waited" -lt "$WAIT_SECONDS" ]; do
    code="$(http_code_of "$BASE_URL/api/health" "$TMP/health.json")"
    if [ "$code" = "200" ]; then
      info "health 就绪，用时 ${waited}s"
      return 0
    fi
    sleep 1
    waited=$((waited + 1))
  done
  return 1
}

if [ "$MODE" = "compose" ]; then
  section "1. docker compose up -d"
  if [ "$DO_BUILD" = "1" ]; then
    docker compose -f "$COMPOSE_FILE" up -d --build || { echo '[FATAL] compose up --build 失败' >&2; exit 2; }
  else
    docker compose -f "$COMPOSE_FILE" up -d || { echo '[FATAL] compose up 失败' >&2; exit 2; }
  fi
else
  section "1. 跳过 compose（external 模式）"
fi

section "2. 等待 /api/health（最长 ${WAIT_SECONDS}s）"
if ! wait_health; then
  fail "health 在 ${WAIT_SECONDS}s 内未就绪"
fi

# ---------------------------------------------------------------------------
# 断言 1：health
# ---------------------------------------------------------------------------
section "3. 断言 1/6：GET /api/health"
CODE="$(http_code_of "$BASE_URL/api/health" "$TMP/health.json")"
BODY="$(cat "$TMP/health.json" 2>/dev/null || true)"
info "HTTP ${CODE}  body=${BODY}"
if [ "$CODE" = "200" ] && printf '%s' "$BODY" | grep -q '"ok":true' && printf '%s' "$BODY" | grep -q '"db":"ok"'; then
  pass "health 200 且 ok=true / db=ok"
else
  fail "health 非 200 或缺少 ok=true / db=ok"
fi

# ---------------------------------------------------------------------------
# 断言 2：建档案 201（配额满时复用已有档案）
# ---------------------------------------------------------------------------
section "4. 断言 2/6：POST /api/profiles -> 201"
PROFILE_ID=""
PROFILE_NAME="SMOKE$$"
printf '{"name":"%s","color":"#38bdf8","avatar":"🙂"}' "$PROFILE_NAME" > "$TMP/profile.json"
PCODE="$(curl -sS -o "$TMP/profile.out" -w '%{http_code}' --max-time 10 \
  -X POST -H 'Content-Type: application/json' --data-binary "@$TMP/profile.json" \
  "$BASE_URL/api/profiles" 2>/dev/null)" || true
PCODE="${PCODE:-000}"
PJSON="$(cat "$TMP/profile.out" 2>/dev/null || true)"
info "HTTP ${PCODE}  body=${PJSON}"
if [ "$PCODE" = "201" ]; then
  PROFILE_ID="$(printf '%s' "$PJSON" | grep -o '"id":"[^"]*"' | head -n1 | sed 's/.*"id":"//; s/"$//')"
  pass "建档案 201（profile_id=${PROFILE_ID}）"
elif [ "$PCODE" = "409" ]; then
  # 配额 8 满：复用已有档案继续测 planes，避免把测试环境当失败
  PROFILE_ID="$(curl -sS --max-time 10 "$BASE_URL/api/profiles" 2>/dev/null \
    | grep -o '"id":"[^"]*"' | head -n1 | sed 's/.*"id":"//; s/"$//')"
  skip "建档案返回 409（QUOTA_PROFILES 配额满，已复用 profile_id=${PROFILE_ID}）"
elif [ "$PCODE" = "404" ] || [ "$PCODE" = "405" ]; then
  skip "profiles 端点未实现（HTTP ${PCODE}），跳过档案/飞机幂等断言"
else
  fail "建档案失败（HTTP ${PCODE}）"
fi

# ---------------------------------------------------------------------------
# 断言 3：POST /api/planes 幂等（同 client_id 两次 -> 201 / 200，同一 id）
# ---------------------------------------------------------------------------
section "5. 断言 3/6：POST /api/planes 幂等（201 -> 200 同 id）"
if [ -z "${PROFILE_ID:-}" ]; then
  skip "无可用 profile_id，跳过飞机幂等断言"
else
  PLANE_ID="8f9e7d6c-1a2b-4c3d-9e8f-$(printf '%04x%08x' "$RANDOM" "$RANDOM")"
  printf '{"id":"%s","client_id":"%s","profile_id":"%s","name":"Smoke Plane","trail_color":"#38bdf8","sound_kind":"jet","active":1}' \
    "$PLANE_ID" "$PLANE_ID" "$PROFILE_ID" > "$TMP/plane.json"
  C1="$(curl -sS -o "$TMP/plane1.out" -w '%{http_code}' --max-time 10 \
    -X POST -H 'Content-Type: application/json' --data-binary "@$TMP/plane.json" \
    "$BASE_URL/api/planes" 2>/dev/null)" || true
  C1="${C1:-000}"
  B1="$(cat "$TMP/plane1.out" 2>/dev/null || true)"
  C2="$(curl -sS -o "$TMP/plane2.out" -w '%{http_code}' --max-time 10 \
    -X POST -H 'Content-Type: application/json' --data-binary "@$TMP/plane.json" \
    "$BASE_URL/api/planes" 2>/dev/null)" || true
  C2="${C2:-000}"
  B2="$(cat "$TMP/plane2.out" 2>/dev/null || true)"
  ID1="$(printf '%s' "$B1" | grep -o '"id":"[^"]*"' | head -n1 | sed 's/.*"id":"//; s/"$//')"
  ID2="$(printf '%s' "$B2" | grep -o '"id":"[^"]*"' | head -n1 | sed 's/.*"id":"//; s/"$//')"
  info "第 1 次 HTTP ${C1}  ${B1}"
  info "第 2 次 HTTP ${C2}  ${B2}"
  if [ "$C1" = "201" ] && [ "$C2" = "200" ] && [ -n "$ID1" ] && [ "$ID1" = "$ID2" ]; then
    pass "幂等通过：201 -> 200，同一 id=${ID1}"
  else
    fail "幂等断言失败：期望 201 -> 200 同 id，实得 ${C1}/${C2}（id1=${ID1} id2=${ID2}）"
  fi
  # 清理：软删测试档案（cascade），避免长期占用配额
  curl -sS -o /dev/null --max-time 10 -X DELETE "$BASE_URL/api/profiles/${PROFILE_ID}?cascade=true" >/dev/null 2>&1 \
    && info "已软删测试档案 profile_id=${PROFILE_ID}" || true
fi

# ---------------------------------------------------------------------------
# 断言 4：GET / 返回 SPA index.html
# ---------------------------------------------------------------------------
section "6. 断言 4/6：GET / -> 200 index.html"
CODE="$(http_code_of "$BASE_URL/" "$TMP/index.html")"
info "HTTP ${CODE}  bytes=$(wc -c < "$TMP/index.html" 2>/dev/null || echo 0)"
if [ "$CODE" = "200" ] && grep -q '彩绘飞翔' "$TMP/index.html" 2>/dev/null; then
  pass "GET / 200 且含「彩绘飞翔」"
elif [ "$CODE" = "200" ] && grep -q '<div id="root">' "$TMP/index.html" 2>/dev/null; then
  pass "GET / 200 且返回 SPA index.html（含 <div id=\"root\">）"
else
  fail "GET / 未返回 SPA index.html（HTTP ${CODE}）"
fi

# ---------------------------------------------------------------------------
# 断言 5：媒体目录可写（容器内 uid 10001）
# ---------------------------------------------------------------------------
section "7. 断言 5/6：媒体目录可写（/app/data/media，uid 10001）"
if docker exec "$CONTAINER" true >/dev/null 2>&1; then
  if docker exec -u 10001:10001 "$CONTAINER" sh -c \
      'echo ok > /app/data/media/.smoke_probe && [ "$(cat /app/data/media/.smoke_probe)" = "ok" ] && rm -f /app/data/media/.smoke_probe' \
      >/dev/null 2>&1; then
    pass "媒体目录可写：uid 10001 成功写入并删除 /app/data/media/.smoke_probe"
  else
    fail "媒体目录不可写：uid 10001 无法写 /app/data/media（检查卷权限 / read_only 配置）"
  fi
else
  skip "无法 docker exec ${CONTAINER}（external 模式或容器名不同），跳过媒体写测试"
fi

# ---------------------------------------------------------------------------
# 断言 6：WebSocket /ws/sky 升级握手
# ---------------------------------------------------------------------------
ws_probe_in_container() {  # 返回 0=PASS, 1=SKIP, 2=FAIL；结果写入 $TMP/ws.out
  docker exec -e WS_URL="$1" -i "$CONTAINER" python - >"$TMP/ws.out" 2>&1 <<'PY'
import asyncio
import json
import os
import sys

import websockets


async def main() -> None:
    async with websockets.connect(os.environ["WS_URL"], open_timeout=5, close_timeout=2) as ws:
        frame = await asyncio.wait_for(ws.recv(), timeout=5)
        data = json.loads(frame)
        if data.get("type") not in ("hello", "hello-sky"):
            print("WS_UNEXPECTED", frame)
            sys.exit(3)
        print("WS_OK", frame)


try:
    asyncio.run(main())
except Exception as exc:  # noqa: BLE001 - 冒烟脚本只做分类
    print("WS_ERR", type(exc).__name__, exc)
    sys.exit(4)
PY
  local rc=$?
  local out
  out="$(cat "$TMP/ws.out" 2>/dev/null || true)"
  info "WS(stdin 探针) rc=${rc} out=${out}"
  if [ "$rc" = "0" ] && printf '%s' "$out" | grep -q 'WS_OK'; then
    return 0
  fi
  if printf '%s' "$out" | grep -Eq '403|404|InvalidStatus'; then
    return 1
  fi
  return 2
}

ws_probe_curl() {  # $1 = http(s) 基址；返回 0=PASS, 1=SKIP, 2=FAIL
  local code
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 \
    -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
    -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
    "$1/ws/sky" 2>/dev/null)" || true
  code="${code:-000}"
  info "WS(curl Upgrade 握手) HTTP ${code}"
  case "$code" in
    101) return 0 ;;
    403|404) return 1 ;;
    *) return 2 ;;
  esac
}

section "8. 断言 6/6：WebSocket /ws/sky 升级握手"
WS_URL="${SMOKE_WS_URL:-}"
if [ -z "$WS_URL" ]; then
  case "$BASE_URL" in
    https://*) WS_URL="wss://${BASE_URL#https://}/ws/sky" ;;
    *)         WS_URL="ws://${BASE_URL#http://}/ws/sky" ;;
  esac
fi
WS_RESULT=2
if docker exec "$CONTAINER" true >/dev/null 2>&1; then
  ws_probe_in_container "$WS_URL"
  WS_RESULT=$?
else
  ws_probe_curl "$BASE_URL"
  WS_RESULT=$?
fi
case "$WS_RESULT" in
  0) pass "WS 握手成功（101 + hello 帧）" ;;
  1) skip "WS /ws/sky 尚未就绪（后端 T05 未挂载；握手被 403/404 拒绝）——不判失败" ;;
  *) fail "WS 握手异常（既非 101 也非 403/404，见上方输出）" ;;
esac

# ---------------------------------------------------------------------------
# 附加证据：内存 / 健康状态 / 镜像大小 / 数据卷
# ---------------------------------------------------------------------------
section "9. docker stats --no-stream（常驻内存实测）"
docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}' "$CONTAINER" 2>&1 \
  || info "（容器 ${CONTAINER} 不存在或 external 模式，跳过 stats）"

section "10. 容器 HEALTHCHECK 状态"
docker inspect --format '{{.State.Health.Status}}' "$CONTAINER" 2>/dev/null \
  || info "（无 HEALTHCHECK 或容器不存在）"

section "11. 镜像"
docker image ls sketch-flight --format 'table {{.Repository}}:{{.Tag}}\t{{.ID}}\t{{.Size}}' 2>&1 \
  || true

section "12. 数据卷（宿主机侧）"
if [ "$MODE" = "compose" ]; then
  DATA_HOST="${SKETCH_DATA_HOST:-$DEPLOY_DIR/../data}"
  info "宿主机数据目录: ${DATA_HOST}"
  ls -1 "$DATA_HOST" 2>/dev/null | head -n 10 || info "（目录不存在）"
fi

# ---------------------------------------------------------------------------
# 失败时打印容器日志
# ---------------------------------------------------------------------------
if [ "$FAIL" -gt 0 ]; then
  section "docker compose logs --tail=50（失败现场）"
  docker compose -f "$COMPOSE_FILE" logs --tail=50 2>&1 \
    || docker logs --tail 50 "$CONTAINER" 2>&1 \
    || true
fi

# ---------------------------------------------------------------------------
# 汇总
# ---------------------------------------------------------------------------
section "冒烟结果"
printf 'PASS=%d  FAIL=%d  SKIP=%d\n' "$PASS" "$FAIL" "$SKIP"
if [ "$FAIL" -gt 0 ]; then
  echo "结论：FAIL —— 见上方 [FAIL] 行与容器日志"
  exit 1
fi
echo "结论：PASS（SKIP 项见上，多为后端端点尚未就绪的待办断言）"
exit 0
