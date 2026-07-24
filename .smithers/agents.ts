// smithers-source: generated
import { type AgentLike } from "smithers-orchestrator";
import { OpenAIAgent as SmithersOpenAIAgent } from "smithers-orchestrator";
// import { ClaudeCodeAgent as SmithersClaudeCodeAgent } from "smithers-orchestrator";
// import { CodexAgent as SmithersCodexAgent } from "smithers-orchestrator";
// import { OpenCodeAgent as SmithersOpenCodeAgent } from "smithers-orchestrator";
// import { AntigravityAgent as SmithersAntigravityAgent } from "smithers-orchestrator";
// import { PiAgent as SmithersPiAgent } from "smithers-orchestrator";
// import { OmpAgent as SmithersOmpAgent } from "smithers-orchestrator";
// import { KimiAgent as SmithersKimiAgent } from "smithers-orchestrator";
// import { AmpAgent as SmithersAmpAgent } from "smithers-orchestrator";
// import { VibeAgent as SmithersVibeAgent } from "smithers-orchestrator";
// import { HermesCliAgent as SmithersHermesCliAgent } from "smithers-orchestrator";
// import { OpenClawAgent as SmithersOpenClawAgent } from "smithers-orchestrator";
// import { PoolAgent as SmithersPoolAgent } from "smithers-orchestrator";

// export { ClaudeCodeAgent } from "./agents/claude-code";
// export { CodexAgent } from "./agents/codex";
// export { OpenCodeAgent } from "./agents/opencode";
// export { AntigravityAgent } from "./agents/antigravity";

class SmithersOpenRouterAgent extends SmithersOpenAIAgent {
  generate(args = {}) {
    if (!process.env.OPENROUTER_API_KEY) {
      throw new Error("Smithers generated an OpenRouter default agent, but OPENROUTER_API_KEY is not set. Set OPENROUTER_API_KEY, or run `smithers agent add` to configure another agent, then rerun this workflow.");
    }
    return super.generate(args);
  }
}

function createOpenRouterAgent() {
  return new SmithersOpenRouterAgent({
    model: "openai/gpt-5.4-mini",
    baseURL: "https://openrouter.ai/api/v1",
    apiKey: process.env.OPENROUTER_API_KEY,
  });
}

export const providers = {
//   claude: new SmithersClaudeCodeAgent({ model: "claude-fable-5" }),
//   codex: new SmithersCodexAgent({ model: "gpt-5.6-luna", config: { model_reasoning_effort: "medium" }, skipGitRepoCheck: true }),
  openrouter: createOpenRouterAgent(),
//   opencode: new SmithersOpenCodeAgent({ model: "anthropic/claude-fable-5" }),
//   antigravity: new SmithersAntigravityAgent(),
//   pi: new SmithersPiAgent({ provider: "openai", model: "gpt-5.6-luna" }),
//   omp: new SmithersOmpAgent({ model: "gpt-5.6-luna" }),
//   kimi: new SmithersKimiAgent({ model: "kimi-k2.7-code" }),
//   amp: new SmithersAmpAgent(),
//   vibe: new SmithersVibeAgent({ agent: "auto-approve" }),
//   hermes: new SmithersHermesCliAgent(),
//   openclaw: new SmithersOpenClawAgent(),
//   pool: new SmithersPoolAgent(),
//   codexSol: new SmithersCodexAgent({ model: "gpt-5.6-sol", config: { model_reasoning_effort: "xhigh" }, skipGitRepoCheck: true }),
//   codexTerra: new SmithersCodexAgent({ model: "gpt-5.6-terra", config: { model_reasoning_effort: "medium" }, skipGitRepoCheck: true }),
//   codexLuna: new SmithersCodexAgent({ model: "gpt-5.6-luna", config: { model_reasoning_effort: "medium" }, skipGitRepoCheck: true }),
//   claudeOpus: new SmithersClaudeCodeAgent({ model: "claude-opus-4-8" }),
//   claudeSonnet: new SmithersClaudeCodeAgent({ model: "claude-sonnet-5" }),
} as const;

export const agents = {
  // cheapFast: Smithers would normally suggest Codex Luna here, but Codex is not available: missing `codex` on PATH; missing credentials (~/.codex/auth.json or $OPENAI_API_KEY).
  // cheapFast: Smithers would normally suggest Claude Sonnet here, but Claude Code is not available: missing `claude` on PATH.
  // cheapFast: Smithers would normally suggest Kimi here, but Kimi is not available: missing `kimi` on PATH; missing credentials (~/.kimi).
  // cheapFast: Smithers would normally suggest Vibe here, but Vibe is not available: missing `vibe` on PATH; missing credentials (~/.vibe/.env or ~/.vibe/config.toml or $MISTRAL_API_KEY).
  // cheapFast: Smithers would normally suggest Antigravity here, but Antigravity is not available: missing `agy` on PATH; missing credentials (~/.gemini/antigravity-cli/settings.json or ~/.gemini/antigravity-cli).
  // cheapFast: Smithers would normally suggest OpenClaw here, but OpenClaw is not available: missing `openclaw` on PATH; missing credentials (~/.openclaw/openclaw.json or ~/.openclaw).
  // cheapFast: Smithers would normally suggest Pi here, but Pi is not available: missing `pi` on PATH; missing credentials (~/.pi/agent/auth.json).
  cheapFast: [
    providers.openrouter,
    // providers.codexLuna,
    // providers.claudeSonnet,
    // providers.kimi,
    // providers.vibe,
    // providers.antigravity,
    // providers.openclaw,
    // providers.pi,
  ],
  // research: Smithers would normally suggest Codex Luna here, but Codex is not available: missing `codex` on PATH; missing credentials (~/.codex/auth.json or $OPENAI_API_KEY).
  // research: Smithers would normally suggest Kimi here, but Kimi is not available: missing `kimi` on PATH; missing credentials (~/.kimi).
  // research: Smithers would normally suggest Antigravity here, but Antigravity is not available: missing `agy` on PATH; missing credentials (~/.gemini/antigravity-cli/settings.json or ~/.gemini/antigravity-cli).
  // research: Smithers would normally suggest OpenCode here, but OpenCode is not available: availability check failed (Credentials ~/.local/share/opencode/auth.json; 0 credentials).
  // research: Smithers would normally suggest Claude Sonnet here, but Claude Code is not available: missing `claude` on PATH.
  // research: Smithers would normally suggest OpenClaw here, but OpenClaw is not available: missing `openclaw` on PATH; missing credentials (~/.openclaw/openclaw.json or ~/.openclaw).
  research: [
    providers.openrouter,
    // providers.codexLuna,
    // providers.kimi,
    // providers.antigravity,
    // providers.opencode,
    // providers.claudeSonnet,
    // providers.openclaw,
  ],
  // implement: Smithers would normally suggest Codex Terra here, but Codex is not available: missing `codex` on PATH; missing credentials (~/.codex/auth.json or $OPENAI_API_KEY).
  // implement: Smithers would normally suggest Claude Sonnet here, but Claude Code is not available: missing `claude` on PATH.
  // implement: Smithers would normally suggest Kimi here, but Kimi is not available: missing `kimi` on PATH; missing credentials (~/.kimi).
  // implement: Smithers would normally suggest Antigravity here, but Antigravity is not available: missing `agy` on PATH; missing credentials (~/.gemini/antigravity-cli/settings.json or ~/.gemini/antigravity-cli).
  // implement: Smithers would normally suggest Claude Code here, but Claude Code is not available: missing `claude` on PATH.
  // implement: Smithers would normally suggest OpenCode here, but OpenCode is not available: availability check failed (Credentials ~/.local/share/opencode/auth.json; 0 credentials).
  // implement: Smithers would normally suggest OpenClaw here, but OpenClaw is not available: missing `openclaw` on PATH; missing credentials (~/.openclaw/openclaw.json or ~/.openclaw).
  implement: [
    providers.openrouter,
    // providers.codexTerra,
    // providers.claudeSonnet,
    // providers.kimi,
    // providers.antigravity,
    // providers.claude,
    // providers.opencode,
    // providers.openclaw,
  ],
  // midTier: Smithers would normally suggest Codex Terra here, but Codex is not available: missing `codex` on PATH; missing credentials (~/.codex/auth.json or $OPENAI_API_KEY).
  // midTier: Smithers would normally suggest Claude Sonnet here, but Claude Code is not available: missing `claude` on PATH.
  // midTier: Smithers would normally suggest Kimi here, but Kimi is not available: missing `kimi` on PATH; missing credentials (~/.kimi).
  // midTier: Smithers would normally suggest Antigravity here, but Antigravity is not available: missing `agy` on PATH; missing credentials (~/.gemini/antigravity-cli/settings.json or ~/.gemini/antigravity-cli).
  // midTier: Smithers would normally suggest OpenCode here, but OpenCode is not available: availability check failed (Credentials ~/.local/share/opencode/auth.json; 0 credentials).
  // midTier: Smithers would normally suggest Claude Code here, but Claude Code is not available: missing `claude` on PATH.
  // midTier: Smithers would normally suggest OpenClaw here, but OpenClaw is not available: missing `openclaw` on PATH; missing credentials (~/.openclaw/openclaw.json or ~/.openclaw).
  midTier: [
    providers.openrouter,
    // providers.codexTerra,
    // providers.claudeSonnet,
    // providers.kimi,
    // providers.antigravity,
    // providers.opencode,
    // providers.claude,
    // providers.openclaw,
  ],
  // smartTool: Smithers would normally suggest Codex Terra here, but Codex is not available: missing `codex` on PATH; missing credentials (~/.codex/auth.json or $OPENAI_API_KEY).
  // smartTool: Smithers would normally suggest Claude Sonnet here, but Claude Code is not available: missing `claude` on PATH.
  // smartTool: Smithers would normally suggest Kimi here, but Kimi is not available: missing `kimi` on PATH; missing credentials (~/.kimi).
  // smartTool: Smithers would normally suggest Antigravity here, but Antigravity is not available: missing `agy` on PATH; missing credentials (~/.gemini/antigravity-cli/settings.json or ~/.gemini/antigravity-cli).
  // smartTool: Smithers would normally suggest OpenCode here, but OpenCode is not available: availability check failed (Credentials ~/.local/share/opencode/auth.json; 0 credentials).
  // smartTool: Smithers would normally suggest Claude Code here, but Claude Code is not available: missing `claude` on PATH.
  // smartTool: Smithers would normally suggest OpenClaw here, but OpenClaw is not available: missing `openclaw` on PATH; missing credentials (~/.openclaw/openclaw.json or ~/.openclaw).
  smartTool: [
    providers.openrouter,
    // providers.codexTerra,
    // providers.claudeSonnet,
    // providers.kimi,
    // providers.antigravity,
    // providers.opencode,
    // providers.claude,
    // providers.openclaw,
  ],
  // validate: Smithers would normally suggest Codex Terra here, but Codex is not available: missing `codex` on PATH; missing credentials (~/.codex/auth.json or $OPENAI_API_KEY).
  // validate: Smithers would normally suggest Claude Sonnet here, but Claude Code is not available: missing `claude` on PATH.
  // validate: Smithers would normally suggest Kimi here, but Kimi is not available: missing `kimi` on PATH; missing credentials (~/.kimi).
  // validate: Smithers would normally suggest Antigravity here, but Antigravity is not available: missing `agy` on PATH; missing credentials (~/.gemini/antigravity-cli/settings.json or ~/.gemini/antigravity-cli).
  // validate: Smithers would normally suggest OpenCode here, but OpenCode is not available: availability check failed (Credentials ~/.local/share/opencode/auth.json; 0 credentials).
  // validate: Smithers would normally suggest Claude Code here, but Claude Code is not available: missing `claude` on PATH.
  // validate: Smithers would normally suggest OpenClaw here, but OpenClaw is not available: missing `openclaw` on PATH; missing credentials (~/.openclaw/openclaw.json or ~/.openclaw).
  validate: [
    providers.openrouter,
    // providers.codexTerra,
    // providers.claudeSonnet,
    // providers.kimi,
    // providers.antigravity,
    // providers.opencode,
    // providers.claude,
    // providers.openclaw,
  ],
  // smart: Smithers would normally suggest Codex Sol here, but Codex is not available: missing `codex` on PATH; missing credentials (~/.codex/auth.json or $OPENAI_API_KEY).
  // smart: Smithers would normally suggest Claude Code here, but Claude Code is not available: missing `claude` on PATH.
  // smart: Smithers would normally suggest Claude Opus here, but Claude Code is not available: missing `claude` on PATH.
  // smart: Smithers would normally suggest OpenCode here, but OpenCode is not available: availability check failed (Credentials ~/.local/share/opencode/auth.json; 0 credentials).
  // smart: Smithers would normally suggest OpenClaw here, but OpenClaw is not available: missing `openclaw` on PATH; missing credentials (~/.openclaw/openclaw.json or ~/.openclaw).
  smart: [
    providers.openrouter,
    // providers.codexSol,
    // providers.claude,
    // providers.claudeOpus,
    // providers.opencode,
    // providers.openclaw,
    // providers.antigravity,
    // providers.amp,
    // providers.kimi,
  ],
  // review: Smithers would normally suggest Codex Sol here, but Codex is not available: missing `codex` on PATH; missing credentials (~/.codex/auth.json or $OPENAI_API_KEY).
  // review: Smithers would normally suggest Claude Code here, but Claude Code is not available: missing `claude` on PATH.
  // review: Smithers would normally suggest Claude Opus here, but Claude Code is not available: missing `claude` on PATH.
  // review: Smithers would normally suggest Claude Sonnet here, but Claude Code is not available: missing `claude` on PATH.
  // review: Smithers would normally suggest Kimi here, but Kimi is not available: missing `kimi` on PATH; missing credentials (~/.kimi).
  // review: Smithers would normally suggest Amp here, but Amp is not available: missing `amp` on PATH; missing credentials (~/.amp).
  // review: Smithers would normally suggest OpenCode here, but OpenCode is not available: availability check failed (Credentials ~/.local/share/opencode/auth.json; 0 credentials).
  // review: Smithers would normally suggest OpenClaw here, but OpenClaw is not available: missing `openclaw` on PATH; missing credentials (~/.openclaw/openclaw.json or ~/.openclaw).
  review: [
    providers.openrouter,
    // providers.codexSol,
    // providers.claude,
    // providers.claudeOpus,
    // providers.claudeSonnet,
    // providers.kimi,
    // providers.amp,
    // providers.opencode,
    // providers.openclaw,
  ],
  // planning: Smithers would normally suggest Claude Code here, but Claude Code is not available: missing `claude` on PATH.
  // planning: Smithers would normally suggest Claude Opus here, but Claude Code is not available: missing `claude` on PATH.
  // planning: Smithers would normally suggest Codex Sol here, but Codex is not available: missing `codex` on PATH; missing credentials (~/.codex/auth.json or $OPENAI_API_KEY).
  // planning: Smithers would normally suggest Claude Sonnet here, but Claude Code is not available: missing `claude` on PATH.
  // planning: Smithers would normally suggest Kimi here, but Kimi is not available: missing `kimi` on PATH; missing credentials (~/.kimi).
  // planning: Smithers would normally suggest OpenCode here, but OpenCode is not available: availability check failed (Credentials ~/.local/share/opencode/auth.json; 0 credentials).
  // planning: Smithers would normally suggest OpenClaw here, but OpenClaw is not available: missing `openclaw` on PATH; missing credentials (~/.openclaw/openclaw.json or ~/.openclaw).
  planning: [
    providers.openrouter,
    // providers.claude,
    // providers.claudeOpus,
    // providers.codexSol,
    // providers.claudeSonnet,
    // providers.kimi,
    // providers.opencode,
    // providers.openclaw,
  ],
  // orchestrator: Smithers would normally suggest Claude Opus here, but Claude Code is not available: missing `claude` on PATH.
  // orchestrator: Smithers would normally suggest Claude Code here, but Claude Code is not available: missing `claude` on PATH.
  // orchestrator: Smithers would normally suggest Kimi here, but Kimi is not available: missing `kimi` on PATH; missing credentials (~/.kimi).
  // orchestrator: Smithers would normally suggest Codex Sol here, but Codex is not available: missing `codex` on PATH; missing credentials (~/.codex/auth.json or $OPENAI_API_KEY).
  // orchestrator: Smithers would normally suggest OpenCode here, but OpenCode is not available: availability check failed (Credentials ~/.local/share/opencode/auth.json; 0 credentials).
  // orchestrator: Smithers would normally suggest OpenClaw here, but OpenClaw is not available: missing `openclaw` on PATH; missing credentials (~/.openclaw/openclaw.json or ~/.openclaw).
  orchestrator: [
    providers.openrouter,
    // providers.claudeOpus,
    // providers.claude,
    // providers.kimi,
    // providers.codexSol,
    // providers.opencode,
    // providers.openclaw,
  ],
} as const satisfies Record<string, AgentLike[]>;
