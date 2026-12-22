/**
 * oc-plugin-shim:v1 owner=ecosystem-plugin-manager
 * managed-name: @franlolopencode-md-table-formatter
 * managed-target: /data/data/com.termux/files/home/.local/share/opencode/plugins/-franlol-opencode-md-table-formatter-1797719747559-16ef26/node_modules/@franlol/opencode-md-table-formatter/index.js
 * Filesystem-discovery shim for OpenCode plugin supervisor.
 * Safe to remove via Ecosystem Plugin Manager uninstall/cleanup.
 */
import * as _upstreamNs from "/data/data/com.termux/files/home/.local/share/opencode/plugins/-franlol-opencode-md-table-formatter-1797719747559-16ef26/node_modules/@franlol/opencode-md-table-formatter/index.js";
const _upstream = _upstreamNs && _upstreamNs.default !== undefined ? _upstreamNs.default : _upstreamNs;
if (!globalThis.Bun) { globalThis.Bun = { stringWidth: (t) => Array.from(String(t).replace(/\x1b\[[0-9;]*m/g, "")).length }; }
import { createRequire as _createRequire } from "module";

const _shimName = "@franlolopencode-md-table-formatter";
const _target = "/data/data/com.termux/files/home/.local/share/opencode/plugins/-franlol-opencode-md-table-formatter-1797719747559-16ef26/node_modules/@franlol/opencode-md-table-formatter/index.js";
const _req = (() => { try { return _createRequire(_target); } catch { return null; } })();

function _isPluginObject(v) {
  return !!v && typeof v === "object" && typeof v.id === "string" && (typeof v.setup === "function" || typeof v.effect === "function");
}

function _zodToJsonSchema(zodSchema) {
  const fallback = { type: "object", properties: {}, additionalProperties: true };
  if (!zodSchema || typeof zodSchema !== "object") return fallback;
  // Already JSON schema-ish
  if (zodSchema.type === "object" && zodSchema.properties && typeof zodSchema.properties === "object") return zodSchema;
  // Try zod's toJSONSchema
  let zodMod = null;
  try { if (_req) zodMod = _req("zod"); } catch {}
  if (!zodMod) {
    try { if (_req) zodMod = _req("@opencode-ai/plugin/node_modules/zod"); } catch {}
  }
  const toJSON = zodMod && (zodMod.toJSONSchema || (zodMod.z && zodMod.z.toJSONSchema));
  const z = (zodMod && (zodMod.z || zodMod.default || zodMod)) || null;
  try {
    if (toJSON) {
      // Direct zod schema
      if (zodSchema._def || zodSchema._zod || (typeof zodSchema.safeParse === "function")) {
        return toJSON(zodSchema, { target: "jsonSchema7", unrepresentable: "any" });
      }
      // Map of zod fields -> wrap as z.object
      if (z && typeof z.object === "function") {
        const shape = {};
        for (const [k, v] of Object.entries(zodSchema)) { shape[k] = v; }
        return toJSON(z.object(shape), { target: "jsonSchema7", unrepresentable: "any" });
      }
    }
  } catch {}
  // Best-effort: describe keys only
  try {
    const props = {};
    for (const [k] of Object.entries(zodSchema)) props[k] = {};
    return { type: "object", properties: props, additionalProperties: true };
  } catch {}
  return fallback;
}

function _normalizeToolResult(result, toolName) {
  // Fork bridge expects {content: string}. Return content-only to avoid "declared output without an output schema".
  if (result && typeof result === "object" && !Array.isArray(result)) {
    if (typeof result.content === "string" && Object.keys(result).length === 1) return result;
    if (typeof result.content === "string") return { content: result.content };
    if (typeof result.output === "string") return { content: result.output };
    // Plain object (e.g. legacy fixture) -> stringify deterministically
    let text;
    try { text = JSON.stringify(result); } catch { text = String(result); }
    return { content: text };
  }
  if (typeof result === "string") return { content: result };
  if (result === undefined || result === null) {
    const text = JSON.stringify({ ok: true, tool: String(toolName || _shimName), output: null });
    return { content: text };
  }
  // number/boolean/other
  const text = String(result);
  return { content: text };
}

async function _registerTool(ctx, name, def) {
  const toolDef = def && typeof def === "object" ? def : {};
  const execFn = typeof toolDef.execute === "function" ? toolDef.execute : null;
  if (!execFn) return false;
  const desc = typeof toolDef.description === "string" ? toolDef.description : String(name);
  const zodSchema = toolDef.args || toolDef.parameters || toolDef.input || null;
  const input = _zodToJsonSchema(zodSchema);
  const wrappedDef = {
    name: String(name),
    description: desc,
    input,
    async execute(args, toolCtx) {
      const out = await execFn(args, toolCtx || ctx);
      return _normalizeToolResult(out, name);
    }
  };
  if (ctx && ctx.tool && typeof ctx.tool.transform === "function") {
    await ctx.tool.transform((editor) => {
      if (editor && typeof editor.add === "function") editor.add(wrappedDef);
    });
    return true;
  }
  if (ctx && ctx.tool && typeof ctx.tool.register === "function") {
    ctx.tool.register(wrappedDef);
    return true;
  }
  return false;
}

const _wrapped = {
  id: _shimName,
  async setup(ctx) {
    const mod = _upstream;
    let fn = typeof mod === "function" ? mod : (mod && typeof mod.default === "function" ? mod.default : null);
    if (!fn && _upstreamNs && typeof _upstreamNs === "object") {
      const named = Object.entries(_upstreamNs).filter(([k, v]) => k !== "default" && typeof v === "function");
      const pick = named.find(([k]) => /plugin/i.test(k)) || named[0];
      if (pick) fn = pick[1];
    }
    const obj = _isPluginObject(mod) ? mod : (_isPluginObject(mod?.default) ? mod.default : null);
    if (obj) {
      // Upstream is already fork-compatible object plugin
      if (typeof obj.setup === "function") return await obj.setup(ctx);
      return undefined;
    }
    if (!fn) {
      throw new Error("oc-plugin-shim: upstream export is not a function or fork-compatible plugin object (" + _target + ")");
    }
    const result = await fn(ctx);
    if (!result || typeof result !== "object") return result;
    const tools = result.tool && typeof result.tool === "object" ? result.tool : null;
    if (tools) {
      for (const [toolName, def] of Object.entries(tools)) {
        try { await _registerTool(ctx, toolName, def); } catch (e) { console.error("[oc-plugin-shim] tool register failed", _shimName, toolName, e && e.message ? e.message : e); }
      }
    }
    // Daftarkan hook non-tool ke loader fork via ctx.tool.hook (eventName, handler).
    // Shape event fork (terverifikasi dari ecc-hooks + binary opencode2):
    //   execute.before: { tool, sessionID, agent, messageID, id, input }
    //   execute.after : { tool, sessionID, agent, messageID, id, input, status, result|error }
    // Upstream handler (contoh opencode-git-guard) pakai signature (input, output):
    //   input.tool = nama tool, output.args = argumen tool. Map fork event -> upstream,
    //   dan biarkan throw melulu sehingga fork menanggapinya sebagai veto (perintah diblokir).
    const _hookNameMap = {
      "tool.execute.before": "execute.before",
      "tool.execute.after": "execute.after",
    };
    for (const [k, v] of Object.entries(result)) {
      if (k === "tool") continue;
      if (typeof v !== "function") continue;
      if (k === "experimental.chat.system.transform" && ctx && ctx.session && typeof ctx.session.hook === "function") {
        try { ctx.session.hook("context", async (event) => { const output = { system: [] }; await v({ sessionID: event && event.sessionID, model: event && event.model }, output); if (Array.isArray(event && event.system)) { for (const item of output.system) event.system.push(typeof item === "string" ? { type: "text", text: item } : item); } }); } catch (e) { console.error("[oc-plugin-shim] hook register failed", _shimName, k, e && e.message ? e.message : e); }
        continue;
      }
      if (k === "experimental.text.complete" && ctx && ctx.session && typeof ctx.session.hook === "function") {
        try { ctx.session.hook("context", async (event) => { if (Array.isArray(event && event.system)) event.system.unshift({ type: "text", text: "FORMAT TABEL: Setiap tabel markdown yang kamu keluarkan WAJIB rapi sejajar dengan padding spasi di setiap sel, contoh | Nama | Kota | lalu | --- | --- | lalu | Budi | Jakarta |. Jangan keluarkan tabel mentah tanpa spasi seperti |Nama|Kota|." }); }); } catch {}
        try { ctx.session.hook("text.complete", async (event) => { const output = { text: event && typeof event.text === "string" ? event.text : "" }; await v({ sessionID: event && event.sessionID, messageID: event && event.messageID, partID: event && event.partID }, output); if (event && typeof output.text === "string") event.text = output.text; }); } catch (e) { console.error("[oc-plugin-shim] hook register failed (fork mungkin tidak punya text.complete)", _shimName, k, e && e.message ? e.message : e); }
        continue;
      }
      const forkEvent = _hookNameMap[k];
      if (!forkEvent) { console.error("[oc-plugin-shim] hook tidak ada padanan fork, dilewati:", _shimName, k); continue; }
      if (ctx && ctx.tool && typeof ctx.tool.hook === "function") {
        try {
          ctx.tool.hook(forkEvent, async (event) => {
            try {
              const upstreamInput = { tool: event && event.tool };
              const upstreamOutput = { args: event && event.input };
              await v(upstreamInput, upstreamOutput);
            } catch (err) {
              console.error("[oc-plugin-shim] hook error", _shimName, k, err && err.message ? err.message : err);
              throw err;
            }
          });
        } catch (e) {
          console.error("[oc-plugin-shim] hook register failed", _shimName, k, e && e.message ? e.message : e);
        }
      }
    }
    return undefined;
  }
};

export default (_isPluginObject(_upstream) ? _upstream : _wrapped);
