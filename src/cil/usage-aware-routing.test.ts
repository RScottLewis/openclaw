import { describe, expect, it } from "vitest";
import {
  buildUsageOperatorNotification,
  selectRoutineControlModel,
} from "./usage-aware-routing.ts";

describe("usage-aware operator notification policy", () => {
  it("creates warning, urgent, and critical notifications from remaining usage", () => {
    expect(
      buildUsageOperatorNotification({
        provider: {
          provider: "openai-codex",
          displayName: "OpenAI Codex",
          windows: [{ label: "3h", usedPercent: 90 }],
        },
      })?.level,
    ).toBe("warning");
    expect(
      buildUsageOperatorNotification({
        provider: {
          provider: "openai-codex",
          displayName: "OpenAI Codex",
          windows: [{ label: "3h", usedPercent: 95 }],
        },
      })?.text,
    ).toContain("[OC-USAGE-URGENT]");
    expect(
      buildUsageOperatorNotification({
        provider: {
          provider: "openai-codex",
          displayName: "OpenAI Codex",
          windows: [{ label: "3h", usedPercent: 98 }],
        },
      })?.text,
    ).toContain("pausing noncritical tasks");
  });

  it("does not notify when usage has more than ten percent remaining", () => {
    expect(
      buildUsageOperatorNotification({
        provider: {
          provider: "openai-codex",
          displayName: "OpenAI Codex",
          windows: [{ label: "3h", usedPercent: 89 }],
        },
      }),
    ).toBeNull();
  });
});

describe("routine control model selection", () => {
  it("selects only a configured available smaller model", () => {
    expect(
      selectRoutineControlModel({
        availableModels: [
          { provider: "openai-codex", id: "gpt-5.5" },
          { provider: "openai-codex", id: "gpt-5-codex-mini" },
        ],
      }),
    ).toEqual({ provider: "openai-codex", id: "gpt-5-codex-mini" });
  });

  it("does not hard-code a missing smaller model", () => {
    expect(
      selectRoutineControlModel({
        availableModels: [{ provider: "openai-codex", id: "gpt-5.5" }],
      }),
    ).toBeNull();
  });
});
