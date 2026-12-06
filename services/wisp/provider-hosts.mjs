// Default model hosts from the pinned Pi catalog. A null entry uses a custom
// relay because it needs region-specific or deployment-specific endpoints.
export const providerModelHosts = {
  "amazon-bedrock": null,
  "ant-ling": ["api.ant-ling.com"],
  anthropic: ["api.anthropic.com"],
  azure: null,
  baseten: ["inference.baseten.co"],
  cerebras: ["api.cerebras.ai"],
  "cloudflare-ai-gateway": ["gateway.ai.cloudflare.com"],
  "cloudflare-workers-ai": ["api.cloudflare.com"],
  deepseek: ["api.deepseek.com"],
  fireworks: ["api.fireworks.ai"],
  "github-copilot": ["api.individual.githubcopilot.com"],
  google: ["generativelanguage.googleapis.com"],
  "google-vertex": null,
  groq: ["api.groq.com"],
  huggingface: ["router.huggingface.co"],
  "kimi-coding": ["api.kimi.com"],
  meta: ["api.meta.ai"],
  minimax: ["api.minimax.io"],
  "minimax-cn": ["api.minimaxi.com"],
  mistral: ["api.mistral.ai"],
  moonshotai: ["api.moonshot.ai"],
  "moonshotai-cn": ["api.moonshot.cn"],
  nvidia: ["integrate.api.nvidia.com"],
  openai: ["api.openai.com"],
  "openai-codex": ["chatgpt.com"],
  opencode: ["opencode.ai"],
  "opencode-go": ["opencode.ai"],
  openrouter: ["openrouter.ai"],
  "qwen-token-plan": ["token-plan.maas.qwencloudapi.com"],
  "qwen-token-plan-cn": ["token-plan.maas.qianwenaiapi.com"],
  "qwen-token-plan-individual": ["token-plan.maas.qwencloudapi.com"],
  "qwen-token-plan-individual-cn": ["token-plan.maas.qianwenaiapi.com"],
  radius: ["radius.pi.dev"],
  together: ["api.together.ai"],
  typesafe: ["api.typesafe.ai"],
  "vercel-ai-gateway": ["ai-gateway.vercel.sh"],
  xai: ["api.x.ai"],
  xiaomi: ["api.xiaomimimo.com"],
  "xiaomi-token-plan-ams": ["token-plan-ams.xiaomimimo.com"],
  "xiaomi-token-plan-cn": ["token-plan-cn.xiaomimimo.com"],
  "xiaomi-token-plan-sgp": ["token-plan-sgp.xiaomimimo.com"],
  zai: ["api.z.ai"],
  "zai-coding-cn": ["open.bigmodel.cn"],
};

// Hosts Pi's guest process uses for login, refresh and account-specific
// discovery. Include a host here when it also appears in the model catalog.
export const providerAccountHosts = {
  anthropic: ["platform.claude.com"],
  "github-copilot": [
    "github.com",
    "api.github.com",
    "api.business.githubcopilot.com",
    "api.enterprise.githubcopilot.com",
  ],
  "kimi-coding": ["auth.kimi.com"],
  meta: ["auth.meta.com", "api.meta.ai"],
  openai: ["auth.openai.com"],
  "openai-codex": ["auth.openai.com"],
  openrouter: ["openrouter.ai"],
  radius: ["radius.pi.dev"],
  xai: ["auth.x.ai"],
};

// Public Git providers supported by HTTPS remotes in the Linux guest.
// GitHub and its download hosts are configured separately in relay.mjs.
export const wispGitHosts = ["bitbucket.org", "codeberg.org", "dev.azure.com", "gitlab.com"];

export function hostsForProvider(provider) {
  return [...(providerModelHosts[provider] ?? []), ...(providerAccountHosts[provider] ?? [])];
}

export const wispProviderHosts = [
  ...new Set(Object.keys(providerModelHosts).flatMap(hostsForProvider)),
].sort();
