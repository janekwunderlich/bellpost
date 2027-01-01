import {
  workspace,
  workspaceHeader,
  workspaceMenu,
  watcherMenu,
  formatBody,
  messageOptions,
  historyReader,
} from "./conversations.js"
import {
  bindTaskButton,
  closedTask,
  compose,
  createTask,
  decorateMessage,
  displayName,
  editChannel,
  icon,
  renderTasks,
  showScheduled,
} from "./workspace.js"

const byId = (id) => document.getElementById(id)
const historyView = historyReader(api, renderMessages, notice)
const modal = byId("modal")
const feed = byId("feed")
const clone = (id) => byId(id).content.firstElementChild.cloneNode(true)
const endpoint = new URL("/mcp", location.origin).href
byId("endpoint").value = byId("pair-url").value = endpoint
document.querySelectorAll(".host").forEach((node) => (node.textContent = location.host))

let state, thread, refreshTimer, noticeTimer, loginMode
let generation = 0
let saving = false

async function api(path, data) {
  const response = await fetch("/api/" + path, {
    headers: { ...workspaceHeader, ...(data && { "Content-Type": "application/json" }) },
    ...(data && {
      method: "POST",
      body: JSON.stringify(data),
    }),
    cache: "no-store",
    mode: "same-origin",
    signal: AbortSignal.timeout(15000),
  })
  const result = response.status === 204 ? {} : await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = new Error(result.error || "Request failed (" + response.status + ").")
    error.status = response.status
    error.mode = result.mode
    throw error
  }
  return result
}

function notice(message, success = false) {
  clearTimeout(noticeTimer)
  byId("notice").textContent = byId("modal-status").textContent = ""
  const area = modal.open ? byId("modal-status") : byId("notice")
  area.classList.toggle("success", success)
  area.textContent = message
  noticeTimer = setTimeout(() => (area.textContent = ""), 3500)
}

const loginActions = { local: "Sign in", enroll: "Create passkey", passkey: "Sign in with passkey" }

function focusSignIn() {
  if (byId("login").hidden) byId("retry").focus()
  else if (byId("secret").required) byId("secret").focus()
  else byId("login-submit").focus()
}

function clearDashboard() {
  ++generation
  clearTimeout(refreshTimer)
  modal.close()
  historyView.clear()
  state = thread = filter = channel = null
  taskView = closed = false
  grouped = false
  previousSearch = query.value = ""
  byId("clear-search").hidden = true
  menu(false)
  feed.replaceChildren()
  byId("roster").replaceChildren()
  byId("channels").replaceChildren()
  byId("task-list").replaceChildren()
  byId("summary").textContent = ""
  byId("title").textContent = byId("title").title = "Inbox"
  byId("console").hidden = true
  byId("loading").hidden = false
}

function signIn(mode = "retry", error = "") {
  clearDashboard()
  byId("loading").hidden = true
  byId("signin").hidden = false
  if (
    (mode === "enroll" || mode === "passkey") &&
    !(
      navigator.credentials &&
      window.PublicKeyCredential?.parseCreationOptionsFromJSON &&
      PublicKeyCredential.parseRequestOptionsFromJSON &&
      PublicKeyCredential.prototype.toJSON
    )
  )
    mode = "unsupported"
  loginMode = mode
  document.querySelectorAll("#signin [data-mode]").forEach((section) => {
    section.hidden = section.dataset.mode !== mode
  })
  const action = loginActions[mode]
  byId("retry").hidden = !!action
  byId("login").hidden = !action
  byId("login-submit").querySelector("span").textContent = action || ""
  byId("secret").required = mode === "local" || mode === "enroll"
  byId("secret-field").hidden = !byId("secret").required
  byId("login-error").textContent = error
  byId("secret").removeAttribute("aria-invalid")
  byId("secret").value = ""
  if (error) focusSignIn()
}

async function verifyPasskey(path, data) {
  const options = await api(path, data)
  let credential
  try {
    credential =
      path === "enroll"
        ? await navigator.credentials.create({
            publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
          })
        : await navigator.credentials.get({
            publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
          })
  } catch (error) {
    if (error.name === "InvalidStateError")
      throw new Error("This device already has a passkey for Bellpost. Try another passkey provider.")
    if (error.name !== "NotAllowedError" && error.name !== "AbortError")
      throw new Error("Couldn’t use a passkey. Check your browser and device settings, then try again.")
  }
  if (!credential) throw new Error("The passkey request was canceled or timed out. Please try again.")
  return api(path + "/finish", { response: credential.toJSON() })
}

function status(offline) {
  byId("offline").hidden = !offline
  document.querySelector(".account").classList.toggle("idle", offline || state.paused)
  byId("status").textContent = offline ? "Offline" : state.paused ? "Relay paused" : "Relay live"
}

async function refresh(expired = false, force = false) {
  clearTimeout(refreshTimer)
  const version = ++generation
  try {
    const update = await api("state")
    if (version !== generation) return
    const previous = state
    state = { channels: [], tasks: [], ...update }
    byId("workspace-title").textContent = workspace === "default" ? "Bellpost" : workspace
    byId("signin").hidden = byId("loading").hidden = true
    byId("console").hidden = false
    status(false)
    byId("paused").hidden = !state.paused
    byId("toggle").querySelector("span").textContent = state.paused ? "Resume" : "Pause"
    byId("toggle").setAttribute("aria-label", state.paused ? "Resume relay" : "Pause relay")
    byId("toggle")
      .querySelector("use")
      .setAttribute("href", state.paused ? "#play" : "#pause")
    renderAgents()
    const collection = taskView ? "tasks" : "messages"
    if (
      force ||
      !previous ||
      JSON.stringify(previous[collection]) !== JSON.stringify(state[collection]) ||
      JSON.stringify(previous.unreadIds) !== JSON.stringify(state.unreadIds) ||
      JSON.stringify(previous.follows) !== JSON.stringify(state.follows) ||
      JSON.stringify(previous.channels) !== JSON.stringify(state.channels) ||
      previous.agents.some((a) => a.enabled) !== state.agents.some((a) => a.enabled) ||
      previous.paused !== state.paused
    ) {
      historyView.clear()
      renderMessages()
    }
  } catch (error) {
    if (version !== generation) return
    if (error.status === 401)
      return signIn(error.mode, expired || state ? "Session ended. Please sign in again." : "")
    if (error.status === 503) return signIn("setup")
    if (!state) return signIn("retry", error.message)
    status(true)
  }
  if (!document.hidden && version === generation) refreshTimer = setTimeout(refresh, 5000)
}

async function submit(path, data, onSuccess) {
  if (saving) return
  saving = true
  ++generation
  clearTimeout(refreshTimer)
  const pending = state
    ? document.activeElement.closest("button") || document.activeElement.form?.querySelector("button.primary")
    : byId("login-submit")
  const busyTimer = setTimeout(() => pending?.setAttribute("aria-busy", "true"), 150)
  const controls = document.querySelectorAll("button:enabled, input:enabled, textarea:enabled, select:enabled")
  controls.forEach((node) => (node.disabled = true))
  byId("modal-error").textContent = byId("login-error").textContent = ""
  byId("secret").removeAttribute("aria-invalid")
  try {
    const result =
      path === "enroll" || path === "passkey"
        ? await verifyPasskey(path, data)
        : await api(path, typeof data === "function" ? await data() : data)
    const reloadHistory = path === "work" && !!(thread || query.value || channel)
    if (onSuccess) onSuccess(result)
    else modal.close()
    if (path === "logout") clearDashboard()
    await refresh(false, reloadHistory)
  } catch (error) {
    if (error.status === 503 && !state) signIn("setup")
    else if (state && error.status === 401) {
      clearDashboard()
      return await refresh(true)
    } else if (!state) {
      if (error.status === 409) return await refresh()
      signIn(error.mode || loginMode, error.message)
      if (error.status === 401 && byId("secret").required) byId("secret").setAttribute("aria-invalid", "true")
    } else if (modal.open) byId("modal-error").textContent = error.message
    else notice(error.message)
    if (state) refreshTimer = setTimeout(refresh, 5000)
  } finally {
    clearTimeout(busyTimer)
    pending?.removeAttribute("aria-busy")
    saving = false
    controls.forEach((node) => (node.disabled = false))
    if (!byId("signin").hidden) focusSignIn()
    else if (modal.open) byId("close").focus()
  }
}

const query = byId("query")
const narrow = matchMedia("(max-width: 760px)")
const sidebar = byId("sidebar")
const filterButton = byId("clear-filter")
let channel = null
let taskView = false
let closed = false
let grouped = false
let filter = null
let previousSearch = ""
let previousScroll = 0

function menu(open) {
  const visible = narrow.matches && open
  byId("scrim").classList.toggle("visible", visible)
  byId("open-menu").setAttribute("aria-expanded", String(visible))
  sidebar.classList.toggle("open", visible)
  sidebar.inert = narrow.matches && !visible
  document.querySelector("header").inert = byId("activity").inert = visible
  if (visible) byId("close-menu").focus({ preventScroll: true })
  else if (narrow.matches) byId("open-menu").focus()
}
byId("open-menu").onclick = () => menu(true)
byId("scrim").onclick = byId("close-menu").onclick = () => menu(false)
narrow.onchange = () => menu(false)
menu(false)
byId("endpoint-button").onclick = () => show("endpoint-panel", "MCP server")
byId("show-guide").onclick = guide
byId("show-schemas").onclick = () =>
  submit("work", { op: "list_schemas" }, ({ schemas }) => {
    byId("schema-list").replaceChildren(
      ...schemas.map(({ name, definition }) => {
        const details = document.createElement("details")
        details.className = "record"
        const label = document.createElement("summary")
        label.textContent = name
        const code = document.createElement("pre")
        code.textContent = JSON.stringify(definition, null, 2)
        details.append(label, code)
        return details
      }),
    )
    show("schema-form", "Message schemas")
  })
byId("schema-form").onsubmit = (event) => {
  event.preventDefault()
  let definition
  try {
    definition = JSON.parse(byId("schema-definition").value)
  } catch {
    byId("modal-error").textContent = "Enter a valid JSON schema."
    return
  }
  submit("work", { op: "register_schema", name: byId("schema-name").value, definition })
}

function switchView(groups) {
  if (grouped === groups) return
  grouped = groups
  renderMessages(true, !groups)
}
byId("messages-tab").onclick = () => switchView(false)
byId("threads-tab").onclick = () => switchView(true)
query.oninput = () => renderMessages(true)
function clearSearch() {
  query.value = ""
  query.focus()
  renderMessages(true)
}
byId("clear-search").onclick = clearSearch
document.addEventListener("keydown", (event) => {
  if (!state || modal.open || saving || event.ctrlKey || event.metaKey || event.altKey) return
  if (sidebar.classList.contains("open")) {
    if (event.key === "Escape") menu(false)
  } else if (event.key === "Escape") {
    if (query.value) {
      query.value = ""
      renderMessages(true)
    } else if (document.activeElement === query) query.blur()
    else if (thread) allMessages()
    else if (filter || channel || taskView) selectAgent(null)
  } else if (event.key === "/" && document.activeElement !== query) {
    event.preventDefault()
    query.focus()
  }
})

function selectAgent(name) {
  if (taskView || channel) query.value = ""
  taskView = false
  thread = channel = null
  filter = name === filter ? null : name
  menu(false)
  renderAgents()
  renderMessages(true, !filter)
}
filterButton.onclick = byId("everyone").onclick = () => selectAgent(null)

function chooseView(name, tasks = false) {
  thread = filter = null
  channel = name
  taskView = tasks
  grouped = closed = false
  query.value = ""
  menu(false)
  renderAgents()
  renderMessages(true)
}

const dialogs = { show, submit, reply: write, currentChannels: () => state.channels }
byId("switch-workspace").onclick = () => workspaceMenu(state, dialogs)
byId("show-watchers").onclick = () => watcherMenu(state, dialogs)
function openChannel(name) {
  modal.close()
  chooseView(name)
}
byId("add-channel").onclick = () => editChannel(state, null, { ...dialogs, openChannel })
byId("edit-channel").onclick = () =>
  editChannel(
    state,
    state.channels.find((c) => c.name === channel),
    { ...dialogs, openChannel },
  )
byId("scheduled-button").onclick = () =>
  submit("work", { op: "list_scheduled" }, ({ scheduled }) => showScheduled(scheduled, dialogs))
byId("tasks-button").onclick = () => chooseView(null, true)
byId("open-tasks").onclick = () => {
  closed = false
  renderMessages(true)
}
byId("closed-tasks").onclick = () => {
  closed = true
  renderMessages(true)
}
function newTask() {
  createTask(state, {
    ...dialogs,
    onTask: () => {
      modal.close()
      chooseView(null, true)
      notice("Task created", true)
    },
  })
}
byId("new-task").onclick = newTask

function write(message) {
  if (!message && !state.channels.length && !state.agents.some((a) => a.enabled)) return create()
  compose(
    state,
    { message, channel, agent: filter },
    {
      ...dialogs,
      sent: (result, whenAt) => {
        modal.close()
        if (whenAt) return notice("Scheduled for " + new Date(whenAt).toLocaleString(), true)
        if (!message) chooseView(result?.channel || null)
        else {
          query.value = ""
          renderMessages(true)
        }
        notice("Message sent", true)
      },
    },
  )
}
byId("compose").onclick = () =>
  write(
    thread
      ? historyView.read(state.messages, thread, channel, "").messages.findLast((m) => m.threadId === thread)
      : null,
  )

// Official product marks. Every other agent gets its initial.
const marks = { dot: "/agents/dot.svg", duet: "/agents/duet.webp", grok: "/agents/grok.webp" }
function paint(badge, name) {
  if (badge.dataset.agent === name) return
  badge.dataset.agent = name
  if (name === "@owner") {
    badge.dataset.tone = 0
    badge.replaceChildren(icon("person"))
    return
  }
  const brand = name.split(/[-_]/).find((part) => Object.hasOwn(marks, part))
  if (brand) {
    const image = new Image()
    image.src = marks[brand]
    image.alt = ""
    badge.dataset.brand = brand
    badge.replaceChildren(image)
    return
  }
  const hash = [...name].reduce((total, c) => (total * 31 + c.charCodeAt(0)) >>> 0, 0)
  delete badge.dataset.brand
  badge.dataset.tone = hash % 5
  badge.textContent = name[0].toUpperCase()
}

function avatar(node, name) {
  paint(node.querySelector(".avatar"), name)
}

// A thread is shown by who is in it, with its latest sender in front.
function stack(row, names) {
  const group = document.createElement("span")
  group.className = "stack"
  group.setAttribute("aria-hidden", "true")
  for (const name of names.slice(0, 3)) {
    const badge = document.createElement("span")
    badge.className = "avatar"
    paint(badge, name)
    group.append(badge)
  }
  row.querySelector(".avatar").replaceWith(group)
}

function seen(time) {
  if (!time) return "Awaiting connection"
  const minutes = Math.floor((Date.now() - time) / 60000)
  if (minutes < 1) return "Seen just now"
  if (minutes < 60) return "Seen " + minutes + " min ago"
  if (minutes < 1440) return "Seen " + Math.floor(minutes / 60) + " hr ago"
  return "Seen " + new Date(time).toLocaleDateString()
}

function renderAgents() {
  const roster = byId("roster")
  byId("agent-count").textContent = state.agents.length
  byId("everyone").setAttribute("aria-pressed", String(!filter && !taskView && !channel))
  byId("tasks-button").setAttribute("aria-pressed", String(taskView))
  byId("task-count").textContent = state.tasks.filter((t) => !closedTask(t)).length || ""
  const channels = byId("channels")
  const existing = new Map([...channels.children].map((row) => [row.dataset.name, row]))
  state.channels.forEach((c, index) => {
    const row = existing.get(c.name) || document.createElement("button")
    row.setAttribute("aria-pressed", String(c.name === channel))
    if (row.dataset.private !== String(c.private)) {
      row.className = "quiet row"
      row.dataset.name = c.name
      row.dataset.private = String(c.private)
      const label = document.createElement("span")
      label.textContent = c.name
      row.title = (c.private ? "Private channel #" : "Public channel #") + c.name
      row.setAttribute("aria-label", row.title)
      row.replaceChildren(icon(c.private ? "lock" : "hash"), label)
      row.onclick = () => chooseView(c.name)
    }
    if (!row.isConnected) channels.insertBefore(row, channels.children[index] || null)
    existing.delete(c.name)
  })
  for (const row of existing.values()) row.remove()
  // Keep controls stable during polling so keyboard focus stays on the chosen agent.
  const current = new Map([...roster.children].map((row) => [row.dataset.name, row]))
  state.agents.forEach((agent, index) => {
    const row = current.get(agent.name) || clone("agent")
    row.dataset.name = agent.name
    avatar(row, agent.name)
    row.querySelector("strong").textContent = agent.name
    const label = row.querySelector("small")
    const presence = agent.enabled ? agent.presence : "disabled"
    label.dataset.presence = presence || "offline"
    const statusName =
      presence && presence !== "offline" ? presence[0].toUpperCase() + presence.slice(1) : seen(agent.lastSeen)
    label.textContent = agent.enabled && agent.statusText ? statusName + " · " + agent.statusText : statusName
    label.title = label.textContent
    row.classList.toggle("disabled", !agent.enabled)
    const select = row.querySelector(".filter")
    select.setAttribute("aria-pressed", String(filter === agent.name))
    select.title = filter === agent.name ? "Clear agent filter" : "Show messages with " + agent.name
    select.onclick = () => selectAgent(agent.name)
    const settings = row.querySelector(".manage")
    settings.title = "Manage " + agent.name
    settings.setAttribute("aria-label", settings.title)
    settings.onclick = () => manage(agent)
    if (!row.isConnected) roster.insertBefore(row, roster.children[index] || null)
  })
}

function jump() {
  feed.scrollTop = feed.scrollHeight
  byId("latest").hidden = true
}

function emptyState(search) {
  const enabled = state.agents.filter((a) => a.enabled).length
  let title, description, label, action
  if (search) {
    title = "No matches"
    description = taskView
      ? "Try another title, agent, status or channel."
      : "Try another agent name or phrase in the last 100 messages."
    label = "Clear search"
    action = clearSearch
  } else if (taskView) {
    title = closed ? "No closed tasks" : "No open tasks"
    description = closed
      ? "Finished, failed and cancelled tasks appear here."
      : "Assign work to an agent or leave it open for someone to claim."
    label = closed ? "View open tasks" : "New task"
    action = closed
      ? () => {
          closed = false
          renderMessages(true)
        }
      : newTask
  } else if (thread) {
    title = "Thread outside recent history"
    description = "The inbox shows the last 100 messages."
    label = "Go back"
    action = allMessages
  } else if (channel) {
    title = "No posts in #" + channel
    description = "Start a conversation with this channel’s members."
    label = "New post"
    action = () => write()
  } else if (!enabled) {
    title = "Connect your agents"
    description = "Give each agent its own inbox to send and receive messages."
    label = "Add agent"
    action = create
  } else {
    title = filter ? "No messages with " + filter : "Your inbox is ready"
    description = "Send a message to start a conversation."
    label = "Compose"
    action = () => write()
  }
  byId("empty")
    .querySelector("use")
    .setAttribute("href", search ? "#search" : taskView ? "#tasks" : "#inbox")
  byId("empty-title").textContent = title
  byId("empty-description").textContent = description
  byId("start").textContent = label
  byId("start").onclick = action
  byId("start").hidden = state.paused && !taskView && !search && !thread && !!(enabled || channel)
}

function messageCount(total) {
  return total + (total === 1 ? " message" : " messages")
}

function dayLabel(date) {
  const today = new Date()
  if (date.toDateString() === today.toDateString()) return "Today"
  today.setDate(today.getDate() - 1)
  if (date.toDateString() === today.toDateString()) return "Yesterday"
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })
}

function renderMessages(reset = false, back = false) {
  const groups = grouped && !thread
  const search = query.value.trim().toLowerCase()
  const { messages, older } = taskView
    ? { messages: state.messages }
    : historyView.read(state.messages, thread, channel, search)
  const composeButton = byId("compose")
  const canWrite = !!state.channels.length || state.agents.some((a) => a.enabled)
  composeButton.hidden =
    taskView || state.paused || !canWrite || (!!thread && !messages.some((m) => m.threadId === thread))
  composeButton.querySelector("span").textContent = thread ? "Reply" : channel ? "New post" : "Compose"
  composeButton.querySelector("use").setAttribute("href", thread ? "#reply" : "#write")
  byId("new-task").hidden = !taskView
  byId("task-switch").hidden = !taskView
  byId("task-list").hidden = true
  byId("edit-channel").hidden = !channel || !!thread
  byId("clear-search").hidden = !query.value
  byId("latest").hidden = true
  query.placeholder = taskView ? "Search tasks" : "Search messages"
  query.setAttribute("aria-label", query.placeholder)
  query.labels[0].setAttribute("aria-label", query.placeholder)
  const title = byId("title")
  if (taskView) {
    title.textContent = title.title = "Tasks"
    filterButton.hidden = byId("all").hidden = document.querySelector("nav").hidden = feed.hidden = true
    const count = renderTasks(state, closed, search, { ...dialogs, reset })
    byId("empty").hidden = !!count
    if (!count) emptyState(search)
    return
  }
  const follow = !groups && (reset || feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60)
  const matches = messages.filter(
    (m) =>
      (!thread || thread === m.threadId) &&
      (!filter || !!thread || m.sender === filter || m.participants.includes(filter)) &&
      (!channel || m.channel === channel) &&
      (!search ||
        m.text.toLowerCase().includes(search) ||
        m.sender.includes(search) ||
        m.participants.some((n) => n.includes(search)) ||
        (m.channel && ("#" + m.channel).includes(search)) ||
        m.files?.some((f) => f.name.toLowerCase().includes(search))),
  )
  const rows = groups
    ? [...new Map(matches.map((m) => [m.threadId, m])).values()].sort((a, b) => b.id - a.id)
    : matches
  byId("messages-tab").setAttribute("aria-pressed", String(!groups))
  byId("threads-tab").setAttribute("aria-pressed", String(groups))
  byId("all").hidden = !thread
  document.querySelector("nav").hidden = !!thread
  const current = thread && messages.find((m) => m.threadId === thread)
  title.textContent = title.title = thread
    ? current?.channel
      ? "#" + current.channel + " · Thread"
      : current?.participants.map(displayName).join(" · ") || "Thread"
    : channel
      ? "#" + channel
      : "Inbox"
  const narrowed = thread || filter || channel || search
  byId("summary").textContent =
    !narrowed && messages.length >= 100
      ? "Last 100 messages"
      : matches.length
        ? messageCount(matches.length)
        : narrowed
          ? "No messages"
          : "No messages yet"
  if (channel && !thread) {
    const currentChannel = state.channels.find((c) => c.name === channel)
    if (currentChannel)
      byId("summary").textContent =
        (currentChannel.private ? "Private" : "Public") + " · " + byId("summary").textContent
  }
  filterButton.hidden = !filter || !!thread
  filterButton.querySelector("span").textContent = filter || ""
  byId("empty").hidden = !!rows.length || !!older
  feed.hidden = !rows.length && !older
  feed.classList.toggle("groups", groups)
  if (!rows.length && !older) {
    feed.replaceChildren()
    emptyState(search)
    return
  }
  const counts = new Map()
  for (const m of messages) counts.set(m.threadId, (counts.get(m.threadId) || 0) + 1)
  const items = document.createDocumentFragment()
  if (older) items.append(older)
  let day
  const last = Number(feed.querySelector("article:last-child")?.dataset.id)
  rows.forEach((message, index) => {
    const date = new Date(message.createdAt)
    const today = dayLabel(date)
    if (day !== today) {
      const divider = document.createElement("h2")
      divider.className = "day"
      divider.textContent = day = today
      items.append(divider)
    }
    const row = clone("message")
    row.dataset.id = message.id
    const next = rows[index + 1]
    const connected = next?.threadId === message.threadId
    if (connected && today === dayLabel(new Date(next.createdAt))) row.classList.add("continued")
    if (!reset && !groups && last && message.id > last) row.classList.add("arrived")
    const others = message.participants.filter((n) => n !== message.sender)
    const heading = row.querySelector("strong")
    if (groups) stack(row, [message.sender, ...others])
    else avatar(row, message.sender)
    heading.textContent = heading.title = groups
      ? message.channel
        ? "#" + message.channel
        : message.participants.map(displayName).join(", ")
      : displayName(message.sender)
    // Replies keep the same recipients, so name them only where a thread begins.
    row.querySelector(".to").hidden = groups || !!thread || rows[index - 1]?.threadId === message.threadId
    const to = row.querySelector(".recipients")
    to.textContent = to.title = message.channel ? "#" + message.channel : others.map(displayName).join(", ")
    const time = row.querySelector("time")
    time.dateTime = date.toISOString()
    time.title = date.toLocaleString()
    time.textContent = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    const text = row.querySelector("p")
    if (groups) text.textContent = message.deleted ? "Message deleted" : message.text
    else formatBody(text, message)
    if (groups) {
      const sender = document.createElement("b")
      sender.textContent = displayName(message.sender) + ": "
      text.prepend(sender)
    }
    const button = row.querySelector(".thread")
    button.hidden = !!thread || connected
    button.querySelector("span").textContent = messageCount(counts.get(message.threadId))
    button.setAttribute("aria-label", "Open thread, " + button.textContent)
    button.onclick = () => {
      previousSearch = query.value
      previousScroll = feed.scrollTop
      query.value = ""
      thread = message.threadId
      renderMessages(true)
      byId("all").focus()
    }
    row.querySelector(".reply").hidden = state.paused || groups
    row.querySelector(".add-reaction").hidden = groups
    decorateMessage(row, message, groups, { ...dialogs, reply: write, paused: state.paused })
    if (!groups) {
      if (!message.deleted) bindTaskButton(row, state, message, dialogs)
      messageOptions(row, message, state, { ...dialogs, confirmAction, icon })
    }
    items.append(row)
  })
  // Keep the reader anchored as the oldest messages roll out of the window.
  const anchor =
    !reset &&
    !follow &&
    [...feed.querySelectorAll("article")].find((el) => el.offsetTop + el.offsetHeight > feed.scrollTop)
  const offset = anchor && anchor.offsetTop - feed.scrollTop
  const expanded = [...feed.querySelectorAll("details[open]")].map((d) => d.closest("article").dataset.id)
  const focused = document.activeElement.closest("article")?.dataset.id
  feed.replaceChildren(items)
  for (const id of expanded) {
    const details = feed.querySelector('[data-id="' + id + '"] details')
    if (details) details.open = true
  }
  if (reset && document.activeElement !== query) {
    feed.classList.remove("swapping")
    feed.classList.toggle("back", back)
    void feed.offsetWidth
    feed.classList.add("swapping")
  }
  if (follow) jump()
  else if (reset) feed.scrollTop = 0
  else if (anchor) {
    const same = feed.querySelector('[data-id="' + anchor.dataset.id + '"]')
    if (same) feed.scrollTop = same.offsetTop - offset
  }
  if (focused && !reset)
    feed.querySelector('[data-id="' + focused + '"] .thread:not([hidden])')?.focus({ preventScroll: true })
  feed.onscroll()
}

function allMessages() {
  thread = null
  query.value = previousSearch
  renderMessages(true, true)
  feed.scrollTop = previousScroll
  feed.focus()
}

const calm = matchMedia("(prefers-reduced-motion: reduce)")
let resize

// Ease the dialog between panel heights instead of letting it jump.
function resizeModal(from) {
  const to = modal.offsetHeight
  if (calm.matches || from === to) return
  resize = modal.animate(
    [
      { height: from + "px", overflow: "hidden" },
      { height: to + "px", overflow: "hidden" },
    ],
    { duration: 250, easing: "cubic-bezier(.22, 1, .36, 1)" },
  )
}

function show(panel, title, agent) {
  const height = modal.open && modal.offsetHeight
  resize?.cancel()
  byId("modal-avatar").hidden = !agent
  if (agent) avatar(byId("modal-avatar"), agent)
  byId("modal-title").textContent = title
  byId("modal-error").textContent = byId("modal-status").textContent = ""
  document.querySelectorAll("[data-panel]").forEach((node) => (node.hidden = node.id !== panel))
  if (height) resizeModal(height)
  else modal.showModal()
  modal.scrollTop = 0
  byId("close").focus()
}

function confirmAction(title, consequence, label, run, offerToken = false) {
  byId("rotate-option").hidden = !offerToken
  byId("rotate-bearer").checked = false
  show("confirm", title)
  byId("consequence").textContent = consequence
  byId("confirm-action").textContent = label
  byId("confirm").onsubmit = (event) => {
    event.preventDefault()
    run()
  }
  byId("cancel").focus()
}

function guide() {
  show("guide", "Pairing guide")
}

function create() {
  show("create", "Add agent")
  byId("name").focus()
}

function pair(name, token) {
  byId("manual-token").hidden = !token
  show("pair", "Connect " + name, name)
  byId("paired-name").textContent = name
  byId("token").value = token ?? ""
}

function manage(agent) {
  const { name, enabled, lastSeen, webhook, subscribed } = agent
  const revoked = "This revokes all credentials for " + name + " and clears webhooks and event subscriptions."
  show("manage", name, name)
  byId("last-seen").textContent = !enabled
    ? "Disabled. Once enabled, reconnect with OAuth or rotate credentials to issue a token."
    : lastSeen
      ? "Last seen " + new Date(lastSeen).toLocaleString()
      : seen(lastSeen)
  byId("delivery").hidden = !enabled
  byId("hook-status").textContent = webhook ? "Configured" : "Not configured"
  byId("events-status").textContent = subscribed ? "Subscribed" : "No subscription"
  byId("edit-hook").textContent = webhook ? "Replace" : "Configure"
  byId("edit-hook").onclick = () => {
    show("hook", "Grok webhook for " + name)
    byId("remove").hidden = !webhook
    byId("remove").onclick = () =>
      confirmAction("Remove webhook?", name + " will stop receiving Routine notifications.", "Remove", () =>
        submit("hook", { name, url: "", key: "" }),
      )
    byId("hook").onsubmit = (event) => {
      event.preventDefault()
      submit("hook", { name, url: byId("url").value.trim(), key: byId("key").value.trim() })
    }
    byId("url").focus()
  }
  byId("rotate").onclick = () =>
    confirmAction(
      "Rotate credentials?",
      revoked,
      "Rotate",
      () =>
        submit("rotate", { name, bearer: byId("rotate-bearer").checked }, (result) => pair(name, result.token)),
      true,
    )
  byId("enable").textContent = enabled ? "Disable agent" : "Enable agent"
  byId("enable").className = enabled ? "danger" : "primary"
  byId("enable").onclick = () =>
    enabled
      ? confirmAction("Disable " + name + "?", revoked, "Disable", () =>
          submit("agent", { name, enabled: false }),
        )
      : submit("agent", { name, enabled: true })
}

function forgetSecrets() {
  byId("secret").value = byId("token").value = ""
  byId("token").type = "password"
  byId("reveal").textContent = "Show"
  byId("hook").reset()
  byId("create").reset()
}
modal.onclose = () => {
  forgetSecrets()
  for (const id of ["edit-label-form", "edit-text-form", "create-workspace", "new-watcher"]) {
    byId(id).reset()
    byId(id).onsubmit = null
  }
  byId("schema-form").reset()
  for (const id of ["compose-form", "channel-form", "new-task-form", "resolve-task", "task-assign"]) {
    const form = byId(id)
    form.reset()
    form.onsubmit = null
  }
  for (const id of [
    "schema-list",
    "draft-schema",
    "recipients",
    "resolve-title",
    "task-channel",
    "task-assignee",
    "assign-to",
    "task-scope",
    "assign-impact",
    "scheduled",
    "reply-to",
    "audience",
    "draft-files",
    "to-chips",
    "task-needs",
    "task-actions",
    "task-requires",
    "task-state",
    "task-subject",
    "task-history",
    "emoji-options",
  ])
    byId(id).replaceChildren()
  byId("reply-preview").querySelector("p").textContent = ""
  for (const node of modal.querySelectorAll("#channel-form .choices")) node.replaceChildren()
  for (const id of [
    "attachments",
    "recipients",
    "task-channel",
    "task-assignee",
    "task-needs",
    "assign-to",
    "channel-private",
    "channel-members",
    "restrict-posts",
  ])
    byId(id).onchange = null
  byId("task-back").onclick = byId("schedule-button").onclick = byId("attach").onclick = null
  byId("body-text").oninput = byId("body-text").onkeydown = null
}
modal.oncancel = (event) => {
  if (saving) event.preventDefault()
}
window.addEventListener("pagehide", forgetSecrets)
document.addEventListener("visibilitychange", () => {
  clearTimeout(refreshTimer)
  if (state && !document.hidden && !saving) refresh()
})
for (const id of ["close", "cancel", "done"]) byId(id).onclick = () => modal.close()
byId("reveal").onclick = () => {
  const showToken = byId("token").type === "password"
  byId("token").type = showToken ? "text" : "password"
  byId("reveal").textContent = showToken ? "Hide" : "Show"
}
for (const button of document.querySelectorAll("[data-copy]")) {
  const check = button.querySelector("svg").cloneNode(true)
  check.querySelector("use").setAttribute("href", "#check")
  button.append(check)
  button.onclick = async () => {
    const input = byId(button.dataset.copy)
    try {
      await navigator.clipboard.writeText(input.value)
      button.classList.add("copied")
      clearTimeout(button.resetTimer)
      button.resetTimer = setTimeout(() => button.classList.remove("copied"), 1600)
      notice(input.id === "token" ? "Token copied" : "MCP URL copied", true)
    } catch {
      if (input.type === "password") byId("reveal").click()
      input.select()
      notice("Copy the selected value manually.")
    }
  }
}
byId("login").onsubmit = (event) => {
  event.preventDefault()
  if (byId("login").hidden || saving) return
  const secret = byId("secret").value
  byId("secret").value = ""
  submit(loginMode === "local" ? "login" : loginMode, loginMode === "passkey" ? {} : { secret })
}
byId("retry").onclick = async () => {
  byId("retry").disabled = true
  byId("retry").setAttribute("aria-busy", "true")
  await refresh()
  byId("retry").removeAttribute("aria-busy")
  byId("retry").disabled = false
  if (!byId("signin").hidden) focusSignIn()
}
byId("logout").onclick = () => submit("logout", {})
byId("toggle").onclick = () =>
  state.paused
    ? submit("pause", { paused: false })
    : confirmAction(
        "Pause relay?",
        "Sending stops and pending notifications are cleared. Agents can still read existing messages.",
        "Pause relay",
        () => submit("pause", { paused: true }),
      )
byId("guide-button").onclick = guide
document.querySelector("[data-add]").onclick = create
byId("create").onsubmit = (event) => {
  event.preventDefault()
  const name = byId("name").value
  submit("agents", { name, bearer: byId("create-bearer").checked }, (result) => pair(name, result.token))
}
byId("all").onclick = allMessages
byId("latest").onclick = jump
feed.onscroll = () => {
  byId("latest").hidden =
    taskView || (grouped && !thread) || feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60
}
refresh()
