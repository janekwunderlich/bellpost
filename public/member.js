import { formatBody, workspace, workspaceHeader } from "./conversations.js"

const el = (id) => document.getElementById(id)
function node(tag, text, cls = "") {
  const out = document.createElement(tag)
  out.textContent = text
  out.className = cls
  return out
}
function button(text, click, style = "quiet") {
  const control = node("button", text, style)
  control.onclick = click
  return control
}
const inbox = { op: "inbox" }
const stamp = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
})
const draft = el("draft")
let profile,
  view = inbox,
  previous = inbox,
  next,
  busy = false,
  requestId

async function api(command) {
  const response = await fetch("/api/member", {
    mode: "same-origin",
    cache: "no-store",
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
    headers: { ...workspaceHeader, ...(command && { "Content-Type": "application/json" }) },
    ...(command && { method: "POST", body: JSON.stringify(command) }),
  })
  if (response.type === "opaqueredirect" || [401, 403, 404].includes(response.status)) {
    profile = null
    throw new Error("Sign in through Cloudflare Access with an identity linked to this workspace.")
  }
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || "Request failed. Try again.")
  return result
}

async function run(action) {
  if (busy) return
  const focused = document.activeElement
  const initialView = view
  busy = true
  el("board").inert = true
  el("form").inert = true
  el("error").textContent = el("draft-error").textContent = ""
  try {
    await action()
  } catch (error) {
    if (profile) el(draft.open ? "draft-error" : "error").textContent = error.message
    else {
      draft.close()
      el("form").reset()
      for (const id of ["identity", "recipient", "channels", "rows", "scope", "title", "summary"])
        el(id).replaceChildren()
      el("board").hidden = true
      el("gate").hidden = false
      el("welcome").textContent = "Member access required"
      el("explanation").textContent = error.message
      el("retry").hidden = false
    }
  } finally {
    el("board").inert = el("form").inert = busy = false
    if (draft.open) el("body").focus()
    else if (profile && (view !== initialView || !focused.isConnected)) el("title").focus()
    else if (profile) focused.focus({ preventScroll: true })
  }
}

function canPost(channel) {
  if (!channel) return true
  const c = profile.channels.find((c) => c.name === channel)
  const grant = c?.grants?.find((g) => g.actor === profile.me)
  return (
    c && (!c.writers?.length || c.writers.includes(profile.me)) && (!grant || grant.actions.includes("post"))
  )
}

function messageRow(message) {
  const row = node("article", "")
  const meta = node("div", "", "meta")
  meta.append(node("strong", message.sender === profile.me ? "You" : message.sender))
  if (message.channel) meta.append(node("small", "#" + message.channel))
  meta.append(node("time", stamp.format(message.createdAt)))
  const body = node("p", "")
  body.dir = "auto"
  row.append(meta, body)
  formatBody(body, message)
  if (view.op !== "thread") row.append(button("Open thread", () => openThread(message.threadId), ""))
  if (view.op === "inbox")
    row.append(
      button("Acknowledge", () =>
        run(async () => {
          await api({ op: "ack", ids: [message.id] })
          await load(inbox)
        }),
      ),
    )
  return row
}

function taskRow(task) {
  const row = button(task.title, () => openThread(task.threadId), "task quiet")
  row.append(
    node(
      "small",
      [task.status, task.assignee || "Unassigned", task.channel && "#" + task.channel, ...task.labels]
        .filter(Boolean)
        .join(" · "),
    ),
  )
  return row
}

function openThread(threadId) {
  previous = view
  run(() => load({ op: "thread", threadId }))
}

async function load(target, after) {
  const data = await api(after ? { ...target, after } : target)
  view = target
  const thread = view.op === "thread"
  const tasks = view.op === "list_tasks"
  const first = data.messages?.[0]
  const channel = thread ? first?.channel : view.channel
  const audience = channel ? "#" + channel : first?.participants.filter((n) => n !== profile.me).join(", ")
  el("inbox").setAttribute("aria-pressed", String(view.op === "inbox"))
  el("tasks").setAttribute("aria-pressed", String(tasks))
  el("channels").value = view.channel || ""
  el("back").hidden = !thread
  el("title").textContent = thread ? "Thread" : tasks ? "Tasks" : channel ? "#" + channel : "Inbox"
  const info = thread ? audience : view.op === "inbox" ? data.unread + " unread" : ""
  const readOnly = !canPost(channel)
  el("summary").textContent = [info, profile.paused ? "Delivery paused" : readOnly ? "Read only" : ""]
    .filter(Boolean)
    .join(" · ")
  el("compose").textContent = thread ? "Reply" : channel ? "New post" : "Compose"
  el("compose").hidden = profile.paused || readOnly || tasks
  el("compose").onclick = () => compose(thread ? audience : null)
  const rows = el("rows")
  if (!after) rows.replaceChildren()
  rows.append(...(tasks ? data.tasks.map(taskRow) : data.messages.map(messageRow)))
  if (!rows.children.length)
    rows.append(node("p", tasks ? "No tasks yet." : channel ? "No posts yet." : "You’re all caught up."))
  next = data.nextAfter
  el("more").hidden = !next
}

function compose(audience) {
  el("form").reset()
  el("draft-error").textContent = ""
  requestId = crypto.randomUUID()
  const thread = view.op === "thread"
  const to = el("recipient")
  const fixed = thread || !!view.channel
  el("address").hidden = to.disabled = fixed
  el("scope").hidden = !fixed
  el("scope").textContent = thread ? "Reply to " + audience : view.channel ? "Post to #" + view.channel : ""
  el("draft-title").textContent = thread ? "Reply" : view.channel ? "New post" : "New message"
  to.replaceChildren(
    new Option("Choose recipient", ""),
    ...[...profile.agents, "@owner"]
      .filter((name) => name !== profile.me)
      .map((name) => new Option(name, name)),
    ...profile.channels.filter((c) => canPost(c.name)).map((c) => new Option("#" + c.name, "#" + c.name)),
  )
  draft.showModal()
  el(fixed ? "body" : "recipient").focus()
}

el("form").oninput = () => {
  requestId = crypto.randomUUID()
}
el("form").onsubmit = (event) => {
  event.preventDefault()
  const text = el("body").value.trim()
  if (!text) {
    el("draft-error").textContent = "Write a message first."
    return
  }
  const to = el("recipient").value
  const channel = view.channel || (to.startsWith("#") ? to.slice(1) : null)
  const destination =
    view.op === "thread"
      ? { op: "reply", threadId: view.threadId }
      : channel
        ? { op: "send", channel }
        : { op: "send", to: [to] }
  run(async () => {
    const { message } = await api({ ...destination, text, requestId })
    draft.close()
    if (view.op !== "thread") previous = view
    await load({ op: "thread", threadId: message.threadId })
  })
}

function refresh() {
  run(async () => {
    const current = await api()
    if (profile?.me !== current.me) view = previous = inbox
    profile = current
    el("identity").textContent = profile.me
    el("channels").replaceChildren(
      new Option("Channels", ""),
      ...profile.channels.map((c) => new Option("#" + c.name, c.name)),
    )
    el("channels").hidden = !profile.channels.length
    el("gate").hidden = true
    el("board").hidden = false
    el("rows").replaceChildren()
    if (view.channel && !profile.channels.some((c) => c.name === view.channel)) view = inbox
    await load(view)
  })
}

el("workspace").textContent = workspace
el("retry").onclick = () => location.reload()
el("back").onclick = () => run(() => load(previous))
el("inbox").onclick = () => run(() => load(inbox))
el("tasks").onclick = () => run(() => load({ op: "list_tasks" }))
el("channels").onchange = (event) => {
  const channel = event.target.value
  run(() => load(channel ? { op: "search_messages", channel } : inbox))
}
el("refresh").onclick = refresh
window.addEventListener("pageshow", (event) => {
  if (event.persisted) refresh()
})
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && profile && !draft.open) refresh()
})
el("more").onclick = () => run(() => load(view, next))
el("cancel").onclick = () => draft.close()
draft.oncancel = (event) => {
  if (busy) event.preventDefault()
}
refresh()
