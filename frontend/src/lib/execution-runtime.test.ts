import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "@/lib/notifications";
import type { SandboxAgentReadiness } from "@/types/control";
import {
  isSandboxDisabledReadiness,
  preflightAgentSandboxReadiness,
  runtimeUnavailableNotice,
} from "./execution-runtime";

vi.mock("@/lib/notifications", () => ({
  toast: {
    message: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

function makeReadiness(overrides: Partial<SandboxAgentReadiness> = {}): SandboxAgentReadiness {
  return {
    available: false,
    code: "sandbox_backend_unavailable",
    message: "Docker daemon unreachable",
    authorized: true,
    sandbox_enabled: true,
    agent_enabled: true,
    backend_id: "docker",
    platform: "linux",
    capabilities: [],
    remediation_steps: [],
    ...overrides,
  };
}

describe("execution runtime notices", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });

  it("does not send desktop users to Docker setup", () => {
    const notice = runtimeUnavailableNotice({ backend_id: "desktop", message: "Docker unavailable", remediation_steps: ["Install Docker"] });
    expect(notice.title).toBe("本机命令暂不可用");
    expect(notice.description).toContain("PowerShell");
    expect(JSON.stringify(notice)).not.toMatch(/Docker|初始化沙箱/);
  });

  it("locates cloud execution on the server, not the browser device", () => {
    const notice = runtimeUnavailableNotice({ backend_id: "sandboxd", message: "runtime offline", remediation_steps: [] });
    expect(notice.description).toContain("部署服务器");
    expect(notice.title).toBe("服务器沙箱暂不可用");
  });

  it("recognizes disabled sandbox readiness states", () => {
    expect(isSandboxDisabledReadiness({ code: "sandbox_agent_disabled" })).toBe(true);
    expect(isSandboxDisabledReadiness({ sandbox_enabled: false })).toBe(true);
    expect(isSandboxDisabledReadiness({ agent_enabled: false })).toBe(true);
    expect(isSandboxDisabledReadiness({ code: "sandbox_backend_unavailable", sandbox_enabled: true, agent_enabled: true })).toBe(false);
  });

  it("skips readiness request and toast entirely when deployment sandbox_enabled is false", async () => {
    const fetchReadiness = vi.fn(async () => makeReadiness());
    const ready = await preflightAgentSandboxReadiness({
      sandboxEnabled: false,
      scopeKey: "ws-1:sess-1",
      fetchReadiness,
    });
    expect(ready).toBe(true);
    expect(fetchReadiness).not.toHaveBeenCalled();
    expect(toast.message).not.toHaveBeenCalled();
  });

  it.each([
    { code: "sandbox_agent_disabled", sandbox_enabled: true, agent_enabled: true },
    { code: null, sandbox_enabled: false, agent_enabled: true },
    { code: null, sandbox_enabled: true, agent_enabled: false },
  ])("silently passes without toast when readiness indicates sandbox disabled (%o)", async (overrides) => {
    const fetchReadiness = vi.fn(async () => makeReadiness(overrides));
    const ready = await preflightAgentSandboxReadiness({
      sandboxEnabled: true,
      scopeKey: "ws-1:sess-disabled",
      fetchReadiness,
    });
    expect(ready).toBe(true);
    expect(fetchReadiness).toHaveBeenCalledOnce();
    expect(toast.message).not.toHaveBeenCalled();
  });

  it("warns once per workspace/session scope when an enabled sandbox backend is unavailable", async () => {
    const fetchReadiness = vi.fn(async () => makeReadiness({ code: "sandbox_backend_unavailable" }));
    await preflightAgentSandboxReadiness({
      sandboxEnabled: true,
      scopeKey: "ws-1:sess-1",
      fetchReadiness,
    });
    await preflightAgentSandboxReadiness({
      sandboxEnabled: true,
      scopeKey: "ws-1:sess-1",
      fetchReadiness,
    });
    expect(toast.message).toHaveBeenCalledTimes(1);

    // Different session gets its own one-time warning.
    await preflightAgentSandboxReadiness({
      sandboxEnabled: true,
      scopeKey: "ws-1:sess-2",
      fetchReadiness,
    });
    expect(toast.message).toHaveBeenCalledTimes(2);
  });
});
