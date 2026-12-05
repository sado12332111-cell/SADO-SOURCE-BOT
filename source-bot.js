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
        if (isRawBuffer) {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const buf = Buffer.concat(chunks);
            if (res.statusCode >= 200 && res.statusCode < 300) {
              let data = buf;
              try {
                const txt = buf.toString("utf8");
                data = txt ? JSON.parse(txt) : null;
              } catch (_e) {}
              resolve(data);
            } else {
              reject(new Error(`HTTP ${res.statusCode}: ${buf.toString("utf8").slice(0, 120)}`));
            }
          });
          return;
        }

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
    req.setTimeout(20000, () => req.destroy(new Error("Sorğu vaxtı bitdi")));
    if (bodyPayload) req.write(bodyPayload);
    req.end();
  });
};

const downloadBinaryBuffer = (targetUrl, redirectDepth = 0) => {
  return new Promise((resolve, reject) => {
    if (redirectDepth > 4) {
      reject(new Error("Çox sayda yönləndirmə"));
      return;
    }
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (_e) {
      reject(new Error("Yanlış fayl linki"));
      return;
    }
    const clientMod = parsed.protocol === "http:" ? http : https;
    const req = clientMod.get(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "http:" ? 80 : 443),
        path: `${parsed.pathname}${parsed.search}`,
        headers: {
          "User-Agent": "AutoSourceBot/2.0"
        }
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers && res.headers.location) {
          const nextUrl = new URL(res.headers.location, parsed).toString();
          resolve(downloadBinaryBuffer(nextUrl, redirectDepth + 1));
          return;
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(Buffer.concat(chunks));
          } else {
            reject(new Error(`Fayl yüklənmədi (${res.statusCode})`));
          }
        });
      }
    );
    req.on("error", reject);
    req.setTimeout(20000, () => req.destroy(new Error("Fayl yükləmə vaxtı bitdi")));
  });
};
const parseSourceFromDiscordMessage = async (msg, allowAnyFile = false) => {
  if (!msg || !msg.id) return null;
  if (msg.author && msg.author.bot) return null;

  const rawContent = String(msg.content || "").trim();
  const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
  const downloadedFiles = [];

  for (const att of attachments) {
    if (!att || !att.url) continue;
    const fname = String(att.filename || "file.bin").trim() || "file.bin";
    const isScriptOrText = /\.(lua|txt|luau|json|js|py|rbxm|rbxmx|html|css|xml|md)$/i.test(fname);
    if (!allowAnyFile && !isScriptOrText) continue;

    try {
      const buf = await downloadBinaryBuffer(att.url);
      if (buf && buf.length > 0 && buf.length <= 24 * 1024 * 1024) {
        downloadedFiles.push({
          filename: fname,
          buffer: buf
        });
      }
    } catch (_e) {}
  }

  let extractedCode = "";
  let extractedTitle = extractTitleFromMessage(rawContent, downloadedFiles[0] ? downloadedFiles[0].filename : "source");
  let styleMode = downloadedFiles.length > 0 ? "file_with_note" : "inline_block";

  if (downloadedFiles.length > 0) {
    const firstText = downloadedFiles[0].buffer.toString("utf8").trim();
    if (firstText.length > 0) {
      extractedCode = firstText;
    }
    styleMode = rawContent.length > 0 ? "file_with_note" : "file_only";
  }

  if (!extractedCode) {
    const codeMatch = rawContent.match(/```(?:lua|luau)?\s*([\s\S]*?)```/i);
    if (codeMatch && codeMatch[1] && codeMatch[1].trim().length > 5) {
      extractedCode = codeMatch[1].trim();
      styleMode = "inline_block";
    } else if (allowAnyFile && rawContent.length > 0) {
      extractedCode = rawContent;
      styleMode = "inline_block";
    }
  }

  if (downloadedFiles.length === 0 && !extractedCode) return null;

  return {
    uniqueId: `dc_${msg.id}`,
    title: extractedTitle,
    note: rawContent,
    styleMode,
    code: extractedCode,
    files: downloadedFiles
  };
};

const publishSourceToDiscord = async (channelId, item) => {
  if (!channelId) return false;

  const files = Array.isArray(item.files) ? item.files : [];
  const codeText = String(item.code || "").trim();
  const title = String(item.title || "source").trim().slice(0, 120);

  let contentText = "";
  if (typeof item.note === "string" && item.note.trim().length > 0) {
    contentText = item.note.trim();
  } else if (files.length === 0 && codeText) {
    contentText = codeText.length <= 1850 ? `**${title}**\n\`\`\`lua\n${codeText}\n\`\`\`` : `**${title}**`;
  } else if (files.length > 0 && item.styleMode !== "file_only") {
    contentText = `**${title}**`;
  }

  if (files.length > 0) {
    const boundary = "----AutoSourceBoundary" + Date.now().toString(16);
    const payloadJson = JSON.stringify({ content: contentText.slice(0, 2000) });
    const parts = [
      Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="payload_json"\r\n` +
          `Content-Type: application/json\r\n\r\n` +
          `${payloadJson}\r\n`,
        "utf8"
      )
    ];

    files.slice(0, 10).forEach((f, idx) => {
      const safeName = String(f.filename || `file_${idx + 1}.bin`).replace(/["\r\n]/g, "_");
      parts.push(
        Buffer.from(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="files[${idx}]"; filename="${safeName}"\r\n` +
            `Content-Type: application/octet-stream\r\n\r\n`,
          "utf8"
        ),
        f.buffer,
        Buffer.from(`\r\n`, "utf8")
      );
    });

    parts.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
    const fullBody = Buffer.concat(parts);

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
  }

  if (!codeText && !contentText) return false;

  if (codeText.length > 1750) {
    const safeFileName =
      title
        .replace(/[^a-zA-Z0-9_-]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 48) || "source";

    const boundary = "----AutoSourceBoundary" + Date.now().toString(16);
    const payloadJson = JSON.stringify({ content: `**${title}**` });
    const part1 = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="payload_json"\r\nContent-Type: application/json\r\n\r\n${payloadJson}\r\n`,
      "utf8"
    );
    const part2Header = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="files[0]"; filename="${safeFileName}.lua"\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n`,
      "utf8"
    );
    const part2Body = Buffer.from(codeText, "utf8");
    const endBoundary = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");

    await httpsRequest(
      `${DISCORD_API_BASE}/channels/${channelId}/messages`,
      "POST",
      {
        Authorization: `Bot ${DISCORD_BOT_TOKEN}`,
        "Content-Type": `multipart/form-data; boundary=${boundary}`
      },
      Buffer.concat([part1, part2Header, part2Body, endBoundary]),
      true
    );
    return true;
  }

  await discordApi(`/channels/${channelId}/messages`, "POST", {
    content: contentText.slice(0, 2000)
  });
  return true;
};

const scanWatchedChannelsAndGuilds = async (maxPerRun = 10) => {
  if (!STATE.targetChannelId) {
    return {
      postedCount: 0,
      scannedChannels: 0,
      reason: "Hədəf kanal təyin edilməyib (/kanal-sec)"
    };
  }

  let postedCount = 0;
  let scannedChannels = 0;

  const directChannelIds = Array.isArray(STATE.watchChannelIds) ? STATE.watchChannelIds : [];
  for (const chIdRaw of directChannelIds) {
    if (postedCount >= maxPerRun) break;
    const chId = String(chIdRaw || "").trim();
    if (!chId || chId === STATE.targetChannelId) continue;

    try {
      const messages = await discordApi(`/channels/${chId}/messages?limit=15`, "GET");
      if (!Array.isArray(messages)) continue;
      scannedChannels++;

      for (const msg of messages.slice().reverse()) {
        if (postedCount >= maxPerRun) break;
        const msgId = `dc_${msg.id}`;
        if (STATE.postedIds.includes(msgId)) continue;

        const parsedItem = await parseSourceFromDiscordMessage(msg, true);
        STATE.postedIds.push(msgId);
        saveState();

        if (parsedItem) {
          const ok = await publishSourceToDiscord(STATE.targetChannelId, parsedItem);
          if (ok) {
            postedCount++;
            await new Promise((r) => setTimeout(r, 1200));
          }
        }
      }
    } catch (_e) {}
  }

  const guildIds = Array.isArray(STATE.watchGuildIds) ? STATE.watchGuildIds : [];
  for (const guildId of guildIds) {
    if (postedCount >= maxPerRun) break;
    try {
      const channels = await discordApi(`/guilds/${guildId}/channels`, "GET");
      if (!Array.isArray(channels)) continue;

      const sourceChannels = channels
        .filter((ch) => ch && ch.id && (ch.type === 0 || ch.type === 5))
        .filter((ch) => isSourceRelatedChannelName(ch.name))
        .slice(0, 25);

      for (const ch of sourceChannels) {
        if (postedCount >= maxPerRun) break;
        const chId = String(ch.id);
        if (chId === STATE.targetChannelId || directChannelIds.includes(chId)) continue;

        try {
          const messages = await discordApi(`/channels/${chId}/messages?limit=15`, "GET");
          if (!Array.isArray(messages)) continue;
          scannedChannels++;

          for (const msg of messages.slice().reverse()) {
            if (postedCount >= maxPerRun) break;
            const msgId = `dc_${msg.id}`;
            if (STATE.postedIds.includes(msgId)) continue;

            const parsedItem = await parseSourceFromDiscordMessage(msg, true);
            STATE.postedIds.push(msgId);
            saveState();

            if (parsedItem) {
              const ok = await publishSourceToDiscord(STATE.targetChannelId, parsedItem);
              if (ok) {
                postedCount++;
                await new Promise((r) => setTimeout(r, 1200));
              }
            }
          }
        } catch (_chErr) {}
      }
    } catch (_gErr) {}
  }

  return {
    postedCount,
    scannedChannels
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
        description: "Başqa sunucudakı kanal ID-sini əlavə et (ordakı hər fayl/source atılır)",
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
        name: "menbe-sil",
        description: "İzləmə siyahısından kanal ID-sini sil",
        type: 1,
        options: [
          {
            name: "kanal_id",
            description: "Silinəcək kanalın ID-si",
            type: 3,
            required: true
          }
        ]
      },
      {
        name: "source-axtar",
        description: "Əlavə etdiyin kanal ID-lərini və sunucuları indi yoxla",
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

        const parsedItem = await parseSourceFromDiscordMessage(data, isWatchedChannel);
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
              content: `👀 **Kanal ID əlavə edildi:** \`${watchId}\`\nBu kanala hansı dosya və ya source atılsa, birbaşa sənin kanalına göndəriləcək. *(İzlənən kanal sayı: ${STATE.watchChannelIds.length})*`
            }
          });
          return;
        }

        if (cmdName === "menbe-sil") {
          const idOpt = options.find((o) => o.name === "kanal_id");
          const removeId = idOpt ? String(idOpt.value || "").trim() : "";
          STATE.watchChannelIds = (STATE.watchChannelIds || []).filter((id) => id !== removeId);
          saveState();
          await discordApi(`/interactions/${data.id}/${data.token}/callback`, "POST", {
            type: 4,
            data: {
              content: `🗑️ **Kanal ID silindi:** \`${removeId}\` *(Qalan kanal sayı: ${STATE.watchChannelIds.length})*`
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
                ? "🟢 **Avtomatik izləmə AKTİV edildi!** (Hər 2 dəqiqədən bir yoxlanacaq)"
                : "🔴 **Avtomatik izləmə DAYANDIRILDI.**"
            }
          });
          return;
        }

        if (cmdName === "source-axtar") {
          await discordApi(`/interactions/${data.id}/${data.token}/callback`, "POST", {
            type: 5
          });

          const result = await scanWatchedChannelsAndGuilds(10);
          const msg = result.reason
            ? `⚠️ ${result.reason}`
            : `✅ Tarama bitdi! **${result.postedCount}** yeni fayl/source <#${STATE.targetChannelId}> kanalına atıldı. *(Yoxlanan kanal: ${result.scannedChannels})*`;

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
    if (
      STATE.autoEnabled &&
      STATE.targetChannelId &&
      ((Array.isArray(STATE.watchChannelIds) && STATE.watchChannelIds.length > 0) ||
        (Array.isArray(STATE.watchGuildIds) && STATE.watchGuildIds.length > 0))
    ) {
      scanWatchedChannelsAndGuilds(8).catch(() => {});
    }
  }, 2 * 60 * 1000);

  const selfUrl = String(process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
  if (selfUrl) {
    setInterval(() => {
      https.get(selfUrl, (r) => r.resume()).on("error", () => {});
    }, 4 * 60 * 1000);
  }
});
