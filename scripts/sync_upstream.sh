#!/usr/bin/env bash
set -euo pipefail

# LearnGraph ACP 一键安全同步上游脚本
# 默认执行只读安全预演（不修改任何分支或工作区文件）；传入 --apply 后才执行备份、合并与 ACP 回归测试。

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

REMOTE="upstream"
UPSTREAM_BRANCH="main"
APPLY_MODE="0"
SKIP_TESTS="0"

usage() {
  cat <<'EOF'
用法：scripts/sync_upstream.sh [选项]

默认模式（安全预演，不修改任何分支或文件）：
  1. 检查工作区是否干净（若存在未提交修改则直接退出保护）
  2. 执行 git fetch upstream main，展示上游新增提交与相对当前分支的变更统计
  3. 使用 git merge-tree --write-tree HEAD upstream/main 做无副作用冲突预演

选项：
  --apply            执行真实同步：自动创建备份分支 backup/pre-sync-YYYYMMDD-HHMMSS，
                     执行 git merge --no-edit upstream/main，成功后自动运行 ACP 回归测试
  --remote <NAME>    指定远端名（默认：upstream）
  --branch <BRANCH>  指定上游分支名（默认：main）
  --skip-tests       配合 --apply 使用，跳过合并后的 pytest 回归（不推荐）
  -h, --help         显示本帮助
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply)
      APPLY_MODE="1"
      shift
      ;;
    --remote)
      if [[ $# -lt 2 ]]; then
        echo "❌ --remote 需要一个参数" >&2
        exit 1
      fi
      REMOTE="$2"
      shift 2
      ;;
    --branch)
      if [[ $# -lt 2 ]]; then
        echo "❌ --branch 需要一个参数" >&2
        exit 1
      fi
      UPSTREAM_BRANCH="$2"
      shift 2
      ;;
    --skip-tests)
      SKIP_TESTS="1"
      shift
      ;;
    -h|--help)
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

UPSTREAM_REF="${REMOTE}/${UPSTREAM_BRANCH}"
CURRENT_BRANCH="$(git symbolic-ref --short HEAD 2>/dev/null || echo "DETACHED_HEAD")"

echo "============================================================"
echo " LearnGraph ACP 上游同步工具"
echo " 模式    : $([[ "$APPLY_MODE" == "1" ]] && echo "EXECUTE (--apply)" || echo "DRY-RUN (只读安全预演)")"
echo " 仓库    : $REPO_ROOT"
echo " 当前分支: $CURRENT_BRANCH"
echo " 上游目标: $UPSTREAM_REF"
echo "============================================================"
echo ""

# 1. 工作区干净检查
echo "[1/4] 检查工作区状态..."
TRACKED_DIRTY="$(git status --porcelain --untracked-files=no)"
UNTRACKED_FILES="$(git ls-files --others --exclude-standard)"

if [[ -n "$TRACKED_DIRTY" ]]; then
  echo "❌ 检测到未提交的已跟踪文件改动，为保护工作区已中止：" >&2
  printf '%s\n' "$TRACKED_DIRTY" >&2
  echo "" >&2
  echo "请先 git commit 或 git stash 后再重新运行本脚本。" >&2
  exit 1
fi

if [[ -n "$UNTRACKED_FILES" ]]; then
  if [[ "$APPLY_MODE" == "1" ]]; then
    echo "❌ --apply 模式要求工作区完全干净，检测到未跟踪文件已中止：" >&2
    while IFS= read -r uf; do
      [[ -n "$uf" ]] && echo "   ?? $uf" >&2
    done <<< "$UNTRACKED_FILES"
    echo "" >&2
    echo "请先提交、清理或暂存未跟踪文件后再执行 --apply。" >&2
    exit 1
  else
    echo "⚠️  工作区存在未跟踪文件（预演模式继续只读分析；执行 --apply 前需先清理或提交）："
    while IFS= read -r uf; do
      [[ -n "$uf" ]] && echo "   ?? $uf"
    done <<< "$UNTRACKED_FILES"
  fi
else
  echo "✅ 工作区完全干净。"
fi
echo ""

# 2. Fetch 上游并统计变更
echo "[2/4] 拉取上游 ${REMOTE} ${UPSTREAM_BRANCH}..."
git fetch "$REMOTE" "$UPSTREAM_BRANCH"

HEAD_SHA="$(git rev-parse --short HEAD)"
UPSTREAM_SHA="$(git rev-parse --short "$UPSTREAM_REF")"
MERGE_BASE_SHA="$(git merge-base HEAD "$UPSTREAM_REF" 2>/dev/null | cut -c1-8 || echo "N/A")"
NEW_COMMIT_COUNT="$(git rev-list --count "HEAD..${UPSTREAM_REF}")"
AHEAD_COUNT="$(git rev-list --count "${UPSTREAM_REF}..HEAD")"

echo "   当前 HEAD  : ${HEAD_SHA} (${CURRENT_BRANCH})"
echo "   上游目标   : ${UPSTREAM_SHA} (${UPSTREAM_REF})"
echo "   共同祖先   : ${MERGE_BASE_SHA}"
echo "   上游新增   : ${NEW_COMMIT_COUNT} 个提交"
echo "   本地领先   : ${AHEAD_COUNT} 个提交"
echo ""

if [[ "$NEW_COMMIT_COUNT" == "0" ]]; then
  echo "ℹ️  当前分支已包含 ${UPSTREAM_REF} 的全部提交，上游暂无新增变更。"
  echo ""
else
  echo "--- 上游新增提交列表 (HEAD..${UPSTREAM_REF}) ---"
  git log --oneline --decorate "HEAD..${UPSTREAM_REF}"
  echo ""

  echo "--- 上游相对共同祖先的变更统计 (HEAD...${UPSTREAM_REF}) ---"
  git diff --stat "HEAD...${UPSTREAM_REF}"
  echo ""
fi

# 3. 无副作用 merge-tree 冲突预演
echo "[3/4] 执行无副作用 merge-tree 冲突预演..."
MT_OUTPUT=""
MT_STATUS=0
if MT_OUTPUT="$(git merge-tree --write-tree --name-only --no-messages HEAD "$UPSTREAM_REF" 2>&1)"; then
  MT_STATUS=0
else
  MT_STATUS=$?
fi

if [[ "$MT_STATUS" -eq 0 ]]; then
  TREE_OID="$(printf '%s\n' "$MT_OUTPUT" | head -n 1)"
  echo "✅ 预演结果：零冲突！(合并树 OID: ${TREE_OID})"
elif [[ "$MT_STATUS" -eq 1 ]]; then
  echo "⚠️  预演结果：检测到合并冲突，冲突文件清单如下："
  CONFLICT_FILES="$(printf '%s\n' "$MT_OUTPUT" | tail -n +2 | sed '/^$/d' | sort -u)"
  if [[ -n "$CONFLICT_FILES" ]]; then
    while IFS= read -r cf; do
      echo "   - $cf"
    done <<< "$CONFLICT_FILES"
  else
    printf '%s\n' "$MT_OUTPUT"
  fi
else
  echo "❌ git merge-tree 执行异常（退出码 ${MT_STATUS}）：" >&2
  printf '%s\n' "$MT_OUTPUT" >&2
  exit "$MT_STATUS"
fi
echo ""

# 若为默认预演模式，到此结束
if [[ "$APPLY_MODE" != "1" ]]; then
  echo "[4/4] 当前为默认安全预演模式，未修改任何分支或工作区文件。"
  if [[ "$NEW_COMMIT_COUNT" == "0" ]]; then
    echo "✅ 已与 ${UPSTREAM_REF} 保持同步，无需执行 --apply。"
  elif [[ "$MT_STATUS" -eq 0 ]]; then
    echo "👉 如确认同步，请运行：scripts/sync_upstream.sh --apply"
  else
    echo "👉 存在潜在冲突；如需在备份分支保护下尝试合并，可运行：scripts/sync_upstream.sh --apply"
  fi
  exit 0
fi

# 4. --apply 模式：先打安全备份分支，再执行合并与回归测试
if [[ "$NEW_COMMIT_COUNT" == "0" ]]; then
  echo "[4/4] 当前分支已包含 ${UPSTREAM_REF} 的全部提交，无需创建备份分支或合并。"
  exit 0
fi
echo "[4/4] 执行同步 (--apply)..."
if [[ "$CURRENT_BRANCH" == "DETACHED_HEAD" ]]; then
  echo "❌ 当前处于分离头指针状态，禁止直接执行 --apply 合并。" >&2
  exit 1
fi

BACKUP_BRANCH="backup/pre-sync-$(date '+%Y%m%d-%H%M%S')"
git branch "$BACKUP_BRANCH" HEAD
echo "🛡️  已创建安全备份分支：${BACKUP_BRANCH} (指向 ${HEAD_SHA})"

echo "🔀 正在执行：git merge --no-edit ${UPSTREAM_REF}"
if ! git merge --no-edit "$UPSTREAM_REF"; then
  echo "" >&2
  echo "❌ 合并遇到冲突！未完成合并，当前冲突文件：" >&2
  git diff --name-only --diff-filter=U | sed 's/^/   - /' >&2 || true
  echo "" >&2
  echo "🔁 如需立即安全回滚到合并前状态，请运行：" >&2
  echo "   git merge --abort" >&2
  echo "   # 如需彻底恢复备份指针：" >&2
  echo "   git reset --hard ${BACKUP_BRANCH}" >&2
  exit 2
fi

echo "✅ 合并成功！最新 HEAD: $(git rev-parse --short HEAD)"
echo ""

if [[ "$SKIP_TESTS" == "1" ]]; then
  echo "⚠️  已按 --skip-tests 跳过 ACP 回归测试。"
  echo "🛡️  安全备份分支保留在：${BACKUP_BRANCH}"
  exit 0
fi

PYTEST_BIN="$REPO_ROOT/backend/.venv/bin/pytest"
if [[ ! -x "$PYTEST_BIN" ]]; then
  echo "❌ 未找到后端 pytest 可执行文件：$PYTEST_BIN" >&2
  echo "🛡️  如需回滚合并，请运行：git reset --hard ${BACKUP_BRANCH}" >&2
  exit 1
fi

echo "🧪 正在运行 ACP 回归测试..."
if PYTHONPATH="$REPO_ROOT/backend" "$PYTEST_BIN" \
  "$REPO_ROOT/backend/tests/test_acp_runtime.py" \
  "$REPO_ROOT/backend/tests/test_acp_full_parity.py"; then
  echo ""
  echo "✅ 上游同步与 ACP 回归验证全部通过！"
  echo "🛡️  安全备份分支：${BACKUP_BRANCH}（确认无误后可用 git branch -d ${BACKUP_BRANCH} 清理）"
else
  echo "" >&2
  echo "❌ ACP 回归测试未通过！请检查变更，或使用以下命令回滚：" >&2
  echo "   git reset --hard ${BACKUP_BRANCH}" >&2
  exit 3
fi
