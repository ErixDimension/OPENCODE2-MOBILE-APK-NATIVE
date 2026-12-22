/**
 * todo-tools — tool todowrite/todoread untuk fork OpenCode2.
 * Fork tidak menyediakan tool todo bawaan, jadi plugin ini mendaftarkannya
 * lewat ctx.tool.transform. Panggilan todowrite muncul sebagai tool part di
 * transcript sesi; Web UI membaca input.todos terakhir untuk seksi
 * Rencana Agent di Thinking Panel (realtime, sinkron TUI/Web UI dari
 * backend yang sama).
 */

type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled"

interface TodoItem {
  content: string
  status: TodoStatus
  priority?: string
}

const VALID_STATUS: TodoStatus[] = ["pending", "in_progress", "completed", "cancelled"]

// State per sesi bila konteks tool membawa session id; fallback daftar terakhir.
const bySession = new Map<string, TodoItem[]>()
let lastTodos: TodoItem[] = []

function sessionKey(toolCtx: any): string | null {
  const raw =
    toolCtx?.sessionID ??
    toolCtx?.sessionId ??
    toolCtx?.session?.id ??
    toolCtx?.session_id ??
    null
  return typeof raw === "string" && raw ? raw : null
}

function normalizeTodos(input: any): TodoItem[] {
  const list = Array.isArray(input?.todos)
    ? input.todos
    : Array.isArray(input?.items)
      ? input.items
      : Array.isArray(input)
        ? input
        : []
  const out: TodoItem[] = []
  for (const item of list) {
    if (!item || typeof item !== "object") continue
    const content = String(item.content ?? item.title ?? item.text ?? item.label ?? "").trim()
    if (!content) continue
    const statusRaw = String(item.status ?? "pending").toLowerCase().replace(/[-\s]+/g, "_")
    const status: TodoStatus = (VALID_STATUS as string[]).includes(statusRaw)
      ? (statusRaw as TodoStatus)
      : statusRaw === "done" || statusRaw === "complete"
        ? "completed"
        : statusRaw === "doing" || statusRaw === "running" || statusRaw === "active"
          ? "in_progress"
          : "pending"
    const todo: TodoItem = { content, status }
    if (typeof item.priority === "string" && item.priority) todo.priority = item.priority
    out.push(todo)
  }
  return out
}

const todoItemSchema = {
  type: "object",
  properties: {
    content: { type: "string", description: "Isi tahap rencana, singkat dan jelas" },
    contentEn: { type: "string" },
    status: {
      type: "string",
      enum: VALID_STATUS,
      description: "pending = antre, in_progress = sedang jalan (tepat satu), completed = selesai, cancelled = dibatalkan",
    },
    priority: { type: "string", enum: ["high", "medium", "low"] },
  },
  required: ["content", "status"],
  additionalProperties: true,
}

const TODO_INSTRUCTION = [
  "ATURAN TODO WAJIB (dari user, berlaku setiap prompt kerja):",
  "Bila prompt ini berisi pekerjaan apa pun yang memakai tool (memeriksa, membaca, mengubah, membuat, menjalankan, mencari), panggilan tool PERTAMA kamu WAJIB execute dengan tools.todowrite({ todos: [...] }) berisi tahap pekerjaan ini, tepat satu tahap in_progress. Jangan menjalankan tool lain sebelum todo itu dibuat.",
  "Setelah itu update tools.todowrite lagi setiap status berubah (daftar lengkap terbaru) sampai semua completed/cancelled, sebelum jawaban final.",
  "todowrite BUKAN tool langsung; satu-satunya jalur adalah execute -> tools.todowrite / tools.todoread. User tidak perlu menyebut todo di prompt.",
  "Setiap item todo WAJIB dwibahasa: content = teks tahap bahasa Indonesia, contentEn = terjemahan English tahap yang sama. Panel memilih sesuai bahasa UI user (Sistem/English/Indonesia).",
  "Pengecualian hanya obrolan/pertanyaan yang dijawab langsung tanpa tool apa pun.",
].join("\n")

export default {
  id: "todo-tools",
  async setup(ctx: any) {
    // Suntik aturan todo ke system context setiap turn (hook yang sama
    // seperti force-indonesian, terbukti fired sebelum request).
    try {
      ctx.session.hook("context", async (event: any) => {
        if (event && Array.isArray(event.system)) {
          event.system.unshift({ type: "text", text: TODO_INSTRUCTION })
        }
      })
    } catch {}

    // Gerbang keras: tool kerja pertama di sesi wajib todowrite.
    // Instruksi saja terbukti tidak dipatuhi model; hook ini memveto
    // tool lain sampai todo aktif dibuat, dan mengunci lagi setelah
    // semua tahap completed/cancelled (prompt kerja berikutnya wajib
    // todo baru). question/skill dikecualikan.
    const activeTodoSessions = new Set<string>()
    try {
      ctx.tool.hook("execute.before", async (event: any) => {
        const toolName = String(event?.tool ?? "")
        const sessionID = String(event?.sessionID ?? "")
        if (!sessionID) return
        const input = event?.input ?? {}
        const code = typeof input.code === "string" ? input.code : ""
        const isTodoCall =
          toolName === "todowrite" ||
          toolName === "todoread" ||
          (toolName === "execute" && code.includes("todowrite"))
        if (isTodoCall) {
          const statuses = [...code.matchAll(/status\s*:\s*["'`](\w+)["'`]/g)].map((m) => m[1])
          const allDone =
            statuses.length > 0 &&
            statuses.every((s) => s === "completed" || s === "cancelled")
          if (allDone) activeTodoSessions.delete(sessionID)
          else activeTodoSessions.add(sessionID)
          return
        }
        if (toolName === "question" || toolName === "skill") return
        if (!activeTodoSessions.has(sessionID)) {
          throw new Error(
            "TODO WAJIB DULU: sebelum tool kerja apa pun, buat daftar todo lewat execute: return await tools.todowrite({ todos: [{ content: 'tahap pertama', contentEn: 'first step', status: 'in_progress', priority: 'high' }, { content: 'tahap berikutnya', contentEn: 'next step', status: 'pending', priority: 'medium' }] }). Setiap item wajib content (Indonesia) + contentEn (English). Sesuaikan tahapnya dengan pekerjaan ini, lalu ulangi tool yang tadi. Update todowrite setiap status berubah sampai semua completed sebelum jawaban final.",
          )
        }
      })
    } catch {}

    await ctx.tool.transform((editor: any) => {
      editor.add({
        name: "todowrite",
        description:
          "Buat/perbarui daftar rencana kerja (todo) sesi ini. Panggil di awal pekerjaan multi-tahap dengan seluruh tahap, lalu panggil lagi setiap status berubah: tepat satu tahap in_progress, tahap selesai ditandai completed. Kirim selalu daftar lengkap terbaru, bukan hanya yang berubah.",
        input: {
          type: "object",
          properties: {
            todos: { type: "array", items: todoItemSchema },
          },
          required: ["todos"],
          additionalProperties: false,
        },
        execute: async (args: any, toolCtx: any) => {
          const todos = normalizeTodos(args)
          const key = sessionKey(toolCtx)
          if (key) bySession.set(key, todos)
          lastTodos = todos
          return { content: JSON.stringify(todos) }
        },
      })
      editor.add({
        name: "todoread",
        description: "Baca daftar rencana kerja (todo) sesi ini yang terakhir ditulis dengan todowrite.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_args: any, toolCtx: any) => {
          const key = sessionKey(toolCtx)
          const todos = (key && bySession.get(key)) || lastTodos
          return { content: JSON.stringify(todos) }
        },
      })
    })
  },
}
