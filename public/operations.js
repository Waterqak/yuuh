(() => {
  const $ = (id) => document.getElementById(id);
  const dateFormat = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Bangkok",
    weekday: "short",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
    hourCycle: "h23"
  });
  const pageTitles = {
    overview: "Overview",
    servers: "Game servers",
    players: "Players & data",
    moderation: "Moderation",
    analytics: "Analytics",
    activity: "Event Explorer",
    security: "Security",
    data: "Data",
    connections: "Connections",
    requests: "Requests"
  };
  let latest = null;
  let eventStream = null;
  let playerRows = [];
  let selectedPlayerId = null;
  let playerBusy = false;
  let refreshBusy = false;
  let paused = false;

  const styleLink = document.createElement("link");
  styleLink.rel = "stylesheet";
  styleLink.href = "/dashboard/assets/player-details.css";
  document.head.append(styleLink);

  function timestamp(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? dateFormat.format(new Date(parsed)) : "—";
  }

  function elapsed(milliseconds) {
    const value = Number(milliseconds);
    if (!Number.isFinite(value) || value < 0) return "—";
    if (value < 1000) return "Now";
    if (value < 60000) return Math.round(value / 1000) + "s ago";
    if (value < 3600000) return Math.round(value / 60000) + "m ago";
    if (value < 86400000) return Math.round(value / 3600000) + "h ago";
    return Math.round(value / 86400000) + "d ago";
  }

  function duration(seconds) {
    const total = Number(seconds);
    if (!Number.isFinite(total)) return "—";
    const safeTotal = Math.max(0, total);
    const hours = Math.floor(safeTotal / 3600);
    const minutes = Math.floor((safeTotal % 3600) / 60);
    const remainder = Math.floor(safeTotal % 60);
    return hours ? hours + "h " + minutes + "m" : minutes ? minutes + "m " + remainder + "s" : remainder + "s";
  }

  function setText(id, value) {
    const element = $(id);
    if (element) element.textContent = value === null || value === undefined || value === "" ? "—" : String(value);
  }

  function makeElement(tag, className, value) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (value !== undefined && value !== null) element.textContent = String(value);
    return element;
  }

  async function request(url, options = {}) {
    const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...options });
    let data = {};
    try {
      data = await response.json();
    } catch {}
    if (!response.ok) throw new Error(data.error || "Request failed with HTTP " + response.status);
    return data;
  }

  function stopStream() {
    if (eventStream) {
      eventStream.close();
      eventStream = null;
    }
  }

  function showLogin(message = "") {
    stopStream();
    $("app").classList.add("hidden");
    $("login").classList.remove("hidden");
    setText("loginError", message);
  }

  function openApp() {
    $("login").classList.add("hidden");
    $("app").classList.remove("hidden");
    showPage((location.hash || "#overview").slice(1), false);
    connectStream();
    refresh();
    refreshPlayers();
  }

  function connectStream() {
    stopStream();
    eventStream = new EventSource("/dashboard/stream");
    eventStream.onopen = () => {
      $("streamDot").className = "live-dot online";
      $("sidebarDot").className = "live-dot online";
      setText("streamText", "Live feed connected");
      setText("sidebarStatus", "Live feed connected");
    };
    eventStream.onmessage = (event) => {
      try {
        const payload = JSON.parse(event.data);
        if (payload.type === "snapshot") render(payload.data);
      } catch {}
    };
    eventStream.onerror = () => {
      $("streamDot").className = "live-dot offline";
      $("sidebarDot").className = "live-dot offline";
      setText("streamText", "Reconnecting");
      setText("sidebarStatus", "Reconnecting to live feed");
    };
  }

  async function checkSession() {
    const state = await request("/dashboard/api/session");
    if (!state.configured) {
      setText("setupHint", "Dashboard login is disabled. Configure a username and a password of at least 24 characters in /config/admin.json on the server.");
      $("username").disabled = true;
      $("password").disabled = true;
      $("loginButton").disabled = true;
      $("loginButton").textContent = "Admin not configured";
      return;
    }
    if (state.authenticated) openApp();
  }

  function showPage(name, updateHash = true) {
    const page = Object.prototype.hasOwnProperty.call(pageTitles, name) ? name : "overview";
    document.querySelectorAll("[data-page-view]").forEach((view) => {
      view.classList.toggle("active", view.dataset.pageView === page);
    });
    document.querySelectorAll(".nav-link[data-page]").forEach((link) => {
      const active = link.dataset.page === page;
      link.classList.toggle("active", active);
      if (active) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    });
    setText("topbarTitle", pageTitles[page]);
    if (updateHash && location.hash !== "#" + page) history.pushState({ page }, "", "#" + page);
    window.scrollTo({ top: 0, behavior: "smooth" });
    if (page === "players") refreshPlayers();
  }

  function renderServices(discord, roblox) {
    const list = $("overviewServices");
    list.replaceChildren();
    [
      { name: "Discord Gateway", detail: discord.user || "Discord bot connection", status: discord.status || "starting" },
      { name: "Roblox game bridge", detail: roblox.lastInboundType || "MessagingService and HTTPS", status: roblox.status === "online" ? "online" : "waiting" }
    ].forEach((service) => {
      const row = makeElement("div", "service-row");
      const marker = makeElement("span", "service-marker", service.name.startsWith("Discord") ? "D" : "R");
      const copy = makeElement("div", "service-copy");
      copy.append(makeElement("strong", "", service.name), makeElement("small", "", service.detail));
      const state = makeElement("span", "state-pill " + (service.status === "online" ? "ok" : service.status === "offline" ? "bad" : "warn"), service.status);
      row.append(marker, copy, state);
      list.append(row);
    });
  }

  function renderEventRows(containerId, entries, emptyMessage, max = 80) {
    const box = $(containerId);
    if (!box) return;
    box.replaceChildren();
    if (!entries.length) {
      box.append(makeElement("div", "empty", emptyMessage));
      return;
    }
    entries.slice(0, max).forEach((entry) => {
      const row = makeElement("div", "event-row");
      const time = makeElement("time", "event-time", timestamp(entry.time));
      const parsedTime = new Date(Number(entry.time) || 0);
      if (Number.isFinite(parsedTime.getTime())) time.dateTime = parsedTime.toISOString();
      const level = makeElement("span", "event-level level-" + (entry.level || "info"), entry.level || "info");
      const message = makeElement("div", "event-message", entry.message || "Event");
      const source = makeElement("span", "event-source", entry.source || "system");
      const metaValues = entry.meta && typeof entry.meta === "object" ? Object.entries(entry.meta) : [];
      if (metaValues.length) {
        const meta = makeElement("small", "event-meta", metaValues.map(([key, value]) => key + ": " + (typeof value === "object" ? JSON.stringify(value) : String(value))).join(" · "));
        message.append(meta);
      }
      row.append(time, level, message, source);
      box.append(row);
    });
  }

  function getModerationEvents(entries) {
    return entries.filter((entry) => /kick|ban|unban|moderation|warn|god mode|waved approval/i.test((entry.message || "") + " " + JSON.stringify(entry.meta || {})));
  }

  function renderModeration(entries) {
    const records = getModerationEvents(entries);
    setText("moderationKicks", records.filter((entry) => /kick/i.test(entry.message || "")).length);
    setText("moderationBans", records.filter((entry) => /ban/i.test(entry.message || "") && !/unban/i.test(entry.message || "")).length);
    setText("moderationUnbans", records.filter((entry) => /unban/i.test(entry.message || "")).length);
    setText("moderationTotal", records.length);
    renderEventRows("moderationEvents", records, "No moderation events in the retained log buffer.");
  }

  function renderAnalytics(entries) {
    const now = Date.now();
    const recent = entries.filter((entry) => Number(entry.time) >= now - 86400000 && Number(entry.time) <= now);
    const sources = ["discord", "roblox", "security", "system"];
    const counts = Object.fromEntries(sources.map((source) => [source, recent.filter((entry) => entry.source === source).length]));
    setText("analyticsTotal", recent.length);
    setText("analyticsDiscord", counts.discord);
    setText("analyticsRoblox", counts.roblox);
    setText("analyticsSecurity", counts.security);
    const chart = $("analyticsChart");
    chart.replaceChildren();
    const bucketSize = 3 * 3600000;
    const buckets = Array(8).fill(0);
    recent.forEach((entry) => {
      const age = now - Number(entry.time);
      const index = 7 - Math.min(7, Math.floor(age / bucketSize));
      if (index >= 0 && index < 8) buckets[index] += 1;
    });
    const maxBucket = Math.max(...buckets, 1);
    buckets.forEach((count, index) => {
      const item = makeElement("div", "chart-column");
      item.append(makeElement("strong", "chart-value", count));
      const track = makeElement("div", "chart-track");
      const bar = document.createElement("progress");
      bar.className = "chart-bar";
      bar.max = maxBucket;
      bar.value = count;
      track.append(bar);
      item.append(track, makeElement("small", "", "-" + ((7 - index) * 3) + "h"));
      chart.append(item);
    });
    const sourceBox = $("analyticsSources");
    sourceBox.replaceChildren();
    sources.forEach((source) => {
      const row = makeElement("div", "source-row");
      const head = makeElement("div", "source-row-head");
      head.append(makeElement("span", "", source), makeElement("strong", "", counts[source]));
      const track = makeElement("div", "source-track");
      const bar = document.createElement("progress");
      bar.className = "source-bar";
      bar.max = Math.max(recent.length, 1);
      bar.value = counts[source];
      track.append(bar);
      row.append(head, track);
      sourceBox.append(row);
    });
  }

  function renderSecurity(entries) {
    const records = entries.filter((entry) => entry.source === "security" || entry.level === "error");
    setText("securityTotal", records.length);
    setText("securityLoginFailures", records.filter((entry) => /login rejected/i.test(entry.message || "")).length);
    setText("securityApiFailures", records.filter((entry) => /invalid x-api-key/i.test(entry.message || "")).length);
    setText("securityLoginSuccess", records.filter((entry) => /login accepted/i.test(entry.message || "")).length);
    renderEventRows("securityEvents", records, "No security events recorded in the retained log buffer.");
  }

  function renderServers(servers) {
    const body = $("serverRows");
    body.replaceChildren();
    const online = servers.filter((server) => server.status === "online").length;
    setText("serverCount", online + " active · " + servers.length + " known");
    if (!servers.length) {
      const row = makeElement("tr");
      const cell = makeElement("td", "empty", "No game-server heartbeats received yet.");
      cell.colSpan = 9;
      row.append(cell);
      body.append(row);
      return;
    }
    servers.forEach((server) => {
      const row = document.createElement("tr");
      const values = [
        String(server.serverId || "unknown").slice(0, 16),
        server.status || "unknown",
        server.players ?? 0,
        duration(server.uptimeSeconds),
        String(server.queue ?? 0) + (server.inFlight ? " / " + server.inFlight + " active" : ""),
        (server.sent ?? 0) + " / " + (server.failed ?? 0) + " / " + (server.dropped ?? 0),
        server.commandsReceived ?? 0,
        server.subscription || "unknown",
        elapsed(server.lastSeenAgoMs)
      ];
      values.forEach((value, index) => {
        const cell = makeElement("td", index === 0 || index === 2 || index === 3 ? "mono" : "");
        cell.textContent = String(value);
        if (index === 1) {
          const state = makeElement("span", "state-pill " + (server.status === "online" ? "ok" : "warn"), "");
          cell.append(state);
        }
        row.append(cell);
      });
      body.append(row);
    });
  }

  function renderOverview(data) {
    const discord = data.discord || {};
    const roblox = data.roblox || {};
    const servers = data.servers || [];
    const onlineServers = servers.filter((server) => server.status === "online").length;
    const summary = data.playerSummary || {};
    const activity = data.activity || [];
    setText("overviewDiscord", String(discord.status || "starting").toUpperCase());
    setText("overviewDiscordDetail", discord.user || "Discord bot connection");
    setText("overviewServers", onlineServers + " / " + servers.length);
    setText("overviewServersDetail", onlineServers ? "Live instances reporting" : "No fresh heartbeats");
    setText("overviewPlayers", summary.online ?? 0);
    setText("overviewPlayersDetail", (summary.savedSessions ?? 0) + " saved player sessions");
    setText("overviewEvents", activity.length);
    renderServices(discord, roblox);
    renderEventRows("overviewActivity", activity.slice(0, 8), "No recent events.", 8);
    setText("discordState", discord.status || "starting");
    $("discordState").className = "state-pill " + (discord.status === "online" ? "ok" : "warn");
    setText("discordUser", discord.user || "Discord Gateway");
    setText("discordPing", discord.ping == null ? "—" : Math.round(discord.ping) + " ms");
    setText("discordGuilds", discord.guildCount ?? 0);
    setText("discordReady", timestamp(discord.lastReadyAt));
    setText("discordError", discord.lastError || "None recorded");
    setText("robloxState", roblox.status === "online" ? "Reporting" : "Waiting");
    $("robloxState").className = "state-pill " + (roblox.status === "online" ? "ok" : "warn");
    setText("robloxInbound", roblox.inboundEvents ?? 0);
    setText("robloxFailures", roblox.publishFailures ?? 0);
    setText("robloxLastEvent", roblox.lastInboundAt ? (roblox.lastInboundType || "event") + " · " + elapsed(Date.now() - roblox.lastInboundAt) : "—");
    setText("robloxError", roblox.lastError || "None recorded");
    const pending = data.requests || {};
    setText("pendingPing", pending.ping ?? 0);
    setText("pendingPlayers", pending.players ?? 0);
    setText("pendingLookups", pending.lookups ?? 0);
    setText("pendingModeration", pending.moderation ?? 0);
    setText("updatedAt", "Updated " + timestamp(data.generatedAt) + " · uptime " + duration(data.uptimeSeconds));
    setText("playerOnlineCount", summary.online ?? 0);
    setText("playerSessionCount", summary.savedSessions ?? 0);
    setText("playerInventoryCount", summary.withInventory ?? 0);
    setText("dataSavedSessions", summary.savedSessions ?? 0);
    setText("dataOnlinePlayers", summary.online ?? 0);
    setText("dataInventoryPlayers", summary.withInventory ?? 0);
  }

  function render(data) {
    latest = data;
    renderOverview(data);
    renderServers(data.servers || []);
    if (!paused) renderEventExplorer(data.activity || []);
    renderModeration(data.activity || []);
    renderAnalytics(data.activity || []);
    renderSecurity(data.activity || []);
  }

  function renderEventExplorer(entries) {
    const source = $("sourceFilter").value;
    const severity = $("severityFilter").value;
    const range = $("rangeFilter").value;
    const query = $("logSearch").value.trim().toLowerCase();
    const cutoff = range === "24h" ? Date.now() - 86400000 : range === "7d" ? Date.now() - 604800000 : 0;
    const filtered = entries.filter((entry) => {
      const sourceMatches = source === "all" || String(entry.source || "system").toLowerCase() === source;
      const severityMatches = severity === "all" || String(entry.level || "info").toLowerCase() === severity;
      const dateMatches = Number(entry.time) >= cutoff;
      const eventText = (entry.message || "") + " " + JSON.stringify(entry.meta || {});
      return sourceMatches && severityMatches && dateMatches && (!query || eventText.toLowerCase().includes(query));
    });
    renderEventRows("logbox", filtered, "No events match the selected filters.");
    setText("logFoot", filtered.length + " events shown · newest first · filters do not delete logs");
  }

  function humanizeKey(key) {
    return String(key)
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/[_-]+/g, " ")
      .replace(/\bpd\b/gi, "PD")
      .replace(/\bid\b/gi, "ID")
      .replace(/\buserid\b/gi, "User ID")
      .replace(/^./, (character) => character.toUpperCase());
  }

  function colorHex(value) {
    if (Array.isArray(value) && value.length === 3 && value.every((channel) => typeof channel === "number" && channel >= 0 && channel <= 1)) {
      return "#" + value.map((channel) => Math.round(channel * 255).toString(16).padStart(2, "0")).join("").toUpperCase();
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const keys = Object.keys(value);
    if (keys.length !== 3 || !["r", "g", "b"].every((key) => key in value)) return null;
    const channels = [value.r, value.g, value.b].map(Number);
    if (channels.some((channel) => !Number.isFinite(channel) || channel < 0 || channel > 255)) return null;
    const unitRange = channels.every((channel) => channel <= 1);
    return "#" + channels.map((channel) => Math.round(unitRange ? channel * 255 : channel).toString(16).padStart(2, "0")).join("").toUpperCase();
  }

  function isStructured(value) {
    return value !== null && typeof value === "object";
  }

  function formatScalar(value, key = "") {
    if (value === null || value === undefined || value === "") return "—";
    if (typeof value === "boolean") return value ? "Yes" : "No";
    if (typeof value === "number") {
      if (Number.isInteger(value)) return value.toLocaleString("en-US");
      return Number(value.toFixed(3)).toString();
    }
    if (typeof value === "string") return value.length > 500 ? value.slice(0, 497) + "…" : value;
    return String(value);
  }

  function appendField(container, key, value) {
    const row = makeElement("div", "player-field");
    const label = makeElement("span", "player-field-label", humanizeKey(key));
    const valueBox = makeElement("div", "player-field-value");
    const hex = colorHex(value);
    if (hex) {
      const colorRow = makeElement("span", "player-color-value");
      const swatch = makeElement("span", "player-color-swatch");
      swatch.style.backgroundColor = hex;
      colorRow.append(swatch, makeElement("span", "mono", hex));
      valueBox.append(colorRow);
    } else if (typeof value === "boolean") {
      valueBox.append(makeElement("span", "player-value-pill " + (value ? "positive" : "neutral"), value ? "Yes" : "No"));
    } else {
      valueBox.textContent = formatScalar(value, key);
    }
    row.append(label, valueBox);
    container.append(row);
  }

  function renderStructured(container, value, depth = 0, emptyText = "No data reported") {
    if (value === null || value === undefined || value === "") {
      container.append(makeElement("div", "player-data-empty", emptyText));
      return;
    }
    if (!isStructured(value)) {
      const fields = makeElement("div", "player-fields");
      appendField(fields, "Value", value);
      container.append(fields);
      return;
    }
    const entries = Array.isArray(value) ? value.map((item, index) => ["#" + (index + 1), item]) : Object.entries(value);
    if (!entries.length) {
      container.append(makeElement("div", "player-data-empty", emptyText));
      return;
    }
    const fields = makeElement("div", "player-fields");
    entries.slice(0, 80).forEach(([key, child]) => {
      const nested = isStructured(child);
      if (nested && depth < 2) {
        const details = document.createElement("details");
        details.className = "player-nested";
        const summary = document.createElement("summary");
        summary.textContent = humanizeKey(key) + (Array.isArray(child) ? " · " + child.length : "");
        details.append(summary);
        const body = makeElement("div", "player-nested-body");
        renderStructured(body, child, depth + 1, "Empty");
        details.append(body);
        fields.append(details);
      } else if (nested) {
        appendField(fields, key, Array.isArray(child) ? child.length + " items" : Object.keys(child).length + " fields");
      } else {
        appendField(fields, key, child);
      }
    });
    container.append(fields);
    if (entries.length > 80) container.append(makeElement("div", "player-data-empty", (entries.length - 80) + " additional fields omitted"));
  }

  function addPlayerSection(container, title, value, options = {}) {
    const section = makeElement("section", "player-section");
    const heading = makeElement("div", "player-section-heading");
    heading.append(makeElement("h4", "", title));
    if (options.note) heading.append(makeElement("span", "player-section-note", options.note));
    section.append(heading);
    const content = makeElement("div", "player-section-content");
    if (options.inventory) renderInventory(content, value);
    else renderStructured(content, value, 0, options.emptyText || "No data was reported for this section");
    section.append(content);
    container.append(section);
  }

  function getInventoryEntries(inventory) {
    if (Array.isArray(inventory)) return { entries: inventory, groups: null };
    if (!inventory || typeof inventory !== "object") return { entries: null, groups: null };
    for (const key of ["tools", "items", "entries"]) {
      if (Array.isArray(inventory[key])) return { entries: inventory[key], groups: null };
    }
    const values = Object.entries(inventory);
    if (values.length && values.every(([, value]) => Array.isArray(value))) return { entries: null, groups: values };
    return { entries: null, groups: null };
  }

  function renderInventoryItem(container, item, index) {
    if (item === null || item === undefined) return;
    if (typeof item !== "object") {
      container.append(makeElement("div", "inventory-item", formatScalar(item)));
      return;
    }
    const card = makeElement("article", "inventory-item");
    const title = item.name || item.Name || item.itemName || item.ItemName || item.id || item.Id || "Item " + (index + 1);
    const header = makeElement("div", "inventory-item-header");
    header.append(makeElement("strong", "", title));
    if (item.equipped || item.isEquipped) header.append(makeElement("span", "player-value-pill positive", "Equipped"));
    card.append(header);
    const meta = [];
    for (const key of ["quantity", "amount", "count", "rarity", "className", "toolTip", "value", "slot", "type"]) {
      if (item[key] !== undefined && item[key] !== null && item[key] !== "") meta.push(humanizeKey(key) + ": " + formatScalar(item[key], key));
    }
    if (meta.length) card.append(makeElement("p", "inventory-item-meta", meta.join(" · ")));
    const extra = {};
    for (const [key, value] of Object.entries(item)) {
      if (!["name", "Name", "itemName", "ItemName", "id", "Id", "equipped", "isEquipped", "quantity", "amount", "count", "rarity", "className", "toolTip", "value", "slot", "type"].includes(key)) extra[key] = value;
    }
    if (Object.keys(extra).length) {
      const details = document.createElement("details");
      details.className = "inventory-item-details";
      details.append(makeElement("summary", "", "Item details"));
      const body = makeElement("div", "player-nested-body");
      renderStructured(body, extra, 1, "No extra item details");
      details.append(body);
      card.append(details);
    }
    container.append(card);
  }

  function renderInventory(container, inventory) {
    const parsed = getInventoryEntries(inventory);
    if (parsed.entries) {
      if (!parsed.entries.length) {
        container.append(makeElement("div", "player-data-empty", "Inventory is empty"));
        return;
      }
      const grid = makeElement("div", "inventory-grid");
      parsed.entries.slice(0, 100).forEach((item, index) => renderInventoryItem(grid, item, index));
      container.append(grid);
      if (parsed.entries.length > 100) container.append(makeElement("div", "player-data-empty", (parsed.entries.length - 100) + " additional items omitted"));
      return;
    }
    if (parsed.groups) {
      parsed.groups.forEach(([name, entries]) => {
        const group = makeElement("div", "inventory-group");
        const heading = makeElement("div", "inventory-group-heading", humanizeKey(name) + " · " + entries.length);
        group.append(heading);
        if (!entries.length) group.append(makeElement("div", "player-data-empty", "Empty"));
        else {
          const grid = makeElement("div", "inventory-grid");
          entries.slice(0, 100).forEach((item, index) => renderInventoryItem(grid, item, index));
          group.append(grid);
        }
        container.append(group);
      });
      return;
    }
    renderStructured(container, inventory, 0, "No inventory snapshot was saved");
  }

  function renderLivePlayer(panel, live, userId) {
    const section = makeElement("section", "player-section");
    const heading = makeElement("div", "player-section-heading");
    heading.append(makeElement("h4", "", "Live player"), makeElement("span", "player-value-pill positive", "Online"));
    section.append(heading);
    const facts = {
      "Roblox UserId": userId,
      Character: live.character || "Not spawned",
      Team: live.team || "No team",
      "Account age": live.accountAgeDays == null ? "—" : live.accountAgeDays + " days",
      Membership: live.membershipType || "Unknown",
      Health: live.health == null ? "—" : live.health + (live.maxHealth == null ? "" : " / " + live.maxHealth),
      "Walk speed": live.humanoid?.walkSpeed ?? "—",
      "Jump power": live.humanoid?.jumpPower ?? live.humanoid?.jumpHeight ?? "—",
      "Rig type": live.humanoid?.rigType || "—",
      "Humanoid state": live.humanoid?.state || "—",
      "Server ID": live.serverId || "—",
      "Place ID": live.placeId || "—",
      Position: live.position || "—",
      Updated: timestamp(live.updatedAt)
    };
    const fields = makeElement("div", "player-fields");
    Object.entries(facts).forEach(([key, value]) => appendField(fields, key, value));
    section.append(fields);
    panel.append(section);
    addPlayerSection(panel, "Inventory · live tools", live.inventory, { inventory: true });
    addPlayerSection(panel, "Leaderstats", live.stats);
    addPlayerSection(panel, "Player attributes", live.attributes);
    addPlayerSection(panel, "Character appearance", live.appearance);
    addPlayerSection(panel, "Character attributes", live.characterAttributes);
    addPlayerSection(panel, "Humanoid details", live.humanoid);
    if (live.gameData && typeof live.gameData === "object") {
      Object.entries(live.gameData).forEach(([key, value]) => {
        addPlayerSection(panel, "Game data · " + humanizeKey(key), value, { inventory: /inventory/i.test(key) });
      });
    }
  }

  function renderSavedSession(panel, session) {
    const savedAt = session.savedAt ? timestamp(session.savedAt * 1000) : "Unknown save time";
    const header = makeElement("section", "player-section");
    const heading = makeElement("div", "player-section-heading");
    heading.append(makeElement("h4", "", "Saved character session"), makeElement("span", "player-section-note", savedAt));
    header.append(heading);
    panel.append(header);
    addPlayerSection(panel, "Character", session.character);
    addPlayerSection(panel, "Appearance", session.appearance);
    addPlayerSection(panel, "Saved inventory", session.inventory, { inventory: true });
    addPlayerSection(panel, "Stats", session.stats);
    addPlayerSection(panel, "Currencies", session.currencies);
    addPlayerSection(panel, "Progression", session.progression);
    addPlayerSection(panel, "Permanent-death state", session.pdState);
    addPlayerSection(panel, "Last position", session.position);
    const serverInfo = {
      "Server ID": session.serverId || session.jobId || "—",
      "Place ID": session.placeId || "—",
      "Slot ID": session.slotId || "—",
      "Saved at": savedAt
    };
    addPlayerSection(panel, "Session details", serverInfo);
  }

  async function loadPlayerDetail(userId, quiet = false) {
    selectedPlayerId = userId;
    renderPlayerRows();
    const panel = $("playerDetail");
    if (!quiet) panel.replaceChildren(makeElement("div", "empty", "Loading player record…"));
    try {
      const data = await request("/dashboard/api/players/" + encodeURIComponent(userId));
      panel.replaceChildren();
      const live = data.live;
      const session = data.lastSession;
      const title = live?.displayName || live?.name || session?.character?.Name || session?.displayName || session?.username || "User " + userId;
      const header = makeElement("div", "player-profile-header");
      const identity = makeElement("div", "player-profile-identity");
      identity.append(makeElement("h3", "", title), makeElement("p", "muted", (live?.name || session?.username || "Roblox player") + " · " + userId));
      const profile = makeElement("a", "profile-link", "Roblox profile ↗");
      profile.href = "https://www.roblox.com/users/" + encodeURIComponent(userId) + "/profile";
      profile.target = "_blank";
      profile.rel = "noopener noreferrer";
      header.append(identity, profile);
      panel.append(header);
      if (live?.online) renderLivePlayer(panel, live, userId);
      else panel.append(makeElement("div", "player-data-empty player-offline", "This player is not in a recently reporting live server."));
      if (session) renderSavedSession(panel, session);
      else panel.append(makeElement("div", "player-data-empty", "No saved last-session snapshot exists for this UserId."));
      if (data.waved) {
        const wavedText = data.waved.approved ? "Approved as " + data.waved.approvedName : "Not approved";
        panel.append(makeElement("p", "player-footnote", "Waved status: " + wavedText + (data.waved.isPermanentlyDead ? " · Permanently dead" : "")));
      }
    } catch (error) {
      if (!quiet) panel.replaceChildren(makeElement("div", "player-data-empty", error.message));
    }
  }

  async function refreshPlayers() {
    if (playerBusy || $("app").classList.contains("hidden")) return;
    playerBusy = true;
    try {
      const query = new URLSearchParams({ view: $("playerView").value, q: $("playerSearch").value.trim() });
      const data = await request("/dashboard/api/players?" + query.toString());
      playerRows = data.players || [];
      setText("playerOnlineCount", data.totals?.online ?? 0);
      setText("playerSessionCount", data.totals?.savedSessions ?? 0);
      setText("playerInventoryCount", data.totals?.withInventory ?? 0);
      renderPlayerRows();
      if (selectedPlayerId) await loadPlayerDetail(selectedPlayerId, true);
      setText("playersFootnote", playerRows.length + " " + ($("playerView").value === "sessions" ? "saved session records" : "live players") + " shown · live updates enabled");
    } catch (error) {
      setText("playersFootnote", "Player records unavailable: " + error.message);
    } finally {
      playerBusy = false;
    }
  }

  function renderPlayerRows() {
    const body = $("playerRows");
    body.replaceChildren();
    if (!playerRows.length) {
      const row = makeElement("tr");
      const cell = makeElement("td", "empty", $("playerView").value === "sessions" ? "No saved session records." : "No live players are reporting.");
      cell.colSpan = 6;
      row.append(cell);
      body.append(row);
      return;
    }
    playerRows.forEach((player) => {
      const selected = String(player.userId) === String(selectedPlayerId);
      const row = makeElement("tr", selected ? "selected" : "");
      row.tabIndex = 0;
      const name = player.displayName || player.name || "Unknown";
      const serverAndTeam = [player.serverId, player.team].filter(Boolean).join(" · ") || "—";
      const health = player.health == null ? "—" : player.health + (player.maxHealth == null ? "" : " / " + player.maxHealth);
      const updated = timestamp(player.updatedAt || (player.savedAt ? player.savedAt * 1000 : null));
      [name, player.userId, serverAndTeam, health, player.inventoryCount ?? 0, updated].forEach((value) => row.append(makeElement("td", "", value)));
      row.addEventListener("click", () => loadPlayerDetail(player.userId));
      row.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          loadPlayerDetail(player.userId);
        }
      });
      body.append(row);
    });
  }

  async function refresh() {
    if (refreshBusy || $("app").classList.contains("hidden")) return;
    refreshBusy = true;
    try {
      render(await request("/dashboard/api/snapshot"));
    } catch (error) {
      if (/login required|unauthorized/i.test(error.message)) showLogin("Your dashboard session expired. Sign in again.");
      else setText("updatedAt", "Refresh failed: " + error.message);
    } finally {
      refreshBusy = false;
    }
  }

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("project-unist-theme", theme);
    } catch {}
    $("themeButton").textContent = theme === "dark" ? "☼" : "◐";
    $("themeButton").title = theme === "dark" ? "Switch to light mode" : "Switch to dark mode";
  }

  $("loginForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    setText("loginError", "");
    $("loginButton").disabled = true;
    $("loginButton").textContent = "Signing in…";
    try {
      const username = $("username").value.trim();
      const password = $("password").value;
      await request("/dashboard/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: username + ":" + password })
      });
      $("password").value = "";
      openApp();
    } catch (error) {
      setText("loginError", error.message);
    } finally {
      $("loginButton").disabled = false;
      $("loginButton").textContent = "Sign in";
    }
  });

  $("logoutButton").addEventListener("click", async () => {
    await request("/dashboard/logout", { method: "POST" }).catch(() => {});
    showLogin();
  });
  $("refreshButton").addEventListener("click", refresh);
  $("playerRefreshButton").addEventListener("click", refreshPlayers);
  $("playerSearch").addEventListener("input", refreshPlayers);
  $("playerView").addEventListener("change", () => {
    selectedPlayerId = null;
    $("playerDetail").replaceChildren(makeElement("div", "empty", "Select a player to inspect their record."));
    refreshPlayers();
  });

  ["sourceFilter", "severityFilter", "rangeFilter"].forEach((id) => {
    $(id).addEventListener("change", () => latest && renderEventExplorer(latest.activity || []));
  });
  $("logSearch").addEventListener("input", () => latest && renderEventExplorer(latest.activity || []));
  $("globalSearch").addEventListener("input", () => {
    $("logSearch").value = $("globalSearch").value;
    if (latest) renderEventExplorer(latest.activity || []);
  });
  $("globalSearch").addEventListener("keydown", (event) => {
    if (event.key === "Enter") showPage("activity");
  });
  $("browseSessionsButton").addEventListener("click", () => {
    $("playerView").value = "sessions";
    selectedPlayerId = null;
    showPage("players");
    refreshPlayers();
  });
  $("pingButton").addEventListener("click", async () => {
    $("pingButton").disabled = true;
    $("pingButton").textContent = "Sending ping…";
    setText("pingResult", "Publishing a read-only probe to subscribed live game servers…");
    try {
      const result = await request("/dashboard/api/ping", { method: "POST" });
      setText("pingResult", result.serverCount ? result.serverCount + " server(s) replied in " + (result.elapsedMs / 1000).toFixed(1) + " seconds." : "No game servers replied before the timeout.");
      await refresh();
    } catch (error) {
      setText("pingResult", "Ping failed: " + error.message);
    } finally {
      $("pingButton").disabled = false;
      $("pingButton").textContent = "Test Roblox ping";
    }
  });

  let savedTheme = "light";
  try {
    savedTheme = localStorage.getItem("project-unist-theme") === "dark" ? "dark" : "light";
  } catch {}
  applyTheme(savedTheme);
  $("themeButton").addEventListener("click", () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));

  document.querySelectorAll(".nav-link[data-page]").forEach((link) => {
    link.addEventListener("click", (event) => {
      event.preventDefault();
      showPage(link.dataset.page);
    });
  });
  document.querySelectorAll("[data-go-page]").forEach((link) => {
    link.addEventListener("click", (event) => {
      event.preventDefault();
      showPage(link.dataset.goPage);
    });
  });
  window.addEventListener("hashchange", () => {
    if (!$("app").classList.contains("hidden")) showPage((location.hash || "#overview").slice(1), false);
  });
  $("pauseBtn")?.addEventListener("click", () => {
    paused = !paused;
    $("pauseBtn").textContent = paused ? "Resume" : "Pause";
    if (!paused && latest) renderEventExplorer(latest.activity || []);
  });

  checkSession().catch((error) => setText("loginError", error.message));
  setInterval(() => {
    if (!$("app").classList.contains("hidden")) refresh();
  }, 12000);
  setInterval(() => {
    if (!$("app").classList.contains("hidden")) refreshPlayers();
  }, 16000);
})();