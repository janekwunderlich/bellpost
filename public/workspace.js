const byId = (id) => document.getElementById(id)
const item = (type, className, label) => {
  const el = document.createElement(type)
  if (className) el.className = className
  if (label !== undefined) el.textContent = label
  return el
}

export function icon(id) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
  const use = document.createElementNS(svg.namespaceURI, "use")
  svg.setAttribute("aria-hidden", "true")
  use.setAttribute("href", "#" + id)
  svg.append(use)
  return svg
}

export const displayName = (name) => (name === "@owner" ? "You" : name)
const channelName = (channel) => "#" + channel.name + (channel.private ? " · Private" : "")
const readable = (channel, name) => !channel?.private || channel.members.includes(name)
const writable = (channel, name) =>
  readable(channel, name) && (!channel?.writers.length || channel.writers.includes(name))
const selected = (node) => [...node.querySelectorAll("input:checked")].map((input) => input.value)
const choice = (label, value, checked = false) => {
  const line = item("label", "choice")
  const input = item("input")
  input.type = "checkbox"
  input.value = value
  input.checked = checked
  line.append(input, item("span", "", label))
  return line
}

export function editChannel(state, channel, { show, submit, openChannel, currentChannels }) {
  const name = byId("channel-name")
  const privacy = byId("channel-private")
  const restrict = byId("restrict-posts")
  const members = byId("channel-members")
  const writers = byId("channel-writers")
  const available = state.agents.map((agent) => agent.name)
  name.value = channel?.name || ""
  name.readOnly = !!channel
  privacy.checked = !!channel?.private
  restrict.checked = !!channel?.writers.length
  members
    .querySelector(".choices")
    .replaceChildren(...available.map((agent) => choice(agent, agent, channel?.members.includes(agent))))
  if (!available.length)
    members.querySelector(".choices").append(item("small", "", "Add agents from the sidebar to invite them."))
  const update = (e) => {
    const allowed = privacy.checked ? selected(members) : available
    const previous = e ? selected(writers) : channel?.writers || []
    members.hidden = !privacy.checked
    writers.hidden = !restrict.checked
    byId("channel-scope").classList.toggle("disclosure", !!channel?.private && !privacy.checked)
    byId("channel-scope").textContent = privacy.checked
      ? "Only selected agents can see this channel and its history."
      : "All current and future agents can see this channel and its history."
    writers
      .querySelector(".choices")
      .replaceChildren(...allowed.map((agent) => choice(agent, agent, previous.includes(agent))))
    if (!allowed.length)
      writers
        .querySelector(".choices")
        .append(item("small", "", "Select members before limiting who can post."))
  }
  privacy.onchange = restrict.onchange = members.onchange = update
  update()
  byId("save-channel").textContent = channel ? "Save changes" : "Create channel"
  byId("channel-form").onsubmit = (event) => {
    event.preventDefault()
    const latest = currentChannels().find((c) => c.name === name.value)
    if (!channel && latest) {
      byId("modal-error").textContent =
        "This channel exists. Open it and choose Channel settings to change access."
      name.focus()
      return
    }
    if (channel && JSON.stringify(latest) !== JSON.stringify(channel)) {
      byId("modal-error").textContent = "Channel access changed. Close and reopen settings to review it."
      return
    }
    const post = restrict.checked ? selected(writers) : []
    if (restrict.checked && !post.length) {
      byId("modal-error").textContent = "Select at least one agent who can post, or turn off the limit."
      return
    }
    submit(
      "work",
      {
        op: "channel",
        name: name.value,
        private: privacy.checked,
        members: privacy.checked ? selected(members) : [],
        writers: post,
      },
      () => openChannel(name.value),
    )
  }
  show("channel-form", channel ? "Channel settings" : "Create a channel")
  if (!channel) name.focus()
}

function size(bytes) {
  if (bytes < 1024) return bytes + " B"
  if (bytes < 1048576) return Math.ceil(bytes / 1024) + " KB"
  return (bytes / 1048576).toFixed(1) + " MB"
}

function chip(label, remove) {
  const button = item("button", "chip")
  button.type = "button"
  button.title = "Remove " + label
  button.setAttribute("aria-label", button.title)
  button.append(item("span", "", label), icon("x"))
  button.onclick = remove
  return button
}

async function upload(entry) {
  if (!entry.id) {
    const response = await fetch("/mcp/files", {
      method: "POST",
      mode: "same-origin",
      redirect: "error",
      headers: {
        "X-Filename": encodeURIComponent(entry.file.name),
        "Content-Type": entry.file.type || "application/octet-stream",
      },
      body: entry.file,
      signal: AbortSignal.timeout(300000),
    })
    const result = await response.json().catch(() => ({}))
    if (!response.ok || !result.file?.id) {
      const error = new Error(result.error || "Couldn’t attach " + entry.file.name + ". Try again.")
      error.status = response.status
      throw error
    }
    entry.id = result.file.id
  }
  return entry.id
}

export function compose(state, { message, channel, agent }, { show, submit, sent }) {
  const form = byId("compose-form")
  const recipients = byId("recipients")
  const body = byId("body-text")
  const files = byId("attachments")
  const progress = byId("upload-progress")
  const to = new Set(agent && state.agents.some((a) => a.name === agent && a.enabled) ? [agent] : [])
  let target = channel
  const uploads = []
  let requestId = crypto.randomUUID()
  const edited = () => {
    requestId = crypto.randomUUID()
  }
  form.reset()
  const schema = byId("draft-schema")
  const data = byId("draft-data")
  byId("draft-structured").hidden = !state.schemaNames.length
  schema.replaceChildren(
    new Option("No structured data", ""),
    ...state.schemaNames.map((name) => new Option(name, name)),
  )
  data.hidden = true
  data.oninput = edited
  schema.onchange = () => {
    edited()
    data.hidden = !schema.value
    if (schema.value) data.focus()
  }
  progress.textContent = ""
  byId("reply-preview").hidden = !message
  byId("address").hidden = !!message
  if (message) {
    const others = message.participants.filter((n) => n !== "@owner")
    byId("reply-to").textContent = message.channel
      ? "Reply in #" + message.channel
      : "Reply to " + others.join(", ")
    byId("reply-preview").querySelector("p").textContent = message.text
  }
  function address() {
    const chips = byId("to-chips")
    chips.replaceChildren()
    const details = state.channels.find((c) => c.name === target)
    if (details)
      chips.append(
        chip(channelName(details), () => {
          target = null
          address()
        }),
      )
    for (const name of to)
      chips.append(
        chip(name, () => {
          to.delete(name)
          address()
        }),
      )
    const agents = state.agents.filter((a) => a.enabled && !to.has(a.name))
    recipients.hidden = !!target || to.size >= 7 || (to.size > 0 && !agents.length)
    recipients.replaceChildren(new Option(to.size ? "Add another recipient" : "Choose agents or a channel", ""))
    if (agents.length) {
      const group = item("optgroup")
      group.label = "Agents"
      for (const agent of agents) group.append(new Option(agent.name, agent.name))
      recipients.append(group)
    }
    if (!to.size && state.channels.length) {
      const group = item("optgroup")
      group.label = "Channels"
      for (const channel of state.channels) group.append(new Option(channelName(channel), "#" + channel.name))
      recipients.append(group)
    }
    byId("audience").textContent = details
      ? details.private
        ? "Visible to " + (details.members.join(", ") || "you only")
        : "Visible to all current and future agents."
      : to.size > 1
        ? "All recipients can read each reply."
        : ""
    edited()
  }
  recipients.onchange = () => {
    const value = recipients.value
    if (value.startsWith("#")) target = value.slice(1)
    else if (value) to.add(value)
    address()
    body.focus()
  }
  address()
  const drawFiles = () => {
    byId("draft-files").replaceChildren(
      ...uploads.map((entry, i) =>
        chip(entry.file.name + " · " + size(entry.file.size), () => {
          uploads.splice(i, 1)
          drawFiles()
        }),
      ),
    )
    edited()
  }
  drawFiles()
  const schedule = byId("schedule-options")
  const time = byId("send-at")
  const scheduleButton = byId("schedule-button")
  const toggleSchedule = (active) => {
    schedule.hidden = !active
    scheduleButton.setAttribute("aria-expanded", String(active))
    byId("follow-up").hidden = !message
    byId("send-message").querySelector("span").textContent = active ? "Schedule" : "Send"
    byId("attach").hidden = active
    time.required = active
    if (active) {
      if (!time.value) {
        const later = new Date(Date.now() + 3600000)
        later.setMinutes(later.getMinutes() - later.getTimezoneOffset())
        time.value = later.toISOString().slice(0, 16)
      }
      time.focus()
    }
  }
  toggleSchedule(false)
  scheduleButton.onclick = () => {
    if (uploads.length) {
      byId("modal-error").textContent = "Remove the attachments before scheduling this message."
      return
    }
    byId("modal-error").textContent = ""
    toggleSchedule(schedule.hidden)
  }
  byId("attach").onclick = () => files.click()
  files.onchange = () => {
    byId("modal-error").textContent = ""
    const selected = Array.from(files.files)
    files.value = ""
    if (uploads.length + selected.length > 10 || selected.some((f) => !f.size || f.size > 100 * 1024 * 1024)) {
      byId("modal-error").textContent = "Choose up to 10 nonempty files of 100 MB or less each."
      return
    }
    uploads.push(...selected.map((file) => ({ file })))
    drawFiles()
  }
  body.placeholder = message ? "Write a reply…" : "Write a message…"
  body.oninput = edited
  body.onkeydown = (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.isComposing) {
      e.preventDefault()
      form.requestSubmit()
    }
  }
  form.onsubmit = (event) => {
    event.preventDefault()
    if (!message && !target && !to.size) {
      byId("modal-error").textContent = "Choose a recipient first."
      recipients.focus()
      return
    }
    if (!body.value.trim()) {
      byId("modal-error").textContent = "Write a message before sending."
      body.focus()
      return
    }
    const payload = {
      ...(message ? { threadId: message.threadId } : target ? { channel: target } : { to: [...to] }),
      text: body.value.trim(),
      requestId,
    }
    if (schema.value) {
      try {
        payload.data = JSON.parse(data.value)
        payload.schema = schema.value
      } catch {
        byId("modal-error").textContent = "Enter a JSON object matching " + schema.value + "."
        data.focus()
        return
      }
    }
    if (!schedule.hidden) {
      const whenAt = new Date(time.value).getTime()
      submit(
        "work",
        {
          op: "schedule_message",
          whenAt,
          message: payload,
          ifNoReply: !!message && byId("if-no-reply").checked,
        },
        (result) => sent(null, result.whenAt),
      )
      return
    }
    submit(
      "work",
      async () => {
        const fileIds = []
        try {
          for (const [i, entry] of uploads.entries()) {
            progress.textContent = "Uploading " + (i + 1) + " of " + uploads.length
            fileIds.push(await upload(entry))
          }
        } finally {
          progress.textContent = ""
        }
        return { op: message ? "reply" : "send", ...payload, ...(fileIds.length ? { files: fileIds } : {}) }
      },
      (result) => sent(result.message),
    )
  }
  show("compose-form", message ? "Reply" : "New message")
  if (message || target || to.size) body.focus()
  else recipients.focus()
}

export function showScheduled(scheduled, { show, submit }) {
  const panel = byId("scheduled")
  panel.replaceChildren()
  if (!scheduled.length)
    panel.append(
      item("p", "", "Use the clock in the composer to send a message later or follow up if nobody replies."),
    )
  for (const entry of scheduled) {
    const row = item("div", "scheduled-item")
    const info = item("div", "details")
    const m = entry.message
    const target = m.channel ? "#" + m.channel : m.to?.map(displayName).join(", ") || "Thread reply"
    info.append(item("strong", "", displayName(entry.actor) + " → " + target), item("p", "", m.text))
    info.append(
      item(
        "small",
        "",
        [
          entry.status,
          new Date(entry.whenAt).toLocaleString(),
          entry.ifNoReply ? "If no reply" : "",
          entry.reason,
        ]
          .filter(Boolean)
          .join(" · "),
      ),
    )
    row.append(info)
    if (entry.status === "pending") {
      const cancel = item("button", "danger", "Cancel")
      cancel.onclick = () => submit("work", { op: "cancel_scheduled", id: entry.id })
      row.append(cancel)
    }
    panel.append(row)
  }
  show("scheduled", "Scheduled messages")
}

export function decorateMessage(row, message, groups, { show, submit, reply, paused }) {
  const actions = row.querySelector(".message-actions")
  const files = message.files || []
  if (groups) {
    if (files.length) row.querySelector("p").append(" · " + files.map((f) => f.name).join(", "))
    return
  }
  if (files.length) {
    const chips = item("div", "chips")
    for (const file of files) {
      const link = item("a", "chip")
      link.href = "/mcp/files/" + encodeURIComponent(file.id)
      link.download = file.name
      link.title = "Download " + file.name + " (" + size(file.size) + ")"
      link.append(icon("paperclip"), item("span", "", file.name), item("small", "", size(file.size)))
      chips.append(link)
    }
    actions.before(chips)
  }
  if (message.data !== undefined && (message.data !== null || message.schema)) {
    const details = item("details", "record")
    details.append(
      item("summary", "", message.schema || "Structured data"),
      item("pre", "", JSON.stringify(message.data, null, 2)),
    )
    actions.before(details)
  }
  const react = (emoji) => submit("work", { op: "react", messageId: message.id, emoji })
  row.querySelector(".reply").onclick = () => reply(message)
  const button = row.querySelector(".add-reaction")
  button.hidden = paused
  const reactions = new Map()
  for (const reaction of message.reactions || []) {
    if (!reactions.has(reaction.emoji)) reactions.set(reaction.emoji, [])
    reactions.get(reaction.emoji).push(reaction.actor)
  }
  for (const [emoji, actors] of reactions) {
    const pressed = actors.includes("@owner")
    const pill = item("button", "reaction", emoji + " " + actors.length)
    pill.setAttribute("aria-pressed", String(pressed))
    pill.title = actors.map(displayName).join(", ")
    pill.setAttribute("aria-label", emoji + " · " + pill.title)
    pill.disabled = paused
    pill.onclick = () => react(emoji)
    actions.insertBefore(pill, button)
  }
  button.onclick = () => {
    const picker = byId("emoji-options")
    picker.replaceChildren(
      ...["👍", "❤️", "🎉", "✅", "👀", "🙌", "💡", "🚀", "🤔", "🙏", "🔥", "👏"].map((emoji) => {
        const option = item("button", "quiet", emoji)
        option.setAttribute("aria-pressed", String(reactions.get(emoji)?.includes("@owner") || false))
        option.onclick = () => react(emoji)
        return option
      }),
    )
    show("reaction-picker", "React to message")
    picker.firstChild.focus()
  }
}

export const closedTask = (task) => ["completed", "failed", "cancelled"].includes(task.status)
const statusName = (task) => task.status[0].toUpperCase() + task.status.slice(1)
const taskStatus = (task) => {
  const node = item("span", "task-status", statusName(task))
  node.dataset.status = task.status
  return node
}

function assignees(state, channelName, select, current) {
  const channel = state.channels.find((c) => c.name === channelName)
  const agents = state.agents.filter((a) => a.enabled && writable(channel, a.name))
  select.replaceChildren(new Option("Unassigned", ""), ...agents.map((a) => new Option(a.name, a.name)))
  if (current && agents.some((a) => a.name === current)) select.value = current
}
function taskScope(channel, assigned) {
  if (channel) return "Visible to everyone in #" + channel + "."
  if (assigned) return "Visible to you, the creator and " + assigned + "."
  return "All agents can see and claim this task."
}
export function createTask(state, { show, submit, onTask }) {
  const form = byId("new-task-form")
  const title = byId("task-title")
  const channel = byId("task-channel")
  const assignee = byId("task-assignee")
  const needs = byId("task-needs")
  form.reset()
  channel.replaceChildren(
    new Option("No channel", ""),
    ...state.channels.map((c) => new Option(channelName(c), c.name)),
  )
  const describe = () => {
    byId("task-scope").textContent = taskScope(channel.value, assignee.value)
  }
  channel.onchange = () => {
    assignees(state, channel.value, assignee, assignee.value)
    describe()
  }
  channel.onchange()
  assignee.onchange = describe
  byId("dependencies").hidden = !state.tasks.length
  byId("dependencies").open = false
  needs.replaceChildren(...state.tasks.map((t) => choice(t.title + " · " + statusName(t), t.id)))
  needs.onchange = () => {
    const count = selected(needs).length
    byId("needs-count").textContent = count ? "(" + count + ")" : ""
  }
  needs.onchange()
  form.onsubmit = (event) => {
    event.preventDefault()
    const dependencies = selected(needs)
    if (dependencies.length > 16) {
      byId("modal-error").textContent = "A task can wait for up to 16 other tasks."
      return
    }
    const labels = [
      ...new Set(
        byId("task-labels")
          .value.split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ]
    if (labels.length > 12 || labels.some((s) => s.length > 64)) {
      byId("modal-error").textContent = "Use up to 12 labels, 64 characters each."
      return
    }
    const data = { op: "create_task", title: title.value.trim(), needs: dependencies, labels }
    if (channel.value) data.channel = channel.value
    if (assignee.value) data.assignee = assignee.value
    submit("work", data, onTask)
  }
  show("new-task-form", "New task")
  title.focus()
}

export function showTask(state, task, { show, submit }) {
  const update = (action, data = {}) => submit("work", { op: "update_task", id: task.id, action, ...data })
  const resolve = (action, label) => {
    const form = byId("resolve-task")
    const note = byId("task-note")
    note.value = ""
    note.maxLength = action === "block" ? 2000 : 4000
    byId("resolve-title").textContent = task.title
    byId("resolve-label").textContent = action === "block" ? "Reason (optional)" : "Result (optional)"
    byId("task-confirm").textContent = label
    byId("task-back").onclick = () => showTask(state, task, { show, submit })
    form.onsubmit = (e) => {
      e.preventDefault()
      const text = note.value.trim()
      update(action, text ? { [action === "block" ? "reason" : "result"]: text } : {})
    }
    show("resolve-task", label + " task")
    note.focus()
  }
  const actions = byId("task-actions")
  const assign = byId("task-assign")
  const assignee = byId("assign-to")
  const requires = byId("task-requires")
  byId("task-state").replaceChildren(
    taskStatus(task),
    item(
      "small",
      "",
      [task.channel && "#" + task.channel, task.assignee || "Unassigned", ...(task.labels || [])]
        .filter(Boolean)
        .join(" · "),
    ),
  )
  byId("task-subject").textContent = task.title
  const claim = task.holder
    ? "Claimed by " +
      task.holder +
      (task.expiresAt ? " until " + new Date(task.expiresAt).toLocaleTimeString() : "")
    : ""
  byId("task-history").textContent = [claim, task.reason, task.result].filter(Boolean).join("\n")
  requires.replaceChildren()
  if (task.needs.length) {
    requires.append(item("strong", "", "Depends on"))
    for (const id of task.needs) {
      const dependency = state.tasks.find((t) => t.id === id)
      const line = item(
        "small",
        "",
        dependency ? statusName(dependency) + " · " + dependency.title : "Task " + id,
      )
      requires.append(line)
    }
  }
  assign.hidden = closedTask(task)
  assignees(state, task.channel, assignee, task.assignee)
  assignee.onchange = () => {
    byId("assign-impact").textContent =
      (task.holder ? "Assigning releases the current claim. " : "") + taskScope(task.channel, assignee.value)
  }
  assignee.onchange()
  assign.onsubmit = (e) => {
    e.preventDefault()
    update("assign", { assignee: assignee.value || null })
  }
  actions.replaceChildren()
  const button = (action, label, style = "") => {
    const control = item("button", style, label)
    control.onclick = () => (["block", "complete"].includes(action) ? resolve(action, label) : update(action))
    actions.append(control)
  }
  if (closedTask(task)) button("reopen", "Reopen", "primary")
  else {
    button("cancel", "Cancel task", "danger")
    if (task.status === "blocked") button("unblock", "Unblock", "primary")
    else {
      button("block", "Block")
      if (["ready", "claimed"].includes(task.status)) button("complete", "Complete", "primary")
    }
  }
  show("task-detail", "Task details")
}

export function renderTasks(state, closed, search, { show, submit, reset }) {
  const visible = state.tasks.filter(
    (task) =>
      closedTask(task) === closed &&
      [
        task.title,
        task.assignee,
        task.holder,
        task.channel,
        task.result,
        task.reason,
        task.status,
        ...(task.labels || []),
      ].some((field) => field?.toLowerCase().includes(search)),
  )
  const list = byId("task-list")
  const focus = document.activeElement.closest(".task-row")?.dataset.id
  let refocus
  const rows = visible.map((task) => {
    const row = item("button", "task-row quiet")
    row.dataset.id = task.id
    if (focus === task.id) refocus = row
    const name = task.holder || task.assignee || "Unassigned"
    const details = item("span", "details")
    const depends = task.needs.length && task.status === "waiting" ? "Waiting on " + task.needs.length : ""
    const description = [name, task.channel ? "#" + task.channel : "", depends, ...(task.labels || [])]
      .filter(Boolean)
      .join(" · ")
    details.append(item("strong", "", task.title), item("small", "", description))
    row.append(taskStatus(task), details, icon("next"))
    row.onclick = () => showTask(state, task, { show, submit })
    return row
  })
  list.replaceChildren(...rows)
  if (reset) list.scrollTop = 0
  refocus?.focus({ preventScroll: true })
  list.hidden = !rows.length
  byId("open-tasks").setAttribute("aria-pressed", String(!closed))
  byId("closed-tasks").setAttribute("aria-pressed", String(closed))
  const open = state.tasks.filter((t) => !closedTask(t)).length
  byId("summary").textContent = open + " open · " + (state.tasks.length - open) + " closed"
  return rows.length
}
