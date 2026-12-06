function parts(value, type = "text") {
  if (typeof value === "string") return type === "text" ? value : "";
  return (value ?? [])
    .filter((part) => part.type === type)
    .map((part) => part[type])
    .join("")
    .slice(0, 262144);
}

export function message(value, id, entryId = null) {
  if (value.role !== "user" && value.role !== "assistant") return null;
  return {
    id,
    entry_id: entryId,
    role: value.role,
    content: parts(value.content),
    thinking: parts(value.content, "thinking"),
    status:
      value.stopReason === "error"
        ? "failed"
        : value.stopReason === "aborted"
          ? "stopped"
          : "complete",
    images: (Array.isArray(value.content) ? value.content : [])
      .filter((part) => part.type === "image")
      .map((part) => ({
        name: "Image",
        mime_type: part.mimeType,
        size: Math.floor(part.data.length * 0.75),
        data: part.data,
      })),
  };
}

export function tool(id, name, args, result, error) {
  return {
    type: "tool",
    id,
    name,
    summary: name,
    args: args === undefined ? null : JSON.stringify(args).slice(0, 8192),
    details: null,
    output: parts(result?.content, "text").slice(0, 32768),
    status: error ? "failed" : result ? "complete" : "running",
  };
}

export function history({ entries, leafId }) {
  const nodes = new Map(entries.map((entry) => [entry.id, entry]));
  const branch = [];
  while (leafId && nodes.has(leafId)) {
    const entry = nodes.get(leafId);
    nodes.delete(leafId);
    branch.push(entry);
    leafId = entry.parentId;
  }
  const messages = [],
    activity = [],
    item_order = [];
  const tools = new Map();
  for (const entry of branch.reverse()) {
    if (entry.type !== "message") continue;
    const value = entry.message;
    const item = message(value, entry.id, entry.id);
    if (item?.content || item?.thinking || item?.images.length) {
      messages.push(item);
      item_order.push(item.id);
    }
    if (value.role === "assistant" && Array.isArray(value.content)) {
      for (const part of value.content)
        if (part.type === "toolCall") {
          const item = tool(part.id, part.name, part.arguments, { content: [] }, false);
          tools.set(part.id, item);
          activity.push(item);
          item_order.push(item.id);
        }
    }
    if (value.role === "toolResult" && tools.has(value.toolCallId)) {
      const item = tools.get(value.toolCallId);
      item.output = parts(value.content).slice(0, 32768);
      item.status = value.isError ? "failed" : "complete";
    }
  }
  return { messages, activity, item_order };
}

export function model(value) {
  const rate = (key) => Math.max(0, Math.round((value.cost?.[key] ?? 0) * 1_000_000));
  const standard = ["off", "minimal", "low", "medium", "high"];
  const levels = [...standard, "xhigh", "max"];
  return {
    id: `${value.provider}/${value.id}`,
    label: value.name ?? value.id,
    provider: value.provider,
    reasoning: !!value.reasoning,
    thinking_levels: value.reasoning
      ? levels.filter((level) =>
          value.thinkingLevelMap?.[level] === undefined
            ? standard.includes(level)
            : value.thinkingLevelMap[level] !== null,
        )
      : ["off"],
    supports_images: value.input?.includes("image") ?? false,
    context_window: value.contextWindow ?? 0,
    max_tokens: value.maxTokens ?? 0,
    cost: {
      input: rate("input"),
      output: rate("output"),
      cache_read: rate("cacheRead"),
      cache_write: rate("cacheWrite"),
      has_paid_tier: value.provider === "openrouter" && value.id.startsWith("openrouter/auto"),
    },
  };
}
