import { tx } from "@/lib/i18n";
import { toast } from "@/lib/notifications";
import type { SandboxAgentReadiness } from "@/types/control";

const SANDBOX_WARNING_STORAGE_PREFIX = "learngraph:sandbox-unavailable-warned:";

export function isSandboxDisabledReadiness(
  readiness: Partial<Pick<SandboxAgentReadiness, "code" | "sandbox_enabled" | "agent_enabled">> | null | undefined,
): boolean {
  if (!readiness) return false;
  return (
    readiness.code === "sandbox_agent_disabled" ||
    readiness.sandbox_enabled === false ||
    readiness.agent_enabled === false
  );
}

export function claimSandboxWarningOnce(scopeKey: string): boolean {
  const storageKey = `${SANDBOX_WARNING_STORAGE_PREFIX}${scopeKey}`;
  try {
    if (typeof sessionStorage === "undefined") return true;
    if (sessionStorage.getItem(storageKey) === "1") return false;
    sessionStorage.setItem(storageKey, "1");
    return true;
  } catch {
    return true;
  }
}

export async function preflightAgentSandboxReadiness({
  sandboxEnabled,
  scopeKey,
  fetchReadiness,
}: {
  sandboxEnabled?: boolean;
  scopeKey: string;
  fetchReadiness: () => Promise<SandboxAgentReadiness>;
}): Promise<boolean> {
  if (sandboxEnabled === false) return true;
  try {
    const readiness = await fetchReadiness();
    if (readiness.available || isSandboxDisabledReadiness(readiness)) {
      return true;
    }
    if (claimSandboxWarningOnce(scopeKey)) {
      const notice = runtimeUnavailableNotice(readiness);
      toast.message(notice.title, { description: notice.description });
    }
    return true;
  } catch (error) {
    if (claimSandboxWarningOnce(scopeKey)) {
      toast.message(tx("无法检查智能体沙箱状态", "Unable to check agent sandbox status"), {
        description:
          error instanceof Error
            ? tx("{v0} 将继续发送；沙箱工具可能不可用。", "{v0} Sending will continue; sandbox tools may be unavailable.", { v0: String(error.message) })
            : tx("将继续发送；沙箱工具可能不可用。", "Sending will continue; sandbox tools may be unavailable."),
      });
    }
    return true;
  }
}

export function runtimeUnavailableNotice(readiness: Pick<SandboxAgentReadiness, "backend_id" | "message" | "remediation_steps" | "platform">) {
  if (readiness.backend_id === "desktop") {
    const macos = readiness.platform === "macos_native";
    return {
      title: tx("本机命令暂不可用", "Local commands unavailable"),
      description: macos
        ? tx("对话仍可继续。请重新打开桌面工作区，并检查 /bin/zsh。", "Chat is still available. Reopen the desktop workspace and check /bin/zsh.")
        : tx("对话仍可继续。请重新打开桌面工作区，并检查 Windows PowerShell 或 CMD。", "Chat is still available. Reopen the desktop workspace and check Windows PowerShell or CMD."),
    };
  }
  return {
    title: tx("服务器沙箱暂不可用", "Server sandbox unavailable"),
    description: [
      readiness.message,
      tx("对话仍可继续；执行环境由部署服务器提供，请联系工作区管理员检查。", "Chat is still available. Execution runs on the deployment server; ask a workspace administrator to check it."),
      readiness.remediation_steps?.[0],
    ].filter(Boolean).join(" "),
  };
}
