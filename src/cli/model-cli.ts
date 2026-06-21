import type { Command } from "commander";
import { readConfigFileSnapshot } from "../config/config.js";
import { resolveAgentModelPrimaryValue } from "../config/model-input.js";
import { defaultRuntime } from "../runtime.js";
import { runCommandWithRuntime } from "./cli-utils.js";

const SAFE_CODEX_MODELS = ["openai-codex/gpt-5.2", "openai-codex/gpt-5.5"] as const;
type SafeCodexModel = (typeof SAFE_CODEX_MODELS)[number];

function assertSafeCodexModel(raw: string): asserts raw is SafeCodexModel {
  const trimmed = raw.trim();
  if ((SAFE_CODEX_MODELS as readonly string[]).includes(trimmed)) {
    return;
  }
  throw new Error(`Unsupported model: ${raw}\nAllowed: ${SAFE_CODEX_MODELS.join(", ")}`);
}

async function loadConfigOrThrow() {
  const snapshot = await readConfigFileSnapshot();
  if (!snapshot.valid) {
    throw new Error(`Invalid config at ${snapshot.path}`);
  }
  return snapshot;
}

export function registerModelCli(program: Command) {
  const model = program.command("model").description("Manage the default model (safe codex set)");

  model
    .command("list")
    .description("List the supported default models for this install")
    .action(async () => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        const snapshot = await loadConfigOrThrow();
        const current = resolveAgentModelPrimaryValue(
          snapshot.runtimeConfig?.agents?.defaults?.model,
        );
        for (const entry of SAFE_CODEX_MODELS) {
          const prefix = current === entry ? "*" : " ";
          defaultRuntime.log(`${prefix} ${entry}`);
        }
      });
    });

  model
    .command("current")
    .description("Print the current default model")
    .action(async () => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        const snapshot = await loadConfigOrThrow();
        const current =
          resolveAgentModelPrimaryValue(snapshot.runtimeConfig?.agents?.defaults?.model) ?? "";
        defaultRuntime.log(current.length ? current : "(unset)");
      });
    });

  model
    .command("set")
    .description("Set the default model (persists to ~/.openclaw/openclaw.json)")
    .argument("<model>", "Model id (must be one of the supported codex models)")
    .action(async (raw: string) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        assertSafeCodexModel(raw);
        const { modelsSetCommand } = await import("../commands/models/set.js");
        await modelsSetCommand(raw, defaultRuntime);
        defaultRuntime.log(
          "If /status still shows the old model, restart the gateway (openclaw gateway restart).",
        );
      });
    });
}
