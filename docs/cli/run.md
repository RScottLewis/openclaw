---
summary: "CLI reference for `openclaw run` (one-shot local model probe)"
read_when:
  - You want to smoke-test the configured agent model/auth selection with a model override
  - You want a short local model probe before using the gateway or dashboard
title: "Run"
---

# `openclaw run`

Run a one-shot local model probe. This command uses the lean local
[`infer model run`](/cli/infer) capability path with the selected agent's model
and auth configuration. It does not start a chat-agent turn, load tools, open
bundled MCP servers, or apply workspace chat prompt policy.

Without `--message`, OpenClaw sends a minimal health prompt:
`Reply with exactly OPENCLAW-MODEL-OK`.

## Options

- `--model <id>`: model override for this run (`provider/model` or model id)
- `-m, --message <text>`: prompt to send to the model
- `--agent <id>`: agent id; defaults to `main`
- `--timeout <seconds>`: stop the probe if it does not finish in time
- `--json`: output JSON

## Examples

```bash
openclaw run --model gpt-5.5
openclaw run --model openai/gpt-5.5 --message "Reply with exactly OK" --json
```

## Notes

- Use `provider/model` when you need a specific provider.
- Bare GPT-5 model ids such as `gpt-5.5` are treated as OpenAI models, so `--model gpt-5.5` runs `openai/gpt-5.5`.
- Other bare model ids are resolved against the active agent/default provider rules.
- For routed conversations and delivery, use [`openclaw agent`](/cli/agent).
- For the full inference surface, including files and gateway transport, use [`openclaw infer model run`](/cli/infer).

## Related

- [Agent](/cli/agent)
- [Infer](/cli/infer)
- [Models](/cli/models)
