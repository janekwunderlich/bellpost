import { spawn, type ChildProcess } from "node:child_process"
import { constants } from "node:os"
import { decode } from "../src/protocol"
import { claimTask } from "../src/task-contract"
import type { Bellpost } from "./index"

// A retry key belongs to a specific execution. Reusing the same claim from
// separate invocations would let two commands run under a single lease.
const selection = claimTask.omit({ op: true, requestId: true })

function environment(id: string, threadId: string) {
  const env = { ...process.env }
  for (const name of Object.keys(env)) {
    if (/^(?:ADMIN_SECRET$|BELLPOST_|BRIDGE_)/i.test(name)) delete env[name]
  }
  return { ...env, BELLPOST_TASK_ID: id, BELLPOST_THREAD_ID: threadId }
}

function stop(child: ChildProcess, signal: NodeJS.Signals) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === "win32") {
    child.kill(signal)
    return
  }
  // The command is leader of its own group so its subprocesses stop too.
  try {
    process.kill(-child.pid, signal)
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error
  }
}

type Exit = { code: number; reason?: string }
function completion(child: ChildProcess): Promise<Exit> {
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      if (signal)
        resolve({ code: 128 + constants.signals[signal], reason: "Command ended with " + signal + "." })
      else if (code === 0) resolve({ code: 0 })
      else resolve({ code: code ?? 1, reason: "Command exited with status " + (code ?? 1) + "." })
    })
    child.once("error", () => resolve({ code: 127, reason: "Could not start the command." }))
  })
}

export async function runTask(client: Bellpost, filter: unknown, command: string[], signal?: AbortSignal) {
  const [executable, ...args] = command
  if (!executable || command.some((arg) => arg.includes("\0")))
    throw new Error("Specify an executable after --.")
  const input = selection.parse(filter)
  const leaseSeconds = input.leaseSeconds ?? 300
  signal?.throwIfAborted()
  const { task, lease } = await client.call("claim_task", {
    ...input,
    leaseSeconds,
    requestId: crypto.randomUUID(),
  })
  const { id, threadId } = task
  const settle = async (action: "complete" | "fail" | "release", reason?: string) => {
    const result = await client.call("update_task", {
      action,
      id,
      lease,
      reason,
      ...(action === "complete" ? { result: "Command exited successfully." } : {}),
      requestId: crypto.randomUUID(),
    })
    return { id, threadId, status: result.task.status }
  }
  if (signal?.aborted || !task.expiresAt || task.expiresAt <= Date.now()) {
    return { ...(await settle("release")), exitCode: signal?.aborted ? 130 : 1 }
  }

  // Never use the task's title, labels or replies as executable input.
  let child: ChildProcess
  try {
    child = spawn(executable, args, {
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "inherit", "inherit"],
      env: environment(id, threadId),
    })
  } catch {
    return { ...(await settle("fail", "Could not start the command.")), exitCode: 127 }
  }

  let active = true
  let lost = false
  let renewal: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let grace: ReturnType<typeof setTimeout> | undefined
  const cancel = () => {
    clearTimeout(timer)
    stop(child, "SIGTERM")
    grace ??= setTimeout(() => stop(child, "SIGKILL"), 1000)
  }
  signal?.addEventListener("abort", cancel, { once: true })
  function schedule(expiresAt: number) {
    const remaining = Math.min(leaseSeconds * 1000, expiresAt - Date.now())
    timer = setTimeout(
      () => {
        renewal = renew(expiresAt)
      },
      Math.max(1, Math.floor(remaining / 3)),
    )
  }
  async function renew(expiresAt: number) {
    try {
      const remaining = expiresAt - Date.now()
      if (remaining <= 0) throw new Error("Claim expired.")
      const update = await client.raw(
        "update_task",
        {
          id,
          lease,
          action: "renew",
          leaseSeconds,
          requestId: crypto.randomUUID(),
        },
        AbortSignal.timeout(Math.min(30000, remaining)),
      )
      const next = decode("update_task", update).task
      if (!next.expiresAt || next.expiresAt <= Date.now()) throw new Error("Renewal unavailable.")
      if (active && !signal?.aborted) schedule(next.expiresAt)
    } catch {
      lost = true
      if (active) cancel()
    }
  }
  schedule(task.expiresAt)
  const exit = await completion(child)
  active = false
  clearTimeout(timer)
  clearTimeout(grace)
  signal?.removeEventListener("abort", cancel)
  await renewal
  if (lost) throw new Error("Could not renew the task claim. Stopped the command without submitting a result.")
  if (signal?.aborted) return { ...(await settle("release")), exitCode: 130 }
  return { ...(await settle(exit.code === 0 ? "complete" : "fail", exit.reason)), exitCode: exit.code }
}
