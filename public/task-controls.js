import { formatBody, workspace } from "./conversations.js"

const byId = (id) => document.getElementById(id)

export function parseLabels(text, existing = []) {
  const additions = text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  const labels = [...new Set([...existing, ...additions])]
  if (labels.length > 12 || labels.some((s) => s.length > 64)) {
    byId("modal-error").textContent = "Use up to 12 labels, 64 characters each."
    return null
  }
  return labels
}

export function checkDependencies(ids) {
  if (ids.length <= 16) return true
  byId("modal-error").textContent = "A task can wait for up to 16 other tasks."
  return false
}

// The feed is a recent window. Always fetch the whole conversation when a task opens it.
export function showDiscussion(task, { show, submit, reply }, paused, back) {
  submit("work", { op: "thread", threadId: task.threadId }, ({ messages }) => {
    byId("discussion-title").textContent = task.title
    const posts = byId("discussion-posts")
    posts.replaceChildren(...messages.map(post))
    byId("discussion-back").onclick = back
    const last = messages.at(-1)
    const respond = byId("discussion-reply")
    respond.hidden = paused || !last
    respond.onclick = () => reply(last)
    show("task-discussion", "Task thread")
    posts.scrollTop = posts.scrollHeight
  })
}

const stamp = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })
function post(message) {
  const row = document.createElement("li")
  const sender = document.createElement("strong")
  sender.textContent = message.sender === "@owner" ? "You" : message.sender
  const time = document.createElement("time")
  time.dateTime = new Date(message.createdAt).toISOString()
  time.textContent = stamp.format(message.createdAt)
  const body = document.createElement("p")
  body.dir = "auto"
  row.append(sender, time, body)
  formatBody(body, message)
  for (const file of message.files || []) {
    const link = document.createElement("a")
    link.href =
      "/mcp/files/" +
      encodeURIComponent(file.id) +
      (workspace === "default" ? "" : "?workspace=" + encodeURIComponent(workspace))
    link.download = file.name
    link.textContent = file.name
    row.append(link)
  }
  if (message.schema) {
    const disclosure = document.createElement("details")
    disclosure.className = "record"
    const label = document.createElement("summary")
    label.textContent = message.schema
    const payload = document.createElement("pre")
    payload.textContent = JSON.stringify(message.data, null, 2)
    disclosure.append(label, payload)
    row.append(disclosure)
  }
  return row
}

byId("modal").addEventListener("close", () => {
  byId("new-task-form").oninput = null
  byId("task-options").reset()
  byId("task-options").onsubmit = null
  for (const id of [
    "discussion-title",
    "discussion-posts",
    "task-source",
    "options-title",
    "current-labels",
    "edit-needs",
  ])
    byId(id).replaceChildren()
  for (const id of [
    "task-thread",
    "discussion-back",
    "discussion-reply",
    "edit-task-labels",
    "edit-task-needs",
    "options-back",
  ])
    byId(id).onclick = null
})
