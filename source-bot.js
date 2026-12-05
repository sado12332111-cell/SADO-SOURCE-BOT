const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");

const PORT = Number(process.env.PORT || 3000);
const DISCORD_BOT_TOKEN = String(process.env.DISCORD_BOT_TOKEN || "").trim();
const DEFAULT_TARGET_CHANNEL_ID = String(process.env.TARGET_CHANNEL_ID || "").trim();

const DISCORD_API_BASE = "https://discord.com/api/v10";
const DISCORD_GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";

const DATA_DIR = path.join(__dirname, "data");
const STATE_FILE = path.join(DATA_DIR, "source_bot_state.json");

const loadState = () => {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      return {
        targetChannelId: String(parsed.targetChannelId || DEFAULT_TARGET_CHANNEL_ID || ""),
        watchGuildIds: Array.isArray(parsed.watchGuildIds) ? parsed.watchGuildIds : [],
        watchChannelIds: Array.isArray(parsed.watchChannelIds) ? parsed.watchChannelIds : [],
        postedIds: Array.isArray(parsed.postedIds) ? parsed.postedIds : [],
        autoEnabled: parsed.autoEnabled !== false
      };
    }
  } catch (_e) {}
  return {
    targetChannelId: DEFAULT_TARGET_CHANNEL_ID || "",
    watchGuildIds: [],
    watchChannelIds: [],
    postedIds: [],
    autoEnabled: true
  };
};

const STATE = loadState();

const saveState = () => {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (STATE.postedIds.length > 500) {
      STATE.postedIds = STATE.postedIds.slice(-500);
    }
    fs.writeFileSync(STATE_FILE, JSON.stringify(STATE, null, 2), "utf8");
  } catch (_e) {}
};

const httpsRequest = (urlStr, method = "GET", headers = {}, bodyPayload = null, isRawBuffer = false) => {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const reqHeaders = {
      "User-Agent": "AutoSourceBot/2.0 (Discord Bot)",
      ...headers
    };

    if (bodyPayload && !isRawBuffer) {
      const str = JSON.stringify(bodyPayload);
      reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = Buffer.byteLength(str);
      bodyPayload = str;
    } else if (bodyPayload && isRawBuffer) {
      reqHeaders["Content-Length"] = bodyPayload.length;
    }

    const req = https.request(
      {
        hostname: parsed.hostname,
        port: 443,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: reqHeaders
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let data = raw;
          try {
            data = raw ? JSON.parse(raw) : null;
          } catch (_e) {}
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(data);
          } else {
            reject(
              new Error(
                `HTTP ${res.statusCode}: ${
                  typeof data === "object" && data && data.message
                    ? data.message
                    : String(raw || "").slice(0, 120)
                }`
              )
            );
          }
        });
      }
    );

    req.on("error", reject);
    req.setTimeout(15000, () => req.destroy(new Error("Sorğu vaxtı bitdi")));
    if (bodyPayload) req.write(bodyPayload);
    req.end();
  });
};

const discordApi = (endpoint, method = "GET", body = null) => {
  return httpsRequest(
    `${DISCORD_API_BASE}${endpoint}`,
    method,
    { Authorization: `Bot ${DISCORD_BOT_TOKEN}` },
    body
  );
};

const SOURCE_CHANNEL_KEYWORDS = [
  "free-source",
  "freesource",
  "free source",
  "leak-source",
  "leaksource",
  "leak source",
  "leaks",
  "leak",
  "source",
  "sources",
  "open-source",
  "opensource"
];

const isSourceRelatedChannelName = (channelName) => {
  const normalized = String(channelName || "")
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!normalized) return false;

  return SOURCE_CHANNEL_KEYWORDS.some((kw) => {
    const cleanKw = kw.replace(/[_-]+/g, " ").trim();
    return normalized.includes(cleanKw);
  });
};

const extractTitleFromMessage = (rawContent, fallbackName) => {
  const clean = String(rawContent || "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/<@!?&\d+>/g, "")
    .trim();

  const firstLine = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0 && l.length <= 120);

  if (firstLine) {
    return firstLine.replace(/[*_`~#]+/g, "").trim().slice(0, 100);
  }
  return String(fallbackName || "source").replace(/\.[^/.]+$/, "").slice(0, 100);
};

const buildChannelStyledContent = (item) => {
  const title = String(item.title || "source").trim();
  const codeText = String(item.code || "").trim();
  const styleMode = item.styleMode || "file_with_note";

  if (styleMode === "inline_block" && codeText.length <= 1750) {
    return `**${title}**\n\`\`\`lua\n${codeText}\n\`\`\``;
  }
  if (styleMode === "file_only") {
    return "";
  }
  return `**${title}**`;
};

const parseSourceFromDiscordMessage = async (msg) => {
  if (!msg || !msg.id) return null;
  if (msg.author && msg.author.bot) return null;

  const rawContent = String(msg.content || "").trim();
  let extractedCode = "";
  let extractedTitle = extractTitleFromMessage(rawContent, "source");
  let styleMode = "file_with_note";

  const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
  const scriptAtt = attachments.find(
    (a) =>
      a &&
      a.url &&
      /\.(lua|txt|luau|json|js|py|rbxm|rbxmx)$/i.test(String(a.filename || ""))
  );

  if (scriptAtt) {
    try {
      const fileContent = await httpsRequest(scriptAtt.url);
      if (typeof fileContent === "string" && fileContent.trim().length > 5) {
        extractedCode = fileContent.trim();
        extractedTitle = extractTitleFromMessage(rawContent, scriptAtt.filename);
        styleMode = rawContent.length > 0 ? "file_with_note" : "file_only";
      }
    } catch (_e) {}
  }

  if (!extractedCode) {
    const codeMatch = rawContent.match(/```(?:lua|luau)?\s*([\s\S]*?)```/i);
    if (codeMatch && codeMatch[1] && codeMatch[1].trim().length > 10) {
      extractedCode = codeMatch[1].trim();
      extractedTitle = extractTitleFromMessage(rawContent, "source");
      styleMode = "inline_block";
    }
  }

  if (!extractedCode) return null;

  return {
    uniqueId: `dc_${msg.id}`,
    title: extractedTitle,
    styleMode,
    code: extractedCode
  };
};

const publishSourceToDiscord = async (channelId, item) => {
  if (!channelId) return false;

  const codeText = String(item.code || "").trim();
  if (!codeText || codeText.length < 15) return false;

  const title = String(item.title || "source").trim().slice(0, 120);
  const safeFileName =
    title
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48) || "source";

  const contentText = buildChannelStyledContent(item);
  const attachAsFile = !(item.styleMode === "inline_block" && codeText.length <= 1750);

  if (!attachAsFile) {
    await discordApi(`/channels/${channelId}/messages`, "POST", {
      content: contentText.slice(0, 2000)
    });
    return true;
  }

  const boundary = "----AutoSourceBoundary" + Date.now().toString(16);
  const payloadJson = JSON.stringify({ content: contentText.slice(0, 2000) });

  const part1 = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="payload_json"\r\n` +
      `Content-Type: application/json\r\n\r\n` +
      `${payloadJson}\r\n`,
    "utf8"
  );

  const part2Header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="files[0]"; filename="${safeFileName}.lua"\r\n` +
      `Content-Type: text/plain; charset=utf-8\r\n\r\n`,
    "utf8"
  );

  const part2Body = Buffer.from(codeText, "utf8");
  const endBoundary = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  const fullBody = Buffer.concat([part1, part2Header, part2Body, endBoundary]);

  await httpsRequest(
    `${DISCORD_API_BASE}/channels/${channelId}/messages`,
    "POST",
    {
      Authorization: `Bot ${DISCORD_BOT_TOKEN}`,
      "Content-Type": `multipart/form-data; boundary=${boundary}`
    },
    fullBody,
    true
  );

  return true;
};

const scanWatchedGuildsForSources = async (maxPerRun = 5) => {
  if (!STATE.targetChannelId) {
    return {
      postedCount: 0,
      scannedGuilds: 0,
      matchedChannels: 0,
      reason: "Hədəf kanal təyin edilməyib (/kanal-sec)"
    };
  }

  const guildIds = Array.isArray(STATE.watchGuildIds) ? STATE.watchGuildIds : [];
  if (guildIds.length === 0) {
    return {
      postedCount: 0,
      scannedGuilds: 0,
      matchedChannels: 0,
      reason: "İzlənəcək sunucu ID əlavə edilməyib (/sunucu-elave-et)"
    };
  }

  let postedCount = 0;
  let scannedGuilds = 0;
  let matchedChannels = 0;

  for (const guildId of guildIds) {
    if (postedCount >= maxPerRun) break;
    try {
      const channels = await discordApi(`/guilds/${guildId}/channels`, "GET");
      if (!Array.isArray(channels)) continue;
      scannedGuilds++;

      const sourceChannels = channels
        .filter((ch) => ch && ch.id && (ch.type === 0 || ch.type === 5))
        .filter((ch) => isSourceRelatedChannelName(ch.name))
        .slice(0, 25);

      matchedChannels += sourceChannels.length;

      for (const ch of sourceChannels) {
        if (postedCount >= maxPerRun) break;
        const chId = String(ch.id);
        if (chId === STATE.targetChannelId) continue;

        try {
          const messages = await discordApi(`/channels/${chId}/messages?limit=15`, "GET");
          if (!Array.isArray(messages)) continue;

          for (const msg of messages.slice().reverse()) {
            if (postedCount >= maxPerRun) break;
            const msgId = `dc_${msg.id}`;
            if (STATE.postedIds.includes(msgId)) continue;

            const parsedItem = await parseSourceFromDiscordMessage(msg);
            STATE.postedIds.push(msgId);
            saveState();

            if (parsedItem) {
              const ok = await publishSourceToDiscord(STATE.targetChannelId, parsedItem);
              if (ok) {
                postedCount++;
                await new Promise((r) => setTimeout(r, 1500));
              }
            }
          }
        } catch (_chErr) {}
      }
    } catch (_gErr) {}
  }

  return {
    postedCount,
    scannedGuilds,
    matchedChannels
  };
};

const BOT_STATE = {
  userId: "",
  seq: null,
  heartbeatTimer: null
};

const registerSlashCommands = async (appId) => {
  if (!appId) return;
  try {
    await discordApi(`/applications/${appId}/commands`, "PUT", [
      {
        name: "kanal-sec",
        description: "Tapılan sourcelərin avtomatik göndəriləcəyi hədəf kanalı seç",
        type: 1,
        options: [
          {
            name: "kanal",
            description: "Source paylaşılacaq kanal",
            type: 7,
            required: true
          }
        ]
      },
      {
        name: "sunucu-elave-et",
        description: "Sourceləri götürəcəyi Discord sunucu ID-sini əlavə et",
        type: 1,
        options: [
          {
            name: "sunucu_id",
            description: "İzlənəcək sunucunun ID-si",
            type: 3,
            required: true
          }
        ]
      },
      {
        name: "sunucu-sil",
        description: "İzləmə siyahısından sunucu ID-sini sil",
        type: 1,
        options: [
          {
            name: "sunucu_id",
            description: "Silinəcək sunucunun ID-si",
            type: 3,
            required: true
          }
        ]
      },
      {
        name: "menbe-elave-et",
        description: "Əlavə olaraq konkret kanal ID-sini izlə",
        type: 1,
        options: [
          {
            name: "kanal_id",
            description: "İzlənəcək kanalın ID-si",
            type: 3,
            required: true
          }
        ]
      },
      {
        name: "source-axtar",
        description: "Əlavə etdiyin sunuculardakı kanalları indi yoxla və sourceləri at",
        type: 1
      },
      {
        name: "auto-durum",
        description: "Avtomatik sunucu taramasını aç və ya bağla",
        type: 1,
        options: [
          {
            name: "rejim",
            description: "Aktiv və ya Deaktiv",
            type: 3,
            required: true,
            choices: [
              { name: "Aktiv et (ON)", value: "on" },
              { name: "Dayandır (OFF)", value: "off" }
            ]
          }
        ]
      }
    ]);
  } catch (err) {
    console.error("Slash əmr xətası:", err.message);
  }
};

const connectDiscordGateway = () => {
  if (!DISCORD_BOT_TOKEN) {
    console.error("DISCORD_BOT_TOKEN tapılmadı!");
    return;
  }

  const ws = new WebSocket(DISCORD_GATEWAY_URL);

  ws.on("message", async (raw) => {
    let payload;
    try {
      payload = JSON.parse(String(raw));
    } catch (_e) {
      return;
    }

    if (typeof payload.s === "number") BOT_STATE.seq = payload.s;

    if (payload.op === 10) {
      const interval = Number(payload.d && payload.d.heartbeat_interval) || 41250;
      if (BOT_STATE.heartbeatTimer) clearInterval(BOT_STATE.heartbeatTimer);
      BOT_STATE.heartbeatTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ op: 1, d: BOT_STATE.seq }));
        }
      }, interval);

      ws.send(
        JSON.stringify({
          op: 2,
          d: {
            token: DISCORD_BOT_TOKEN,
            intents: 1 | 512 | 4096 | 32768,
            properties: { os: "linux", browser: "auto-source-bot", device: "auto-source-bot" }
          }
        })
      );
      return;
    }

    if (payload.op === 0) {
      const eventType = payload.t;
      const data = payload.d || {};

      if (eventType === "READY") {
        BOT_STATE.userId = data.user && data.user.id ? String(data.user.id) : "";
        console.log(`SADO Source Bot aktivdir! ID: ${BOT_STATE.userId}`);
        registerSlashCommands(BOT_STATE.userId);
        return;
      }

      if (eventType === "MESSAGE_CREATE") {
        if (!STATE.targetChannelId) return;
        const incomingChannelId = String(data.channel_id || "");
        const incomingGuildId = String(data.guild_id || "");
        const incomingChannelName = String(
          (data.channel && data.channel.name) || data.channel_name || ""
        );
        if (incomingChannelId === STATE.targetChannelId) return;

        const isWatchedChannel =
          Array.isArray(STATE.watchChannelIds) && STATE.watchChannelIds.includes(incomingChannelId);
        const isWatchedGuild =
          incomingGuildId &&
          Array.isArray(STATE.watchGuildIds) &&
          STATE.watchGuildIds.includes(incomingGuildId);

        if (!isWatchedChannel) {
          if (!isWatchedGuild) return;
          if (incomingChannelName && !isSourceRelatedChannelName(incomingChannelName)) {
            return;
          }
        }

        const msgId = `dc_${data.id}`;
        if (STATE.postedIds.includes(msgId)) return;

        const parsedItem = await parseSourceFromDiscordMessage(data);
        if (parsedItem) {
          STATE.postedIds.push(msgId);
          saveState();
          await publishSourceToDiscord(STATE.targetChannelId, parsedItem).catch(() => {});
        }
        return;
      }

      if (eventType === "INTERACTION_CREATE" && Number(data.type) === 2) {
        const cmdName = data.data && data.data.name;
        const options = Array.isArray(data.data.options) ? data.data.options : [];
        const appId = String(data.application_id || BOT_STATE.userId || "");

        if (cmdName === "kanal-sec") {
          const chOpt = options.find((o) => o.name === "kanal");
          const chosenChannelId = chOpt ? String(chOpt.value || "") : "";
          STATE.targetChannelId = chosenChannelId;
          saveState();

          await discordApi(`/interactions/${data.id}/${data.token}/callback`, "POST", {
            type: 4,
            data: {
              content: `✅ **Hədəf kanal təyin edildi!** İzlənən sunuculardakı sourcelər <#${chosenChannelId}> kanalına atılacaq.`
            }
          });
          return;
        }

        if (cmdName === "sunucu-elave-et") {
          const gOpt = options.find((o) => o.name === "sunucu_id");
          const watchGuildId = gOpt ? String(gOpt.value || "").trim() : "";
          if (watchGuildId && !STATE.watchGuildIds.includes(watchGuildId)) {
            STATE.watchGuildIds.push(watchGuildId);
            saveState();
          }
          await discordApi(`/interactions/${data.id}/${data.token}/callback`, "POST", {
            type: 4,
            data: {
              content: `🏰 **Sunucu əlavə edildi:** \`${watchGuildId}\`\nBu sunucudakı kanallarda paylaşılan sourcelər avtomatik götürüləcək. *(Ümumi sunucu sayı: ${STATE.watchGuildIds.length})*`
            }
          });
          return;
        }

        if (cmdName === "sunucu-sil") {
          const gOpt = options.find((o) => o.name === "sunucu_id");
          const removeGuildId = gOpt ? String(gOpt.value || "").trim() : "";
          STATE.watchGuildIds = (STATE.watchGuildIds || []).filter((id) => id !== removeGuildId);
          saveState();

          await discordApi(`/interactions/${data.id}/${data.token}/callback`, "POST", {
            type: 4,
            data: {
              content: `🗑️ **Sunucu silindi:** \`${removeGuildId}\` *(Qalan sunucu sayı: ${STATE.watchGuildIds.length})*`
            }
          });
          return;
        }

        if (cmdName === "menbe-elave-et") {
          const idOpt = options.find((o) => o.name === "kanal_id");
          const watchId = idOpt ? String(idOpt.value || "").trim() : "";
          if (watchId && !STATE.watchChannelIds.includes(watchId)) {
            STATE.watchChannelIds.push(watchId);
            saveState();
          }
          await discordApi(`/interactions/${data.id}/${data.token}/callback`, "POST", {
            type: 4,
            data: {
              content: `👀 **Mənbə kanalı əlavə edildi:** \`${watchId}\`\nBu kanalda nə source paylaşılırsa, eyni formada sənin kanalına göndəriləcək.`
            }
          });
          return;
        }

        if (cmdName === "auto-durum") {
          const modeOpt = options.find((o) => o.name === "rejim");
          STATE.autoEnabled = modeOpt && modeOpt.value === "on";
          saveState();

          await discordApi(`/interactions/${data.id}/${data.token}/callback`, "POST", {
            type: 4,
            data: {
              content: STATE.autoEnabled
                ? "🟢 **Avtomatik sunucu izləmə AKTİV edildi!** (Hər 3 dəqiqədən bir yoxlanacaq)"
                : "🔴 **Avtomatik sunucu izləmə DAYANDIRILDI.**"
            }
          });
          return;
        }

        if (cmdName === "source-axtar") {
          await discordApi(`/interactions/${data.id}/${data.token}/callback`, "POST", {
            type: 5
          });

          const result = await scanWatchedGuildsForSources(5);
          const msg = result.reason
            ? `⚠️ ${result.reason}`
            : `✅ Sunucu taraması bitdi! **${result.postedCount}** yeni source dosyası/kodu <#${STATE.targetChannelId}> kanalına atıldı. *(Sunucu: ${result.scannedGuilds} | Uyğun source kanalı: ${result.matchedChannels})*`;

          await discordApi(`/webhooks/${appId}/${data.token}/messages/@original`, "PATCH", {
            content: msg
          });
        }
      }
    }
  });

  ws.on("close", () => {
    if (BOT_STATE.heartbeatTimer) clearInterval(BOT_STATE.heartbeatTimer);
    setTimeout(connectDiscordGateway, 3000);
  });

  ws.on("error", (err) => {
    console.error("Gateway xətası:", err.message);
  });
};

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(
    JSON.stringify({
      ok: true,
      bot: "SADO-SourceBot",
      targetChannelId: STATE.targetChannelId,
      watchedGuilds: STATE.watchGuildIds,
      autoEnabled: STATE.autoEnabled,
      totalPosted: STATE.postedIds.length
    })
  );
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`SADO Source Bot ${PORT} portunda işləyir.`);
  connectDiscordGateway();

  setInterval(() => {
    if (STATE.autoEnabled && STATE.targetChannelId && STATE.watchGuildIds.length > 0) {
      scanWatchedGuildsForSources(4).catch(() => {});
    }
  }, 3 * 60 * 1000);

  const selfUrl = String(process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
  if (selfUrl) {
    setInterval(() => {
      https.get(selfUrl, (r) => r.resume()).on("error", () => {});
    }, 4 * 60 * 1000);
  }
});
