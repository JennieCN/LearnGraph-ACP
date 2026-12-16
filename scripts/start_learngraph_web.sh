#!/usr/bin/env bash
set -euo pipefail

# LearnGraph 安全 Web 模式启动器（适配 Tailscale Serve HTTPS + iPhone 全屏 PWA）
# 默认前台运行（直接适配 macOS launchd KeepAlive 常驻），并支持 --background / --status / --stop / --restart。

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PYTHON_BIN="$REPO_ROOT/backend/.venv/bin/python"
BACKEND_DIR="$REPO_ROOT/backend"
HOST_SCRIPT="$REPO_ROOT/scripts/web_host.py"
UI_DIR="$REPO_ROOT/frontend/dist"
DATA_DIR="${LEARNGRAPH_WEB_DATA_DIR:-$HOME/Library/Application Support/LearnGraphDesktop}"

PORT="${LEARNGRAPH_WEB_PORT:-18762}"
PREVIEW_PORT="${LEARNGRAPH_WEB_PREVIEW_PORT:-0}"
NO_PREVIEW="0"
MODE="foreground"

# 使用纯净系统临时目录，绝不依赖 codeg-acp 等临时环境
CLEAN_TMPDIR="$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || echo "/tmp")"
CLEAN_TMPDIR="${CLEAN_TMPDIR%/}"
export TMPDIR="$CLEAN_TMPDIR"

usage() {
  cat <<'EOF'
用法：scripts/start_learngraph_web.sh [选项]

默认（前台模式，直接适配 macOS launchd KeepAlive）：
  在前台启动 127.0.0.1:<port> 安全 Web 服务，优雅转发 SIGTERM/SIGINT 退出。

选项：
  --background, -d          后台常驻启动（脱离当前终端），带 5 MB 日志轮转与健康检查
  --status                  查看运行状态、PID、监听地址、数据目录与日志路径
  --stop                    优雅停止正在运行的 Web 服务
  --restart                 停止后以后台模式重启 Web 服务
  --port <PORT>             主服务回环端口（默认 18762，可用 LEARNGRAPH_WEB_PORT 覆盖）
  --preview-port <PORT>     SubApp 预览服务回环端口（默认 0 自动分配）
  --no-preview              禁用内置 SubApp 预览服务
  --data-dir <DIR>          数据目录（默认 ~/Library/Application Support/LearnGraphDesktop）
  --ui-dir <DIR>            前端构建目录（默认 <repo>/frontend/dist）
  --help, -h                显示本帮助
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --background|-d|--daemon)
      MODE="background"
      shift
      ;;
    --status)
      MODE="status"
      shift
      ;;
    --stop)
      MODE="stop"
      shift
      ;;
    --restart)
      MODE="restart"
      shift
      ;;
    --port)
      if [[ $# -lt 2 ]]; then
        echo "❌ --port 需要一个端口号参数" >&2
        exit 1
      fi
      PORT="$2"
      shift 2
      ;;
    --preview-port)
      if [[ $# -lt 2 ]]; then
        echo "❌ --preview-port 需要一个端口号参数" >&2
        exit 1
      fi
      PREVIEW_PORT="$2"
      shift 2
      ;;
    --no-preview)
      NO_PREVIEW="1"
      shift
      ;;
    --data-dir)
      if [[ $# -lt 2 ]]; then
        echo "❌ --data-dir 需要目录路径参数" >&2
        exit 1
      fi
      DATA_DIR="$2"
      shift 2
      ;;
    --ui-dir)
      if [[ $# -lt 2 ]]; then
        echo "❌ --ui-dir 需要目录路径参数" >&2
        exit 1
      fi
      UI_DIR="$2"
      shift 2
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

PID_FILE="$DATA_DIR/web-host.pid"
PORT_FILE="$DATA_DIR/web-host.port"
LOG_FILE="$DATA_DIR/web-host.log"
STDOUT_FILE="$DATA_DIR/web-host.stdout.json"
LAUNCHD_LOG_FILE="${LEARNGRAPH_LAUNCHD_LOG:-$DATA_DIR/launchd-web.log}"
CLOUDFLARED_LOG_FILE="${LEARNGRAPH_CLOUDFLARED_LOG:-$DATA_DIR/cloudflared-learngraph.log}"

ensure_runtime_present() {
  if [[ ! -x "$PYTHON_BIN" ]]; then
    echo "❌ 未找到后端虚拟环境 Python：$PYTHON_BIN" >&2
    exit 1
  fi
  if [[ ! -f "$HOST_SCRIPT" ]]; then
    echo "❌ 未找到 Web 宿主脚本：$HOST_SCRIPT" >&2
    exit 1
  fi
  if [[ ! -f "$UI_DIR/index.html" ]]; then
    echo "❌ 未找到构建后的前端产物：$UI_DIR/index.html（请先在 frontend 目录执行 npm run build）" >&2
    exit 1
  fi
  mkdir -p "$DATA_DIR"
}

is_host_pid() {
  local pid="$1"
  [[ -n "$pid" && "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  local cmd
  cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  [[ "$cmd" == *"web_host.py"* ]]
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
  local candidate=""
  while IFS= read -r candidate; do
    if is_host_pid "$candidate"; then
      local cmd
      cmd="$(ps -p "$candidate" -o command= 2>/dev/null || true)"
      if [[ "$cmd" == *"$DATA_DIR"* ]]; then
        echo "$candidate"
        return 0
      fi
    fi
  done < <(pgrep -f "scripts/web_host\.py" 2>/dev/null || true)
  return 1
}

check_port_healthy() {
  local check_port="$1"
  [[ -n "$check_port" && "$check_port" =~ ^[0-9]+$ ]] || return 1
  local code
  code="$(curl --noproxy '*' -sS -o /dev/null --max-time 2 -w '%{http_code}' \
    "http://127.0.0.1:${check_port}/api/v1/deployment/profile" 2>/dev/null || true)"
  [[ "$code" == "200" ]]
}

find_listening_port() {
  local pid="$1"
  local candidate=""
  if [[ -f "$PORT_FILE" ]]; then
    candidate="$(tr -dc '0-9' < "$PORT_FILE" 2>/dev/null || true)"
    if [[ -n "$candidate" ]] && check_port_healthy "$candidate"; then
      echo "$candidate"
      return 0
    fi
  fi
  if [[ -n "$PORT" && "$PORT" != "0" ]] && check_port_healthy "$PORT"; then
    echo "$PORT"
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

rotate_file_if_needed() {
  local target_file="$1"
  local max_bytes="$2"
  local copytruncate="${3:-0}"
  if [[ -f "$target_file" ]]; then
    local size
    size="$(stat -f%z "$target_file" 2>/dev/null || stat -c%s "$target_file" 2>/dev/null || wc -c < "$target_file" 2>/dev/null || echo 0)"
    size="${size//[[:space:]]/}"
    if [[ "$size" =~ ^[0-9]+$ ]] && (( size > max_bytes )); then
      if [[ "$copytruncate" == "1" ]]; then
        cp -f "$target_file" "${target_file}.1" 2>/dev/null || true
        : > "$target_file" 2>/dev/null || true
      else
        mv -f "$target_file" "${target_file}.1"
      fi
    fi
  fi
}

rotate_log_if_needed() {
  local web_max_bytes=5242880
  local daemon_max_bytes=10485760
  rotate_file_if_needed "$LOG_FILE" "$web_max_bytes" 0
  # launchd / cloudflared may keep an append FD open on these logs; use copytruncate
  # so a single .1 backup is retained and the active log is truncated safely in-place.
  rotate_file_if_needed "$LAUNCHD_LOG_FILE" "$daemon_max_bytes" 1
  rotate_file_if_needed "$CLOUDFLARED_LOG_FILE" "$daemon_max_bytes" 1
  if [[ -f "$HOME/Library/Logs/LearnGraph/launchd-web.log" && "$LAUNCHD_LOG_FILE" != "$HOME/Library/Logs/LearnGraph/launchd-web.log" ]]; then
    rotate_file_if_needed "$HOME/Library/Logs/LearnGraph/launchd-web.log" "$daemon_max_bytes" 1
  fi
  if [[ -f "/tmp/cloudflared-learngraph.log" && "$CLOUDFLARED_LOG_FILE" != "/tmp/cloudflared-learngraph.log" ]]; then
    rotate_file_if_needed "/tmp/cloudflared-learngraph.log" "$daemon_max_bytes" 1
  fi
}

stop_service() {
  local pid=""
  if ! pid="$(find_running_pid)"; then
    rm -f "$PID_FILE" "$PORT_FILE" "$STDOUT_FILE"
    echo "ℹ️  LearnGraph Web 服务当前未运行。"
    return 0
  fi
  echo "🛑 正在优雅停止 LearnGraph Web 服务 (PID: $pid)..."
  kill -TERM "$pid" 2>/dev/null || true
  local i
  for i in $(seq 1 50); do
    if ! kill -0 "$pid" 2>/dev/null; then
      break
    fi
    sleep 0.2
  done
  if kill -0 "$pid" 2>/dev/null; then
    echo "⚠️  进程未在 10 秒内退出，发送 SIGKILL..."
    kill -KILL "$pid" 2>/dev/null || true
    sleep 0.3
  fi
  rm -f "$PID_FILE" "$PORT_FILE" "$STDOUT_FILE"
  echo "✅ LearnGraph Web 服务已停止。"
}

show_status() {
  local pid=""
  if pid="$(find_running_pid)"; then
    local listen_port=""
    listen_port="$(find_listening_port "$pid" || true)"
    echo "✅ LearnGraph 安全 Web 模式运行中"
    echo "   PID  : $pid"
    if [[ -n "$listen_port" ]]; then
      echo "   地址 : http://127.0.0.1:${listen_port}/"
    else
      echo "   地址 : (正在启动或端口未就绪)"
    fi
    echo "   代码 : $REPO_ROOT"
    echo "   数据 : $DATA_DIR"
    echo "   日志 : $LOG_FILE"
    return 0
  else
    echo "⏹️  LearnGraph 安全 Web 模式未运行"
    echo "   代码 : $REPO_ROOT"
    echo "   数据 : $DATA_DIR"
    echo "   日志 : $LOG_FILE"
    return 1
  fi
}

wait_for_startup_url() {
  local pid="$1"
  local deadline=$((SECONDS + 35))
  local url=""
  while (( SECONDS < deadline )); do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "❌ LearnGraph Web 服务提前退出，最近日志如下：" >&2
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
  echo "❌ 等待 LearnGraph Web 服务启动超时（35 秒），最近日志如下：" >&2
  tail -n 30 "$LOG_FILE" >&2 || true
  return 1
}

extract_port_from_url() {
  local url="$1"
  echo "$url" | sed -E 's#^http://127\.0\.0\.1:([0-9]+).*#\1#'
}

build_host_args() {
  HOST_ARGS=("$HOST_SCRIPT" "--data-dir" "$DATA_DIR" "--ui-dir" "$UI_DIR" "--port" "$PORT")
  if [[ "$NO_PREVIEW" == "1" ]]; then
    HOST_ARGS+=("--no-preview")
  else
    HOST_ARGS+=("--preview-port" "$PREVIEW_PORT")
  fi
}

merge_no_proxy() {
  local raw="${1:-}"
  local out="127.0.0.1,localhost"
  local entry
  IFS=',' read -r -a parts <<< "$raw"
  for entry in "${parts[@]}"; do
    entry="${entry#"${entry%%[![:space:]]*}"}"
    entry="${entry%"${entry##*[![:space:]]}"}"
    [[ -z "$entry" ]] && continue
    case ",$out," in
      *",$entry,"*) ;;
      *) out="${out},${entry}" ;;
    esac
  done
  echo "$out"
}

is_codeg_mitm_proxy() {
  local val="${1:-}"
  case "$val" in
    *codeg*|*antigravity-cli*)
      return 0
      ;;
  esac
  case "${SSL_CERT_FILE:-}${REQUESTS_CA_BUNDLE:-}${NODE_EXTRA_CA_CERTS:-}" in
    *codeg*|*antigravity-cli*)
      return 0
      ;;
  esac
  return 1
}

build_clean_env_args() {
  local clean_path="$1"
  local merged_no_proxy
  merged_no_proxy="$(merge_no_proxy "${NO_PROXY:-${no_proxy:-}}")"
  ENV_ARGS=(
    "HOME=$HOME"
    "USER=${USER:-$(id -un)}"
    "LOGNAME=${LOGNAME:-${USER:-$(id -un)}}"
    "SHELL=${SHELL:-/bin/zsh}"
    "PATH=$clean_path"
    "TMPDIR=$CLEAN_TMPDIR"
    "LANG=${LANG:-zh_CN.UTF-8}"
    "NO_PROXY=$merged_no_proxy"
    "no_proxy=$merged_no_proxy"
    "PYTHONPATH=$BACKEND_DIR"
    "LEARNGRAPH_SSRF_FAKE_IP_RANGES=${LEARNGRAPH_SSRF_FAKE_IP_RANGES:-198.18.0.0/15}"
  )
  [[ -n "${__CF_USER_TEXT_ENCODING:-}" ]] && ENV_ARGS+=("__CF_USER_TEXT_ENCODING=$__CF_USER_TEXT_ENCODING")
  if [[ -n "${SSH_AUTH_SOCK:-}" && "$SSH_AUTH_SOCK" != *"codeg-acp"* ]]; then
    ENV_ARGS+=("SSH_AUTH_SOCK=$SSH_AUTH_SOCK")
  fi

  # 按需透传外层 HTTP/HTTPS 代理（跳过 codeg 临时 MITM 环境，且保留 NO_PROXY=127.0.0.1,localhost）
  local proxy_var proxy_val
  for proxy_var in HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy; do
    proxy_val="${!proxy_var:-}"
    if [[ -n "$proxy_val" ]] && ! is_codeg_mitm_proxy "$proxy_val"; then
      ENV_ARGS+=("${proxy_var}=${proxy_val}")
    fi
  done

  # 透传 LEARNGRAPH_ACP_*、LEARNGRAPH_KEYRING_*、LEARNGRAPH_MASTER_KEY* 及安全配置覆盖项
  local var_name
  while IFS= read -r var_name; do
    case "$var_name" in
      LEARNGRAPH_ACP_*|LEARNGRAPH_KEYRING_*|LEARNGRAPH_MASTER_KEY*|LEARNGRAPH_VAPID_*|\
      LEARNGRAPH_SECRET_PROVIDER|LEARNGRAPH_DEPLOYMENT_PROFILE|\
      LEARNGRAPH_CORS_ORIGINS|LEARNGRAPH_SUBAPP_PREVIEW_ORIGIN|\
      LEARNGRAPH_AUTH_SESSION_HOURS|LEARNGRAPH_HOST_ACCESS_MODE|\
      LEARNGRAPH_SANDBOX_ENABLED|LEARNGRAPH_SANDBOX_AGENT_ENABLED|\
      LEARNGRAPH_SANDBOX_CLEANUP_SCHEDULER_ENABLED|LEARNGRAPH_SANDBOX_EXECUTION_SCHEDULER_ENABLED|\
      LEARNGRAPH_DATABASE_URL|LEARNGRAPH_STORAGE_ROOT|LEARNGRAPH_MEMORY_ROOT|\
      LEARNGRAPH_API_DOCS_ENABLED|LEARNGRAPH_ENV|LEARNGRAPH_WEB_PUSH_ENABLED)
        ENV_ARGS+=("${var_name}=${!var_name}")
        ;;
    esac
  done < <(compgen -e)
}

start_background() {
  rotate_log_if_needed
  local clean_path
  clean_path="$(build_clean_path)"
  rm -f "$PID_FILE" "$PORT_FILE" "$STDOUT_FILE"
  (umask 077 && : > "$STDOUT_FILE")

  echo "🚀 正在后台启动 LearnGraph 安全 Web 模式 (127.0.0.1:${PORT})..."
  local pid
  pid="$("$PYTHON_BIN" - "$PYTHON_BIN" "$HOST_SCRIPT" "$DATA_DIR" "$UI_DIR" "$PORT" "$PREVIEW_PORT" "$NO_PREVIEW" "$STDOUT_FILE" "$LOG_FILE" "$CLEAN_TMPDIR" "$clean_path" "$BACKEND_DIR" <<'PY'
import os
import subprocess
import sys

(
    py_bin,
    host_script,
    data_dir,
    ui_dir,
    port_arg,
    preview_port_arg,
    no_preview,
    stdout_path,
    log_path,
    clean_tmpdir,
    clean_path,
    backend_dir,
) = sys.argv[1:13]

passthrough_exact = {
    "LEARNGRAPH_SECRET_PROVIDER",
    "LEARNGRAPH_DEPLOYMENT_PROFILE",
    "LEARNGRAPH_SSRF_FAKE_IP_RANGES",
    "LEARNGRAPH_CORS_ORIGINS",
    "LEARNGRAPH_SUBAPP_PREVIEW_ORIGIN",
    "LEARNGRAPH_AUTH_SESSION_HOURS",
    "LEARNGRAPH_HOST_ACCESS_MODE",
    "LEARNGRAPH_SANDBOX_ENABLED",
    "LEARNGRAPH_SANDBOX_AGENT_ENABLED",
    "LEARNGRAPH_SANDBOX_CLEANUP_SCHEDULER_ENABLED",
    "LEARNGRAPH_SANDBOX_EXECUTION_SCHEDULER_ENABLED",
    "LEARNGRAPH_DATABASE_URL",
    "LEARNGRAPH_STORAGE_ROOT",
    "LEARNGRAPH_MEMORY_ROOT",
    "LEARNGRAPH_API_DOCS_ENABLED",
    "LEARNGRAPH_ENV",
    "LEARNGRAPH_WEB_PUSH_ENABLED",
}
passthrough_prefixes = (
    "LEARNGRAPH_ACP_",
    "LEARNGRAPH_KEYRING_",
    "LEARNGRAPH_MASTER_KEY",
    "LEARNGRAPH_VAPID_",
)

def _merge_no_proxy(existing: str) -> str:
    entries = ["127.0.0.1", "localhost"]
    for item in (existing or "").split(","):
        cleaned = item.strip()
        if cleaned and cleaned not in entries:
            entries.append(cleaned)
    return ",".join(entries)


def _is_codeg_mitm_proxy(val: str) -> bool:
    lowered = val.lower()
    if "codeg" in lowered or "antigravity-cli" in lowered:
        return True
    for cert_key in ("SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS"):
        cert_val = (os.environ.get(cert_key) or "").lower()
        if "codeg" in cert_val or "antigravity-cli" in cert_val:
            return True
    return False


merged_no_proxy = _merge_no_proxy(os.environ.get("NO_PROXY") or os.environ.get("no_proxy") or "")

clean_env = {
    "HOME": os.environ.get("HOME", ""),
    "USER": os.environ.get("USER", ""),
    "LOGNAME": os.environ.get("LOGNAME", os.environ.get("USER", "")),
    "SHELL": os.environ.get("SHELL", "/bin/zsh"),
    "PATH": clean_path,
    "TMPDIR": clean_tmpdir,
    "LANG": os.environ.get("LANG", "zh_CN.UTF-8"),
    "NO_PROXY": merged_no_proxy,
    "no_proxy": merged_no_proxy,
    "PYTHONPATH": backend_dir,
    "LEARNGRAPH_SSRF_FAKE_IP_RANGES": os.environ.get(
        "LEARNGRAPH_SSRF_FAKE_IP_RANGES", "198.18.0.0/15"
    ),
}
for key in ("__CF_USER_TEXT_ENCODING", "SSH_AUTH_SOCK"):
    val = os.environ.get(key)
    if val and "codeg-acp" not in val:
        clean_env[key] = val
for proxy_key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"):
    proxy_val = (os.environ.get(proxy_key) or "").strip()
    if proxy_val and not _is_codeg_mitm_proxy(proxy_val):
        clean_env[proxy_key] = proxy_val
for key, val in os.environ.items():
    if key in passthrough_exact or any(key.startswith(p) for p in passthrough_prefixes):
        clean_env[key] = val

cmd = [py_bin, host_script, "--data-dir", data_dir, "--ui-dir", ui_dir, "--port", str(port_arg)]
if no_preview == "1":
    cmd.append("--no-preview")
else:
    cmd.extend(["--preview-port", str(preview_port_arg)])

devnull_fd = os.open(os.devnull, os.O_RDONLY)
stdout_fd = os.open(stdout_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
stderr_fd = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
try:
    proc = subprocess.Popen(
        cmd,
        stdin=devnull_fd,
        stdout=stdout_fd,
        stderr=stderr_fd,
        env=clean_env,
        cwd=data_dir,
        start_new_session=True,
        close_fds=True,
    )
    print(proc.pid)
finally:
    os.close(devnull_fd)
    os.close(stdout_fd)
    os.close(stderr_fd)
PY
)"
  echo "$pid" > "$PID_FILE"

  local listen_url
  if ! listen_url="$(wait_for_startup_url "$pid")"; then
    kill -TERM "$pid" 2>/dev/null || true
    rm -f "$PID_FILE" "$PORT_FILE"
    exit 1
  fi
  local actual_port
  actual_port="$(extract_port_from_url "$listen_url")"
  echo "$actual_port" > "$PORT_FILE"

  local i ok="0"
  for i in $(seq 1 25); do
    if check_port_healthy "$actual_port"; then
      ok="1"
      break
    fi
    sleep 0.2
  done
  if [[ "$ok" != "1" ]]; then
    echo "❌ 端口 $actual_port 未通过健康检查，请查看日志：$LOG_FILE" >&2
    exit 1
  fi

  echo "✅ LearnGraph 安全 Web 模式已启动（后台常驻）"
  echo "   PID  : $pid"
  echo "   地址 : http://127.0.0.1:${actual_port}/"
  echo "   数据 : $DATA_DIR"
  echo "   日志 : $LOG_FILE"
}

start_foreground() {
  rotate_log_if_needed
  local clean_path
  clean_path="$(build_clean_path)"
  build_host_args
  build_clean_env_args "$clean_path"
  rm -f "$PID_FILE" "$PORT_FILE" "$STDOUT_FILE"

  # Record our own PID before exec so PID_FILE matches the exec'd web_host.py process directly.
  echo "$$" > "$PID_FILE"
  if [[ "$PORT" != "0" ]]; then
    echo "$PORT" > "$PORT_FILE"
  fi

  cd "$DATA_DIR"
  exec env -i "${ENV_ARGS[@]}" "$PYTHON_BIN" "${HOST_ARGS[@]}"
}

wait_for_exiting_pid() {
  local pid="$1"
  local i
  for i in $(seq 1 30); do
    if ! is_host_pid "$pid"; then
      return 0
    fi
    sleep 0.2
  done
  return 1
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
      echo "ℹ️  LearnGraph 安全 Web 模式已在运行 (PID: $existing_pid)。如需重启请执行：$0 --restart"
      show_status
      exit 0
    fi
    start_background
    ;;
  foreground)
    if existing_pid="$(find_running_pid)"; then
      # During `launchctl kickstart -k`, the previous process may still be shutting down
      # gracefully for a second or two; wait briefly before aborting.
      if ! wait_for_exiting_pid "$existing_pid"; then
        echo "❌ LearnGraph 安全 Web 模式已在运行 (PID: $existing_pid)，请先停止或使用 --restart。" >&2
        exit 1
      fi
    fi
    start_foreground
    ;;
esac
