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

// Yaddaş faylı (təkrar skriptləri atmamaq və kanal ayarlarını saxlamaq üçün)
const DATA_DIR = path.join(__dirname, "data");
const STATE_FILE = path.join(DATA_DIR, "source_bot_state.json");

const loadState = () => {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      return {
        targetChannelId: String(parsed.targetChannelId || DEFAULT_TARGET_CHANNEL_ID || ""),
        watchChannelIds: Array.isArray(parsed.watchChannelIds) ? parsed.watchChannelIds : [],
        postedIds: Array.isArray(parsed.postedIds) ? parsed.postedIds : [],
        autoEnabled: parsed.autoEnabled !== false
      };
    }
  } catch (_e) {}
  return {
    targetChannelId: DEFAULT_TARGET_CHANNEL_ID || "",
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

// Ümumi HTTPS sorğu funksiyası
const httpsRequest = (urlStr, method = "GET", headers = {}, bodyPayload = null, isRawBuffer = false) => {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const reqHeaders = {
      "User-Agent": "AutoSourceBot/1.0 (Discord Bot)",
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

// Discord kanalına .lua faylı və Embed göndərən funksiya
const publishSourceToDiscord = async (channelId, item) => {
  if (!channelId) return false;

  const cleanTitle = String(item.title || "Yeni Open-Source Script").slice(0, 200);
  const gameName = String(item.game || "Universal / Roblox").slice(0, 100);
  const sourceOrigin = String(item.origin || "Auto Scraper").slice(0, 80);
  const codeText = String(item.code || "").trim();

  if (!codeText || codeText.length < 20) return false;

  const isObfuscatedOrLoaderOnly =
    codeText.length < 140 &&
    /loadstring\s*\(\s*game\s*:\s*HttpGet/i.test(codeText) &&
    !codeText.includes("local ") &&
    !codeText.includes("function");

  if (isObfuscatedOrLoaderOnly) return false;

  const safeFileName =
    cleanTitle
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 40) || "script_source";

  const previewSnippet = codeText.slice(0, 900).replace(/```/g, "'''");

  const embedObj = {
    title: `📜 ${cleanTitle}`,
    description:
      `**Oyun:** \`${gameName}\`\n` +
      `**Mənbə:** \`${sourceOrigin}\`\n` +
      `**Ölçü:** \`${codeText.length} simvol\`\n\n` +
      `\`\`\`lua\n${previewSnippet}${
        codeText.length > 900 ? "\n-- Tam kod aşağıdakı .lua faylındadır..." : ""
      }\n\`\`\``,
    color: 2469099,
    footer: { text: "Auto Source System • Tam source faylı əlavə olunub" },
    timestamp: new Date().toISOString()
  };

  const boundary = "----AutoSourceBoundary" + Date.now().toString(16);
  const payloadJson = JSON.stringify({ embeds: [embedObj] });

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

// 1. Mənbə: ScriptBlox-dan yeni pulsuz və açıq source skriptləri çəkir
const fetchFromScriptBlox = async () => {
  const results = [];
  try {
    const data = await httpsRequest("https://scriptblox.com/api/script/fetch?page=1&mode=free");
    const scripts =
      data && data.result && Array.isArray(data.result.scripts) ? data.result.scripts : [];

    for (const sc of scripts) {
      const uniqueId = `sb_${sc._id || sc.slug}`;
      if (STATE.postedIds.includes(uniqueId)) continue;
      if (sc.isPatched) continue;

      const scriptCode = String(sc.script || "").trim();
      if (!scriptCode) continue;

      results.push({
        uniqueId,
        title: sc.title || "ScriptBlox Source",
        game: sc.game && sc.game.name ? sc.game.name : "Universal",
        origin: "ScriptBlox Open-Source",
        code: scriptCode
      });
    }
  } catch (err) {
    console.error("ScriptBlox xətası:", err.message);
  }
  return results;
};

// 2. Mənbə: GitHub-dan təzə paylaşılan Roblox Lua source fayllarını tapır
const fetchFromGitHub = async () => {
  const results = [];
  const queries = [
    "roblox lua script language:Lua",
    "roblox executor script lua",
    "aimbot esp lua roblox"
  ];

  for (const qText of queries) {
    if (results.length >= 6) break;
    try {
      const q = encodeURIComponent(qText);
      const data = await httpsRequest(
        `https://api.github.com/search/repositories?q=${q}&sort=updated&order=desc&per_page=5`
      );
      const repos = data && Array.isArray(data.items) ? data.items : [];

      for (const repo of repos) {
        if (results.length >= 6) break;
        const uniqueId = `gh_${repo.id}_${repo.pushed_at}`;
        if (STATE.postedIds.includes(uniqueId)) continue;

        try {
          const contents = await httpsRequest(
            `https://api.github.com/repos/${repo.full_name}/contents`
          );
          if (!Array.isArray(contents)) continue;

          const luaFile = contents.find(
            (f) =>
              f &&
              f.type === "file" &&
              (f.name.endsWith(".lua") || f.name.endsWith(".luau")) &&
              f.size > 50 &&
              f.size < 180000 &&
              f.download_url
          );

          if (luaFile) {
            const rawCode = await httpsRequest(luaFile.download_url);
            if (typeof rawCode === "string" && rawCode.trim().length > 40) {
              results.push({
                uniqueId,
                title: `${repo.name} (${luaFile.name})`,
                game: "Roblox Lua Source",
                origin: `GitHub • ${repo.full_name}`,
                code: rawCode.trim()
              });
            }
          }
        } catch (_repoErr) {}
      }
    } catch (err) {
      console.error("GitHub xətası:", err.message);
    }
  }
  return results;
};

// Avtomatik axtarış və paylaşım dövrü
const runAutoScrapeCycle = async (maxPerRun = 3) => {
  if (!STATE.targetChannelId) {
    return {
      postedCount: 0,
      sbCount: 0,
      ghCount: 0,
      reason: "Hədəf kanal təyin edilməyib (/kanal-sec)"
    };
  }

  const sbItems = await fetchFromScriptBlox();
  const ghItems = await fetchFromGitHub();
  const allCandidates = [...ghItems, ...sbItems];

  let postedCount = 0;

  for (const item of allCandidates) {
    if (postedCount >= maxPerRun) break;
    if (STATE.postedIds.includes(item.uniqueId)) continue;

    try {
      const ok = await publishSourceToDiscord(STATE.targetChannelId, item);
      STATE.postedIds.push(item.uniqueId);
      saveState();

      if (ok) {
        postedCount++;
        await new Promise((r) => setTimeout(r, 2500));
      }
    } catch (err) {
      console.error("Paylaşım xətası:", err.message);
    }
  }

  return {
    postedCount,
    sbCount: sbItems.length,
    ghCount: ghItems.length
  };
};

  const boundary = "----AutoSourceBoundary" + Date.now().toString(16);
  const payloadJson = JSON.stringify({ embeds: [embedObj] });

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

// 1. Mənbə: ScriptBlox-dan yeni pulsuz və açıq source skriptləri çəkir
const fetchFromScriptBlox = async () => {
  const results = [];
  try {
    const data = await httpsRequest("https://scriptblox.com/api/script/fetch?page=1&mode=free");
    const scripts =
      data && data.result && Array.isArray(data.result.scripts) ? data.result.scripts : [];

    for (const sc of scripts) {
      const uniqueId = `sb_${sc._id || sc.slug}`;
      if (STATE.postedIds.includes(uniqueId)) continue;
      if (sc.isPatched) continue;

      const scriptCode = String(sc.script || "").trim();
      if (!scriptCode) continue;

      results.push({
        uniqueId,
        title: sc.title || "ScriptBlox Source",
        game: sc.game && sc.game.name ? sc.game.name : "Universal",
        origin: "ScriptBlox Open-Source",
        code: scriptCode
      });
    }
  } catch (err) {
    console.error("ScriptBlox xətası:", err.message);
  }
  return results;
};

// 2. Mənbə: GitHub-dan təzə paylaşılan Roblox Lua source fayllarını tapır
const fetchFromGitHub = async () => {
  const results = [];
  try {
    const q = encodeURIComponent("roblox script local Players game:GetService language:Lua");
    const data = await httpsRequest(
      `https://api.github.com/search/repositories?q=${q}&sort=updated&order=desc&per_page=6`
    );
    const repos = data && Array.isArray(data.items) ? data.items : [];

    for (const repo of repos) {
      const uniqueId = `gh_${repo.id}_${repo.pushed_at}`;
      if (STATE.postedIds.includes(uniqueId)) continue;

      try {
        const contents = await httpsRequest(
          `https://api.github.com/repos/${repo.full_name}/contents`
        );
        if (!Array.isArray(contents)) continue;

        const luaFile = contents.find(
          (f) =>
            f &&
            f.type === "file" &&
            (f.name.endsWith(".lua") || f.name.endsWith(".luau")) &&
            f.size > 120 &&
            f.size < 180000 &&
            f.download_url
        );

        if (luaFile) {
          const rawCode = await httpsRequest(luaFile.download_url);
          if (typeof rawCode === "string" && rawCode.trim().length > 100) {
            results.push({
              uniqueId,
              title: `${repo.name} (${luaFile.name})`,
              game: "Roblox Lua Source",
              origin: `GitHub • ${repo.full_name}`,
              code: rawCode.trim()
            });
          }
        }
      } catch (_repoErr) {}
    }
  } catch (err) {
    console.error("GitHub xətası:", err.message);
  }
  return results;
};

// Avtomatik axtarış və paylaşım dövrü
const runAutoScrapeCycle = async (maxPerRun = 3) => {
  if (!STATE.targetChannelId) {
    return { postedCount: 0, reason: "Hədəf kanal təyin edilməyib (/kanal-sec)" };
  }

  const sbItems = await fetchFromScriptBlox();
  const ghItems = await fetchFromGitHub();
  const allCandidates = [...sbItems, ...ghItems];

  let postedCount = 0;

  for (const item of allCandidates) {
    if (postedCount >= maxPerRun) break;
    if (STATE.postedIds.includes(item.uniqueId)) continue;

    try {
      const ok = await publishSourceToDiscord(STATE.targetChannelId, item);
      STATE.postedIds.push(item.uniqueId);
      saveState();

      if (ok) {
        postedCount++;
        await new Promise((r) => setTimeout(r, 2500));
      }
    } catch (err) {
      console.error("Paylaşım xətası:", err.message);
    }
  }

  return { postedCount };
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
        description: "Tapılan təzə source kodların avtomatik atılacağı kanalı təyin et",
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
        name: "menbe-elave-et",
        description: "Başqa kanala atılan təzə Lua sourceləri avtomatik sənin kanalına kopyalasın",
        type: 1,
        options: [
          {
            name: "kanal_id",
            description: "İzlənəcək source kanalının ID-si",
            type: 3,
            required: true
          }
        ]
      },
      {
        name: "source-axtar",
        description: "İndi dərhal yeni open-source Lua skriptləri axtar və paylaş",
        type: 1
      },
      {
        name: "auto-durum",
        description: "Avtomatik source paylaşımını aç və ya bağla",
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
        console.log(`Auto Source Bot aktivdir! ID: ${BOT_STATE.userId}`);
        registerSlashCommands(BOT_STATE.userId);
        return;
      }

      if (eventType === "MESSAGE_CREATE") {
        if (!STATE.targetChannelId) return;
        const incomingChannelId = String(data.channel_id || "");
        if (incomingChannelId === STATE.targetChannelId) return;
        if (!STATE.watchChannelIds.includes(incomingChannelId)) return;

        const msgId = `dc_${data.id}`;
        if (STATE.postedIds.includes(msgId)) return;

        let extractedCode = "";
        let extractedTitle = "Discord Source Leak / Share";

        const attachments = Array.isArray(data.attachments) ? data.attachments : [];
        const luaAtt = attachments.find(
          (a) =>
            a &&
            a.url &&
            (String(a.filename || "").endsWith(".lua") ||
              String(a.filename || "").endsWith(".txt") ||
              String(a.filename || "").endsWith(".luau"))
        );

        if (luaAtt) {
          try {
            const fileContent = await httpsRequest(luaAtt.url);
            if (typeof fileContent === "string" && fileContent.trim().length > 40) {
              extractedCode = fileContent.trim();
              extractedTitle = luaAtt.filename.replace(/\.[^/.]+$/, "");
            }
          } catch (_e) {}
        }

        if (!extractedCode) {
          const content = String(data.content || "");
          const codeMatch = content.match(/```(?:lua|luau)?\s*([\s\S]*?)```/i);
          if (codeMatch && codeMatch[1] && codeMatch[1].trim().length > 60) {
            extractedCode = codeMatch[1].trim();
          }
        }

        if (extractedCode) {
          STATE.postedIds.push(msgId);
          saveState();
          await publishSourceToDiscord(STATE.targetChannelId, {
            uniqueId: msgId,
            title: extractedTitle,
            game: "Discord Shared Source",
            origin: `Channel #${incomingChannelId.slice(-4)}`,
            code: extractedCode
          }).catch(() => {});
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
              content: `✅ **Hədəf kanal təyin edildi!** Bundan sonra tapılan bütün təzə open-source skriptlər <#${chosenChannelId}> kanalına avtomatik göndəriləcək.`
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
              content: `👀 **Mənbə kanalı əlavə edildi:** \`${watchId}\`\nBu kanala atılan bütün təzə Lua faylları və kod blokları avtomatik sənin kanalına kopyalanacaq!`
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
                ? "🟢 **Avtomatik source paylaşımı AKTİV edildi!** (Hər 10 dəqiqədən bir təzə sourcelər yoxlanacaq)"
                : "🔴 **Avtomatik source paylaşımı DAYANDIRILDI.**"
            }
          });
          return;
        }

        if (cmdName === "source-axtar") {
          await discordApi(`/interactions/${data.id}/${data.token}/callback`, "POST", {
            type: 5
          });

          const result = await runAutoScrapeCycle(3);
          const msg = result.reason
            ? `⚠️ ${result.reason}`
            : `✅ Axtarış bitdi! **${result.postedCount}** yeni open-source skript <#${STATE.targetChannelId}> kanalına atıldı. *(Tapılan: GitHub ${result.ghCount}, ScriptBlox ${result.sbCount})*`;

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
      bot: "AutoSourceBot",
      targetChannelId: STATE.targetChannelId,
      autoEnabled: STATE.autoEnabled,
      totalPosted: STATE.postedIds.length
    })
  );
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Auto Source Bot ${PORT} portunda işləyir.`);
  connectDiscordGateway();

  setInterval(() => {
    if (STATE.autoEnabled && STATE.targetChannelId) {
      runAutoScrapeCycle(2).catch(() => {});
    }
  }, 10 * 60 * 1000);

  const selfUrl = String(process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
  if (selfUrl) {
    setInterval(() => {
      https.get(selfUrl, (r) => r.resume()).on("error", () => {});
    }, 4 * 60 * 1000);
  }
});
