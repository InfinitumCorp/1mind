// Maps the repo's neutral chat format (OpenAI chat completions, incl. tool calls) to and from the
// Anthropic Messages API, so kind "anthropic" providers plug into the same router.
const text = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text || "").join("") : "");

export function toAnthropic(body, model) {
  const system = [];
  const out = [];
  const push = (role, blocks) => {
    const last = out.at(-1);
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of body.messages || []) {
    if (m.role === "system") system.push(text(m.content));
    else if (m.role === "tool") push("user", [{ type: "tool_result", tool_use_id: m.tool_call_id, content: text(m.content) }]);
    else if (m.role === "assistant") {
      const blocks = [];
      if (text(m.content)) blocks.push({ type: "text", text: text(m.content) });
      for (const c of m.tool_calls || []) {
        let input = {};
        try {
          input = JSON.parse(c.function?.arguments || "{}");
        } catch {}
        blocks.push({ type: "tool_use", id: c.id, name: c.function?.name, input });
      }
      if (blocks.length) push("assistant", blocks);
    } else if (text(m.content)) push("user", [{ type: "text", text: text(m.content) }]);
  }
  const tools = (body.tools || []).map((t) => ({ name: t.function?.name, description: t.function?.description || "", input_schema: t.function?.parameters || { type: "object" } }));
  return {
    model,
    max_tokens: Math.min(Number(body.max_tokens) || 4096, 64000),
    messages: out,
    ...(system.length ? { system: system.join("\n\n") } : {}),
    ...(tools.length ? { tools } : {}),
    ...(body.temperature != null ? { temperature: body.temperature } : {}),
  };
}

export function fromAnthropic(j) {
  const blocks = Array.isArray(j?.content) ? j.content : [];
  const content = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
  const tool_calls = blocks.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
  const finish_reason = tool_calls.length ? "tool_calls" : j?.stop_reason === "max_tokens" ? "length" : "stop";
  const u = j?.usage || {};
  return { choices: [{ message: { role: "assistant", content, ...(tool_calls.length ? { tool_calls } : {}) }, finish_reason }], usage: { prompt_tokens: u.input_tokens || 0, completion_tokens: u.output_tokens || 0 } };
}
