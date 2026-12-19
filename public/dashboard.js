(() => {
  const $ = (id) => document.getElementById(id);
  let latest = null;
  let paused = false;
  let stream = null;
  let reconnectTimer = null;
  let playerRows = [];
  let selectedPlayerId = null;
  let playerRefreshBusy = false;
  const formatDate = (value) => {
    const timestamp = Number(value);
    if (!Number.isFinite(timestamp) || timestamp <= 0) return "—";
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Bangkok",
      day: "2-digit",
      month: "short",
      year: "numeric"
    }).format(new Date(timestamp));
  };
  const formatClock = (value) => {
    const timestamp = Number(value);
    if (!Number.isFinite(timestamp) || timestamp <= 0) return "—";
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Bangkok",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23"
    }).format(new Date(timestamp)) + " ICT";
  };
  const formatTime = (value) => {
    const timestamp = Number(value);
    if (!Number.isFinite(timestamp) || timestamp <= 0) return "—";
    return formatDate(timestamp) + " " + formatClock(timestamp);
  };
  const ago = (ms) => {
    if (ms == null) return "—";
    if (ms < 1000) return "now";
    if (ms < 60000) return `${Math.round(ms/1000)}s ago`;
    if (ms < 3600000) return `${Math.round(ms/60000)}m ago`;
    return `${Math.round(ms/3600000)}h ago`;
  };
  const duration = (seconds) => {
    if (!Number.isFinite(Number(seconds))) return "—";
    const s = Math.max(0, Number(seconds));
    const h = Math.floor(s/3600), m = Math.floor((s%3600)/60), sec = Math.floor(s%60);
    return h ? `${h}h ${m}m` : m ? `${m}m ${sec}s` : `${sec}s`;
  };
  function setPill(el, value, kind) {
    if (!el) return;
    el.className = `pill ${kind || "warn"}`;
    el.textContent = value;
  }
  function text(id, value) {
    const el = $(id);
    if (!el) return;
    el.textContent = value == null || value === "" ? "—" : String(value);
  }
  async function request(url, options={}) {
    const response = await fetch(url, { credentials:"same-origin", cache:"no-store", ...options });
    let data = {};
    try { data = await response.json(); } catch {}
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    return data;
  }
  async function checkSession() {
    const state = await request("/dashboard/api/session");
    if (!state.configured) {
      $("setupHint").textContent = "Dashboard login is disabled until dashboardPassword is set in Wispbyte environment variables.";
      $("password").disabled = true;
      $("loginForm").querySelector("button").disabled = true;
      $("loginForm").querySelector("button").textContent = "Dashboard not configured";
      return;
    }
    if (state.authenticated) openApp();
  }
  function openApp() {
    $("login").classList.add("hidden");
    $("app").classList.remove("hidden");
    showPage((location.hash || "#overview").slice(1), false);
    connectStream();
    refresh();
    refreshPlayers();
  }
  function disconnectStream() { if (stream) { stream.close(); stream = null; } }
  function connectStream() {
    disconnectStream();
    stream = new EventSource("/dashboard/stream");
    stream.onopen = () => {
      const streamDot = $("streamDot");
      const sidebarDot = $("sidebarDot");
      if (streamDot) streamDot.className = "dot online";
      if (sidebarDot) sidebarDot.className = "dot online";
      text("streamText", "Live feed connected");
      text("sidebarStatus", "Live feed connected");
    };
    stream.onmessage = (event) => {
      try {
        const payload = JSON.parse(event.data);
        if (payload.type === "snapshot") render(payload.data);
      } catch (error) { console.error("Dashboard update error", error); }
    };
    stream.onerror = () => {
      const streamDot = $("streamDot");
      const sidebarDot = $("sidebarDot");
      if (streamDot) streamDot.className = "dot offline";
      if (sidebarDot) sidebarDot.className = "dot offline";
      text("streamText", "Reconnecting…");
      text("sidebarStatus", "Reconnecting to live feed");
    };
  }
  async function refresh() {
    try { render(await request("/dashboard/api/snapshot")); }
    catch (error) {
      if (error.message.includes("login")) { disconnectStream(); $("app").classList.add("hidden"); $("login").classList.remove("hidden"); }
      else text("updatedAt", `Refresh failed: ${error.message}`);
    }
  }
  function render(data) {
    latest = data;
    const d = data.discord || {}, r = data.roblox || {};
    text("updatedAt", `Updated ${formatTime(data.generatedAt)} · process uptime ${duration(data.uptimeSeconds)}`);
    text("statDiscord", d.status === "online" ? "ONLINE" : String(d.status || "STARTING").toUpperCase());
    text("statDiscordFoot", d.user || "Discord client not ready");
    text("statServers", `${r.activeServers || 0} / ${r.knownServers || 0}`);
    text("statServersFoot", r.activeServers ? "Live game servers reporting in" : "No fresh game-server heartbeats");
    text("statPublishes", r.published || 0);
    text("statPublishesFoot", r.lastPublishAt ? `Last publish ${formatTime(r.lastPublishAt)} (${ago(Date.now()-r.lastPublishAt)}) · HTTP ${r.lastPublishStatus || "?"}` : "No publish recorded yet");
    text("statAuth", r.authFailures || 0);
    text("statAuthFoot", r.authFailures ? "Check x-api-key / Roblox Secret matching" : "No rejected game events");
    text("overviewDiscordStatus", d.status || "starting");
    text("overviewDiscordHint", d.user || "Discord client not ready");
    $("overviewDiscordStatus").className = `plain-status ${d.status === "online" ? "ok" : d.status === "offline" ? "bad" : ""}`;
    text("overviewRobloxStatus", r.status === "online" ? "Reporting" : "Waiting");
    text("overviewRobloxHint", r.activeServers ? `${r.activeServers} live server(s) · ${r.inboundEvents || 0} inbound event(s)` : "No fresh game-server heartbeats");
    $("overviewRobloxStatus").className = `plain-status ${r.status === "online" ? "ok" : ""}`;
    renderOverviewActivity(data.activity || []);
    setPill($("discordPill"), d.status || "starting", d.status === "online" ? "ok" : d.status === "offline" ? "bad" : "warn");
    text("discordUser", d.user || "Discord Gateway");
    text("discordPing", d.ping == null ? "—" : `${Math.round(d.ping)} ms`);
    text("discordGuilds", d.guildCount ?? 0);
    text("discordReady", formatTime(d.lastReadyAt));
    text("discordError", d.lastError || "None recorded");
    setPill($("robloxPill"), r.status === "online" ? "game servers online" : "waiting for game server", r.status === "online" ? "ok" : "warn");
    text("robloxInbound", r.inboundEvents || 0);
    text("robloxFailures", r.publishFailures || 0);
    text("robloxLastEvent", r.lastInboundAt ? `${r.lastInboundType || "event"} · ${formatTime(r.lastInboundAt)} (${ago(Date.now()-r.lastInboundAt)})` : "—");
    text("robloxError", r.lastError || "None recorded");
    const pending=data.requests || {};
    text("pendingPing", pending.ping ?? 0);
    text("pendingPlayers", pending.players ?? 0);
    text("pendingLookups", pending.lookups ?? 0);
    text("pendingModeration", pending.moderation ?? 0);
    const playerSummary = data.playerSummary || {};
    text("playersOnlineSummary", playerSummary.online ?? 0);
    text("sessionsSummary", playerSummary.savedSessions ?? 0);
    text("inventorySummary", playerSummary.withInventory ?? 0);
    renderServers(data.servers || []);
    renderLogs(data.activity || []);
  }
  function renderServers(servers) {
    const body = $("serverRows"); body.replaceChildren();
    text("serverCount", `${servers.filter(s=>s.status==="online").length} active · ${servers.length} known`);
    if (!servers.length) { const tr=document.createElement("tr"), td=document.createElement("td"); td.colSpan=9; td.className="empty"; td.textContent="No server heartbeats received yet. Start a live Roblox server with the updated ModuleScript."; tr.append(td); body.append(tr); return; }
    for (const server of servers) {
      const tr=document.createElement("tr");
      const serverCell = document.createElement("td");
      serverCell.className = "server-id mono";
      serverCell.textContent = server.serverId ? String(server.serverId).slice(0,12) : "unknown";
      serverCell.title = server.serverId || "";
      tr.append(serverCell);
      const stateCell = document.createElement("td");
      const state = document.createElement("span");
      state.className = `server-state ${server.status || "stale"}`;
      state.textContent = server.status || "unknown";
      stateCell.append(state);
      tr.append(stateCell);
      const vals=[
        [server.players ?? 0, "mono"],
        [duration(server.uptimeSeconds), "mono"],
        [`${server.queue ?? 0}${server.inFlight ? ` / ${server.inFlight} active` : ""}`, "mono"],
        [`${server.sent ?? 0} / ${server.failed ?? 0} / ${server.dropped ?? 0}`, "mono"],
        [server.commandsReceived ?? 0, "mono"],
        [server.subscription || "unknown", ""],
        [server.lastSeenAgoMs == null ? "—" : `${formatTime(Date.now() - Number(server.lastSeenAgoMs))} (${ago(server.lastSeenAgoMs)})`, "mono"],
      ];
      vals.forEach(([value, cls]) => { const td=document.createElement("td"); td.className=cls; td.textContent=value; tr.append(td); });
      body.append(tr);
    }
  }
  function makeElement(tag, className, value) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (value !== undefined && value !== null) el.textContent = String(value);
    return el;
  }
  function humanizeKey(name) {
    return String(name ?? "")
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/_/g, " ")
      .replace(/\bpd\b/gi, "PD")
      .replace(/\bid\b/gi, "ID")
      .replace(/^./, (ch) => ch.toUpperCase());
  }
  function extractColorHex(value) {
    if (Array.isArray(value) && value.length === 3 && value.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1)) {
      return "#" + value.map((n) => Math.round(n * 255).toString(16).padStart(2, "0")).join("").toUpperCase();
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const keys = Object.keys(value);
    if (keys.length !== 3 || !["r", "g", "b"].every((k) => k in value)) return null;
    const channels = [value.r, value.g, value.b].map(Number);
    if (channels.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return null;
    const isUnit = channels.every((n) => n <= 1);
    const toByte = (n) => Math.max(0, Math.min(255, Math.round(isUnit ? n * 255 : n)));
    return "#" + channels.map((n) => toByte(n).toString(16).padStart(2, "0")).join("").toUpperCase();
  }
  function isXYZObject(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const keys = Object.keys(value);
    return keys.length === 3 && ["x", "y", "z"].every((k) => k in value && Number.isFinite(Number(value[k])));
  }
  function unwrapSingleValue(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return { unwrapped: false, val: value };
    const entries = Object.entries(value);
    if (entries.length === 1) {
      const [k, v] = entries[0];
      if (["value", "points", "amount", "count", "state", "status"].includes(k.toLowerCase()) && (v === null || typeof v !== "object")) {
        return { unwrapped: true, key: k, val: v };
      }
    }
    return { unwrapped: false, val: value };
  }
  function countInventory(inventory) {
    if (Array.isArray(inventory)) return inventory.length;
    if (!inventory || typeof inventory !== "object") return 0;
    if (Array.isArray(inventory.tools)) return inventory.tools.length;
    if (Array.isArray(inventory.items)) return inventory.items.length;
    if (Array.isArray(inventory.entries)) return inventory.entries.length;
    const vals = Object.values(inventory);
    if (vals.length && vals.every((v) => Array.isArray(v))) {
      return vals.reduce((sum, arr) => sum + arr.length, 0);
    }
    return Object.keys(inventory).length;
  }
  async function refreshPlayers() {
    if (playerRefreshBusy || $("app").classList.contains("hidden")) return;
    playerRefreshBusy = true;
    try {
      const params = new URLSearchParams({ view: $("playerView").value, q: $("playerSearch").value.trim() });
      const data = await request(`/dashboard/api/players?${params}`);
      playerRows = data.players || [];
      text("playersOnlineSummary", data.totals?.online ?? 0);
      text("sessionsSummary", data.totals?.savedSessions ?? 0);
      text("inventorySummary", data.totals?.withInventory ?? 0);
      renderPlayerRows();
      if (selectedPlayerId) await loadPlayerDetail(selectedPlayerId, true);
      const mode = $("playerView").value === "sessions" ? "saved session records" : "live players";
      text("playersFootnote", `${playerRows.length} ${mode} shown · live data updates around every 30 seconds`);
    } catch (error) {
      text("playersFootnote", `Player data unavailable: ${error.message}`);
    } finally { playerRefreshBusy = false; }
  }
  function renderPlayerRows() {
    const body = $("playerRows"); body.replaceChildren();
    if (!playerRows.length) {
      const tr = document.createElement("tr");
      const td = makeElement("td", "empty", $("playerView").value === "sessions" ? "No saved session records have been received yet." : "No live players reported. Start a live Roblox server with the updated ModuleScript.");
      td.colSpan = 6; tr.append(td); body.append(tr); return;
    }
    for (const player of playerRows) {
      const tr = document.createElement("tr"); tr.dataset.userId = String(player.userId);
      if (String(player.userId) === String(selectedPlayerId)) tr.classList.add("selected");
      const nameCell = makeElement("td", "");
      const nameWrap = makeElement("div", "player-name-cell");
      nameWrap.append(makeElement("strong", "", player.displayName || player.name || `User ${player.userId}`));
      nameWrap.append(makeElement("small", "", player.name || "")); nameCell.append(nameWrap);
      const idCell = makeElement("td", "mono", player.userId);
      const serverCell = makeElement("td", "", `${String(player.serverId || "—").slice(0, 10)}${player.team ? ` · ${player.team}` : ""}`);
      const health = $("playerView").value === "sessions" ? "Saved" : (player.health == null ? "—" : `${Math.round(player.health)} / ${Math.round(player.maxHealth || 0)}`);
      const healthCell = makeElement("td", "mono", health);
      const itemCell = makeElement("td", "mono", player.inventoryCount ?? countInventory(player.inventory));
      const timestamp = $("playerView").value === "sessions" ? (player.savedAt ? player.savedAt * 1000 : null) : player.updatedAt;
      const updatedCell = makeElement("td", "mono");
      if (timestamp) {
        updatedCell.append(makeElement("div", "", formatTime(timestamp)));
        updatedCell.append(makeElement("small", "muted", ago(Date.now() - timestamp)));
      } else updatedCell.textContent = "—";
      tr.append(nameCell, idCell, serverCell, healthCell, itemCell, updatedCell);
      tr.addEventListener("click", () => loadPlayerDetail(player.userId)); body.append(tr);
    }
  }
  function formatInlineValue(value, keyHint = "") {
    if (value === null || value === undefined || value === "") return "None";
    if (typeof value === "boolean") return value ? "Yes" : "No";
    if (typeof value === "number") {
      return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
    }
    if (typeof value === "string") return value.slice(0, 500);
    if (Array.isArray(value)) {
      if (!value.length) return "None";
      if (/color/i.test(keyHint) && value.length === 2 && value.every((n) => Number.isInteger(n))) {
        return value.join(", ");
      }
      const arrHex = /color/i.test(keyHint) ? extractColorHex(value) : null;
      if (arrHex) return arrHex;
      if (value.every((item) => item === null || typeof item !== "object")) {
        return value.slice(0, 20).map((item) => formatInlineValue(item)).join(", ");
      }
      return value.slice(0, 12).map((item) => {
        if (item && typeof item === "object") {
          return item.name || item.Name || item.id || item.skill || formatInlineValue(Object.values(item)[0]);
        }
        return formatInlineValue(item);
      }).join(", ");
    }
    if (typeof value === "object") {
      const hex = extractColorHex(value);
      if (hex) return hex;
      if (isXYZObject(value)) {
        return `${Number(value.x).toFixed(1)}, ${Number(value.y).toFixed(1)}, ${Number(value.z).toFixed(1)}`;
      }
      const single = unwrapSingleValue(value);
      if (single.unwrapped) return formatInlineValue(single.val, single.key);
      const entries = Object.entries(value);
      if (!entries.length) return "None";
      return entries.slice(0, 8).map(([k, v]) => `${humanizeKey(k)}: ${formatInlineValue(v, k)}`).join(" · ");
    }
    return String(value).slice(0, 500);
  }
  function displayValue(value) {
    return formatInlineValue(value);
  }
  function makeValueNode(value, keyHint = "") {
    const hex = (!Array.isArray(value) || /color/i.test(keyHint)) ? extractColorHex(value) : null;
    if (hex) {
      const wrap = makeElement("span", "color-badge");
      const swatch = makeElement("span", "color-swatch");
      swatch.style.backgroundColor = hex;
      wrap.append(swatch, document.createTextNode(hex));
      return wrap;
    }
    return makeElement("span", "", formatInlineValue(value, keyHint));
  }
  function isNestedStructuredObject(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    if (extractColorHex(value) || isXYZObject(value)) return false;
    if (unwrapSingleValue(value).unwrapped) return false;
    return Object.keys(value).length > 0;
  }
  function appendKeyValues(container, object, emptyText = "No data recorded", depth = 0) {
    if (object === null || object === undefined || object === "") {
      container.append(makeElement("div", "player-data-empty", emptyText)); return;
    }
    if (depth === 0) {
      const topSingle = unwrapSingleValue(object);
      if (topSingle.unwrapped) {
        const list = makeElement("div", "player-data-list");
        const row = makeElement("div", "player-data-row");
        row.append(makeElement("span", "", "Status"), makeValueNode(topSingle.val, topSingle.key));
        list.append(row);
        container.append(list);
        return;
      }
    }
    let entries;
    if (Array.isArray(object)) {
      if (!object.length) { container.append(makeElement("div", "player-data-empty", emptyText)); return; }
      entries = object.map((value, index) => [`#${index + 1}`, value]);
    } else if (typeof object === "object") {
      entries = Object.entries(object);
    } else {
      entries = [["Value", object]];
    }
    if (!entries.length) { container.append(makeElement("div", "player-data-empty", emptyText)); return; }
    const list = makeElement("div", "player-data-list");
    for (const [rawKey, rawVal] of entries.slice(0, 50)) {
      const label = rawKey.startsWith("#") ? rawKey : humanizeKey(rawKey);
      const unwrapped = unwrapSingleValue(rawVal);
      const val = unwrapped.unwrapped ? unwrapped.val : rawVal;

      if (depth < 2 && isNestedStructuredObject(val)) {
        const group = makeElement("div", "player-nested-group");
        group.append(makeElement("div", "player-nested-label", label));
        const nestedWrap = makeElement("div", "player-nested-list");
        appendKeyValues(nestedWrap, val, "None", depth + 1);
        group.append(nestedWrap);
        list.append(group);
      } else if (depth < 2 && Array.isArray(val) && val.length > 0 && val.every((item) => isNestedStructuredObject(item))) {
        const group = makeElement("div", "player-nested-group");
        group.append(makeElement("div", "player-nested-label", `${label} (${val.length})`));
        const nestedWrap = makeElement("div", "player-nested-list");
        val.slice(0, 20).forEach((item, idx) => {
          const itemTitle = item.name || item.Name || item.id || `#${idx + 1}`;
          const row = makeElement("div", "player-data-row");
          row.append(makeElement("span", "", String(itemTitle)), makeValueNode(item, rawKey));
          nestedWrap.append(row);
        });
        group.append(nestedWrap);
        list.append(group);
      } else {
        const row = makeElement("div", "player-data-row");
        row.append(makeElement("span", "", label), makeValueNode(val, rawKey));
        list.append(row);
      }
    }
    container.append(list);
  }
  function renderInventoryItemList(container, entries, emptyMessage = "Empty") {
    if (!entries.length) {
      container.append(makeElement("div", "player-data-empty", emptyMessage));
      return;
    }
    const list = makeElement("div", "");
    for (const item of entries.slice(0, 100)) {
      if (typeof item === "string" || typeof item === "number") {
        list.append(makeElement("span", "player-chip", String(item)));
        continue;
      }
      const card = makeElement("div", "inventory-entry");
      const name = item?.name || item?.Name || item?.itemName || item?.id || "Unknown item";
      const head = makeElement("div", "inventory-entry-head");
      head.append(makeElement("strong", "", String(name)));
      if (item?.equipped) head.append(makeElement("span", "player-chip equipped", "Equipped"));
      card.append(head);
      const meta = [];
      for (const key of ["quantity", "amount", "count", "rarity", "className", "toolTip", "value"]) {
        if (item?.[key] !== undefined && item[key] !== null && item[key] !== "") {
          meta.push(`${humanizeKey(key)}: ${formatInlineValue(item[key], key)}`);
        }
      }
      if (meta.length) card.append(makeElement("div", "inventory-entry-meta", meta.join(" · ")));
      if (item?.attributes && typeof item.attributes === "object" && Object.keys(item.attributes).length) {
        const details = document.createElement("details");
        details.append(makeElement("summary", "", "Item attributes"));
        appendKeyValues(details, item.attributes);
        card.append(details);
      }
      list.append(card);
    }
    container.append(list);
  }
  function appendInventory(container, inventory) {
    const entries = Array.isArray(inventory) ? inventory
      : Array.isArray(inventory?.tools) ? inventory.tools
      : Array.isArray(inventory?.items) ? inventory.items
      : Array.isArray(inventory?.entries) ? inventory.entries
      : null;
    if (entries) {
      renderInventoryItemList(container, entries, "No inventory items were reported.");
      return;
    }
    if (inventory && typeof inventory === "object") {
      const objEntries = Object.entries(inventory);
      if (objEntries.length && objEntries.every(([, v]) => Array.isArray(v))) {
        const list = makeElement("div", "player-data-list");
        const total = objEntries.reduce((sum, [, arr]) => sum + arr.length, 0);
        if (total === 0) {
          for (const [slotGroup] of objEntries) {
            const row = makeElement("div", "player-data-row");
            row.append(makeElement("span", "", humanizeKey(slotGroup)), makeElement("span", "muted", "Empty"));
            list.append(row);
          }
          container.append(list);
          return;
        }
        for (const [slotGroup, arr] of objEntries) {
          const groupWrap = makeElement("div", "inv-group");
          groupWrap.append(makeElement("div", "inv-group-label", `${humanizeKey(slotGroup)} (${arr.length})`));
          renderInventoryItemList(groupWrap, arr, "Empty");
          container.append(groupWrap);
        }
        return;
      }
    }
    appendKeyValues(container, inventory, "No inventory snapshot was saved.");
  }
  function addPlayerSection(container, title, value, type = "kv") {
    const section = makeElement("section", "player-detail-section");
    section.append(makeElement("h4", "", title));
    if (type === "inventory") appendInventory(section, value); else appendKeyValues(section, value);
    container.append(section);
  }
  async function loadPlayerDetail(userId, quiet = false) {
    selectedPlayerId = userId;
    if (!quiet) renderPlayerRows();
    const panel = $("playerDetail");
    if (!quiet) panel.replaceChildren(makeElement("div", "empty", "Loading player data…"));
    try {
      const data = await request(`/dashboard/api/players/${encodeURIComponent(userId)}`);
      panel.replaceChildren();
      const live = data.live, session = data.lastSession;
      const title = live?.displayName || live?.name || session?.character?.Name || session?.displayName || session?.username || `User ${userId}`;
      const head = makeElement("div", "player-detail-head"), titleBlock = document.createElement("div");
      titleBlock.append(makeElement("h3", "", title), makeElement("p", "", `${live?.name || session?.username || "Roblox player"} · ${userId}`));
      const profile = makeElement("a", "player-profile-link", "Roblox profile ↗");
      profile.href = `https://www.roblox.com/users/${encodeURIComponent(userId)}/profile`; profile.target = "_blank"; profile.rel = "noopener noreferrer";
      head.append(titleBlock, profile); panel.append(head);

      if (live?.online) {
        const overview = makeElement("section", "player-detail-section"); overview.append(makeElement("h4", "", "Live player"));
        const fields = {
          Status: "Online", Character: live.character || "Not spawned", Team: live.team || "No team",
          "Account age": live.accountAgeDays == null ? "—" : `${live.accountAgeDays} days`,
          Membership: live.membershipType || "Unknown", Health: live.health == null ? "—" : `${live.health} / ${live.maxHealth ?? "—"}`,
          "Walk speed": live.humanoid?.walkSpeed ?? "—", "Jump power": live.humanoid?.jumpPower ?? live.humanoid?.jumpHeight ?? "—",
          "Rig type": live.humanoid?.rigType || "—", "Humanoid state": live.humanoid?.state || "—",
          Server: live.serverId || "—", "Place ID": live.placeId || "—",
          Position: live.position ? formatInlineValue(live.position) : "—",
          Updated: live.updatedAt ? `${formatTime(live.updatedAt)} (${ago(Date.now() - live.updatedAt)})` : "—"
        };
        const grid = makeElement("div", "player-kv");
        for (const [key, value] of Object.entries(fields)) {
          const item = makeElement("div", "player-kv-item"); item.append(makeElement("span", "", key), makeElement("strong", "", value)); grid.append(item);
        }
        overview.append(grid); panel.append(overview);
        addPlayerSection(panel, "Inventory · live tools", live.inventory, "inventory");
        addPlayerSection(panel, "Character details", live.characterData);
        addPlayerSection(panel, "Leaderstats", live.stats);
        addPlayerSection(panel, "Player attributes", live.attributes);
        addPlayerSection(panel, "Character appearance", live.appearance);
        addPlayerSection(panel, "Character attributes", live.characterAttributes);
        addPlayerSection(panel, "Humanoid details", live.humanoid);
        if (live.gameData && Object.keys(live.gameData).length) {
          for (const [key, value] of Object.entries(live.gameData)) addPlayerSection(panel, `Game data · ${humanizeKey(key)}`, value, key.toLowerCase().includes("inventory") ? "inventory" : "kv");
        }
      } else panel.append(makeElement("div", "player-data-empty", "This player is not in a recently reporting live server."));

      if (session) {
        const sessionHead = makeElement("section", "player-detail-section");
        sessionHead.append(makeElement("h4", "", `Last saved session${session.savedAt ? ` · ${formatTime(session.savedAt * 1000)}` : ""}`)); panel.append(sessionHead);
        addPlayerSection(panel, "Saved character", session.character);
        addPlayerSection(panel, "Saved inventory", session.inventory, "inventory");
        addPlayerSection(panel, "Saved stats", session.stats);
        addPlayerSection(panel, "Currencies", session.currencies);
        addPlayerSection(panel, "Progression", session.progression);
        addPlayerSection(panel, "Permanent-death state", session.pdState);
        if (session.position) {
          const posSection = makeElement("section", "player-detail-section");
          posSection.append(makeElement("h4", "", "Last position"));
          const posList = makeElement("div", "player-data-list");
          const posRow = makeElement("div", "player-data-row");
          posRow.append(makeElement("span", "", "Coordinates"), makeElement("span", "mono", formatInlineValue(session.position)));
          posList.append(posRow);
          posSection.append(posList);
          panel.append(posSection);
        }
      } else panel.append(makeElement("div", "player-detail-section player-data-empty", "No saved last-session snapshot exists for this UserId yet."));
      if (data.waved) panel.append(makeElement("div", "player-footnote", `Waved: ${data.waved.approved ? `Approved as ${data.waved.approvedName}` : "Not approved"}${data.waved.isPermanentlyDead ? " · Permanently dead" : ""}`));
      renderPlayerRows();
    } catch (error) {
      if (!quiet) panel.replaceChildren(makeElement("div", "player-data-empty", error.message));
    }
  }

  function renderOverviewActivity(entries) {
    const box = $("overviewActivity");
    if (!box) return;
    box.replaceChildren();
    const rows = (entries || []).slice(0, 5);
    if (!rows.length) {
      box.append(makeElement("div", "empty", "No recent events recorded."));
      return;
    }
    for (const entry of rows) {
      const row = makeElement("div", "overview-event");
      const time = makeElement("time", "", formatTime(entry.time));
      const source = makeElement("span", "event-source", entry.source || "system");
      const message = makeElement("span", "event-message", entry.message || "");
      row.append(time, source, message);
      box.append(row);
    }
  }
  function moveNavIndicator(page) {
    const indicator = $("navIndicator");
    const activeLink = document.querySelector(`.nav-link[data-page="${page}"]`);
    if (!indicator || !activeLink) return;
    indicator.style.height = activeLink.offsetHeight + "px";
    indicator.style.transform = `translate3d(0, ${activeLink.offsetTop}px, 0)`;
    indicator.style.opacity = "1";
  }

  

  function showPage(name, updateHash = true) {
    const valid = new Set(["overview", "servers", "players", "activity", "connections", "requests"]);
    const page = valid.has(name) ? name : "overview";

    document.querySelectorAll(".page-view").forEach((view) => {
      const viewName = view.dataset.pageView || view.id.replace(/^page-/, "");
      view.classList.toggle("active", viewName === page);
    });

    document.querySelectorAll(".nav-link[data-page]").forEach((link) => {
      const active = link.dataset.page === page;
      link.classList.toggle("active", active);
      if (active) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    });

    const titles = {
      overview: "Overview",
      servers: "Game servers",
      players: "Players & data",
      activity: "Activity & logs",
      connections: "Connections",
      requests: "Requests"
    };
    const titleElement = $("topbarTitle") || $("topbarPageLabel");
    if (titleElement) titleElement.textContent = titles[page];

    moveNavIndicator(page);
    if (updateHash && location.hash !== `#${page}`) {
      history.pushState({ page }, "", `#${page}`);
    }
    if (page === "players") refreshPlayers();
    if (page === "activity" && latest) renderLogs(latest.activity || []);
  }

  function renderLogs(entries) {
    if (paused) return;
    const source = $("sourceFilter").value;
    const query = $("logSearch").value.trim().toLowerCase();
    const filtered = entries.filter(entry => {
      const src=String(entry.source||"system").toLowerCase();
      const text=[entry.message,JSON.stringify(entry.meta||{})].join(" ").toLowerCase();
      return (source==="all" || src===source) && (!query || text.includes(query));
    });
    const box=$("logbox"); box.replaceChildren();
    if (!filtered.length) { const empty=document.createElement("div"); empty.className="empty"; empty.textContent="No events match this filter."; box.append(empty); return; }
    for (const entry of filtered.slice(0,150)) {
      const row=document.createElement("div"); row.className=`logrow level-${entry.level||"info"}`;
      const time=document.createElement("time");
      time.className="logtime";
      const eventTimestamp = Number(entry.time);
      if (Number.isFinite(eventTimestamp) && eventTimestamp > 0) {
        time.dateTime = new Date(eventTimestamp).toISOString();
        time.append(
          makeElement("span", "log-date", formatDate(eventTimestamp)),
          makeElement("span", "log-clock", formatClock(eventTimestamp))
        );
      } else time.textContent = "—";
      const src=document.createElement("span"); src.className=`source ${entry.source||"system"}`; src.textContent=entry.source||"system";
      const message=document.createElement("span"); message.className="logmessage"; message.textContent=entry.message||"";
      if (entry.meta && Object.keys(entry.meta).length) { const meta=document.createElement("small"); meta.className="logmeta"; meta.textContent=Object.entries(entry.meta).map(([k,v])=>`${k}: ${typeof v==="object"?JSON.stringify(v):String(v)}`).join(" · "); message.append(meta); }
      row.append(time,src,message); box.append(row);
    }
    text("logFoot", `${filtered.length} events shown · newest first · browser filters do not delete server logs`);
  }
  $("loginForm").addEventListener("submit", async (event) => {
    event.preventDefault(); $("loginError").textContent="";
    try { await request("/dashboard/login", { method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({password:$("password").value}) }); $("password").value=""; openApp(); }
    catch(error) { $("loginError").textContent=error.message; }
  });
  $("logoutBtn").addEventListener("click", async () => { disconnectStream(); await request("/dashboard/logout",{method:"POST"}).catch(()=>{}); $("app").classList.add("hidden"); $("login").classList.remove("hidden"); });
  $("refreshBtn").addEventListener("click", refresh);
  $("testPingBtn").addEventListener("click", async () => {
    const button=$("testPingBtn"); button.disabled=true; button.textContent="Sending ping…"; text("testPingResult","Publishing a read-only test ping to all subscribed live servers…");
    try {
      const result=await request("/dashboard/api/ping",{method:"POST"});
      text("testPingResult", result.serverCount ? `${result.serverCount} Roblox server(s) replied in ${(result.elapsedMs/1000).toFixed(1)}s.` : `No Roblox servers replied after ${(result.elapsedMs/1000).toFixed(1)}s. Check that a live server is subscribed and inspect the server Output.`);
      await refresh();
    } catch(error) { text("testPingResult",`Ping failed: ${error.message}`); }
    finally { button.disabled=false; button.textContent="◎ Test Roblox ping"; }
  });
  $("playerSearch").addEventListener("input", () => refreshPlayers());
  $("playerView").addEventListener("change", () => { selectedPlayerId = null; $("playerDetail").replaceChildren(makeElement("div", "empty", "Select a player to inspect details.")); refreshPlayers(); });
  $("playerRefreshBtn").addEventListener("click", refreshPlayers);
  $("sourceFilter").addEventListener("change", () => latest && renderLogs(latest.activity||[]));
  $("logSearch").addEventListener("input", () => latest && renderLogs(latest.activity||[]));
  $("globalSearch").addEventListener("input", () => {
    $("logSearch").value = $("globalSearch").value;
    if (latest) renderLogs(latest.activity || []);
  });
  $("globalSearch").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      $("logSearch").value = $("globalSearch").value;
      showPage("activity");
      if (latest) renderLogs(latest.activity || []);
    }
  });

    // Tenor dancing cat controls
  const catRoam = $("catRoam");
  const catDanceBtn = $("catDanceBtn");

  if (catDanceBtn) {
    const catImg = catDanceBtn.querySelector("img");

    if (catImg) {
      catImg.addEventListener("error", () => {
        catDanceBtn.classList.add("fallback");
      });
    }

    catDanceBtn.addEventListener("click", () => {
      catRoam?.classList.toggle("turbo");
    });
  }
  
  document.querySelectorAll(".nav-link[data-page]").forEach((link) => {
    link.addEventListener("click", (event) => {
      event.preventDefault();
      showPage(link.dataset.page);
    });
  });
  document.querySelectorAll("[data-go-page], [data-go]").forEach((link) => {
    link.addEventListener("click", (event) => {
      event.preventDefault();
      showPage(link.dataset.goPage || link.dataset.go);
    });
  });
  window.addEventListener("hashchange", () => {
    if (!$("app").classList.contains("hidden")) showPage((location.hash || "#overview").slice(1), false);
  });
  window.addEventListener("resize", () => {
    const active = document.querySelector(".nav-link.active");
    if (active) moveNavIndicator(active.dataset.page);
  });
  $("pauseBtn").addEventListener("click", () => { paused=!paused; $("pauseBtn").textContent=paused?"Resume":"Pause"; if(!paused && latest) renderLogs(latest.activity||[]); });
  checkSession().catch(error => { $("loginError").textContent=error.message; });
  checkSession().catch(error => { $("loginError").textContent=error.message; });
  setInterval(() => { if(!$("app").classList.contains("hidden")) refresh(); }, 12000);
  setInterval(() => { if (!$("app").classList.contains("hidden")) refreshPlayers(); }, 15000);
})();