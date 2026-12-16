import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ChatStreamPartRenderer } from "@/components/chat/chat-stream-part-renderer";
import { UnifiedArtifactCard } from "@/components/chat/unified-artifact-card";
import type { MessagePart } from "@/types/sessions";

vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({ workspaceId: "ws-test" }),
}));

vi.mock("@/hooks/use-file-stream-url", () => ({
  useFileStreamUrl: (fileId?: string) => ({
    source: fileId ? `blob:mock-${fileId}` : undefined,
    loading: false,
    failed: false,
  }),
}));

describe("Track B: P1-3 chat & artifact images enforce loading='lazy' and decoding='async'", () => {
  it("sets loading='lazy' and decoding='async' on ChatStreamPartRenderer generated images (interactive & non-interactive)", () => {
    const imagePart: MessagePart = {
      id: "img-1",
      type: "image",
      status: "completed",
      data: {
        url: "https://example.com/chart.png",
        alt: "Generated chart",
      },
    };

    const { container, rerender } = render(
      <ChatStreamPartRenderer interactive part={imagePart} />,
    );
    const interactiveImg = container.querySelector("img");
    expect(interactiveImg).not.toBeNull();
    expect(interactiveImg).toHaveAttribute("loading", "lazy");
    expect(interactiveImg).toHaveAttribute("decoding", "async");

    rerender(<ChatStreamPartRenderer interactive={false} part={imagePart} />);
    const staticImg = container.querySelector("img");
    expect(staticImg).not.toBeNull();
    expect(staticImg).toHaveAttribute("loading", "lazy");
    expect(staticImg).toHaveAttribute("decoding", "async");
  });

  it("sets loading='lazy' and decoding='async' on UnifiedArtifactCard SVG preview images", () => {
    const svgArtifactPart: MessagePart = {
      id: "art-svg-1",
      type: "sandbox_file",
      status: "completed",
      data: {
        title: "Architecture Diagram",
        file_id: "file-svg-1",
        mime_type: "image/svg+xml",
        filename: "diagram.svg",
        path: "diagram.svg",
      },
    };

    const { container } = render(
      <UnifiedArtifactCard
        displayMode="inline"
        meta={{
          artifactType: "svg",
          title: "Architecture Diagram",
          fileId: "file-svg-1",
          displayMode: "inline",
          sourceKind: "sandbox_file",
          path: "diagram.svg",
        }}
        part={svgArtifactPart}
      />,
    );
    const svgImg = container.querySelector("img.unified-artifact-card__svg-img");
    expect(svgImg).not.toBeNull();
    expect(svgImg).toHaveAttribute("loading", "lazy");
    expect(svgImg).toHaveAttribute("decoding", "async");
  });
});
