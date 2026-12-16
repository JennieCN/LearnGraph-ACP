import { tx as translateUi, useI18n as useUiLocale } from "@/lib/i18n";
import type { ReactNode } from "react";
import {
  ModelSelector,
  ReasoningSelector,
  ResponseModeSelector,
} from "@/components/chat/generation-config";
import { MobileBottomSheet } from "@/components/shared/mobile-bottom-sheet";
import type { ModelSelectorGroup } from "@/lib/generation-config";
import { haptic } from "@/lib/native-bridge";
import type { ResponseMode, ThinkingMode } from "@/lib/session-composer-prefs";
import { cn } from "@/lib/utils";

export interface MobileComposerGridAction {
  id: string;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
  active?: boolean;
  disabled?: boolean;
  badge?: string;
  ariaLabel?: string;
}

export interface MobileComposerActionSection {
  id: string;
  title?: string;
  items: MobileComposerGridAction[];
}

export function MobileComposerActionSheet({
  open,
  onOpenChange,
  sections,
  headerRight,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sections: MobileComposerActionSection[];
  headerRight?: ReactNode;
}) {
  useUiLocale();

  return (
    <MobileBottomSheet
      ariaLabel={translateUi("对话功能菜单", "Conversation actions")}
      bodyClassName="mobile-composer-sheet__body"
      headerRight={headerRight}
      onOpenChange={onOpenChange}
      open={open}
      title={translateUi("更多功能", "More actions")}
    >
      <div className="mobile-composer-sheet__sections" data-testid="mobile-composer-action-grid">
        {sections.map((section) => {
          if (!section.items.length) return null;
          return (
            <section className="mobile-composer-section" key={section.id}>
              {section.title ? (
                <h3 className="mobile-composer-section__title">{section.title}</h3>
              ) : null}
              <div className="mobile-composer-grid" role="group" aria-label={section.title ?? translateUi("常用功能", "Quick actions")}>
                {section.items.map((item) => (
                  <button
                    aria-label={item.ariaLabel ?? item.label}
                    aria-pressed={item.active !== undefined ? item.active : undefined}
                    className={cn(
                      "mobile-composer-tile",
                      item.active && "is-active",
                    )}
                    data-action-id={item.id}
                    disabled={item.disabled}
                    key={item.id}
                    onClick={() => {
                      if (item.disabled) return;
                      haptic(1);
                      onOpenChange(false);
                      item.onSelect();
                    }}
                    type="button"
                  >
                    <span aria-hidden="true" className="mobile-composer-tile__icon">
                      {item.icon}
                      {item.active ? <span className="mobile-composer-tile__dot" /> : null}
                    </span>
                    <span className="mobile-composer-tile__label">{item.label}</span>
                  </button>
                ))}
              </div>
            </section>
          );
        })}
      </div>
    </MobileBottomSheet>
  );
}

export function MobileGenerationConfigSheet({
  open,
  onOpenChange,
  generationMode,
  groups,
  imageGroups,
  providerId,
  modelId,
  imageProviderId,
  imageModelId,
  responseMode,
  thinkingMode,
  thinkingModes,
  supportsAgent,
  thinkingRequired = false,
  modelError = false,
  onModelChange,
  onImageModelChange,
  onModeChange,
  onThinkingChange,
  onManageModels,
  onRefreshModels,
  modelSearch,
  onModelSearchChange,
  extraContent,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  generationMode: "text" | "image";
  groups: readonly ModelSelectorGroup[];
  imageGroups: readonly ModelSelectorGroup[];
  providerId: string;
  modelId: string;
  imageProviderId: string;
  imageModelId: string;
  responseMode: ResponseMode;
  thinkingMode: ThinkingMode;
  thinkingModes: readonly ThinkingMode[];
  supportsAgent: boolean;
  thinkingRequired?: boolean;
  modelError?: boolean;
  onModelChange: (providerId: string, modelId: string) => void;
  onImageModelChange: (providerId: string, modelId: string) => void;
  onModeChange: (mode: ResponseMode) => void;
  onThinkingChange: (mode: ThinkingMode) => void;
  onManageModels: () => void;
  onRefreshModels: () => void;
  modelSearch: string;
  onModelSearchChange: (value: string) => void;
  extraContent?: ReactNode;
}) {
  useUiLocale();
  const nonOffThinkingModes = thinkingModes.filter((mode) => mode !== "off");
  const hasThinkingModes = nonOffThinkingModes.length > 0;
  const title =
    generationMode === "image"
      ? translateUi("绘图模型", "Image model")
      : translateUi("模型与生成配置", "Model & generation settings");

  return (
    <MobileBottomSheet
      ariaLabel={title}
      bodyClassName="px-4 pb-5 pt-3"
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) onModelSearchChange("");
      }}
      open={open}
      snapPoints={[0.72, 0.92]}
      title={title}
    >
      {generationMode === "image" ? (
        <ModelSelector
          emptyText={translateUi("暂无已配置的绘图模型", "No image models configured")}
          groups={imageGroups}
          modelId={imageModelId}
          onManageModels={() => {
            onOpenChange(false);
            onManageModels();
          }}
          onSearchChange={onModelSearchChange}
          onSelect={(nextProviderId, nextModelId) => {
            onImageModelChange(nextProviderId, nextModelId);
            onOpenChange(false);
          }}
          providerId={imageProviderId}
          search={modelSearch}
          searchLabel={translateUi("搜索绘图模型", "Search image models")}
          searchPlaceholder={translateUi("搜索绘图模型", "Search image models")}
          variant="list"
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          <div className="shrink-0 space-y-3 rounded-2xl border border-border/70 bg-muted/25 p-3">
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-muted-foreground">
                {translateUi("响应模式", "Response mode")}
              </p>
              <ResponseModeSelector
                hasThinkingModes={hasThinkingModes}
                onChange={onModeChange}
                supportsAgent={supportsAgent}
                thinkingRequired={thinkingRequired}
                value={responseMode}
                variant="inline"
              />
            </div>
            <ReasoningSelector
              onChange={onThinkingChange}
              responseMode={responseMode}
              thinkingMode={thinkingMode}
              thinkingModes={nonOffThinkingModes}
              thinkingRequired={thinkingRequired}
            />
          </div>

          <div className="flex min-h-0 flex-1 flex-col">
            <p className="px-1 pb-1.5 text-xs font-medium text-muted-foreground">
              {translateUi("模型", "Model")}
            </p>
            <ModelSelector
              groups={groups}
              modelError={modelError}
              modelId={modelId}
              onManageModels={() => {
                onOpenChange(false);
                onManageModels();
              }}
              onRefreshModels={onRefreshModels}
              onSearchChange={onModelSearchChange}
              onSelect={(nextProviderId, nextModelId) => {
                onModelChange(nextProviderId, nextModelId);
                onOpenChange(false);
              }}
              providerId={providerId}
              search={modelSearch}
              variant="list"
            />
          </div>

          {extraContent ? (
            <div className="shrink-0 border-t border-border/60 pt-2">
              {extraContent}
            </div>
          ) : null}
        </div>
      )}
    </MobileBottomSheet>
  );
}
