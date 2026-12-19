const { randomUUID } = require("node:crypto");
const path = require("node:path");
const express = require("express");
const { Client, GatewayIntentBits, EmbedBuilder, Events, MessageFlags, PermissionFlagsBits, REST, Routes, SlashCommandBuilder } = require("discord.js");
const { botToken, guildId, robloxApiKey, universeId, sharedSecret, dashboardPassword, dashboardEnabled, port, topicName, collectMs, pingTimeoutMs, lookupTimeoutMs, moderationTimeoutMs, channelIds, eventConfig, fallbackEvent, staffPermission } = require("./lib/config");
const { createDashboardSecurity, secretMatches } = require("./lib/security");
const dashboardSecurity = createDashboardSecurity({ dashboardPassword, dashboardEnabled });
const { dashboardCookieIsValid, requireDashboard, createSessionToken, requireSameOrigin } = dashboardSecurity;
const { createPersistence } = require("./lib/persistence");
const { wavedMembers, lastSessions, persistentStateReady, persistMap } = createPersistence({
  dataDirectory: path.join(__dirname, "data"),
  onError: (fileName, error) => {
    console.error(`Failed to save ${fileName}:`, error);
    monitorLog("system", "error", `Failed to save ${fileName}`, { error: String(error.message || error).slice(0, 240) });
  }
});

const pendingRequests = new Map();
const pendingPings = new Map();
const pendingLookups = new Map();
const pendingModeration = new Map();

const monitorLogLimit = 500;
const activeServerWindowMs = 90_000;
const monitorLogs = [];
const dashboardStreams = new Set();
const gameServers = new Map();
const livePlayers = new Map();
const livePlayerWindowMs = 120_000;
const recentEventIds = new Map();
const dashboardLoginAttempts = new Map();
const monitorState = {
	startedAt: Date.now(),
	discord: {
		status: "starting",
		user: null,
		guildCount: 0,
		ping: null,
		lastReadyAt: null,
		lastDisconnectAt: null,
		lastError: null,
		lastEventAt: null,
	},
	roblox: {
		published: 0,
		publishFailures: 0,
		authFailures: 0,
		inboundEvents: 0,
		lastPublishAt: null,
		lastPublishStatus: null,
		lastInboundAt: null,
		lastInboundType: null,
		lastError: null,
	},
};

function monitorLog(source, level, message, meta = {}) {
	const entry = {
		id: randomUUID(),
		time: Date.now(),
		source: String(source || "system").slice(0, 24),
		level: String(level || "info").slice(0, 12),
		message: String(message || "").slice(0, 500),
		meta: meta && typeof meta === "object" ? meta : {},
	};
	monitorLogs.unshift(entry);
	if (monitorLogs.length > monitorLogLimit) monitorLogs.length = monitorLogLimit;
	for (const stream of dashboardStreams) {
		try { stream.write(`data: ${JSON.stringify({ type: "log", entry })}\n\n`); } catch { dashboardStreams.delete(stream); }
	}
	return entry;
}

function safeTimestamp(value) {
	return Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
}

function updateGameServer(body, eventType) {
	const serverId = String(body.serverId || "").slice(0, 128);
	if (!serverId) return;
	const now = Date.now();
	const fields = body.fields && typeof body.fields === "object" ? body.fields : {};
	const previous = gameServers.get(serverId) || {
		serverId,
		firstSeenAt: now,
		isOnline: true,
	};
	previous.serverId = serverId;
	previous.lastSeenAt = now;
	previous.lastEvent = eventType;
	previous.isOnline = eventType !== "serverclosing";
	if (eventType === "serveronline") previous.firstSeenAt = now;
	if (eventType === "serverclosing") {
		previous.closedAt = now;
		for (const [userId, player] of livePlayers) {
			if (player.serverId === serverId && player.online) livePlayers.set(userId, { ...player, online: false, leftAt: now, updatedAt: now });
		}
	}
	const numberField = (name, oldValue = null) => {
		const value = Number(fields[name]);
		return Number.isFinite(value) ? value : oldValue;
	};
	previous.placeId = numberField("Place ID", previous.placeId);
	previous.players = numberField("Players", previous.players ?? 0);
	previous.uptimeSeconds = numberField("Uptime Seconds", previous.uptimeSeconds);
	previous.queue = numberField("Queue", previous.queue);
	previous.inFlight = numberField("In Flight", previous.inFlight);
	previous.sent = numberField("Sent", previous.sent);
	previous.failed = numberField("Failed", previous.failed);
	previous.dropped = numberField("Dropped", previous.dropped);
	previous.commandsReceived = numberField("Commands Received", previous.commandsReceived);
	if (typeof fields.Subscription === "string") previous.subscription = fields.Subscription;
	else if (typeof fields.Subscription === "boolean") previous.subscription = fields.Subscription ? "subscribed" : "pending";
	if (fields["Job ID"]) previous.jobId = String(fields["Job ID"]).slice(0, 128);
	gameServers.set(serverId, previous);
	while (gameServers.size > 250) gameServers.delete(gameServers.keys().next().value);
}

function boundedText(value, max = 100) {
	return String(value ?? "").slice(0, max);
}

function safeNumber(value, min = -1e9, max = 1e9) {
	const number = Number(value);
	return Number.isFinite(number) && number >= min && number <= max ? number : null;
}

function sanitizePlayerObject(raw, depth = 0) {
	if (raw === null || raw === undefined) return raw ?? null;
	if (typeof raw === "string") return raw.slice(0, 200);
	if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
	if (typeof raw === "boolean") return raw;
	if (depth >= 4) return "[nested data omitted]";
	if (Array.isArray(raw)) return raw.slice(0, 60).map((item) => sanitizePlayerObject(item, depth + 1));
	if (typeof raw === "object") {
		const result = {};
		for (const [key, value] of Object.entries(raw).slice(0, 50)) result[boundedText(key, 60)] = sanitizePlayerObject(value, depth + 1);
		return result;
	}
	return String(raw).slice(0, 200);
}

function updatePlayersSnapshot(body) {
	const serverId = boundedText(body.serverId || "", 128);
	if (!serverId || !Array.isArray(body.players)) return 0;
	const now = Date.now();
	const incoming = body.players.slice(0, 100);
	const seen = new Set(incoming.map((player) => String(player?.userId ?? "")));

	for (const [userId, existing] of livePlayers) {
		if (existing.serverId === serverId && existing.online && !seen.has(userId)) {
			livePlayers.set(userId, { ...existing, online: false, leftAt: now, updatedAt: now });
		}
	}

	let accepted = 0;
	for (const raw of incoming) {
		if (!raw || typeof raw !== "object") continue;
		const userIdNumber = safeNumber(raw.userId, 1, 9e15);
		if (!Number.isSafeInteger(userIdNumber)) continue;
		const userId = String(userIdNumber);
		const previous = livePlayers.get(userId);
		const position = raw.position && typeof raw.position === "object" ? {
			x: safeNumber(raw.position.x, -1e7, 1e7),
			y: safeNumber(raw.position.y, -1e7, 1e7),
			z: safeNumber(raw.position.z, -1e7, 1e7),
		} : null;
		const rawCharacter = raw.character && typeof raw.character === "object" && !Array.isArray(raw.character) ? raw.character : null;
		const characterName = raw.characterName || rawCharacter?.name || rawCharacter?.Name || (typeof raw.character === "string" ? raw.character : "");
		const humanoidData = raw.humanoid ?? raw.humanoidData ?? raw.movementSettings ?? rawCharacter?.humanoid ?? {};
		livePlayers.set(userId, {
			userId: userIdNumber,
			name: boundedText(raw.name || `User ${userId}`, 50),
			displayName: boundedText(raw.displayName || raw.name || `User ${userId}`, 50),
			accountAgeDays: safeNumber(raw.accountAgeDays, 0, 100000),
			membershipType: boundedText(raw.membershipType || "Unknown", 40),
			team: boundedText(raw.team || "No team", 60),
			health: safeNumber(raw.health, 0, 1e6),
			maxHealth: safeNumber(raw.maxHealth, 0, 1e6),
			position,
			character: boundedText(characterName || "", 80),
			characterData: sanitizePlayerObject(raw.characterData ?? rawCharacter ?? {}),
			inventory: raw.inventory && typeof raw.inventory === "object" ? sanitizePlayerObject(raw.inventory) : { tools: [] },
			stats: raw.stats && typeof raw.stats === "object" ? sanitizePlayerObject(raw.stats) : (raw.leaderstats && typeof raw.leaderstats === "object" ? sanitizePlayerObject(raw.leaderstats) : {}),
			gameData: raw.gameData && typeof raw.gameData === "object" ? sanitizePlayerObject(raw.gameData) : {},
			attributes: sanitizePlayerObject(raw.attributes ?? raw.playerAttributes ?? {}),
			appearance: sanitizePlayerObject(raw.appearance ?? raw.characterAppearance ?? raw.appearanceData ?? rawCharacter?.appearance ?? rawCharacter?.Appearance ?? {}),
			characterAttributes: sanitizePlayerObject(raw.characterAttributes ?? rawCharacter?.attributes ?? rawCharacter?.Attributes ?? {}),
			humanoid: sanitizePlayerObject(humanoidData),
			serverId,
			placeId: safeNumber(body.fields?.["Place ID"], 0, 9e15),
			jobId: boundedText(body.fields?.["Job ID"] || "", 128),
			firstSeenAt: previous?.serverId === serverId && previous.online ? previous.firstSeenAt : now,
			updatedAt: now,
			online: true,
		});
		accepted += 1;
	}

	for (const [userId, player] of livePlayers) {
		if (!player.online && now - (player.updatedAt || 0) > 24 * 60 * 60 * 1000) livePlayers.delete(userId);
	}
	while (livePlayers.size > 5000) livePlayers.delete(livePlayers.keys().next().value);
	return accepted;
}

function inventoryItemCount(inventory) {
	if (Array.isArray(inventory)) return inventory.length;
	if (!inventory || typeof inventory !== "object") return 0;
	if (Array.isArray(inventory.tools)) return inventory.tools.length;
	if (Array.isArray(inventory.items)) return inventory.items.length;
	if (Array.isArray(inventory.entries)) return inventory.entries.length;
	return Object.keys(inventory).length;
}

function playerInventoryCount(player) {
	return inventoryItemCount(player?.inventory) + inventoryItemCount(player?.gameData?.inventory);
}

function hasProcessedEvent(eventId) {
	if (!eventId) return false;
	const now = Date.now();
	for (const [id, at] of recentEventIds) if (now - at > 10 * 60 * 1000) recentEventIds.delete(id);
	return recentEventIds.has(eventId);
}

function markEventProcessed(eventId) {
	if (!eventId) return;
	recentEventIds.set(eventId, Date.now());
	if (recentEventIds.size > 5000) recentEventIds.delete(recentEventIds.keys().next().value);
}

function createDashboardSnapshot() {
	const now = Date.now();
	const servers = [...gameServers.values()].map((server) => ({
		...server,
		status: server.isOnline && now - (server.lastSeenAt || 0) <= activeServerWindowMs ? "online" : "stale",
		lastSeenAgoMs: Math.max(0, now - (server.lastSeenAt || 0)),
	})).sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
	const activeServers = servers.filter((server) => server.status === "online").length;
	return {
		generatedAt: now,
		uptimeSeconds: Math.floor((now - monitorState.startedAt) / 1000),
		discord: {
			...monitorState.discord,
			ping: Number.isFinite(client.ws?.ping) && client.ws.ping >= 0 ? client.ws.ping : monitorState.discord.ping,
			guildCount: client.guilds?.cache?.size ?? monitorState.discord.guildCount,
		},
		roblox: {
			...monitorState.roblox,
			activeServers,
			knownServers: servers.length,
			status: activeServers > 0 ? "online" : "waiting",
		},
		servers: servers.slice(0, 100),
		playerSummary: {
			online: [...livePlayers.values()].filter((player) => player.online && now - (player.updatedAt || 0) <= livePlayerWindowMs).length,
			tracked: livePlayers.size,
			savedSessions: lastSessions.size,
			withInventory: [...livePlayers.values()].filter((player) => player.online && now - (player.updatedAt || 0) <= livePlayerWindowMs && playerInventoryCount(player) > 0).length,
		},
		requests: {
			ping: pendingPings.size,
			players: pendingRequests.size,
			lookups: pendingLookups.size,
			moderation: pendingModeration.size,
		},
		activity: monitorLogs.slice(0, 150),
	};
}

const client = new Client({
	intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
});

function trimToLines(text, maxLength) {
	if (text.length <= maxLength) return text;

	const cut = text.slice(0, maxLength - 2);
	const lastBreak = cut.lastIndexOf("\n");
	return `${lastBreak > 0 ? cut.slice(0, lastBreak) : cut}\n…`;
}

async function sendToChannel(channelKey, embed) {
	const channel = await client.channels.fetch(channelIds[channelKey] ?? channelIds.gamelogs);
	await channel.send({ embeds: [embed] });
}

function identityColorHex(color) {
	if (!color || typeof color !== "object") return null;
	const channels = [color.r, color.g, color.b].map(Number);
	if (channels.some((value) => !Number.isFinite(value) || value < 0 || value > 1)) return null;
	return channels.map((value) => Math.round(value * 255).toString(16).padStart(2, "0")).join("").toUpperCase();
}

function identityColorFromHex(value) {
	const hex = String(value ?? "").trim().replace(/^#/, "");
	if (!/^[0-9A-F]{6}$/i.test(hex)) return null;

	return {
		r: Number.parseInt(hex.slice(0, 2), 16) / 255,
		g: Number.parseInt(hex.slice(2, 4), 16) / 255,
		b: Number.parseInt(hex.slice(4, 6), 16) / 255,
	};
}

function identityColorValue(color) {
	const hex = identityColorHex(color);
	return hex ? Number.parseInt(hex, 16) : 0x5865f2;
}

function humanizeFieldName(name) {
	return String(name)
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replaceAll("_", " ")
		.replace(/\bpd\b/gi, "PD")
		.replace(/\bid\b/gi, "ID");
}

function formatSnapshotValue(value, depth = 0) {
	if (value === null || value === undefined || value === "") return "None";
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
	if (Array.isArray(value)) {
		if (value.length === 0) return "Empty";
		if (value.length === 3 && value.every((channel) => typeof channel === "number" && channel >= 0 && channel <= 1)) {
			const color = value.map((channel) => Math.round(channel * 255).toString(16).padStart(2, "0")).join("").toUpperCase();
			return `#${color}`;
		}
		return value.slice(0, 8).map((item) => formatSnapshotValue(item, depth + 1)).join(", ");
	}
	if (typeof value !== "object") return String(value);

	const colorHex = identityColorHex(value);
	if (colorHex && ["r", "g", "b"].every((channel) => channel in value)) return `#${colorHex}`;
	if (depth >= 2) return `${Object.keys(value).length} details`;

	const entries = Object.entries(value).slice(0, 10);
	if (entries.length === 0) return "Empty";
	return entries
		.map(([name, child]) => `${humanizeFieldName(name)}: ${formatSnapshotValue(child, depth + 1)}`)
		.join("\n");
}

function formatSnapshotSection(value, maxLength = 850) {
	if (value === null || value === undefined || value === "") return "None recorded";
	if (Array.isArray(value) && value.length === 0) return "None recorded";
	const text = formatSnapshotValue(value);
	return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function buildWavedNickname(member, approvedName) {
	const baseName = member.user.globalName || member.user.username;
	const cleanApprovedName = String(approvedName).replace(/^@+/, "").replace(/[<>]/g, "").trim();
	const baseCharacters = Array.from(baseName);
	const approvedCharacters = Array.from(cleanApprovedName || "Unknown");
	const maxApprovedLength = Math.max(1, 32 - Math.min(baseCharacters.length, 31) - 3);
	const approvedText = approvedCharacters.slice(0, maxApprovedLength).join("");
	const suffix = `(@${approvedText})`;
	const maxBaseLength = Math.max(1, 32 - Array.from(suffix).length);
	return `${baseCharacters.slice(0, maxBaseLength).join("")}${suffix}`;
}

function buildPermanentDeathNickname(member) {
	const baseName = member.user.globalName || member.user.username;
	const suffix = "(???)";
	const maxBaseLength = Math.max(1, 32 - Array.from(suffix).length);
	return `${Array.from(baseName).slice(0, maxBaseLength).join("")}${suffix}`;
}

async function assignIdentityColor(guild, member, color) {
	const hex = identityColorHex(color);
	if (!hex) throw new Error("The game sent an invalid identity color.");

	const roleName = `Identity #${hex}`;
	const colorRolePattern = /^Identity #[0-9A-F]{6}$/i;
	const role = guild.roles.cache.find((candidate) => candidate.name === roleName)
		?? await guild.roles.create({
			name: roleName,
			color: Number.parseInt(hex, 16),
			permissions: [],
			reason: "Sync a player's assigned game color",
		});

	const oldColorRoles = member.roles.cache.filter((candidate) => colorRolePattern.test(candidate.name) && candidate.id !== role.id);
	if (oldColorRoles.size > 0) await member.roles.remove(oldColorRoles, "Update assigned game color");
	if (!member.roles.cache.has(role.id)) await member.roles.add(role, "Sync assigned game color");

	for (const oldRole of oldColorRoles.values()) {
		if (oldRole.members.size === 0) await oldRole.delete("Remove unused game color role");
	}
}

async function removeIdentityColorRoles(guild, member) {
	const colorRolePattern = /^Identity #[0-9A-F]{6}$/i;
	const colorRoles = member.roles.cache.filter((role) => colorRolePattern.test(role.name));
	if (colorRoles.size === 0) return;

	await member.roles.remove(colorRoles, "Waved application revoked");
	for (const role of colorRoles.values()) {
		if (role.members.size === 0) await role.delete("Remove unused identity color role");
	}
}

async function findResidentRole(guild) {
	const roles = await guild.roles.fetch();
	return roles.find((role) => role.name.trim().toLowerCase() === "resident") ?? null;
}

let residentRoleCreationPromise = null;

async function getOrCreateResidentRole(guild) {
	const existingRole = await findResidentRole(guild);
	if (existingRole) return existingRole;
	if (!residentRoleCreationPromise) {
		residentRoleCreationPromise = guild.roles.create({
			name: "Resident",
			permissions: [],
			reason: "Assign the Resident role to an approved Waved member",
		}).finally(() => {
			residentRoleCreationPromise = null;
		});
	}
	return residentRoleCreationPromise;
}

async function assignResidentRole(guild, member, record) {
	const residentRole = await getOrCreateResidentRole(guild);

	if (typeof record.hadResidentRoleBefore !== "boolean") {
		record.hadResidentRoleBefore = member.roles.cache.has(residentRole.id);
		if (record.robloxUserId !== undefined && record.robloxUserId !== null) {
			wavedMembers.set(String(record.robloxUserId), record);
			await persistMap("wavedMembers.json", wavedMembers);
		}
	}

	if (!member.roles.cache.has(residentRole.id)) {
		await member.roles.add(residentRole, "Waved application approved");
	}
	return residentRole;
}

async function removeResidentRole(guild, member, record) {
	if (record.hadResidentRoleBefore === true) return "their pre-existing Resident role was preserved";
	if (record.hadResidentRoleBefore !== false) return "the Resident role was preserved because its prior ownership was not recorded";

	const residentRole = await findResidentRole(guild);
	if (!residentRole || !member.roles.cache.has(residentRole.id)) return "they did not have a Resident role to remove";
	await member.roles.remove(residentRole, "Waved application revoked");
	return "their Resident role was removed";
}

const playerCache = new Map();
const cacheMs = 5 * 60 * 1000;

async function fetchJson(url) {
	const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return response.json();
}

async function lookupPlayer(userId) {
	const cached = playerCache.get(userId);
	if (cached && Date.now() - cached.time < cacheMs) return cached.info;

	const [userResult, thumbResult] = await Promise.allSettled([
		fetchJson(`https://users.roblox.com/v1/users/${userId}`),
		fetchJson(
			`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${userId}&size=150x150&format=Png&isCircular=false`
		),
	]);

	const info = {
		name: (userResult.status === "fulfilled" && userResult.value.name) || null,
		avatarUrl: (thumbResult.status === "fulfilled" && thumbResult.value.data?.[0]?.imageUrl) || null,
	};

	if (info.name && info.avatarUrl) {
		if (playerCache.size >= 1000 && !playerCache.has(userId)) playerCache.delete(playerCache.keys().next().value);
		playerCache.set(userId, { time: Date.now(), info });
	}
	return info;
}

async function addPlayerInfo(embed, userId, knownName) {
	const id = Number(userId);
	if (!Number.isSafeInteger(id) || id <= 0) return;

	const info = await lookupPlayer(id);
	const name = knownName ? String(knownName) : info.name;
	const profileUrl = `https://www.roblox.com/users/${id}/profile`;

	if (info.avatarUrl) embed.setThumbnail(info.avatarUrl);

	embed.addFields(
		{ name: "Player", value: name ? `[${name}](${profileUrl})` : `[Profile](${profileUrl})`, inline: true },
		{ name: "User ID", value: `\`${id}\``, inline: true }
	);
}

async function publishToGame(payload) {
	const url = `https://apis.roblox.com/messaging-service/v1/universes/${universeId}/topics/${topicName}`;
	const action = String(payload.action || "unknown");
	const body = JSON.stringify({ message: JSON.stringify(payload) });
	let lastError;

	for (let attempt = 1; attempt <= 3; attempt += 1) {
		try {
			const response = await fetch(url, {
				method: "POST",
				headers: {
					"x-api-key": robloxApiKey,
					"Content-Type": "application/json",
				},
				body,
				signal: AbortSignal.timeout(10000),
			});
			monitorState.roblox.lastPublishAt = Date.now();
			monitorState.roblox.lastPublishStatus = response.status;
			if (response.ok) {
				monitorState.roblox.published += 1;
				monitorState.roblox.lastError = null;
				monitorLog("roblox", "success", `Published ${action} to MessagingService`, { status: response.status, attempt });
				console.log(`[Roblox Messaging] Published action "${action}" successfully (HTTP ${response.status}, attempt ${attempt}).`);
				return;
			}

			const responseText = (await response.text()).slice(0, 500);
			lastError = new Error(`Roblox returned ${response.status}: ${responseText}`);
			const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
			if (!retryable || attempt === 3) break;
			const retryAfter = Number(response.headers.get("retry-after"));
			const delayMs = Number.isFinite(retryAfter) && retryAfter > 0
				? Math.min(retryAfter * 1000, 10000)
				: Math.min(1000 * (2 ** (attempt - 1)), 5000);
			monitorLog("roblox", "warning", `Publish ${action} returned HTTP ${response.status}; retrying`, { attempt, delayMs });
			await new Promise((resolve) => setTimeout(resolve, delayMs));
		} catch (error) {
			lastError = error;
			if (attempt === 3) break;
			const delayMs = Math.min(1000 * (2 ** (attempt - 1)), 5000);
			monitorLog("roblox", "warning", `Publish ${action} failed; retrying`, { attempt, delayMs, error: String(error.message || error).slice(0, 180) });
			await new Promise((resolve) => setTimeout(resolve, delayMs));
		}
	}

	monitorState.roblox.publishFailures += 1;
	monitorState.roblox.lastError = String(lastError?.message || lastError || "Unknown publish error").slice(0, 500);
	monitorLog("roblox", "error", `Failed to publish ${action}`, { error: monitorState.roblox.lastError });
	throw lastError || new Error(`Failed to publish ${action} to Roblox MessagingService.`);
}

async function requestGameLookup(userId) {
	const requestId = randomUUID();
	const result = new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			pendingLookups.delete(requestId);
			reject(new Error(`No live Roblox server reported UserId ${userId}. The player may be offline, or the updated ModerationBridge ModuleScript is not installed in the live game servers.`));
		}, lookupTimeoutMs);
		pendingLookups.set(requestId, { resolve, reject, timer });
	});

	try {
		await publishToGame({ action: "serverlookup", userId, requestId });
	} catch (error) {
		const pending = pendingLookups.get(requestId);
		if (pending) {
			clearTimeout(pending.timer);
			pendingLookups.delete(requestId);
		}
		throw error;
	}

	return result;
}

function createModerationWaiter(requestId, action, userId) {
	let finish;
	const promise = new Promise((resolve) => {
		finish = resolve;
	});
	const timer = setTimeout(() => {
		const pending = pendingModeration.get(requestId);
		if (!pending) return;
		pendingModeration.delete(requestId);
		finish({
			ok: false,
			error: `No live Roblox server confirmed the ${action} within ${moderationTimeoutMs / 1000} seconds. The action may not have been applied.`,
		});
	}, moderationTimeoutMs);

	pendingModeration.set(requestId, {
		action,
		userId,
		timer,
		finish,
	});

	return {
		promise,
		cancel(error) {
			const pending = pendingModeration.get(requestId);
			if (!pending) return;
			clearTimeout(pending.timer);
			pendingModeration.delete(requestId);
			finish({ ok: false, error: String(error || "Moderation request was cancelled.") });
		},
	};
}

function settleModerationWaiter(body, normalizedEventType) {
	if (!body.requestId) return;
	const pending = pendingModeration.get(String(body.requestId));
	if (!pending) return;

	const successTypes = new Set(["playerkicked", "playerbanned", "playerunbanned"]);
	if (!successTypes.has(normalizedEventType) && normalizedEventType !== "moderationfailed") return;

	clearTimeout(pending.timer);
	pendingModeration.delete(String(body.requestId));

	if (normalizedEventType === "moderationfailed") {
		const detail = body.fields?.Error || body.message || `Roblox could not complete ${pending.action}.`;
		pending.finish({ ok: false, error: String(detail).slice(0, 500) });
		return;
	}

	pending.finish({
		ok: true,
		eventType: normalizedEventType,
		message: String(body.message || `${pending.action} completed for UserId ${pending.userId}.`),
	});
}

async function dispatchModerationCommand(interaction, action, payload, auditFields, userId) {
	const requestId = randomUUID();
	const commandId = randomUUID();
	const waiter = createModerationWaiter(requestId, action, userId);

	try {
		await publishToGame({ ...payload, requestId, commandId });
	} catch (error) {
		waiter.cancel(error.message);
		throw error;
	}

	void auditLog(interaction, `${action} Dispatched`, {
		...auditFields,
		Status: "Sent to Roblox servers; awaiting in-game confirmation",
	}, userId).catch((error) => console.error(`Failed to audit ${action} dispatch:`, error));

	const result = await waiter.promise;
	if (!result.ok) throw new Error(result.error);
	return `Confirmed by Roblox: ${result.message}`;
}

function parseLastSession(body) {
	if (body.snapshot && typeof body.snapshot === "object") return body.snapshot;
	if (typeof body.message !== "string") return null;
	try {
		const snapshot = JSON.parse(body.message);
		return snapshot && typeof snapshot === "object" ? snapshot : null;
	} catch {
		return null;
	}
}

async function processIdentitySync(body) {
	await persistentStateReady;
	const userId = Number(body.userId);
	const color = body.fields?.IdentityColor;
	const hex = identityColorHex(color);
	if (!Number.isSafeInteger(userId) || userId <= 0 || !hex) return;

	const record = wavedMembers.get(String(userId)) ?? { robloxUserId: userId };
	record.identityColor = color;
	wavedMembers.set(String(userId), record);
	await persistMap("wavedMembers.json", wavedMembers);

	if (!record.discordUserId) return;
	const guild = await client.guilds.fetch(guildId);
	const member = await guild.members.fetch(record.discordUserId).catch(() => null);
	if (!member) return;
	await assignIdentityColor(guild, member, color);
}

async function processPermanentDeath(body) {
	await persistentStateReady;
	const userId = Number(body.userId ?? body.fields?.RobloxUserId ?? body.fields?.UserId);
	if (!Number.isSafeInteger(userId) || userId <= 0) return;

	const record = wavedMembers.get(String(userId));
	if (!record?.discordUserId || !record.approvedName) return;
	if (record.isPermanentlyDead) return;

	record.isPermanentlyDead = true;
	wavedMembers.set(String(userId), record);
	await persistMap("wavedMembers.json", wavedMembers);

	const guild = await client.guilds.fetch(guildId);
	const member = await guild.members.fetch(record.discordUserId).catch(() => null);
	if (!member) return;

	const nickname = buildPermanentDeathNickname(member);
	if (member.nickname !== nickname) {
		await member.setNickname(nickname, "Roblox character permanently died");
	}
}

async function processLastSession(body) {
	await persistentStateReady;
	const snapshot = parseLastSession(body);
	const userId = Number(body.userId ?? snapshot?.userId);
	if (!snapshot || !Number.isSafeInteger(userId) || userId <= 0) return;

	lastSessions.set(String(userId), snapshot);
	await persistMap("lastSessions.json", lastSessions);
}

async function processServerLocation(body) {
	const pending = body.requestId ? pendingLookups.get(body.requestId) : null;
	if (!pending) return false;
	clearTimeout(pending.timer);
	pendingLookups.delete(body.requestId);

	const fields = body.fields ?? {};
	if (fields.Error) {
		pending.reject(new Error(String(fields.Error).slice(0, 250)));
		return true;
	}
	const placeId = Number(fields.PlaceId);
	const jobId = String(fields.JobId ?? "");
	if (!Number.isSafeInteger(placeId) || placeId <= 0 || !jobId) {
		pending.reject(new Error("The game server returned an invalid server location."));
	} else {
		pending.resolve({ placeId, jobId, sessionId: String(fields.SessionId ?? "") });
	}
	return true;
}

async function formatSessionEmbed(snapshot) {
	const character = snapshot.character;
	const characterRecord = character && typeof character === "object" && !Array.isArray(character) ? character : null;
	const characterBasics = characterRecord
		? Object.fromEntries(Object.entries(characterRecord).filter(([name]) => ["name", "gender", "height", "skintone"].includes(name.toLowerCase())))
		: character;
	const appearance = characterRecord
		? Object.fromEntries(Object.entries(characterRecord).filter(([name]) => !["name", "gender", "height", "skintone"].includes(name.toLowerCase())))
		: null;
	const position = snapshot.position;
	const positionText = position && [position.x, position.y, position.z].every(Number.isFinite)
		? `${position.x.toFixed(1)}, ${position.y.toFixed(1)}, ${position.z.toFixed(1)}`
		: "Unknown";
	const displayName = characterRecord?.Name || snapshot.displayName || snapshot.username || snapshot.userId || "Unknown";
	const savedAt = Number(snapshot.savedAt);
	const embed = new EmbedBuilder()
		.setTitle(`Last Session • ${displayName}`)
		.setColor(identityColorValue(snapshot.identityColor));

	if (Number.isFinite(savedAt) && savedAt > 0) {
		embed.setTimestamp(new Date(savedAt * 1000));
	}

	const userId = Number(snapshot.userId);
	const profileLink = Number.isSafeInteger(userId) && userId > 0
		? `[Roblox profile](https://www.roblox.com/users/${userId}/profile)`
		: "Roblox profile unavailable";
	const savedText = Number.isFinite(savedAt) && savedAt > 0 ? ` • Saved <t:${Math.floor(savedAt)}:R>` : "";
	embed.setDescription(`${profileLink}${savedText}`);

	if (Number.isSafeInteger(userId) && userId > 0) {
		const playerInfo = await lookupPlayer(userId);
		const avatarUrl = playerInfo.avatarUrl
			|| `https://www.roblox.com/headshot-thumbnail/image?userId=${userId}&width=420&height=420&format=png`;
		embed.setThumbnail(avatarUrl);
	}

	const fields = [
		{ name: "Character", value: formatSnapshotSection(characterBasics), inline: false },
		{ name: "Appearance", value: formatSnapshotSection(appearance), inline: false },
		{ name: "Position", value: positionText, inline: true },
		{ name: "PD State", value: formatSnapshotSection(snapshot.pdState, 200), inline: true },
		{ name: "Stats", value: formatSnapshotSection(snapshot.stats), inline: false },
		{ name: "Inventory", value: formatSnapshotSection(snapshot.inventory), inline: false },
		{ name: "Currencies", value: formatSnapshotSection(snapshot.currencies, 600), inline: true },
		{ name: "Progression", value: formatSnapshotSection(snapshot.progression, 600), inline: true },
		{
			name: "Server",
			value: `Place: ${snapshot.placeId ?? "Unknown"}\nJob: ${snapshot.jobId ? `\`${snapshot.jobId}\`` : "Studio or unavailable"}`,
			inline: false,
		},
	];
	embed.addFields(fields);
	const slotLabel = snapshot.slotId ? String(snapshot.slotId).slice(0, 8) : "Unknown";
	embed.setFooter({ text: `Roblox UserId ${snapshot.userId || "Unknown"} • Slot ${slotLabel}` });
	return embed;
}

async function syncWavedMember(record) {
	if (!record.discordUserId) return;
	const guild = await client.guilds.fetch(guildId);
	const member = await guild.members.fetch(record.discordUserId).catch(() => null);
	if (!member) throw new Error("That Discord member is not in the bot's server.");
	const nickname = record.isPermanentlyDead
		? buildPermanentDeathNickname(member)
		: buildWavedNickname(member, record.approvedName);
	if (member.nickname !== nickname) await member.setNickname(nickname, "Waved application approved");
	await assignResidentRole(guild, member, record);
	if (record.identityColor) await assignIdentityColor(guild, member, record.identityColor);
}

async function auditLog(interaction, action, fields, targetUserId) {
	const embed = new EmbedBuilder()
		.setTitle(`Staff Command: ${action}`)
		.setColor(0xfee75c)
		.setDescription(`Run by <@${interaction.user.id}>`)
		.setTimestamp();

	if (targetUserId) await addPlayerInfo(embed, targetUserId);

	embed.addFields(
		Object.entries(fields).map(([name, value]) => ({
			name,
			value: String(value).slice(0, 1024) || "-",
			inline: true,
		}))
	);

	await sendToChannel("stafflogs", embed);
}

async function buildGameEmbed(body) {
	const eventType = getEventType(body) ?? "Unknown Event";
	const config = getEventConfig(body);
	const fields = body.fields && typeof body.fields === "object" ? body.fields : {};

	const embed = new EmbedBuilder()
		.setTitle(config.title ?? eventType)
		.setColor(config.color)
		.setTimestamp();

	const message = String(body.message ?? "").trim();
	if (message) embed.setDescription(trimToLines(message, 4000));

	if (!("Server ID" in fields)) {
		embed.setFooter({ text: `Server ${String(body.serverId ?? "unknown").slice(0, 8)}` });
	}

	if (body.userId) await addPlayerInfo(embed, body.userId, body.userName);

	for (const [name, value] of Object.entries(fields).slice(0, 20)) {
		const text = String(value).slice(0, 1024) || "-";

		embed.addFields({
			name: String(name).slice(0, 256),
			value: name === "Server ID" ? `\`${text}\`` : text,
			inline: true,
		});
	}

	return embed;
}

const app = express();
app.disable("x-powered-by");
app.disable("etag");
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Referrer-Policy", "no-referrer");

  if (req.path.startsWith("/dashboard")) {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; " +
      "script-src 'self'; " +
      "style-src 'self'; " +
      "img-src 'self' data: https://tenor.com https://*.tenor.com; " +
      "connect-src 'self'; " +
      "font-src 'self' data:; " +
      "form-action 'self'; " +
      "base-uri 'self'; " +
      "object-src 'none'; " +
      "frame-ancestors 'none'"
    );
  }

  next();
});
app.use(express.json({ limit: "96kb", strict: true }));
app.use("/dashboard/assets", express.static(path.join(__dirname, "public"), { maxAge: "1h", etag: true, index: false }));

app.get("/health", (_req, res) => res.status(200).json({ ok: true, service: "moderation-bridge" }));

// Roblox join-gate verification. The Roblox ModerationBridge calls this with
// GET /whitelist/check?userId=...&username=... and the same LENS/sharedSecret
// used by POST /game/event. A non-approved player receives HTTP 200 with
// allowed:false; transport/authentication failures use non-2xx responses so
// Bridge.checkWave can apply its retry and fail-closed policy.
app.get("/whitelist/check", async (req, res) => {
	res.setHeader("Cache-Control", "no-store");

	if (!secretMatches(req.get("x-api-key"), sharedSecret)) {
		monitorState.roblox.authFailures += 1;
		monitorState.roblox.lastError = "Whitelist authentication rejected (x-api-key mismatch).";
		monitorLog("security", "warning", "Whitelist check rejected: invalid x-api-key", {
			headerPresent: Boolean(req.get("x-api-key")),
		});
		return res.status(401).json({
			allowed: false,
			reason: "Whitelist service authentication failed.",
		});
	}

	const rawUserId = req.query.userId;
	if (typeof rawUserId !== "string" || !/^[0-9]{1,16}$/.test(rawUserId)) {
		return res.status(400).json({
			allowed: false,
			reason: "A valid Roblox UserId is required.",
		});
	}

	const userId = Number(rawUserId);
	if (!Number.isSafeInteger(userId) || userId <= 0) {
		return res.status(400).json({
			allowed: false,
			reason: "A valid Roblox UserId is required.",
		});
	}

	try {
		await persistentStateReady;
		const record = wavedMembers.get(String(userId));
		const approved = Boolean(
			record
			&& typeof record.discordUserId === "string"
			&& record.discordUserId.trim().length > 0
			&& typeof record.approvedName === "string"
			&& record.approvedName.trim().length > 0
		);

		if (!approved) {
			return res.status(200).json({
				allowed: false,
				reason: "Your Waved application is not approved.",
			});
		}

		return res.status(200).json({ allowed: true });
	} catch (error) {
		monitorLog("system", "error", "Whitelist check failed while reading Waved approvals", {
			error: String(error?.message || error).slice(0, 220),
		});
		return res.status(503).json({
			allowed: false,
			reason: "Waved verification is temporarily unavailable. Please try again later.",
		});
	}
});

app.get("/dashboard", (_req, res) => {
	res.setHeader("Cache-Control", "no-store");
	res.sendFile(path.join(__dirname, "dashboard.html"));
});

app.get("/dashboard/api/session", (req, res) => {
	res.setHeader("Cache-Control", "no-store");
	res.json({ configured: dashboardEnabled, authenticated: dashboardCookieIsValid(req) });
});

app.post("/dashboard/login", requireSameOrigin, (req, res) => {
	if (!dashboardEnabled) return res.status(503).json({ error: "Set dashboardPassword to a unique value of at least 24 characters in Wispbyte environment variables first." });
	const ip = String(req.socket.remoteAddress || "unknown").slice(0, 80);
	const now = Date.now();
	for (const [attemptIp, attempt] of dashboardLoginAttempts) {
		if (now - attempt.windowStartedAt > 30 * 60 * 1000 && attempt.lockedUntil <= now) dashboardLoginAttempts.delete(attemptIp);
	}
	while (dashboardLoginAttempts.size >= 5000 && !dashboardLoginAttempts.has(ip)) dashboardLoginAttempts.delete(dashboardLoginAttempts.keys().next().value);
	const record = dashboardLoginAttempts.get(ip) || { count: 0, lockedUntil: 0, windowStartedAt: now };
	if (record.lockedUntil > now) return res.status(429).json({ error: "Too many login attempts. Try again in a few minutes." });
	if (now - record.windowStartedAt > 10 * 60 * 1000) {
		record.count = 0;
		record.windowStartedAt = now;
	}
	const supplied = typeof req.body?.password === "string" && req.body.password.length <= 1024 ? req.body.password : "";
	const matches = secretMatches(supplied, dashboardPassword);
	if (!matches) {
		record.count += 1;
		if (record.count >= 8) record.lockedUntil = now + 5 * 60 * 1000;
		dashboardLoginAttempts.set(ip, record);
		monitorLog("security", "warning", "Dashboard login rejected");
		return res.status(401).json({ error: "Incorrect dashboard password." });
	}
	dashboardLoginAttempts.delete(ip);
	const expiresAt = Date.now() + 8 * 60 * 60 * 1000;
	const token = createSessionToken(expiresAt);
	res.setHeader("Set-Cookie", `bridge_dashboard=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/dashboard; Max-Age=28800`);
	monitorLog("security", "success", "Dashboard login accepted");
	res.json({ ok: true });
});

app.post("/dashboard/logout", requireSameOrigin, (_req, res) => {
	res.setHeader("Set-Cookie", "bridge_dashboard=; HttpOnly; Secure; SameSite=Strict; Path=/dashboard; Max-Age=0");
	res.json({ ok: true });
});

app.get("/dashboard/api/snapshot", requireDashboard, (_req, res) => {
	res.json(createDashboardSnapshot());
});

app.get("/dashboard/api/players", requireDashboard, async (req, res) => {
	await persistentStateReady;
	const now = Date.now();
	const view = req.query.view === "sessions" ? "sessions" : "online";
	const query = boundedText(req.query.q || "", 100).toLowerCase();
	let players;

	if (view === "sessions") {
		players = [...lastSessions.entries()].map(([id, snapshot]) => {
			const userId = safeNumber(snapshot?.userId ?? id, 1, 9e15) || Number(id);
			const live = livePlayers.get(String(userId));
			return {
				userId,
				name: boundedText(snapshot?.username || snapshot?.name || snapshot?.displayName || live?.name || `User ${userId}`, 50),
				displayName: boundedText(snapshot?.displayName || snapshot?.username || live?.displayName || "", 50),
				serverId: boundedText(snapshot?.jobId || snapshot?.serverId || "", 128),
				savedAt: safeNumber(snapshot?.savedAt, 0, 9e15),
				inventoryCount: inventoryItemCount(snapshot?.inventory),
				online: Boolean(live?.online && now - (live.updatedAt || 0) <= livePlayerWindowMs),
			};
		}).filter((player) => Number.isSafeInteger(player.userId) && player.userId > 0);
	} else {
		players = [...livePlayers.values()]
			.map((player) => ({ ...player, inventoryCount: playerInventoryCount(player), online: Boolean(player.online && now - (player.updatedAt || 0) <= livePlayerWindowMs) }))
			.filter((player) => player.online);
	}

	if (query) players = players.filter((player) => [player.name, player.displayName, player.userId, player.team, player.serverId].join(" ").toLowerCase().includes(query));
	players.sort((a, b) => view === "sessions" ? (b.savedAt || 0) - (a.savedAt || 0) : (a.name || "").localeCompare(b.name || ""));

	res.json({
		view,
		generatedAt: now,
		players: players.slice(0, 500),
		totals: {
			online: [...livePlayers.values()].filter((player) => player.online && now - (player.updatedAt || 0) <= livePlayerWindowMs).length,
			savedSessions: lastSessions.size,
			withInventory: [...livePlayers.values()].filter((player) => player.online && now - (player.updatedAt || 0) <= livePlayerWindowMs && playerInventoryCount(player) > 0).length,
		},
	});
});

app.get("/dashboard/api/players/:userId", requireDashboard, async (req, res) => {
	await persistentStateReady;
	const userId = safeNumber(req.params.userId, 1, 9e15);
	if (!Number.isSafeInteger(userId)) return res.status(400).json({ error: "Invalid Roblox UserId." });
	const key = String(userId);
	const now = Date.now();
	const rawLive = livePlayers.get(key) || null;
	const live = rawLive ? { ...rawLive, online: Boolean(rawLive.online && now - (rawLive.updatedAt || 0) <= livePlayerWindowMs) } : null;
	const lastSession = lastSessions.get(key) || null;
	const waved = wavedMembers.get(key) || null;
	if (!live && !lastSession && !waved) return res.status(404).json({ error: "No live player or saved session record found for this UserId." });
	res.json({
		userId,
		live,
		lastSession,
		waved: waved ? { approved: Boolean(waved.discordUserId && waved.approvedName), approvedName: boundedText(waved.approvedName || "", 100), isPermanentlyDead: Boolean(waved.isPermanentlyDead) } : null,
	});
});

app.post("/dashboard/api/ping", requireDashboard, requireSameOrigin, async (_req, res) => {
	const requestId = randomUUID();
	const responses = new Map();
	const startedAt = Date.now();
	pendingPings.set(requestId, responses);
	monitorLog("system", "info", "Dashboard diagnostic ping started", { requestId });
	try {
		await publishToGame({ action: "ping", requestId, requestedBy: "Dashboard", sentAt: Date.now() });
		await new Promise((resolve) => setTimeout(resolve, pingTimeoutMs));
		const servers = [...responses.values()].map((body) => ({
			serverId: String(body.serverId || "unknown"),
			players: Number(body.fields?.Players ?? 0),
			deliveryDelay: String(body.fields?.["Delivery delay"] || ""),
		}));
		monitorLog("system", servers.length ? "success" : "warning", `Dashboard diagnostic ping finished: ${servers.length} server(s) replied`, { elapsedMs: Date.now() - startedAt });
		return res.json({ ok: servers.length > 0, elapsedMs: Date.now() - startedAt, serverCount: servers.length, servers });
	} catch (error) {
		monitorLog("system", "error", "Dashboard diagnostic ping failed", { error: String(error.message || error).slice(0, 220) });
		return res.status(502).json({ error: String(error.message || error).slice(0, 400) });
	} finally {
		pendingPings.delete(requestId);
	}
});

app.get("/dashboard/stream", requireDashboard, (req, res) => {
	if (dashboardStreams.size >= 25) return res.status(503).json({ error: "Dashboard stream connection limit reached." });
	res.status(200);
	res.set({
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-cache, no-transform",
		Connection: "keep-alive",
		"X-Accel-Buffering": "no",
	});
	res.flushHeaders?.();
	const sendSnapshot = () => {
		try { res.write(`data: ${JSON.stringify({ type: "snapshot", data: createDashboardSnapshot() })}\n\n`); }
		catch { clearInterval(timer); dashboardStreams.delete(res); }
	};
	let timer = null;
	dashboardStreams.add(res);
	timer = setInterval(sendSnapshot, 5000);
	sendSnapshot();
	const keepAlive = setInterval(() => {
		try { res.write(": keepalive\n\n"); } catch {}
	}, 20000);
	res.on("close", () => {
		clearInterval(timer);
		clearInterval(keepAlive);
		dashboardStreams.delete(res);
	});
});

app.post("/game/event", async (req, res) => {
	if (!secretMatches(req.get("x-api-key"), sharedSecret)) {
		monitorState.roblox.authFailures += 1;
		monitorState.roblox.lastError = "Inbound authentication rejected (x-api-key mismatch).";
		monitorLog("security", "error", "Roblox event rejected: invalid x-api-key", {
			headerPresent: Boolean(req.get("x-api-key")),
			receivedLength: Buffer.byteLength(req.get("x-api-key") || ""),
			expectedLength: Buffer.byteLength(sharedSecret || ""),
		});
		return res.sendStatus(401);
	}

	const body = req.body;
	if (!body || typeof body !== "object" || Array.isArray(body) || typeof getEventType(body) !== "string") return res.sendStatus(400);
	if (getEventType(body).length > 80 || (typeof body.eventId === "string" && body.eventId.length > 128)) return res.sendStatus(400);

	try {
		const eventType = getEventType(body).toLowerCase();
		const normalizedEventType = eventType.replace(/[^a-z0-9]/g, "");
		const eventId = String(body.eventId || "");
		if (hasProcessedEvent(eventId)) return res.sendStatus(200);

		monitorState.roblox.inboundEvents += 1;
		monitorState.roblox.lastInboundAt = Date.now();
		monitorState.roblox.lastInboundType = normalizedEventType;
		monitorState.roblox.lastError = null;
		updateGameServer(body, normalizedEventType);

		if (normalizedEventType !== "serverheartbeat") {
			const level = ["moderationfailed", "error", "banfailed", "unbanfailed"].includes(normalizedEventType) ? "error" : "info";
			monitorLog("roblox", level, `Received game event: ${eventType}`, {
				serverId: String(body.serverId || "unknown").slice(0, 20),
				requestId: body.requestId ? String(body.requestId).slice(0, 36) : undefined,
				message: String(body.message || "").slice(0, 160),
			});
		}

		settleModerationWaiter(body, normalizedEventType);

		if (normalizedEventType === "playerssnapshot") {
			const count = updatePlayersSnapshot(body);
			monitorLog("roblox", "success", `Live player snapshot received (${count} player(s))`, { serverId: String(body.serverId || "unknown").slice(0, 20), playerCount: count });
			markEventProcessed(eventId);
			return res.sendStatus(200);
		}

		if (normalizedEventType === "serverheartbeat") {
			markEventProcessed(eventId);
			return res.sendStatus(200);
		}

		if (normalizedEventType === "identitysync") {
			await processIdentitySync(body);
			markEventProcessed(eventId);
			return res.sendStatus(200);
		}
		if (normalizedEventType === "lastsessionsnapshot") {
			await processLastSession(body);
			markEventProcessed(eventId);
			return res.sendStatus(200);
		}
		if (normalizedEventType === "serverlocation") {
			await processServerLocation(body);
			markEventProcessed(eventId);
			return res.sendStatus(200);
		}

		if (normalizedEventType === "pong" && body.requestId) {
			const pending = pendingPings.get(String(body.requestId));
			if (pending) {
				pending.set(String(body.serverId || randomUUID()), body);
				monitorLog("roblox", "success", "Ping response received", { serverId: String(body.serverId || "unknown").slice(0, 20) });
				markEventProcessed(eventId);
				return res.sendStatus(200);
			}
		}
		if (normalizedEventType === "playerlist" && body.requestId) {
			const pending = pendingRequests.get(String(body.requestId));
			if (pending) {
				pending.set(String(body.serverId || randomUUID()), body);
				monitorLog("roblox", "success", "Player-list response received", { serverId: String(body.serverId || "unknown").slice(0, 20) });
				markEventProcessed(eventId);
				return res.sendStatus(200);
			}
		}

		if (["pd", "permanentdeath", "permadeath"].includes(normalizedEventType)) {
			await processPermanentDeath(body).catch((error) => {
				monitorLog("discord", "error", "Permanent-death Discord sync failed", { error: String(error.message || error).slice(0, 180) });
				console.error("Failed to sync permanent death to Discord:", error);
			});
		}

		const config = getEventConfig(body);
		const embed = await buildGameEmbed(body);
		await sendToChannel(config.channel, embed);
		markEventProcessed(eventId);
		res.sendStatus(200);
	} catch (error) {
		monitorLog("system", "error", "Failed to process Roblox event", { error: String(error.message || error).slice(0, 240) });
		console.error("Failed to post game event:", error);
		res.sendStatus(500);
	}
});

app.use((error, req, res, next) => {
	if (res.headersSent) return next(error);
	const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
	const message = status < 500 ? "Invalid request." : "Internal server error.";
	monitorLog("system", status >= 500 ? "error" : "warning", "HTTP request failed", { path: String(req.path || "").slice(0, 120), status });
	if (status >= 500) console.error("HTTP request failed:", error);
	res.status(status).json({ error: message });
});
function staffCommand(name, description) {
	return new SlashCommandBuilder()
		.setName(name)
		.setDescription(description)
		.setDefaultMemberPermissions(staffPermission);
}

function moderatorCommand(name, description) {
	return new SlashCommandBuilder()
		.setName(name)
		.setDescription(description)
		.setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages);
}

function userIdOption(option) {
	return option.setName("userid").setDescription("Roblox UserId").setMinValue(1).setRequired(true);
}

function reasonOption(option) {
	return option.setName("reason").setDescription("Reason").setMaxLength(200).setRequired(true);
}

const commands = [
	staffCommand("ping", "Ping every live game server"),
	staffCommand("players", "Show who is in each live game server"),
	staffCommand("joinserver", "Get a link to the server a player is in")
		.addIntegerOption(userIdOption),
	moderatorCommand("lastsession", "View a player's most recent character session")
		.addIntegerOption(userIdOption),
	moderatorCommand("waved", "Link an approved Waved name to a Discord member")
		.addSubcommand((subcommand) => subcommand
			.setName("approve")
			.setDescription("Save an approved name and sync the member's Discord nickname")
			.addUserOption((option) => option
				.setName("member")
				.setDescription("Discord member who was approved")
				.setRequired(true))
			.addIntegerOption((option) => option
				.setName("robloxuserid")
				.setDescription("Approved member's Roblox UserId")
				.setMinValue(1)
				.setRequired(true))
			.addStringOption((option) => option
				.setName("approvedname")
				.setDescription("Name approved by Waved")
				.setMaxLength(100)
				.setRequired(true))
			.addStringOption((option) => option
				.setName("color")
				.setDescription("Optional assigned role color in hex, such as #3FA9F5")
				.setMaxLength(7))
		)
		.addSubcommand((subcommand) => subcommand
			.setName("unapprove")
			.setDescription("Remove a Waved approval and restore the member's Discord name")
			.addUserOption((option) => option
				.setName("member")
				.setDescription("Discord member to unwave")
				.setRequired(true))
		),
	staffCommand("kick", "Kick a player from the game")
		.addIntegerOption(userIdOption)
		.addStringOption(reasonOption),
	staffCommand("ban", "Ban a player from the game")
		.addIntegerOption(userIdOption)
		.addStringOption(reasonOption)
		.addIntegerOption((option) =>
			option.setName("days").setDescription("Ban length in days (leave empty for permanent)").setMinValue(1)
		),
	staffCommand("unban", "Unban a player")
		.addIntegerOption(userIdOption)
		.addStringOption(reasonOption),
	staffCommand("ssu", "Post a Server Start-Up announcement").addStringOption((option) =>
		option.setName("note").setDescription("Optional message for the announcement").setMaxLength(500)
	),
].map((command) => command.toJSON());

const commandHandlers = {
	ping: async (interaction) => {
		const requestId = randomUUID();
		const responses = new Map();
		pendingPings.set(requestId, responses);

		try {
			await publishToGame({
				action: "ping",
				requestId,
				requestedBy: interaction.user.username,
				sentAt: Date.now(),
			});
			await new Promise((resolve) => setTimeout(resolve, pingTimeoutMs));
		} finally {
			pendingPings.delete(requestId);
		}

		if (responses.size === 0) {
			return "Roblox accepted the ping request, but no live game server replied. Check that the updated ModerationBridge ModuleScript is installed in the running game servers and that they are subscribed to the ModerationBridge topic.";
		}

		const lines = [...responses.values()].map((body) => {
			const server = String(body.serverId || "unknown").slice(0, 8);
			const players = body.fields?.Players ?? body.message ?? "Pong";
			const delay = body.fields?.["Delivery delay"];
			return `Server \`${server}\`: ${String(players).slice(0, 120)}${delay ? ` · ${delay}` : ""}`;
		});
		const pingEmbed = new EmbedBuilder()
			.setTitle(`Pong — ${responses.size} live server(s) replied`)
			.setDescription(trimToLines(lines.join("\n"), 4000))
			.setColor(0x57f287)
			.setTimestamp();
		return { embeds: [pingEmbed] };
	},

	players: async (interaction) => {
		const requestId = randomUUID();
		const responses = new Map();
		pendingRequests.set(requestId, responses);

		try {
			await publishToGame({ action: "players", requestId, requestedBy: interaction.user.username });
			await new Promise((resolve) => setTimeout(resolve, collectMs));
		} finally {
			pendingRequests.delete(requestId);
		}

		if (responses.size === 0) {
			return "No Roblox servers replied to the player-list request. Check that the updated ModerationBridge ModuleScript is installed in the running game servers.";
		}

		const serverBodies = [...responses.values()];
		const shown = await Promise.all(serverBodies.slice(0, 10).map((body) => buildGameEmbed(body)));
		const budget = Math.min(4000, Math.floor(5000 / shown.length));
		for (const embed of shown) {
			const description = embed.data.description ?? "";
			if (description.length > budget) embed.setDescription(trimToLines(description, budget));
		}
		if (serverBodies.length > 10) {
			shown[0].addFields({ name: "Additional servers", value: `${serverBodies.length - 10} more server(s) replied but are not displayed.` });
		}
		return { embeds: shown };
	},

	joinserver: async (interaction) => {
		const userId = interaction.options.getInteger("userid", true);
		const location = await requestGameLookup(userId);
		const url = `https://www.roblox.com/games/start?placeId=${location.placeId}&gameInstanceId=${encodeURIComponent(location.jobId)}`;
		const sessionText = location.sessionId ? ` Session: \`${location.sessionId}\`.` : "";
		return `Player ${userId} is in [this server](${url}).${sessionText}`;
	},

	lastsession: async (interaction) => {
		await persistentStateReady;
		const userId = interaction.options.getInteger("userid", true);
		const snapshot = lastSessions.get(String(userId));
		if (!snapshot) return `No saved last-session snapshot for Roblox UserId ${userId}.`;
		return { embeds: [await formatSessionEmbed(snapshot)] };
	},

	waved: async (interaction) => {
		await persistentStateReady;
		const subcommand = interaction.options.getSubcommand();
		if (subcommand === "unapprove") {
			const discordMember = interaction.options.getUser("member", true);
			const link = [...wavedMembers.entries()].find(([, record]) => record.discordUserId === discordMember.id);
			if (!link) return `${discordMember.username} has no linked Waved approval.`;

			const [robloxUserId, record] = link;
			const guild = await client.guilds.fetch(guildId);
			const member = await guild.members.fetch(discordMember.id).catch(() => null);
			let residentRoleStatus = "the member is not in the server, so their roles could not be updated";
			if (member) {
				const restoredNickname = record.originalNickname ?? null;
				if (member.nickname !== restoredNickname) {
					await member.setNickname(restoredNickname, "Waved application revoked");
				}
				await removeIdentityColorRoles(guild, member);
				residentRoleStatus = await removeResidentRole(guild, member, record);
			}

			delete record.discordUserId;
			delete record.approvedName;
			delete record.originalNickname;
			delete record.linkedAt;
			delete record.hadResidentRoleBefore;
			wavedMembers.set(robloxUserId, record);
			await persistMap("wavedMembers.json", wavedMembers);
			await auditLog(interaction, "Waved Approval Revoked", {
				DiscordMember: `${discordMember.username} (${discordMember.id})`,
				DiscordSync: member ? `Nickname restored and identity color roles removed; ${residentRoleStatus}` : "Unlinked; member is not in the server",
			}, Number(robloxUserId)).catch((error) => console.error("Failed to audit Waved revocation:", error));

			return member
				? `Removed ${discordMember.username}'s Waved link, restored their nickname, removed their identity color role, and ${residentRoleStatus}.`
				: `Removed ${discordMember.username}'s Waved link. They are not in the server, so their nickname and roles could not be updated.`;
		}
		if (subcommand !== "approve") return "Choose `/waved approve` or `/waved unapprove`.";

		const discordMember = interaction.options.getUser("member", true);
		const robloxUserId = interaction.options.getInteger("robloxuserid", true);
		const approvedName = interaction.options.getString("approvedname", true).trim();
		const colorInput = interaction.options.getString("color");
		if (discordMember.bot) return "Bot accounts cannot be linked to Waved approvals.";
		if (!approvedName) return "Enter the approved name before running this command.";
		const assignedColor = colorInput ? identityColorFromHex(colorInput) : null;
		if (colorInput && !assignedColor) return "Color must be a six-digit hex value, such as #3FA9F5.";

		const key = String(robloxUserId);
		const record = wavedMembers.get(key) ?? { robloxUserId };
		if (record.discordUserId && record.discordUserId !== discordMember.id) {
			return `Roblox UserId ${robloxUserId} is already linked to another Discord member.`;
		}

		const existingLink = [...wavedMembers.entries()].find(([linkedRobloxUserId, linkedRecord]) =>
			linkedRobloxUserId !== key && linkedRecord.discordUserId === discordMember.id
		);
		if (existingLink) {
			return `That Discord member is already linked to Roblox UserId ${existingLink[0]}.`;
		}

		const guild = await client.guilds.fetch(guildId);
		const guildMember = await guild.members.fetch(discordMember.id).catch(() => null);
		if (!guildMember) return "That Discord member is not in the bot's server.";
		if (!record.discordUserId) record.originalNickname = guildMember.nickname;
		else if (!Object.prototype.hasOwnProperty.call(record, "originalNickname")) record.originalNickname = null;

		record.discordUserId = discordMember.id;
		record.approvedName = approvedName;
		record.linkedAt = Date.now();
		record.isPermanentlyDead = false;
		if (assignedColor) record.identityColor = assignedColor;
		wavedMembers.set(key, record);
		await persistMap("wavedMembers.json", wavedMembers);

		let syncError = null;
		try {
			await syncWavedMember(record);
		} catch (error) {
			syncError = error;
			console.error("Failed to sync Waved Discord member:", error);
		}

		await auditLog(interaction, "Waved Approval", {
			DiscordMember: `${discordMember.username} (${discordMember.id})`,
			ApprovedName: approvedName,
			DiscordSync: syncError
				? `Failed: ${syncError.message}`
				: record.identityColor ? "Nickname, Resident role and saved color role synced" : "Nickname and Resident role synced; no saved color to apply",
			ResidentRole: syncError ? "Not confirmed" : "Assigned or already present",
		}, robloxUserId).catch((error) => console.error("Failed to audit Waved approval:", error));

		if (syncError) {
			return `Waved approval saved for ${discordMember.username}, but Discord sync failed: ${syncError.message} Check the bot's Manage Nicknames and Manage Roles permissions and role order, then rerun /waved approve.`;
		}

		const colorNote = record.identityColor
			? " Their saved color role was applied."
			: " No saved game color was available to apply.";
		return `Waved approval saved for ${discordMember.username}. Their nickname is now ${buildWavedNickname(discordMember, approvedName)}. The Resident role was assigned.${colorNote}`;
	},

	kick: async (interaction) => {
		const userId = interaction.options.getInteger("userid", true);
		const reason = interaction.options.getString("reason", true);

		return dispatchModerationCommand(interaction, "Kick", {
			action: "kick",
			userId,
			reason,
			moderator: interaction.user.username,
		}, { Reason: reason }, userId);
	},

	ban: async (interaction) => {
		const userId = interaction.options.getInteger("userid", true);
		const reason = interaction.options.getString("reason", true);
		const days = interaction.options.getInteger("days");

		return dispatchModerationCommand(interaction, "Ban", {
			action: "ban",
			userId,
			reason,
			durationSeconds: days ? days * 86400 : -1,
			moderator: interaction.user.username,
		}, { Reason: reason, Length: days ? `${days} day(s)` : "Permanent" }, userId);
	},

	unban: async (interaction) => {
		const userId = interaction.options.getInteger("userid", true);
		const reason = interaction.options.getString("reason", true);

		return dispatchModerationCommand(interaction, "Unban", {
			action: "unban",
			userId,
			reason,
			moderator: interaction.user.username,
		}, { Reason: reason }, userId);
	},

	ssu: async (interaction) => {
		const note = interaction.options.getString("note");

		const embed = new EmbedBuilder()
			.setTitle("Server Start-Up")
			.setColor(0x57f287)
			.setDescription(note ?? "The game is now open. Come join!")
			.setFooter({ text: `Announced by ${interaction.user.username}` })
			.setTimestamp();

		await sendToChannel("ssu", embed);
		return "SSU announcement posted.";
	},
};

client.on(Events.InteractionCreate, async (interaction) => {
	if (!interaction.isChatInputCommand()) return;

	const handler = commandHandlers[interaction.commandName];
	if (!handler) return;
	monitorState.discord.lastEventAt = Date.now();
	monitorLog("discord", "info", `Slash command: /${interaction.commandName}`, { user: interaction.user?.tag || interaction.user?.username || "unknown" });

	const replyOptions = interaction.commandName === "lastsession"
		? {}
		: { flags: MessageFlags.Ephemeral };
	await interaction.deferReply(replyOptions);

	try {
		const reply = await handler(interaction);
		const responseOptions = typeof reply === "string"
			? { content: reply, allowedMentions: { parse: [] } }
			: { ...reply, allowedMentions: { parse: [] } };
		await interaction.editReply(responseOptions);
		monitorLog("discord", "success", `Command /${interaction.commandName} completed`);
	} catch (error) {
		monitorLog("discord", "error", `Command /${interaction.commandName} failed`, { error: String(error.message || error).slice(0, 240) });
		console.error(error);
		await interaction.editReply(`Something went wrong: ${error.message}`);
	}
});

const funnyReplies = [
	"pluh!",
	"Who pinged me? I was in the middle of a nap.",
	"Beep boop. That's all I've got.",
	"Task failed successfully.",
	"I run on free hosting and pure vibes.",
	"Oh, you wanted a serious answer? Wrong bot.",
	"Error 404: funny reply not found. Just kidding, hi!",
	"I'd tell you a joke about permadeath, but you only get one shot at it.",
	"Reminder: you only live once here. Same goes for my patience.",
	"I'd help, but I'm legally just a bunch of code.",
	"Staff are watching. Also I'm a bot. Mostly the bot part.",
];

const replyCooldowns = new Map();
const cooldownMs = 5000;

client.on(Events.MessageCreate, async (message) => {
	if (message.author.bot) return;
	if (!message.mentions.has(client.user, { ignoreEveryone: true, ignoreRoles: true })) return;

	const lastReply = replyCooldowns.get(message.author.id) ?? 0;
	if (Date.now() - lastReply < cooldownMs) return;
	replyCooldowns.set(message.author.id, Date.now());
	if (replyCooldowns.size > 5000) {
		for (const [userId, lastReplyAt] of replyCooldowns) if (Date.now() - lastReplyAt > cooldownMs * 2) replyCooldowns.delete(userId);
		while (replyCooldowns.size > 5000) replyCooldowns.delete(replyCooldowns.keys().next().value);
	}

	const reply = funnyReplies[Math.floor(Math.random() * funnyReplies.length)];

	try {
		await message.reply({ content: reply, allowedMentions: { repliedUser: false } });
	} catch (error) {
		console.error("Couldn't reply to mention:", error.message);
	}
});

let discordReady = false;

client.on("warn", (warning) => {
	monitorLog("discord", "warning", "Discord client warning", { warning: String(warning).slice(0, 220) });
	console.warn(`[Discord warning] ${warning}`);
});

client.on("error", (error) => {
	monitorState.discord.lastError = String(error?.message || error).slice(0, 300);
	monitorLog("discord", "error", "Discord client error", { error: monitorState.discord.lastError });
	console.error("[Discord client error]", error?.stack || error?.message || error);
});

client.on("shardError", (error, shardId) => {
	monitorState.discord.lastError = String(error?.message || error).slice(0, 300);
	monitorLog("discord", "error", `Gateway shard ${shardId} error`, { error: monitorState.discord.lastError });
	console.error(`[Discord shard ${shardId} error]`, error?.stack || error?.message || error);
});

client.on("shardReady", (shardId) => {
	monitorState.discord.status = "online";
	monitorLog("discord", "success", `Gateway shard ${shardId} ready`);
	console.log(`[Discord] Gateway shard ${shardId} is ready.`);
});

client.on("shardReconnecting", (shardId) => {
	monitorState.discord.status = "reconnecting";
	monitorLog("discord", "warning", `Gateway shard ${shardId} reconnecting`);
	console.warn(`[Discord] Gateway shard ${shardId} is reconnecting.`);
});

client.on("shardDisconnect", (event, shardId) => {
	monitorState.discord.status = "reconnecting";
	monitorState.discord.lastDisconnectAt = Date.now();
	monitorLog("discord", "error", `Gateway shard ${shardId} disconnected`, { code: event?.code ?? "unknown", reason: String(event?.reason || "not supplied").slice(0, 160) });
	console.error(`[Discord] Gateway shard ${shardId} disconnected: code=${event?.code ?? "unknown"}, reason=${event?.reason || "not supplied"}`);
});

client.on("invalidated", () => {
	monitorState.discord.status = "offline";
	monitorState.discord.lastError = "Discord session invalidated";
	monitorLog("discord", "error", "Discord session invalidated; bot must log in again");
	console.error("[Discord] Session invalidated. The bot needs to log in again.");
});

client.once(Events.ClientReady, async () => {
	discordReady = true;
	monitorState.discord.status = "online";
	monitorState.discord.user = client.user.tag;
	monitorState.discord.guildCount = client.guilds.cache.size;
	monitorState.discord.lastReadyAt = Date.now();
	monitorState.discord.lastError = null;
	monitorLog("discord", "success", `Discord Gateway ready as ${client.user.tag}`, { guilds: client.guilds.cache.size });
	console.log(`[Discord] Logged in and Gateway-ready as ${client.user.tag}.`);
	try {
		const rest = new REST({ version: "10" }).setToken(botToken);
		await rest.put(Routes.applicationGuildCommands(client.user.id, guildId), { body: commands });
	} catch (error) {
		console.error("Failed to register slash commands:", error);
	}

	await persistentStateReady;
	const linkedMembers = [...wavedMembers.values()].filter((record) => record.discordUserId && record.approvedName);
	const syncResults = await Promise.allSettled(linkedMembers.map(syncWavedMember));
	for (const result of syncResults) {
		if (result.status === "rejected") console.error("Failed to restore a Waved Discord sync:", result.reason);
	}

	monitorState.discord.guildCount = client.guilds.cache.size;
	monitorLog("system", "success", "Startup sync finished");
	console.log("[Discord] Startup sync finished.");
});

const httpServer = app.listen(port, "0.0.0.0", () => {
	monitorLog("system", "success", `HTTP bridge listening on port ${port}`);
	console.log(`Moderation bridge HTTP server listening on 0.0.0.0:${port}`);
});

void persistentStateReady.catch((error) => {
	monitorLog("system", "error", "Persistent moderation data failed to load; shutting down safely", { error: String(error.message || error).slice(0, 240) });
	console.error("Failed to load persistent moderation data:", error);
	httpServer.close(() => process.exit(1));
});

httpServer.on("error", (error) => {
	console.error("HTTP server failed to start:", error);
	process.exit(1);
});

console.log(`[Discord] Starting Gateway login (botToken configured: ${Boolean(botToken)}).`);

const discordReadyTimer = setTimeout(() => {
	if (!discordReady) {
		console.error("[Discord] Still not Gateway-ready after 30 seconds. Check the Discord errors above, the bot token, Wispbyte outbound network access, and Discord Developer Portal bot settings.");
	}
}, 30000);
discordReadyTimer.unref?.();

client.login(botToken).then(() => {
	console.log("[Discord] Login promise resolved.");
}).catch((error) => {
	monitorState.discord.status = "offline";
	monitorState.discord.lastError = String(error?.message || error).slice(0, 300);
	monitorLog("discord", "error", "Discord login failed", { error: monitorState.discord.lastError });
	console.error("[Discord] Client failed to log in:", error?.stack || error?.message || error);
	clearTimeout(discordReadyTimer);
	httpServer.close(() => process.exit(1));
});