import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import type { ReactNode } from "react";
import { Globe, RefreshCcw } from "lucide-react";

import {
  CONFIG_MENU_ROW,
  CONFIG_MENU_SUMMARY,
  FloatingMenuContent,
  FloatingSubmenu,
  FloatingSubmenuContent,
  FloatingSubmenuTrigger,
  GenerationConfigRows,
  keepMenuOpen,
  ModelSelector,
  ReasoningSelector,
  ResponseModeSelector,
} from "@/components/chat/generation-config";
import { MobileBottomSheet } from "@/components/shared/mobile-bottom-sheet";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  summarizeAnswerTrace,
  type ModelSelectorGroup,
} from "@/lib/generation-config";
import { useIsPhoneViewport } from "@/lib/mobile-shell";
import type { ResponseMode, ThinkingMode } from "@/lib/session-composer-prefs";
import type { UnknownRecord } from "@/types/common";
import "./retry-answer-menu.css";

export function RetryAnswerMenu({
  children,
  content,
  open,
  onOpenChange,
}: {
  children?: ReactNode;
  content: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const isPhone = useIsPhoneViewport();
  if (isPhone) {
    return (
      <>
        {children}
        <MobileBottomSheet
          ariaLabel={translateUi("重新生成", "Regenerate")}
          bodyClassName="px-4 pb-5 pt-2"
          onOpenChange={onOpenChange}
          open={open}
          snapPoints={[0.72, 0.92]}
          title={translateUi("重新生成", "Regenerate")}
        >
          {content}
        </MobileBottomSheet>
      </>
    );
  }
  return (
    <DropdownMenu modal={false} open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      {content}
    </DropdownMenu>
  );
}

export type RetryModelGroup = ModelSelectorGroup;

export function RetryMenuSettings({
  groups,
  providerId,
  modelId,
  responseMode,
  thinkingMode,
  thinkingModes,
  supportsAgent,
  thinkingRequired = false,
  webSearch,
  canSearch,
  canRetry,
  canDirectRetry,
  modelError,
  onModelChange,
  onModeChange,
  onThinkingChange,
  onSearchChange,
  onDirectRetry,
  onRetry,
  onRefreshModels,
  onConfigure,
  allowedDomains = "",
  onDomainsChange,
  previousAnswerTrace,
}: {
  previousAnswerTrace: UnknownRecord;
  groups: RetryModelGroup[];
  providerId: string;
  modelId: string;
  responseMode: ResponseMode;
  thinkingMode: ThinkingMode;
  thinkingModes: ThinkingMode[];
  supportsAgent: boolean;
  thinkingRequired?: boolean;
  webSearch: boolean;
  canSearch: boolean;
  canRetry: boolean;
  /** Override whether direct retry with historical config is enabled. */
  canDirectRetry?: boolean;
  modelError: boolean;
  onModelChange: (providerId: string, modelId: string) => void;
  onModeChange: (mode: ResponseMode) => void;
  onThinkingChange: (mode: ThinkingMode) => void;
  onSearchChange: (enabled: boolean) => void;
  /** Executes retry using the historical answer configuration snapshot. */
  onDirectRetry?: () => void;
  /** Executes retry using the current temporary draft configuration. */
  onRetry: () => void;
  onRefreshModels: () => void;
  onConfigure: () => void;
  allowedDomains?: string;
  onDomainsChange?: (value: string) => void;
}) {
  useUiLocale();
  const isPhone = useIsPhoneViewport();
  const effectiveSearch = webSearch && canSearch;
  const summary = summarizeAnswerTrace(previousAnswerTrace, groups);
  const directRetryEnabled =
    canDirectRetry ?? (canRetry && !summary.recordedModelMissing);
  const previousModelLabel = summary.recordedModelId || translateUi("模型未知", "Unknown model");
  const nonOffThinkingModes = thinkingModes.filter((mode) => mode !== "off");
  const hasThinkingModes = nonOffThinkingModes.length > 0;

  if (isPhone) {
    return (
      <div className="flex flex-col gap-3">
        <button
          className="flex w-full items-start gap-3 rounded-xl border border-border/80 bg-muted/40 px-3.5 py-3 text-left transition-colors active:bg-muted disabled:opacity-45"
          disabled={!directRetryEnabled}
          onClick={onDirectRetry ?? onRetry}
          type="button"
        >
          <RefreshCcw className="mt-0.5 size-4 shrink-0" />
          <span className="grid min-w-0 gap-0.5">
            <span className="text-sm font-semibold text-foreground">{translateUi("直接重新生成", "Regenerate now")}</span>
            <span className="text-xs text-muted-foreground">
              {translateUi("沿用上次：", "Previous: ")}{previousModelLabel}
              {summary.recordedModelMissing ? translateUi("（当前不可用）", "(Currently unavailable)") : ""} · {summary.searchLabel}
            </span>
          </span>
        </button>

        <div className="space-y-2.5 rounded-xl border border-border/70 p-3">
          <div className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">
              {translateUi("响应模式", "Response mode")}
            </p>
            <ResponseModeSelector
              variant="inline"
              value={responseMode}
              onChange={onModeChange}
              supportsAgent={supportsAgent}
              hasThinkingModes={hasThinkingModes}
              thinkingRequired={thinkingRequired}
            />
          </div>
          <ReasoningSelector
            responseMode={responseMode}
            thinkingMode={thinkingMode}
            thinkingModes={nonOffThinkingModes}
            thinkingRequired={thinkingRequired}
            onChange={onThinkingChange}
          />
          <button
            aria-checked={effectiveSearch}
            className="flex min-h-11 w-full items-center gap-2 rounded-xl px-1 text-left text-sm disabled:opacity-45"
            disabled={!canSearch}
            onClick={() => onSearchChange(!effectiveSearch)}
            role="switch"
            type="button"
          >
            <Globe className="size-4 text-muted-foreground" />
            <span className="flex-1">{translateUi("联网搜索", "Web search")}</span>
            <span className="text-xs text-muted-foreground">
              {effectiveSearch ? translateUi("开启", "On") : translateUi("关闭", "Off")}
            </span>
          </button>
          {effectiveSearch && onDomainsChange ? (
            <div className="space-y-1">
              <label htmlFor="retry-allowed-domains" className="text-xs text-muted-foreground">
                {translateUi("限定来源域名（可选）", "Restrict source domains (optional)")}
              </label>
              <Input
                id="retry-allowed-domains"
                className="h-9 text-sm"
                placeholder={translateUi("例如：react.dev, python.org", "For example: react.dev, python.org")}
                value={allowedDomains}
                onChange={(event) => onDomainsChange(event.target.value)}
              />
            </div>
          ) : null}
        </div>

        <ModelSelector
          groups={groups}
          providerId={providerId}
          modelId={modelId}
          onSelect={onModelChange}
          onManageModels={onConfigure}
          onRefreshModels={onRefreshModels}
          modelError={modelError}
          variant="list"
          listClassName="max-h-52"
        />

        <button
          data-slot="retry-custom-submit"
          disabled={!canRetry}
          onClick={onRetry}
          type="button"
          className="retry-custom-submit flex min-h-11 w-full items-center justify-center rounded-xl bg-foreground px-4 py-2.5 text-sm font-medium text-background disabled:opacity-45"
        >
          {translateUi("使用当前配置重新生成", "Regenerate with these settings")}
        </button>
      </div>
    );
  }

  return (
    <FloatingMenuContent
      aria-label={translateUi("重新生成", "Regenerate")}
      aria-labelledby={undefined}
      align="start"
      side="top"
    >
      <DropdownMenuItem
        className={`${CONFIG_MENU_ROW} items-start py-2`}
        disabled={!directRetryEnabled}
        onSelect={onDirectRetry ?? onRetry}
      >
        <RefreshCcw className="mt-0.5 size-4" />
        <span className="grid min-w-0 gap-0.5">
          <span className="font-semibold text-foreground">{translateUi("重新生成", "Regenerate")}</span>
          <span className="text-[11px] leading-relaxed text-muted-foreground">
            {translateUi("沿用上次回答配置", "Use previous response settings")}
          </span>
          <span className="break-all text-[11px] leading-relaxed text-muted-foreground">
            {translateUi("上次回答：", "Previous response: ")}{previousModelLabel}
            {summary.recordedModelMissing ? translateUi("（当前不可用）", "(Currently unavailable)") : ""} ·{" "}
            {summary.searchLabel}
          </span>
        </span>
      </DropdownMenuItem>

      <DropdownMenuSeparator className="mx-1 my-1.5" />

      <DropdownMenuLabel className="px-2.5 pb-1 pt-0.5 text-[11px] font-medium text-muted-foreground">
        {translateUi("本次生成配置", "Generation settings for this response")}
      </DropdownMenuLabel>

      <GenerationConfigRows
        groups={groups}
        providerId={providerId}
        modelId={modelId}
        responseMode={responseMode}
        thinkingMode={thinkingMode}
        thinkingModes={thinkingModes}
        supportsAgent={supportsAgent}
        thinkingRequired={thinkingRequired}
        modelError={modelError}
        onModelChange={onModelChange}
        onModeChange={onModeChange}
        onThinkingChange={onThinkingChange}
        onManageModels={onConfigure}
        onRefreshModels={onRefreshModels}
        keepOpenOnModelSelect
        keepOpenOnModeSelect
      />

      <DropdownMenuCheckboxItem
        className={`${CONFIG_MENU_ROW} pr-2.5 [&>[data-slot=dropdown-menu-checkbox-item-indicator]]:hidden`}
        checked={effectiveSearch}
        disabled={!canSearch}
        onCheckedChange={(checked) => onSearchChange(checked === true)}
        onSelect={keepMenuOpen}
        aria-describedby={!canSearch ? "retry-search-unavailable" : undefined}
      >
        <Globe className="size-4" />
        <span>{translateUi("联网搜索", "Web search")}</span>
        <span
          aria-hidden="true"
          className="ml-auto flex items-center gap-2 text-xs text-muted-foreground"
        >
          {effectiveSearch ? "开启" : translateUi("关闭", "Close")}
          <span
            className={`flex h-4 w-7 items-center rounded-full p-0.5 transition-colors ${
              effectiveSearch ? "bg-foreground" : "bg-muted-foreground/25"
            }`}
          >
            <span
              className={`size-3 rounded-full bg-background transition-transform ${
                effectiveSearch ? "translate-x-3" : "translate-x-0"
              }`}
            />
          </span>
        </span>
      </DropdownMenuCheckboxItem>

      {effectiveSearch && onDomainsChange ? (
        <FloatingSubmenu>
          <FloatingSubmenuTrigger>
            <span className="pl-[26px]">{translateUi("搜索来源", "Search sources")}</span>
            <span className={CONFIG_MENU_SUMMARY}>
              {allowedDomains.trim() ? "已限定" : translateUi("全部", "All")}
            </span>
          </FloatingSubmenuTrigger>
          <FloatingSubmenuContent
            className="w-64 p-3"
            onFocus={(event) => {
              if (event.target === event.currentTarget) {
                event.currentTarget.querySelector("input")?.focus();
              }
            }}
          >
            <label htmlFor="retry-allowed-domains" className="text-xs font-medium">
              {translateUi("限定来源域名（可选）", "Restrict source domains (optional)")}
            </label>
            <Input
              id="retry-allowed-domains"
              className="my-2 h-8 text-xs"
              placeholder={translateUi("例如：react.dev, python.org", "For example: react.dev, python.org")}
              value={allowedDomains}
              onChange={(event) => onDomainsChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape" && event.key !== "Tab") {
                  event.stopPropagation();
                }
              }}
            />
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {translateUi("用逗号或空格分隔，留空则不限定来源。", "Separate domains with commas or spaces. Leave empty for unrestricted sources.")}
            </p>
          </FloatingSubmenuContent>
        </FloatingSubmenu>
      ) : null}

      {!canSearch ? (
        <p
          id="retry-search-unavailable"
          className="px-2.5 pb-1 text-[11px] leading-relaxed text-muted-foreground"
        >
          {translateUi("当前模型与工作区暂无可用搜索能力", "No search capability is available for this model and workspace")}
        </p>
      ) : null}

      {modelError ? (
        <DropdownMenuItem
          className={`${CONFIG_MENU_ROW} text-destructive`}
          onSelect={(event) => {
            event.preventDefault();
            onRefreshModels();
          }}
        >
          {translateUi("模型载入失败，点击重新载入", "Models failed to load. Click to reload")}
        </DropdownMenuItem>
      ) : null}

      <div className="px-1 pt-2">
        <DropdownMenuItem
          data-slot="retry-custom-submit"
          disabled={!canRetry}
          onSelect={onRetry}
          className="retry-custom-submit min-h-9 w-full justify-center rounded-lg bg-foreground px-3 py-2 text-[13px] font-medium text-background"
        >
          {translateUi("使用当前配置重新生成", "Regenerate with these settings")}
        </DropdownMenuItem>
      </div>

      <p className="px-2.5 pb-1.5 pt-2 text-[11px] leading-relaxed text-muted-foreground">
        {translateUi("仅本次生效，保留历史回答。", "Applies to this response only. Previous responses are preserved.")}
      </p>
    </FloatingMenuContent>
  );
}
