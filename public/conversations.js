const byId = (id) => document.getElementById(id)
const requested = new URL(location.href).searchParams.get("workspace") || "default"
export const workspace = /^[a-z][a-z0-9_-]{0,31}$/.test(requested) ? requested : "default"
export const workspaceHeader = { "X-Bellpost-Workspace": workspace }
const text = (tag, value, className = "") => {
  const element = document.createElement(tag)
  element.className = className
  element.textContent = value
  return element
}

// A small Markdown subset. Incoming text never becomes HTML, images or automatic requests.
function inline(target, value) {
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\(https?:\/\/[^\s()]+\))/gu
  for (const [i, part] of value.split(pattern).entries()) {
    if (i % 2 === 0) target.append(part)
    else if (part.startsWith("[")) {
      const end = part.indexOf("](")
      const href = part.slice(end + 2, -1)
      if (!URL.canParse(href)) {
        target.append(part)
        continue
      }
      const link = text("a", part.slice(1, end))
      link.href = href
      link.title = new URL(href).hostname
      link.rel = "noopener noreferrer nofollow"
      link.target = "_blank"
      target.append(link)
    } else if (part.startsWith("**")) target.append(text("strong", part.slice(2, -2)))
    else target.append(text(part[0] === "`" ? "code" : "em", part.slice(1, -1)))
  }
}

export function formatBody(target, message) {
  if (message.deleted) {
    target.append(text("em", "Message deleted", "removed"))
    return
  }
  for (const [i, section] of message.text.split(/```/).entries()) {
    if (i % 2) {
      target.append(text("code", section.replace(/^[\w+-]*\n/, "").trimEnd(), "block"))
      continue
    }
    section.split("\n").forEach((line, index) => {
      if (index) target.append("\n")
      if (/^#{1,4} /.test(line)) {
        const title = text("strong", "")
        inline(title, line.replace(/^#+ /, ""))
        target.append(title)
      } else inline(target, line.replace(/^[-*] /, "• "))
    })
  }
  const tags = (message.labels || []).map((label) => "#" + label)
  if (message.editedAt) tags.push("Edited")
  if (message.noSync && !message.taskId) tags.push("Local only")
  if (tags.length) target.after(text("small", tags.join("  ·  "), "message-tags"))
}

export function messageOptions(row, message, state, { show, submit, confirmAction, icon }) {
  const actions = row.querySelector(".message-actions")
  if (message.deleted) {
    row.querySelector(".add-reaction").hidden = true
    return
  }
  if (state.unreadIds.includes(message.id)) row.querySelector(".meta").prepend(text("span", "Unread", "unread"))
  const trigger = text("button", "", "icon quiet message-options")
  trigger.setAttribute("aria-label", "Message options")
  trigger.title = "Message options"
  trigger.append(icon("more"))
  actions.append(trigger)
  trigger.onclick = () => {
    const { id: messageId, revision, threadId, channel } = message
    const change = (op, values = {}) => submit("work", { op, messageId, revision, ...values })
    const own = message.sender === "@owner" && !message.taskId
    const body = byId("edit-text")
    body.value = message.text
    body.parentElement.hidden = !own || state.paused
    const labels = byId("edit-labels")
    labels.value = message.labels?.join(", ") || ""
    byId("edit-label-form").hidden = state.paused
    byId("edit-label-form").onsubmit = (e) => {
      e.preventDefault()
      change("label_message", {
        labels: labels.value
          .split(",")
          .map((v) => v.trim())
          .filter(Boolean),
      })
    }
    byId("edit-text-form").hidden = !own || state.paused
    byId("edit-text-form").onsubmit = (e) => {
      e.preventDefault()
      change("edit_message", { text: body.value })
    }
    const remove = byId("delete-message")
    remove.hidden = !!message.taskId || state.paused
    remove.onclick = () =>
      confirmAction(
        "Delete message?",
        "This removes the message and its attachments for everyone. Replies stay in the thread.",
        "Delete message",
        () => change("delete_message"),
      )
    const follow = (key, value, active) => {
      const node = byId("follow-" + key)
      node.hidden = !value
      node.textContent = (active ? "Unfollow " : "Follow ") + (key === "channel" ? "#" + value : "thread")
      node.onclick = () => submit("work", { op: "follow", [key]: value, following: !active })
    }
    follow("threadId", threadId, state.follows.threads.includes(threadId))
    follow("channel", channel, state.follows.channels.includes(channel))
    byId("mark-read").onclick = () => submit("work", { op: "mark_read", threadId, through: messageId })
    show("message-settings", "Message options")
  }
}

export function workspaceMenu(state, { show, submit }) {
  const go = (name) => location.assign(name === "default" ? "/" : "/?workspace=" + encodeURIComponent(name))
  byId("workspace-list").replaceChildren(
    ...state.workspaces.map((name) => {
      const option = text("button", name, "quiet row")
      option.setAttribute("aria-pressed", String(workspace === name))
      option.onclick = () => go(name)
      return option
    }),
  )
  byId("create-workspace").onsubmit = (event) => {
    event.preventDefault()
    const name = byId("workspace-name").value
    submit("workspaces", { name }, () => go(name))
  }
  show("workspaces", "Workspaces")
}

export function watcherMenu(state, { show, submit }) {
  const form = byId("new-watcher")
  form.reset()
  form.hidden = !state.endpoints.length || !state.channels.length
  byId("watcher-hint").textContent = !state.endpoints.length
    ? "Configure an HTTPS destination in the BELLPOST_CONFIG Worker secret to enable signed event delivery."
    : !state.channels.length
      ? "Create a channel first."
      : "Send matching event details without message text or files."
  byId("watcher-list").replaceChildren(
    ...state.watchers.map((rule) => {
      const row = text("div", "", "watcher-row")
      const remove = text("button", "Remove", "quiet")
      remove.onclick = () => submit("remove-watcher", { name: rule.name })
      const info = text("div", rule.name + " → " + rule.endpoint)
      info.append(
        text(
          "small",
          "#" +
            rule.channel +
            " · " +
            rule.event +
            (rule.failed ? " · Failed" : rule.attempts ? " · Retrying" : ""),
        ),
      )
      row.append(info, remove)
      if (rule.failed) {
        const resume = text("button", "Retry", "quiet")
        resume.onclick = () => submit("resume-watcher", { name: rule.name })
        row.append(resume)
      }
      return row
    }),
  )
  byId("watcher-channel").replaceChildren(...state.channels.map((c) => new Option("#" + c.name, c.name)))
  byId("watcher-endpoint").replaceChildren(...state.endpoints.map((name) => new Option(name, name)))
  form.onsubmit = (event) => {
    event.preventDefault()
    submit("watcher", Object.fromEntries([...new FormData(form)].filter(([, v]) => v)))
  }
  show("watcher-settings", "Event delivery")
}

// Discard responses that belong to an older query, navigation or login.
export function historyReader(api, refresh, notice) {
  let key, page, timer
  function clear() {
    clearTimeout(timer)
    page = key = null
  }
  function read(recent, thread, channel, search) {
    const params = thread
      ? { op: "thread", threadId: thread }
      : { op: "search_messages", query: search || undefined, channel: channel || undefined }
    const scope = JSON.stringify(params)
    if (key !== scope) {
      clear()
      key = scope
      const current = (page = { messages: null, next: null })
      async function load(after) {
        try {
          const result = await api("work", { ...params, after })
          if (page !== current) return
          const rows = thread ? result.messages : result.messages.reverse()
          current.messages = rows.concat(after ? current.messages || [] : [])
          current.next = result.nextAfter
          refresh(!after)
        } catch (error) {
          if (page === current) notice(error.message)
        }
      }
      current.more = () => {
        const button = text("button", "Load older messages", "quiet load-more")
        button.onclick = () => {
          button.disabled = true
          load(current.next).finally(() => (button.disabled = false))
        }
        return button
      }
      if (thread || search || channel) timer = setTimeout(() => load(), search ? 180 : 0)
      else if (recent.length === 100) {
        current.messages = recent
        current.next = recent[0].id
      }
    }
    return { messages: page.messages || recent, older: page.next ? page.more() : null }
  }
  return { clear, read }
}
