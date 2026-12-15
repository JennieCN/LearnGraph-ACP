#!/usr/bin/env bash
set -euo pipefail

# LearnGraph ACP 个人满血版 (macOS) 一键启动器
# 使用魔改后端（内置 Antigravity ACP + 反向 MCP 工具桥接）+ 新构建前端 + 原版用户数据目录，免密直连打开。

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$SCRIPT_DIR"
PYTHON_BIN="$REPO_ROOT/backend/.venv/bin/python"
BACKEND_DIR="$REPO_ROOT/backend"
HOST_SCRIPT="$REPO_ROOT/desktop/host/desktop_host.py"
UI_DIR="$REPO_ROOT/frontend/dist"

PROFILE_DIR="$HOME/Library/Application Support/LearnGraphDesktop"
PID_FILE="$PROFILE_DIR/launcher-acp.pid"
PORT_FILE="$PROFILE_DIR/launcher-acp.port"
STATE_FILE="$PROFILE_DIR/launcher-acp.state"
LOG_FILE="$PROFILE_DIR/launcher-acp.log"
STDOUT_FILE="$PROFILE_DIR/launcher-acp.stdout.json"
FIFO_FILE="$PROFILE_DIR/launcher-acp.stdin.fifo"

# 使用纯净系统临时目录，绝不依赖 codeg-acp 等临时环境
CLEAN_TMPDIR="$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || echo "/tmp")"
CLEAN_TMPDIR="${CLEAN_TMPDIR%/}"
export TMPDIR="$CLEAN_TMPDIR"

MODE="foreground"
OPEN_BROWSER="1"
PORT_ARG="0"

usage() {
  cat <<'EOF'
用法：启动LearnGraph-ACP.command [选项]

无参数（或 Finder 双击）：
  - 若 LearnGraph ACP 本地服务已在运行：直接打开浏览器页面（不重复启动）
  - 若尚未运行：在当前终端窗口启动服务并自动打开浏览器，按 Ctrl+C 或关闭窗口自动优雅退出

选项：
  --background, -d   后台常驻启动（终端/调用方退出后服务保持在线）
  --restart          重启服务并签发全新免密登录链接（浏览器重启或 403 时使用）
  --stop             优雅停止正在运行的 LearnGraph ACP 本地服务
  --status           查看当前运行状态、PID、端口和日志路径
  --port <PORT>      指定监听端口（默认 0，自动复用 desktop-port.txt 中的固定端口 61280）
  --no-open          启动后不自动调用浏览器打开
  --help, -h         显示本帮助
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --background|-d|--daemon)
      MODE="background"
      shift
      ;;
    --restart)
      MODE="restart"
      shift
      ;;
    --stop)
      MODE="stop"
      shift
      ;;
    --status)
      MODE="status"
      shift
      ;;
    --port)
      if [[ $# -lt 2 ]]; then
        echo "❌ --port 需要一个端口号参数" >&2
        exit 1
      fi
      PORT_ARG="$2"
      shift 2
      ;;
    --no-open)
      OPEN_BROWSER="0"
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "❌ 未知参数：$1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

ensure_runtime_present() {
  if [[ ! -x "$PYTHON_BIN" ]]; then
    echo "❌ 未找到后端虚拟环境 Python：$PYTHON_BIN" >&2
    exit 1
  fi
  if [[ ! -f "$HOST_SCRIPT" ]]; then
    echo "❌ 未找到桌面宿主脚本：$HOST_SCRIPT" >&2
    exit 1
  fi
  if [[ ! -f "$UI_DIR/index.html" ]]; then
    echo "❌ 未找到构建后的前端产物：$UI_DIR/index.html（请先在 frontend 目录执行 npm run build）" >&2
    exit 1
  fi
  mkdir -p "$PROFILE_DIR"
}

is_host_pid() {
  local pid="$1"
  [[ -n "$pid" && "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  local cmd
  cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  [[ "$cmd" == *"desktop_host.py"* ]]
}

find_running_pid() {
  local pid=""
  if [[ -f "$PID_FILE" ]]; then
    pid="$(tr -dc '0-9' < "$PID_FILE" 2>/dev/null || true)"
    if is_host_pid "$pid"; then
      echo "$pid"
      return 0
    fi
  fi
  pid="$(pgrep -f "learngraph-acp/desktop/host/desktop_host\.py" 2>/dev/null | head -n 1 || true)"
  if is_host_pid "$pid"; then
    echo "$pid"
    return 0
  fi
  return 1
}

check_port_healthy() {
  local port="$1"
  [[ -n "$port" && "$port" =~ ^[0-9]+$ ]] || return 1
  local resp code body
  resp="$(curl --noproxy '*' -sS --max-time 2 -w '\n%{http_code}' "http://127.0.0.1:${port}/" 2>/dev/null || true)"
  code="$(printf '%s' "$resp" | tail -n 1)"
  body="$(printf '%s' "$resp" | sed '$d')"
  # DesktopBoundary 在未带 cookie 时返回 403 + "LearnGraph Desktop"，既确认服务就绪又不消耗一次性 ticket
  if [[ "$code" == "403" && "$body" == "LearnGraph Desktop" ]]; then
    return 0
  fi
  if [[ "$code" == "200" ]]; then
    return 0
  fi
  return 1
}

find_listening_port() {
  local pid="$1"
  local port=""
  if [[ -f "$PORT_FILE" ]]; then
    port="$(tr -dc '0-9' < "$PORT_FILE" 2>/dev/null || true)"
  fi
  if [[ -n "$port" ]] && check_port_healthy "$port"; then
    echo "$port"
    return 0
  fi
  local preferred=""
  if [[ -f "$PROFILE_DIR/desktop-port.txt" ]]; then
    preferred="$(tr -dc '0-9' < "$PROFILE_DIR/desktop-port.txt" 2>/dev/null || true)"
  fi
  if [[ -n "$preferred" ]] && check_port_healthy "$preferred"; then
    echo "$preferred"
    return 0
  fi
  local p
  while IFS= read -r p; do
    if [[ -n "$p" ]] && check_port_healthy "$p"; then
      echo "$p"
      return 0
    fi
  done < <(lsof -nP -a -p "$pid" -iTCP -sTCP:LISTEN 2>/dev/null | awk 'NR>1 {split($9, a, ":"); print a[length(a)]}')
  return 1
}

build_clean_path() {
  local raw="${PATH:-/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin}"
  local out=""
  local entry
  IFS=':' read -r -a parts <<< "$raw"
  for entry in "${parts[@]}"; do
    [[ -z "$entry" ]] && continue
    case "$entry" in
      *app.codeg*|*.codeg*|*codeg-acp*|*antigravity-cli*)
        continue
        ;;
    esac
    if [[ -z "$out" ]]; then
      out="$entry"
    elif [[ ":$out:" != *":$entry:"* ]]; then
      out="${out}:${entry}"
    fi
  done
  for entry in "$HOME/.local/bin" "/opt/homebrew/bin" "/usr/local/bin" "/usr/bin" "/bin" "/usr/sbin" "/sbin"; do
    if [[ ":$out:" != *":$entry:"* ]]; then
      out="${out:+$out:}$entry"
    fi
  done
  echo "$out"
}

stop_service() {
  local pid=""
  if ! pid="$(find_running_pid)"; then
    rm -f "$PID_FILE" "$PORT_FILE" "$STATE_FILE" "$FIFO_FILE" "$STDOUT_FILE"
    echo "ℹ️  LearnGraph ACP 本地服务当前未运行。"
    return 0
  fi
  echo "🛑 正在优雅停止 LearnGraph ACP 本地服务 (PID: $pid)..."
  kill -TERM "$pid" 2>/dev/null || true
  local i
  for i in $(seq 1 40); do
    if ! kill -0 "$pid" 2>/dev/null; then
      break
    fi
    sleep 0.2
  done
  if kill -0 "$pid" 2>/dev/null; then
    echo "⚠️  进程未在 8 秒内退出，发送 SIGKILL..."
    kill -KILL "$pid" 2>/dev/null || true
    sleep 0.3
  fi
  rm -f "$PID_FILE" "$PORT_FILE" "$STATE_FILE" "$FIFO_FILE" "$STDOUT_FILE"
  echo "✅ LearnGraph ACP 本地服务已停止。"
}

show_status() {
  local pid=""
  if pid="$(find_running_pid)"; then
    local port=""
    port="$(find_listening_port "$pid" || true)"
    echo "✅ LearnGraph ACP 个人满血版运行中"
    echo "   PID  : $pid"
    if [[ -n "$port" ]]; then
      echo "   地址 : http://127.0.0.1:${port}/"
    else
      echo "   地址 : (正在启动或端口未就绪)"
    fi
    echo "   代码 : $REPO_ROOT"
    echo "   数据 : $PROFILE_DIR"
    echo "   日志 : $LOG_FILE"
    return 0
  else
    echo "⏹️  LearnGraph ACP 本地服务未运行"
    echo "   代码 : $REPO_ROOT"
    echo "   数据 : $PROFILE_DIR"
    echo "   日志 : $LOG_FILE"
    return 1
  fi
}

save_state() {
  local pid="$1"
  local port="$2"
  local ticket_url="$3"
  local ticket_opened="$4"
  (
    umask 077
    printf 'SERVICE_PID=%q\nSERVICE_PORT=%q\nTICKET_URL=%q\nTICKET_OPENED=%q\n' \
      "$pid" "$port" "$ticket_url" "$ticket_opened" > "$STATE_FILE"
  )
}

open_url_if_enabled() {
  local url="$1"
  if [[ "$OPEN_BROWSER" == "1" ]]; then
    open "$url"
  fi
}

handle_already_running() {
  local pid="$1"
  local port=""
  port="$(find_listening_port "$pid" || true)"
  if [[ -z "$port" ]]; then
    echo "⚠️  检测到 LearnGraph ACP 进程 (PID: $pid) 但端口未响应，正在等待..."
    local i
    for i in $(seq 1 25); do
      port="$(find_listening_port "$pid" || true)"
      [[ -n "$port" ]] && break
      sleep 0.2
    done
  fi
  if [[ -z "$port" ]]; then
    echo "❌ 已有进程 (PID: $pid) 异常无响应，请先执行「$0 --restart」重启。" >&2
    exit 1
  fi

  local base_url="http://127.0.0.1:${port}/"
  local open_target="$base_url"
  local used_ticket="1"

  if [[ -f "$STATE_FILE" ]]; then
    # shellcheck disable=SC1090
    source "$STATE_FILE" || true
    if [[ "${TICKET_OPENED:-1}" == "0" && -n "${TICKET_URL:-}" && "${SERVICE_PID:-}" == "$pid" ]]; then
      open_target="$TICKET_URL"
      used_ticket="0"
    fi
  fi

  echo "✅ LearnGraph ACP 个人满血版已在运行，无需重复启动"
  echo "   PID  : $pid"
  echo "   端口 : $port"
  echo "   主页 : $base_url"
  echo "   日志 : $LOG_FILE"
  if [[ "$used_ticket" == "0" ]]; then
    echo "   入口 : 使用尚未消费的一次性免密启动链接打开"
    if [[ "$OPEN_BROWSER" == "1" ]]; then
      save_state "$pid" "$port" "" "1"
    fi
  else
    echo "   提示 : 若新标签页或重启浏览器后出现 403 / 登录页，请运行："
    echo "          \"$0\" --restart"
  fi
  open_url_if_enabled "$open_target"
}

wait_for_startup_url() {
  local pid="$1"
  local deadline=$((SECONDS + 30))
  local url=""
  while (( SECONDS < deadline )); do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "❌ LearnGraph ACP 本地服务提前退出，最近日志如下：" >&2
      tail -n 30 "$LOG_FILE" >&2 || true
      return 1
    fi
    if [[ -s "$STDOUT_FILE" ]]; then
      url="$("$PYTHON_BIN" - "$STDOUT_FILE" <<'PY' 2>/dev/null || true
import json, sys
with open(sys.argv[1], "r", encoding="utf-8", errors="ignore") as f:
    for line in f:
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if isinstance(obj, dict) and obj.get("url"):
                print(obj["url"])
                break
        except Exception:
            pass
PY
)"
      if [[ -n "$url" ]]; then
        echo "$url"
        return 0
      fi
    fi
    sleep 0.2
  done
  echo "❌ 等待 LearnGraph ACP 启动超时（30 秒），最近日志如下：" >&2
  tail -n 30 "$LOG_FILE" >&2 || true
  return 1
}

extract_port_from_url() {
  local url="$1"
  echo "$url" | sed -E 's#^http://127\.0\.0\.1:([0-9]+)/.*#\1#'
}

rotate_log_if_needed() {
  local max_bytes=5242880
  if [[ -f "$LOG_FILE" ]]; then
    local size
    size="$(stat -f%z "$LOG_FILE" 2>/dev/null || wc -c < "$LOG_FILE" 2>/dev/null || echo 0)"
    size="${size//[[:space:]]/}"
    if [[ "$size" =~ ^[0-9]+$ ]] && (( size > max_bytes )); then
      mv -f "$LOG_FILE" "${LOG_FILE}.1"
    fi
  fi
}

start_background() {
  rotate_log_if_needed
  local clean_path
  clean_path="$(build_clean_path)"
  rm -f "$FIFO_FILE" "$STDOUT_FILE" "$PID_FILE" "$PORT_FILE" "$STATE_FILE"
  mkfifo -m 600 "$FIFO_FILE"
  (umask 077 && : > "$STDOUT_FILE")

  echo "🚀 正在后台启动 LearnGraph ACP 个人满血版..."
  local pid
  pid="$("$PYTHON_BIN" - "$PYTHON_BIN" "$HOST_SCRIPT" "$PROFILE_DIR" "$UI_DIR" "$PORT_ARG" "$FIFO_FILE" "$STDOUT_FILE" "$LOG_FILE" "$CLEAN_TMPDIR" "$clean_path" "$BACKEND_DIR" <<'PY'
import os, subprocess, sys

(
    py_bin,
    host_script,
    profile_dir,
    ui_dir,
    port_arg,
    fifo_path,
    stdout_path,
    log_path,
    clean_tmpdir,
    clean_path,
    backend_dir,
) = sys.argv[1:12]

clean_env = {
    "HOME": os.environ.get("HOME", ""),
    "USER": os.environ.get("USER", ""),
    "LOGNAME": os.environ.get("LOGNAME", os.environ.get("USER", "")),
    "SHELL": os.environ.get("SHELL", "/bin/zsh"),
    "PATH": clean_path,
    "TMPDIR": clean_tmpdir,
    "LANG": os.environ.get("LANG", "zh_CN.UTF-8"),
    "NO_PROXY": "127.0.0.1,localhost",
    "no_proxy": "127.0.0.1,localhost",
    "PYTHONPATH": backend_dir,
    "LEARNGRAPH_SSRF_FAKE_IP_RANGES": os.environ.get(
        "LEARNGRAPH_SSRF_FAKE_IP_RANGES", "198.18.0.0/15"
    ),
}
for key in ("__CF_USER_TEXT_ENCODING", "SSH_AUTH_SOCK"):
    val = os.environ.get(key)
    if val and "codeg-acp" not in val:
        clean_env[key] = val

stdin_fd = os.open(fifo_path, os.O_RDWR)
stdout_fd = os.open(stdout_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
stderr_fd = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)

try:
    proc = subprocess.Popen(
        [py_bin, host_script, profile_dir, ui_dir, "--port", str(port_arg)],
        stdin=stdin_fd,
        stdout=stdout_fd,
        stderr=stderr_fd,
        env=clean_env,
        cwd=profile_dir,
        start_new_session=True,
        close_fds=True,
    )
    print(proc.pid)
finally:
    os.close(stdin_fd)
    os.close(stdout_fd)
    os.close(stderr_fd)
PY
)"
  echo "$pid" > "$PID_FILE"

  local ticket_url
  if ! ticket_url="$(wait_for_startup_url "$pid")"; then
    kill -TERM "$pid" 2>/dev/null || true
    rm -f "$PID_FILE" "$FIFO_FILE"
    exit 1
  fi
  local port
  port="$(extract_port_from_url "$ticket_url")"
  echo "$port" > "$PORT_FILE"

  local i ok="0"
  for i in $(seq 1 25); do
    if check_port_healthy "$port"; then
      ok="1"
      break
    fi
    sleep 0.2
  done
  if [[ "$ok" != "1" ]]; then
    echo "❌ 端口 $port 未通过健康检查，请查看日志：$LOG_FILE" >&2
    exit 1
  fi

  if [[ "$OPEN_BROWSER" == "1" ]]; then
    save_state "$pid" "$port" "" "1"
    rm -f "$STDOUT_FILE"
    echo "✅ LearnGraph ACP 个人满血版已启动（后台常驻）"
    echo "   PID  : $pid"
    echo "   端口 : $port"
    echo "   主页 : http://127.0.0.1:${port}/"
    echo "   数据 : $PROFILE_DIR"
    echo "   日志 : $LOG_FILE"
    echo "🌐 正在默认浏览器中打开 LearnGraph（自动登录）..."
    open "$ticket_url"
  else
    save_state "$pid" "$port" "$ticket_url" "0"
    echo "✅ LearnGraph ACP 个人满血版已启动（后台常驻，未自动打开浏览器）"
    echo "   PID      : $pid"
    echo "   端口     : $port"
    echo "   主页     : http://127.0.0.1:${port}/"
    echo "   一次性入口: $ticket_url"
    echo "   日志     : $LOG_FILE"
  fi
}

start_foreground() {
  rotate_log_if_needed
  local clean_path
  clean_path="$(build_clean_path)"
  rm -f "$FIFO_FILE" "$STDOUT_FILE" "$PID_FILE" "$PORT_FILE" "$STATE_FILE"
  mkfifo -m 600 "$FIFO_FILE"
  (umask 077 && : > "$STDOUT_FILE")

  local child_pid=""
  local cleaned="0"

  exec 3<>"$FIFO_FILE"

  cleanup_fg() {
    if [[ "$cleaned" == "1" ]]; then
      return
    fi
    cleaned="1"
    echo ""
    echo "🛑 正在优雅关闭 LearnGraph ACP 本地服务..."
    exec 3>&- 2>/dev/null || true
    if [[ -n "$child_pid" ]] && kill -0 "$child_pid" 2>/dev/null; then
      kill -TERM "$child_pid" 2>/dev/null || true
      local i
      for i in $(seq 1 30); do
        kill -0 "$child_pid" 2>/dev/null || break
        sleep 0.2
      done
      if kill -0 "$child_pid" 2>/dev/null; then
        kill -KILL "$child_pid" 2>/dev/null || true
      fi
    fi
    rm -f "$PID_FILE" "$PORT_FILE" "$STATE_FILE" "$FIFO_FILE" "$STDOUT_FILE"
    echo "✅ LearnGraph ACP 本地服务已关闭。"
  }
  trap cleanup_fg EXIT INT TERM HUP

  echo "🚀 正在启动 LearnGraph ACP 个人满血版..."
  local env_args=(
    "HOME=$HOME"
    "USER=${USER:-$(id -un)}"
    "LOGNAME=${LOGNAME:-${USER:-$(id -un)}}"
    "SHELL=${SHELL:-/bin/zsh}"
    "PATH=$clean_path"
    "TMPDIR=$CLEAN_TMPDIR"
    "LANG=${LANG:-zh_CN.UTF-8}"
    "NO_PROXY=127.0.0.1,localhost"
    "no_proxy=127.0.0.1,localhost"
    "PYTHONPATH=$BACKEND_DIR"
    "LEARNGRAPH_SSRF_FAKE_IP_RANGES=${LEARNGRAPH_SSRF_FAKE_IP_RANGES:-198.18.0.0/15}"
  )
  [[ -n "${__CF_USER_TEXT_ENCODING:-}" ]] && env_args+=("__CF_USER_TEXT_ENCODING=$__CF_USER_TEXT_ENCODING")
  if [[ -n "${SSH_AUTH_SOCK:-}" && "$SSH_AUTH_SOCK" != *"codeg-acp"* ]]; then
    env_args+=("SSH_AUTH_SOCK=$SSH_AUTH_SOCK")
  fi

  (
    cd "$PROFILE_DIR"
    exec env -i "${env_args[@]}" \
      "$PYTHON_BIN" "$HOST_SCRIPT" "$PROFILE_DIR" "$UI_DIR" --port "$PORT_ARG" \
      < "$FIFO_FILE" > "$STDOUT_FILE" 2>> "$LOG_FILE" 3>&-
  ) &
  child_pid="$!"
  echo "$child_pid" > "$PID_FILE"

  local ticket_url
  if ! ticket_url="$(wait_for_startup_url "$child_pid")"; then
    exit 1
  fi
  local port
  port="$(extract_port_from_url "$ticket_url")"
  echo "$port" > "$PORT_FILE"

  local i ok="0"
  for i in $(seq 1 25); do
    if check_port_healthy "$port"; then
      ok="1"
      break
    fi
    sleep 0.2
  done
  if [[ "$ok" != "1" ]]; then
    echo "❌ 端口 $port 未通过健康检查，请查看日志：$LOG_FILE" >&2
    exit 1
  fi

  if [[ "$OPEN_BROWSER" == "1" ]]; then
    save_state "$child_pid" "$port" "" "1"
    rm -f "$STDOUT_FILE"
    echo "✅ LearnGraph ACP 个人满血版已就绪！"
    echo "   PID  : $child_pid"
    echo "   端口 : $port"
    echo "   主页 : http://127.0.0.1:${port}/"
    echo "   数据 : $PROFILE_DIR"
    echo "   日志 : $LOG_FILE"
    echo ""
    echo "🌐 正在默认浏览器中打开 LearnGraph（自动登录）..."
    open "$ticket_url"
    echo "💡 保持此窗口运行即可；按 Ctrl+C 或直接关闭本窗口将优雅停止服务。"
  else
    save_state "$child_pid" "$port" "$ticket_url" "0"
    echo "✅ LearnGraph ACP 个人满血版已就绪（未自动打开浏览器）"
    echo "   PID      : $child_pid"
    echo "   端口     : $port"
    echo "   一次性入口: $ticket_url"
    echo "   日志     : $LOG_FILE"
  fi

  wait "$child_pid" || true
}

ensure_runtime_present

case "$MODE" in
  status)
    show_status
    ;;
  stop)
    stop_service
    ;;
  restart)
    stop_service
    start_background
    ;;
  background)
    if existing_pid="$(find_running_pid)"; then
      handle_already_running "$existing_pid"
    else
      start_background
    fi
    ;;
  foreground)
    if existing_pid="$(find_running_pid)"; then
      handle_already_running "$existing_pid"
    else
      start_foreground
    fi
    ;;
esac
