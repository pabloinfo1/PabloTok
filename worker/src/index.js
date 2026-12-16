import { DurableObject } from "cloudflare:workers";

const ROOM_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // Sin 0/O/1/I para evitar confusiones en TV
const ROOM_CODE_LENGTH = 4;
const SPANISH_MONTHS = [
  "enero",
  "febrero",
  "marzo",
  "abril",
  "mayo",
  "junio",
  "julio",
  "agosto",
  "septiembre",
  "octubre",
  "noviembre",
  "diciembre",
];

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Host-Token",
};

const DEFAULT_PLAYER_EMOJI = "🎭";
const PLAYER_EMOJIS = {
  imane: "🇲🇦",
  fabiola: "🍆",
  adriana: "♐",
  aura: "📐",
  macia: "🍺",
  nicola: "🌱",
  sergio: "🥊",
  pablo: "🐧",
};

function normalizePlayerKey(name) {
  return String(name || "")
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function getPlayerEmoji(name) {
  return PLAYER_EMOJIS[normalizePlayerKey(name)] || DEFAULT_PLAYER_EMOJI;
}

function formatPlayerWithEmoji(name) {
  const clean = String(name || "").trim();
  if (!clean) return DEFAULT_PLAYER_EMOJI;
  return `${clean} ${getPlayerEmoji(clean)}`;
}

function formatSecondsEs(ms) {
  return (Math.max(0, Number(ms) || 0) / 1000).toFixed(1).replace(".", ",");
}

function formatListWithAnd(labels) {
  if (labels.length === 0) return "";
  if (labels.length === 1) return labels[0];
  if (labels.length === 2) return `${labels[0]} y ${labels[1]}`;
  return `${labels.slice(0, -1).join(", ")} y ${labels[labels.length - 1]}`;
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

function generateRoomCode() {
  const bytes = new Uint8Array(ROOM_CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let code = "";
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    code += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
  }
  return code;
}

function cryptoRandomInt(maxExclusive) {
  if (maxExclusive <= 1) return 0;
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return arr[0] % maxExclusive;
}

function shuffleInPlace(array) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = cryptoRandomInt(i + 1);
    const tmp = array[i];
    array[i] = array[j];
    array[j] = tmp;
  }
  return array;
}

function normalizeRoomCode(raw) {
  if (!raw || typeof raw !== "string") return "";
  return raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
}

function sanitizePlayerName(raw) {
  if (!raw || typeof raw !== "string") return "";
  return raw.trim().replace(/\s+/g, " ").slice(0, 24);
}

function formatHintLabel(round) {
  const parts = [];
  if (round.month && round.year && round.month >= 1 && round.month <= 12) {
    parts.push(`${SPANISH_MONTHS[round.month - 1]} de ${round.year}`);
  } else if (round.year) {
    parts.push(`año ${round.year}`);
  }

  let verb = "Guardado";
  if (round.type === "video") {
    if (round.sources.includes("like") && !round.sources.includes("favorite")) {
      verb = "Con Me gusta";
    } else if (round.sources.includes("like") && round.sources.includes("favorite")) {
      verb = "Guardado y con Me gusta";
    }
  } else if (round.type === "collection") {
    verb = "Carpeta creada";
  } else if (round.type === "sound") {
    verb = "Sonido guardado";
  } else if (round.type === "location") {
    verb = "Ubicación guardada";
  }

  if (round.isMadrugada) {
    const timePart = round.madrugadaTime ? ` (${round.madrugadaTime})` : "";
    const datePart = parts.length ? ` en ${parts[0]}` : "";
    return `🌙 ¡De madrugada${timePart}! ${verb}${datePart}`;
  }
  if (parts.length) {
    return `💡 Pista: ${verb} en ${parts[0]}`;
  }
  if (round.owners.length > 1) {
    return "💡 Pista: ¡Varios amigos coinciden en este!";
  }
  return `💡 Pista: ${verb} por un miembro del grupo`;
}

/**
 * Calcula la puntuación de un jugador para una ronda con soporte de multiselección y x2.
 */
function scoreVote({ selectedOwners, trueOwners, isSuperFavorite, votedAt, startedAt, endsAt }) {
  const trueSet = new Set(trueOwners);
  const pickedList = [...new Set(Array.isArray(selectedOwners) ? selectedOwners : [])];
  const multiplier = isSuperFavorite ? 2 : 1;

  if (pickedList.length === 0) {
    return {
      selectedOwners: [],
      status: "missed",
      pointsEarned: 0,
      basePoints: 0,
      speedBonus: 0,
      multiplier,
      correctPicks: [],
      wrongPicks: [],
      missedPicks: [...trueSet],
      responseTimeMs: null,
    };
  }

  const correctPicks = pickedList.filter((name) => trueSet.has(name));
  const wrongPicks = pickedList.filter((name) => !trueSet.has(name));
  const missedPicks = [...trueSet].filter((name) => !pickedList.includes(name));

  const durationMs = Math.max(1000, endsAt - startedAt);
  const remainingMs = Math.max(0, Math.min(durationMs, endsAt - votedAt));
  const speedRatio = remainingMs / durationMs;
  const responseTimeMs = Math.max(0, votedAt - startedAt);

  // Si marca a alguien que no era dueño: 0 pts (evita marcar a todos)
  if (wrongPicks.length > 0) {
    return {
      selectedOwners: pickedList,
      status: "wrong",
      pointsEarned: 0,
      basePoints: 0,
      speedBonus: 0,
      multiplier,
      correctPicks,
      wrongPicks,
      missedPicks,
      responseTimeMs,
    };
  }

  // Acierto exacto de todos los dueños
  if (correctPicks.length === trueSet.size) {
    const basePoints = 1000;
    const speedBonus = Math.round(500 * speedRatio);
    const pointsEarned = (basePoints + speedBonus) * multiplier;
    return {
      selectedOwners: pickedList,
      status: "exact",
      pointsEarned,
      basePoints,
      speedBonus,
      multiplier,
      correctPicks,
      wrongPicks: [],
      missedPicks: [],
      responseTimeMs,
    };
  }

  // Vídeo con varios dueños y acierta solo una parte (sin fallos): puntuación proporcional
  const ratio = correctPicks.length / trueSet.size;
  const basePoints = Math.round(1000 * ratio);
  const speedBonus = Math.round(500 * speedRatio * ratio);
  const pointsEarned = (basePoints + speedBonus) * multiplier;
  return {
    selectedOwners: pickedList,
    status: "partial",
    pointsEarned,
    basePoints,
    speedBonus,
    multiplier,
    correctPicks,
    wrongPicks: [],
    missedPicks,
    responseTimeMs,
  };
}

function defaultRoomState(roomCode = "") {
  return {
    initialized: false,
    roomCode,
    hostToken: "",
    createdAt: 0,
    phase: "lobby", // lobby | round | reveal | podium | ended
    batchNumber: 0,
    totalRoundsPlayed: 0,
    config: {
      activePlayers: [],
      roundsPerBatch: 10,
      roundDuration: 30,
      includeLikedVideos: true,
      includeSavedVideos: true,
      includeCollections: true,
      includeSounds: true,
      includeLocations: true,
      includeSuperFavorites: true,
      madrugadaOnly: false,
      yearFilter: "all",
      mixLikedPct: 70,
      mixSavedPct: 20,
      mixSpecialPct: 10,
    },
    allFriends: [],
    availableYears: [],
    dataset: [],
    backupPool: [],
    playedIds: [],
    brokenIds: [],
    players: {}, // playerId -> { id, name, score, streak, maxStreak, exactHits, fastestCorrectMs, colorIndex, joinedAt }
    batch: [], // Array de rondas seleccionadas para la tanda actual
    currentRoundIndex: -1,
    roundStartedAt: 0,
    roundEndsAt: 0,
    roundHintAt: 0,
    hintSent: false,
    currentVotes: {}, // playerId -> { selectedOwners, votedAt }
    lastReveal: null,
    roundHistory: [], // Historial de rondas reveladas para calcular los 9 premios del podio
  };
}

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.stateData = defaultRoomState();

    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS kv (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )
      `);
      this.loadStateFromSql();
    });
  }

  loadStateFromSql() {
    const rows = this.ctx.storage.sql.exec("SELECT key, value FROM kv").toArray();
    const map = {};
    for (const row of rows) {
      try {
        map[row.key] = JSON.parse(row.value);
      } catch {
        // Ignora claves corruptas
      }
    }
    if (map.roomState) {
      this.stateData = {
        ...defaultRoomState(),
        ...map.roomState,
        config: {
          ...defaultRoomState().config,
          ...(map.roomState.config || {}),
        },
      };
    }
    if (Array.isArray(map.dataset)) {
      this.stateData.dataset = map.dataset;
    }
    if (Array.isArray(map.backupPool)) {
      this.stateData.backupPool = map.backupPool;
    }
    if (!Array.isArray(this.stateData.brokenIds)) {
      this.stateData.brokenIds = [];
    }
    if (!Array.isArray(this.stateData.roundHistory)) {
      this.stateData.roundHistory = [];
    }
  }

  saveCoreState() {
    const { dataset, backupPool, ...core } = this.stateData;
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)",
      "roomState",
      JSON.stringify(core)
    );
  }

  saveDataset() {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)",
      "dataset",
      JSON.stringify(this.stateData.dataset)
    );
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)",
      "backupPool",
      JSON.stringify(this.stateData.backupPool || [])
    );
  }

  saveAll() {
    this.saveCoreState();
    this.saveDataset();
  }

  getConnectedPlayerIds(excludeWs = null) {
    const connected = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      if (excludeWs && ws === excludeWs) continue;
      const att = ws.deserializeAttachment();
      if (att && att.role === "player" && att.playerId) {
        connected.add(att.playerId);
      }
    }
    return connected;
  }

  getHostSockets() {
    return this.ctx.getWebSockets("host");
  }

  getPlayerSockets(playerId = null) {
    if (playerId) {
      return this.ctx.getWebSockets(`player:${playerId}`);
    }
    return this.ctx.getWebSockets().filter((ws) => {
      const att = ws.deserializeAttachment();
      return att && att.role === "player";
    });
  }

  safeSend(ws, payload) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Socket cerrado o en proceso de cierre
    }
  }

  broadcastToHosts(payload) {
    const encoded = JSON.stringify(payload);
    for (const ws of this.getHostSockets()) {
      try {
        ws.send(encoded);
      } catch {
        // Ignorar socket cerrado
      }
    }
  }

  broadcastToPlayers(payload) {
    const encoded = JSON.stringify(payload);
    for (const ws of this.getPlayerSockets()) {
      try {
        ws.send(encoded);
      } catch {
        // Ignorar socket cerrado
      }
    }
  }

  broadcastToAll(payload) {
    const encoded = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(encoded);
      } catch {
        // Ignorar socket cerrado
      }
    }
  }

  getPlayersList(excludeWs = null) {
    const connectedSet = this.getConnectedPlayerIds(excludeWs);
    return Object.values(this.stateData.players)
      .map((p) => {
        const currentStreak = p.currentStreak ?? p.streak ?? 0;
        const maxStreak = p.maxStreak ?? 0;
        return {
          id: p.id,
          name: p.name,
          emoji: getPlayerEmoji(p.name),
          score: p.score,
          currentStreak,
          streak: currentStreak,
          maxStreak,
          exactHits: p.exactHits,
          colorIndex: p.colorIndex,
          joinedAt: p.joinedAt || 0,
          connected: connectedSet.has(p.id),
        };
      })
      .sort((a, b) => a.joinedAt - b.joinedAt);
  }

  getLeaderboard() {
    const connectedSet = this.getConnectedPlayerIds();
    const list = Object.values(this.stateData.players)
      .map((p) => {
        const currentStreak = p.currentStreak ?? p.streak ?? 0;
        const maxStreak = p.maxStreak ?? 0;
        return {
          id: p.id,
          name: p.name,
          emoji: getPlayerEmoji(p.name),
          score: p.score,
          currentStreak,
          streak: currentStreak,
          maxStreak,
          exactHits: p.exactHits,
          fastestCorrectMs: p.fastestCorrectMs,
          colorIndex: p.colorIndex,
          connected: connectedSet.has(p.id),
        };
      })
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (b.exactHits !== a.exactHits) return b.exactHits - a.exactHits;
        return a.name.localeCompare(b.name, "es");
      });

    return list.map((entry, idx) => ({
      ...entry,
      rank: idx + 1,
    }));
  }

  /**
   * Filtra el dataset (y/o backupPool) según configuración activa y excluye IDs ya jugados (`playedIds`)
   * o marcados como no disponibles (`brokenIds`).
   */
  getEligibleItems(configOverride = null, options = {}) {
    const cfg = configOverride || this.stateData.config;
    const activeSet = new Set(cfg.activePlayers || []);
    if (activeSet.size === 0) return [];

    const source = options.source || "all"; // "dataset" | "backup" | "all"
    const onlyType = options.onlyType || null;
    const videoOrigin = options.videoOrigin || "any"; // "liked" | "saved" | "any"
    const ignoreVideoSourceToggles = Boolean(options.ignoreVideoSourceToggles);
    const extraExclude = options.extraExcludeIds || null;

    const playedSet = new Set(this.stateData.playedIds || []);
    const brokenSet = new Set(this.stateData.brokenIds || []);
    const yearFilter = cfg.yearFilter && cfg.yearFilter !== "all" ? Number(cfg.yearFilter) : null;

    const sourceItems =
      source === "dataset"
        ? this.stateData.dataset || []
        : source === "backup"
          ? this.stateData.backupPool || []
          : [...(this.stateData.dataset || []), ...(this.stateData.backupPool || [])];

    const seenIds = new Set();
    const eligible = [];

    for (const item of sourceItems) {
      if (!item || !item.id) continue;
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      if (playedSet.has(item.id) || brokenSet.has(item.id)) continue;
      if (extraExclude && extraExclude.has(item.id)) continue;
      if (onlyType && item.type !== onlyType) continue;

      if (item.type === "collection" && !cfg.includeCollections) continue;
      if (item.type === "sound" && !cfg.includeSounds) continue;
      if (item.type === "location" && !cfg.includeLocations) continue;

      const rawOwners = Array.isArray(item.owners) ? item.owners : [];
      const effectiveOwners = rawOwners.filter((o) => activeSet.has(o));
      if (effectiveOwners.length === 0) continue;

      // Filtrar ownerDetails para reflejar solo a los amigos que juegan hoy
      const filteredOwnerDetails = {};
      const sourcesSet = new Set();
      const superFavOwners = [];
      let effectiveMadrugada = false;
      let madrugadaTime = null;
      let earliestDate = null;
      let earliestYear = null;
      let earliestMonth = null;
      let matchesYear = yearFilter === null;

      for (const owner of effectiveOwners) {
        const od = (item.ownerDetails && item.ownerDetails[owner]) || {};
        filteredOwnerDetails[owner] = od;

        if (od.liked) sourcesSet.add("like");
        if (od.saved) sourcesSet.add("favorite");
        if (od.isSuperFavorite || (od.liked && od.saved)) {
          superFavOwners.push(owner);
        }
        if (od.isMadrugada) {
          effectiveMadrugada = true;
          if (!madrugadaTime && Array.isArray(od.dates)) {
            const mDate = od.dates.find((d) => {
              const m = /(\d{2}):(\d{2}):(\d{2})/.exec(d);
              if (!m) return false;
              const h = Number(m[1]);
              const min = Number(m[2]);
              const s = Number(m[3]);
              return (h >= 1 && h < 6) || (h === 6 && min === 0 && s === 0);
            });
            if (mDate) {
              madrugadaTime = mDate.slice(11, 16);
            }
          }
        }

        const dates = Array.isArray(od.dates) && od.dates.length > 0 ? od.dates : od.earliestDate ? [od.earliestDate] : [];
        for (const d of dates) {
          if (!earliestDate || d < earliestDate) {
            earliestDate = d;
            const y = Number(d.slice(0, 4));
            const m = Number(d.slice(5, 7));
            if (!Number.isNaN(y)) earliestYear = y;
            if (!Number.isNaN(m)) earliestMonth = m;
          }
          if (yearFilter !== null && Number(d.slice(0, 4)) === yearFilter) {
            matchesYear = true;
          }
        }
      }

      // Fallback a campos de nivel raíz si no había ownerDetails
      if (!earliestDate && item.date) {
        earliestDate = item.date;
        earliestYear = item.year || Number(item.date.slice(0, 4)) || null;
        earliestMonth = item.month || Number(item.date.slice(5, 7)) || null;
      }
      if (!effectiveMadrugada && Object.keys(item.ownerDetails || {}).length === 0 && item.isMadrugada) {
        effectiveMadrugada = true;
      }
      if (yearFilter !== null && !matchesYear && item.year && Number(item.year) === yearFilter) {
        matchesYear = true;
      }
      if (!matchesYear) continue;
      if (cfg.madrugadaOnly && !effectiveMadrugada) continue;

      if (sourcesSet.size === 0 && Array.isArray(item.sources)) {
        for (const s of item.sources) sourcesSet.add(s);
      }

      const hasLike = sourcesSet.has("like") || (item.type === "video" && Boolean(item.hasLike) && sourcesSet.size === 0);
      const hasFavorite =
        sourcesSet.has("favorite") || (item.type === "video" && Boolean(item.hasFavorite) && sourcesSet.size === 0);

      if (item.type === "video") {
        const allowLiked = cfg.includeLikedVideos !== false;
        const allowSaved = cfg.includeSavedVideos !== false;

        if (videoOrigin === "liked" && !hasLike) continue;
        if (videoOrigin === "saved" && !hasFavorite) continue;

        if (!ignoreVideoSourceToggles) {
          const matchesEnabledSource = (allowLiked && hasLike) || (allowSaved && hasFavorite);
          // Fallback si el vídeo no trae metadatos de source (compatibilidad legada)
          const untaggedVideo = !hasLike && !hasFavorite && (allowLiked || allowSaved);
          if (!matchesEnabledSource && !untaggedVideo) continue;
        }
      }

      const contentBucket =
        item.type !== "video"
          ? "special"
          : hasLike && hasFavorite
            ? "both"
            : hasFavorite
              ? "saved"
              : "liked";

      const effectiveSuperFav = Boolean(cfg.includeSuperFavorites && superFavOwners.length > 0);

      eligible.push({
        id: item.id,
        type: item.type,
        videoId: item.videoId || null,
        soundId: item.soundId || null,
        url: item.url || null,
        embedUrl: item.embedUrl || (item.videoId ? `https://www.tiktok.com/embed/v2/${item.videoId}` : null),
        name: item.name || null,
        title: item.title || null,
        authorName: item.authorName || null,
        owners: effectiveOwners,
        ownerDetails: filteredOwnerDetails,
        sources: [...sourcesSet],
        hasLike,
        hasFavorite,
        contentBucket,
        isSuperFavorite: effectiveSuperFav,
        superFavoriteOwners: effectiveSuperFav ? superFavOwners : [],
        date: earliestDate,
        year: earliestYear,
        month: earliestMonth,
        isMadrugada: effectiveMadrugada,
        madrugadaTime,
        embedLikelyOk: item.embedLikelyOk !== false,
      });
    }

    return eligible;
  }

  /**
   * Calcula las cuotas exactas por categoría (70% Me gusta / 20% Guardados / 10% Especiales por defecto)
   * normalizando automáticamente los pesos según qué modos estén activados.
   */
  computeMixQuotas(count, cfg) {
    const likedOn = cfg.includeLikedVideos !== false;
    const savedOn = cfg.includeSavedVideos !== false;
    const specialOn = Boolean(cfg.includeCollections || cfg.includeSounds || cfg.includeLocations);

    const wLiked = likedOn ? Math.max(0, Number(cfg.mixLikedPct ?? 70)) : 0;
    const wSaved = savedOn ? Math.max(0, Number(cfg.mixSavedPct ?? 20)) : 0;
    const wSpecial = specialOn ? Math.max(0, Number(cfg.mixSpecialPct ?? 10)) : 0;

    let totalWeight = wLiked + wSaved + wSpecial;
    if (totalWeight <= 0) {
      // Si el usuario puso todos los pesos a 0 pero dejó algún toggle activo, usar pesos por defecto
      const fbLiked = likedOn ? 70 : 0;
      const fbSaved = savedOn ? 20 : 0;
      const fbSpecial = specialOn ? 10 : 0;
      totalWeight = fbLiked + fbSaved + fbSpecial;
      if (totalWeight <= 0) {
        return { liked: 0, saved: 0, special: 0 };
      }
      return this.allocateByWeights(count, [
        { key: "liked", weight: fbLiked, priority: 3 },
        { key: "saved", weight: fbSaved, priority: 2 },
        { key: "special", weight: fbSpecial, priority: 1 },
      ]);
    }

    return this.allocateByWeights(count, [
      { key: "liked", weight: wLiked, priority: 3 },
      { key: "saved", weight: wSaved, priority: 2 },
      { key: "special", weight: wSpecial, priority: 1 },
    ]);
  }

  allocateByWeights(totalSlots, entries) {
    const active = entries.filter((e) => e.weight > 0);
    const result = { liked: 0, saved: 0, special: 0 };
    if (totalSlots <= 0 || active.length === 0) return result;

    const sumWeights = active.reduce((acc, e) => acc + e.weight, 0);
    const items = active.map((e) => {
      const exact = (totalSlots * e.weight) / sumWeights;
      const floorVal = Math.floor(exact);
      return {
        key: e.key,
        floorVal,
        remainder: exact - floorVal,
        priority: e.priority,
      };
    });

    let assigned = 0;
    for (const item of items) {
      result[item.key] = item.floorVal;
      assigned += item.floorVal;
    }

    let remaining = totalSlots - assigned;
    items.sort((a, b) => {
      if (Math.abs(b.remainder - a.remainder) > 1e-9) return b.remainder - a.remainder;
      return b.priority - a.priority;
    });

    let idx = 0;
    while (remaining > 0 && items.length > 0) {
      result[items[idx % items.length].key] += 1;
      remaining -= 1;
      idx += 1;
    }

    return result;
  }

  /**
   * Calcula el conteo real de ítems disponibles por tipo y origen (Me gusta / Guardados / Especiales)
   * según los jugadores y filtros actuales (más respaldo de vídeos si se relajan fecha/madrugada).
   */
  getPoolBreakdown(configOverride = null) {
    const cfg = configOverride || this.stateData.config;
    const primaryEligible = this.getEligibleItems(cfg, { source: "dataset" });
    const primaryIds = new Set(primaryEligible.map((i) => i.id));
    const backupEligible = this.getEligibleItems(cfg, { source: "backup", extraExcludeIds: primaryIds });
    const allEligible = [...primaryEligible, ...backupEligible];

    let videos = 0;
    let likedVideos = 0;
    let savedVideos = 0;
    let superFavVideos = 0;
    let videosPrimary = 0;
    let videosBackup = 0;
    let videosLikelyOk = 0;
    let folders = 0;
    let sounds = 0;
    let locations = 0;

    for (const item of primaryEligible) {
      if (item.type === "video") videosPrimary++;
    }
    for (const item of backupEligible) {
      if (item.type === "video") videosBackup++;
    }
    for (const item of allEligible) {
      if (item.type === "video") {
        videos++;
        if (item.hasLike) likedVideos++;
        if (item.hasFavorite) savedVideos++;
        if (item.isSuperFavorite) superFavVideos++;
        if (item.embedLikelyOk !== false) videosLikelyOk++;
      } else if (item.type === "collection") {
        folders++;
      } else if (item.type === "sound") {
        sounds++;
      } else if (item.type === "location") {
        locations++;
      }
    }

    const videosEnabled = cfg.includeLikedVideos !== false || cfg.includeSavedVideos !== false;
    const relaxedVideos = videosEnabled
      ? this.getEligibleItems(
          { ...cfg, madrugadaOnly: false, yearFilter: "all" },
          { source: "all", onlyType: "video" }
        ).length
      : 0;

    return {
      total: allEligible.length,
      videos,
      likedVideos,
      savedVideos,
      superFavVideos,
      videosPrimary,
      videosBackup,
      videosLikelyOk,
      folders,
      collections: folders,
      sounds,
      locations,
      specialTotal: folders + sounds + locations,
      videosRelaxed: relaxedVideos,
    };
  }

  /**
   * Reúne vídeos no jugados ni rotos con relajación progresiva de filtros
   * antes de caer jamás en rondas solo de carpetas:
   *  1) dataset con filtros activos (priorizando embedLikelyOk=true y bucket puro)
   *  2) backupPool con filtros activos
   *  3) relajar madrugadaOnly (manteniendo año) en dataset + backupPool
   *  4) relajar yearFilter (y luego ambos) en dataset + backupPool
   */
  collectVideosWithFallback(neededCount, extraExcludeIds = null, videoOrigin = "any") {
    const cfg = this.stateData.config;
    const seen = new Set(extraExcludeIds || []);
    const collected = [];
    let relaxedFilters = false;

    const addFromPool = (items, isRelaxedTier = false) => {
      if (collected.length >= neededCount) return;
      // Para 'liked', priorizar solo Me gusta antes de Superfavoritos para reservar guardados al bucket 20%.
      // Para 'saved', priorizar guardados puros y superfavoritos.
      const rankItem = (i) => {
        const okRank = i.embedLikelyOk !== false ? 2 : 0;
        if (videoOrigin === "liked") {
          return okRank + (i.contentBucket === "liked" ? 1 : 0);
        }
        if (videoOrigin === "saved") {
          return okRank + (i.contentBucket === "saved" ? 1 : 0);
        }
        return okRank;
      };

      const buckets = new Map();
      for (const item of items) {
        if (seen.has(item.id)) continue;
        const r = rankItem(item);
        if (!buckets.has(r)) buckets.set(r, []);
        buckets.get(r).push(item);
      }

      const sortedRanks = [...buckets.keys()].sort((a, b) => b - a);
      for (const r of sortedRanks) {
        const shuffled = shuffleInPlace(buckets.get(r));
        for (const item of shuffled) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          collected.push(item);
          if (isRelaxedTier) relaxedFilters = true;
        }
      }
    };

    const optsBase = { onlyType: "video", videoOrigin, ignoreVideoSourceToggles: videoOrigin !== "any" };

    // Tier 1: dataset estricto
    addFromPool(this.getEligibleItems(cfg, { ...optsBase, source: "dataset", extraExcludeIds: seen }), false);
    if (collected.length >= neededCount) return { videos: collected, relaxedFilters };

    // Tier 2: backupPool estricto
    addFromPool(this.getEligibleItems(cfg, { ...optsBase, source: "backup", extraExcludeIds: seen }), false);
    if (collected.length >= neededCount) return { videos: collected, relaxedFilters };

    // Tier 3: relajar madrugadaOnly manteniendo yearFilter
    if (cfg.madrugadaOnly) {
      addFromPool(
        this.getEligibleItems(
          { ...cfg, madrugadaOnly: false },
          { ...optsBase, source: "all", extraExcludeIds: seen }
        ),
        true
      );
      if (collected.length >= neededCount) return { videos: collected, relaxedFilters };
    }

    // Tier 4a: relajar yearFilter manteniendo madrugadaOnly
    if (cfg.yearFilter && cfg.yearFilter !== "all") {
      addFromPool(
        this.getEligibleItems(
          { ...cfg, yearFilter: "all" },
          { ...optsBase, source: "all", extraExcludeIds: seen }
        ),
        true
      );
      if (collected.length >= neededCount) return { videos: collected, relaxedFilters };
    }

    // Tier 4b: relajar ambos filtros temporales (siempre respetando activePlayers, playedIds y brokenIds)
    if (cfg.madrugadaOnly && cfg.yearFilter && cfg.yearFilter !== "all") {
      addFromPool(
        this.getEligibleItems(
          { ...cfg, madrugadaOnly: false, yearFilter: "all" },
          { ...optsBase, source: "all", extraExcludeIds: seen }
        ),
        true
      );
    }

    return { videos: collected, relaxedFilters };
  }

  /**
   * Selección inteligente de tanda de N rondas con distribución configurable:
   * - 70% vídeos con Me gusta (Like List / ItemFavoriteList)
   * - 20% vídeos Guardados (Favorite Videos / FavoriteVideoList, priorizando guardados y superfavoritos x2)
   * - 10% Carpetas, Sonidos y Ubicaciones (FavoriteCollectionList / FavoriteSoundList / FavoriteLocationList)
   * Si falta contenido en algún bloque, rellena automáticamente con los otros grupos de vídeos disponibles
   * y relajación progresiva / backupPool antes de recurrir a carpetas.
   */
  selectSmartBatch(count) {
    const cfg = this.stateData.config;
    const likedOn = cfg.includeLikedVideos !== false;
    const savedOn = cfg.includeSavedVideos !== false;
    const specialOn = Boolean(cfg.includeCollections || cfg.includeSounds || cfg.includeLocations);

    const quotas = this.computeMixQuotas(count, cfg);

    // 1. Obtener pools de vídeos Me gusta (70%) y Guardados (20%) con respaldo y relajación progresiva
    const likedPool = likedOn ? this.collectVideosWithFallback(count, null, "liked").videos : [];
    const savedPool = savedOn ? this.collectVideosWithFallback(count, null, "saved").videos : [];

    // 2. Obtener ítems especiales activos (10%: Carpetas, Sonidos y Ubicaciones)
    const specialEligible = specialOn
      ? this.getEligibleItems(cfg, { source: "all" }).filter((i) => i.type !== "video")
      : [];

    const collections = shuffleInPlace(specialEligible.filter((i) => i.type === "collection"));
    const soundsOk = shuffleInPlace(specialEligible.filter((i) => i.type === "sound" && i.embedLikelyOk !== false));
    const soundsUncertain = shuffleInPlace(specialEligible.filter((i) => i.type === "sound" && i.embedLikelyOk === false));
    const sounds = [...soundsOk, ...soundsUncertain];
    const locations = shuffleInPlace(specialEligible.filter((i) => i.type === "location"));

    const specialBuckets = [collections, sounds, locations].filter((b) => b.length > 0);
    const interleavedSpecials = [];
    if (specialBuckets.length > 0) {
      let idx = 0;
      let added = true;
      while (added) {
        added = false;
        for (const bucket of specialBuckets) {
          if (idx < bucket.length) {
            interleavedSpecials.push(bucket[idx]);
            added = true;
          }
        }
        idx++;
      }
    }

    const uniqueAvailableIds = new Set([
      ...likedPool.map((i) => i.id),
      ...savedPool.map((i) => i.id),
      ...interleavedSpecials.map((i) => i.id),
    ]);
    if (uniqueAvailableIds.size === 0) return [];

    const targetCount = Math.min(count, uniqueAvailableIds.size);
    const chosen = [];
    const chosenIds = new Set();

    const pickFrom = (pool, limit, maxTotal = targetCount) => {
      let picked = 0;
      for (const item of pool) {
        if (picked >= limit || chosen.length >= maxTotal) break;
        if (chosenIds.has(item.id)) continue;
        chosen.push(item);
        chosenIds.add(item.id);
        picked++;
      }
      return picked;
    };

    const orderVideoSubpool = (pool, preferSavedPure = false) => {
      const ok = pool.filter((i) => i.embedLikelyOk !== false);
      const unc = pool.filter((i) => i.embedLikelyOk === false);
      const sortSub = (list) => {
        if (preferSavedPure) {
          // Guardados: priorizar Superfavoritos (x2) + guardados puros + compartidos
          const pureOrSuper = shuffleInPlace(list.filter((i) => i.contentBucket === "saved" || i.isSuperFavorite));
          const rest = shuffleInPlace(list.filter((i) => !(i.contentBucket === "saved" || i.isSuperFavorite)));
          return [...pureOrSuper, ...rest];
        }
        // Me gusta: priorizar vídeos de Me gusta puros (reservando los guardados puros para el 20%) y compartidos
        const pureLiked = shuffleInPlace(list.filter((i) => i.contentBucket === "liked"));
        const sharedBoth = shuffleInPlace(list.filter((i) => i.contentBucket !== "liked"));
        return [...pureLiked, ...sharedBoth];
      };
      return [...sortSub(ok), ...sortSub(unc)];
    };

    const pickVideosWithVariety = (pool, limit, preferSavedPure = false) => {
      if (limit <= 0 || pool.length === 0 || chosen.length >= targetCount) return 0;
      const ordered = orderVideoSubpool(pool, preferSavedPure);
      const capTotal = Math.min(targetCount, chosen.length + limit);
      let picked = 0;

      // Priorizar ~25% vídeos compartidos dentro de este bloque si hay varios amigos
      const shared = ordered.filter((i) => i.owners.length > 1);
      if (shared.length > 0) {
        picked += pickFrom(shared, Math.max(1, Math.round(limit * 0.25)), capTotal);
      }

      // En bloque Guardados (o si hay Superfavoritos activos), priorizar algunos Superfavoritos x2
      if (cfg.includeSuperFavorites && picked < limit) {
        const superFavs = ordered.filter((i) => i.isSuperFavorite);
        if (superFavs.length > 0) {
          const superQuota = preferSavedPure ? Math.max(1, Math.round(limit * 0.4)) : Math.max(1, Math.round(limit * 0.15));
          picked += pickFrom(superFavs, Math.min(limit - picked, superQuota), capTotal);
        }
      }

      if (picked < limit) {
        picked += pickFrom(ordered, limit - picked, capTotal);
      }
      return picked;
    };

    // --- FASE 1: 70% Vídeos con Me gusta ---
    if (quotas.liked > 0 && likedPool.length > 0) {
      pickVideosWithVariety(likedPool, quotas.liked, false);
    }

    // --- FASE 2: 20% Vídeos Guardados ---
    if (quotas.saved > 0 && savedPool.length > 0) {
      pickVideosWithVariety(savedPool, quotas.saved, true);
    }

    // --- FASE 3: 10% Especiales (Carpetas, Sonidos y Ubicaciones) ---
    if (quotas.special > 0 && interleavedSpecials.length > 0 && chosen.length < targetCount) {
      pickFrom(interleavedSpecials, quotas.special, targetCount);
    }

    // --- FASE 4: Relleno automático si faltó algún grupo (siempre priorizando vídeos antes que carpetas) ---
    if (chosen.length < targetCount && likedPool.length > 0) {
      pickVideosWithVariety(likedPool, targetCount - chosen.length, false);
    }
    if (chosen.length < targetCount && savedPool.length > 0) {
      pickVideosWithVariety(savedPool, targetCount - chosen.length, true);
    }
    if (chosen.length < targetCount && (likedOn || savedOn)) {
      const anyMoreVideos = this.collectVideosWithFallback(targetCount - chosen.length, chosenIds, "any").videos;
      pickFrom(anyMoreVideos, targetCount - chosen.length, targetCount);
    }
    if (chosen.length < targetCount && interleavedSpecials.length > 0) {
      pickFrom(interleavedSpecials, targetCount - chosen.length, targetCount);
    }

    // Mezclar orden final para que Me gusta, Guardados, Superfavoritos x2 y Especiales se intercalen
    return shuffleInPlace(chosen);
  }

  /**
   * Busca un sustituto válido inmediato para un ítem roto sin repetir nada de
   * playedIds, brokenIds ni rondas ya planificadas en la tanda actual.
   * Si se sustituye un vídeo, intenta conservar primero su mismo origen (Me gusta / Guardados)
   * desde backupPool/dataset y relaja filtros temporales antes de cambiar de tipo.
   */
  findReplacementItem(brokenRound) {
    const cfg = this.stateData.config;
    const queuedIds = new Set((this.stateData.batch || []).map((r) => r && r.id).filter(Boolean));
    const preferredType = brokenRound?.type || null;
    const preferredOrigin =
      preferredType === "video"
        ? brokenRound.contentBucket === "saved"
          ? "saved"
          : brokenRound.contentBucket === "liked"
            ? "liked"
            : "any"
        : "any";

    const pickBest = (candidates) => {
      if (!candidates || candidates.length === 0) return null;
      const confirmed = candidates.filter((c) => c.embedLikelyOk !== false);
      const pool = confirmed.length > 0 ? confirmed : candidates;
      if (brokenRound?.isSuperFavorite) {
        const superCandidates = pool.filter((c) => c.isSuperFavorite);
        if (superCandidates.length > 0) {
          return superCandidates[cryptoRandomInt(superCandidates.length)];
        }
      }
      return pool[cryptoRandomInt(pool.length)];
    };

    const searchSteps = [];
    if (preferredType === "video") {
      if (preferredOrigin !== "any") {
        searchSteps.push({ cfg, source: "backup", onlyType: "video", videoOrigin: preferredOrigin });
        searchSteps.push({ cfg, source: "dataset", onlyType: "video", videoOrigin: preferredOrigin });
      }
      searchSteps.push({ cfg, source: "backup", onlyType: "video", videoOrigin: "any" });
      searchSteps.push({ cfg, source: "dataset", onlyType: "video", videoOrigin: "any" });
      if (cfg.madrugadaOnly) {
        searchSteps.push({ cfg: { ...cfg, madrugadaOnly: false }, source: "all", onlyType: "video", videoOrigin: "any" });
      }
      if (cfg.yearFilter && cfg.yearFilter !== "all") {
        searchSteps.push({ cfg: { ...cfg, yearFilter: "all" }, source: "all", onlyType: "video", videoOrigin: "any" });
      }
      if (cfg.madrugadaOnly && cfg.yearFilter && cfg.yearFilter !== "all") {
        searchSteps.push({
          cfg: { ...cfg, madrugadaOnly: false, yearFilter: "all" },
          source: "all",
          onlyType: "video",
          videoOrigin: "any",
        });
      }
    } else if (preferredType) {
      searchSteps.push({ cfg, source: "backup", onlyType: preferredType, videoOrigin: "any" });
      searchSteps.push({ cfg, source: "dataset", onlyType: preferredType, videoOrigin: "any" });
      searchSteps.push({ cfg, source: "backup", onlyType: "video", videoOrigin: "any" });
      searchSteps.push({ cfg, source: "dataset", onlyType: "video", videoOrigin: "any" });
    }
    searchSteps.push({ cfg, source: "backup", onlyType: null, videoOrigin: "any" });
    searchSteps.push({ cfg, source: "dataset", onlyType: null, videoOrigin: "any" });

    for (const step of searchSteps) {
      const candidates = this.getEligibleItems(step.cfg, {
        source: step.source,
        onlyType: step.onlyType,
        videoOrigin: step.videoOrigin,
        extraExcludeIds: queuedIds,
      });
      const picked = pickBest(candidates);
      if (picked) return picked;
    }

    return null;
  }

  /**
   * Sustituye en caliente el ítem roto de la ronda activa sin perder el número de ronda
   * ni puntuar erróneamente sobre el elemento caído.
   */
  async replaceBrokenCurrentRound(itemId, reason = "unavailable", auto = false) {
    if (this.stateData.phase !== "round") return;
    const currentRound = this.stateData.batch[this.stateData.currentRoundIndex];
    if (!currentRound) return;

    // Ignorar avisos duplicados o tardíos que no correspondan al ítem activo
    if (itemId && currentRound.id !== itemId) return;

    await this.ctx.storage.deleteAlarm();

    if (!this.stateData.playedIds.includes(currentRound.id)) {
      this.stateData.playedIds.push(currentRound.id);
    }
    if (!Array.isArray(this.stateData.brokenIds)) {
      this.stateData.brokenIds = [];
    }
    if (!this.stateData.brokenIds.includes(currentRound.id)) {
      this.stateData.brokenIds.push(currentRound.id);
    }

    // Descartar votos parciales de la ronda rota
    this.stateData.currentVotes = {};
    this.stateData.lastReveal = null;

    const replacement = this.findReplacementItem(currentRound);
    if (!replacement) {
      // Sin sustitutos disponibles: retirar esta ronda de la tanda y continuar con el resto o ir al podio
      this.stateData.batch.splice(this.stateData.currentRoundIndex, 1);
      this.saveCoreState();

      this.broadcastToHosts({
        type: "ERROR",
        code: "NO_REPLACEMENT_AVAILABLE",
        message: "El contenido no estaba disponible y no quedan sustitutos con los filtros activos.",
      });

      if (this.stateData.currentRoundIndex < this.stateData.batch.length) {
        await this.startRound(this.stateData.currentRoundIndex);
      } else {
        await this.enterPodium();
      }
      return;
    }

    // Sustituir in-place manteniendo el mismo número de ronda (ej. Ronda 2 / 5)
    replacement.requiredCount = this.computeRequiredCount(replacement);
    this.stateData.batch[this.stateData.currentRoundIndex] = replacement;
    if (!this.stateData.playedIds.includes(replacement.id)) {
      this.stateData.playedIds.push(replacement.id);
    }

    const durationMs = Math.max(10, Number(this.stateData.config.roundDuration) || 30) * 1000;
    const now = Date.now();
    this.stateData.roundStartedAt = now;
    this.stateData.roundEndsAt = now + durationMs;
    this.stateData.roundHintAt = now + Math.floor(durationMs / 2);
    this.stateData.hintSent = false;

    this.saveCoreState();
    await this.ctx.storage.setAlarm(this.stateData.roundHintAt);

    const sanitized = this.sanitizeRoundForClient(replacement);
    const connectedIds = this.getConnectedPlayerIds();

    this.broadcastToAll({
      type: "ROUND_REPLACED",
      batchNumber: this.stateData.batchNumber,
      roundNumber: this.stateData.currentRoundIndex + 1,
      totalRounds: this.stateData.batch.length,
      replacedItemId: currentRound.id,
      replacedType: currentRound.type,
      reason: String(reason || "unavailable"),
      autoReplaced: Boolean(auto),
      requiredCount: sanitized.requiredCount,
      round: sanitized,
      candidates: this.stateData.config.activePlayers,
      totalConnected: connectedIds.size,
      brokenCount: this.stateData.brokenIds.length,
      remainingPoolCount: this.getEligibleItems().length,
    });
  }

  /**
   * Calcula cuántas personas deben elegirse en la ronda filtrando estrictamente
   * por los jugadores activos en la partida actual (sin revelar quiénes son).
   */
  computeRequiredCount(round) {
    if (!round) return 1;
    const activePlayers = Array.isArray(this.stateData.config.activePlayers)
      ? this.stateData.config.activePlayers
      : [];
    const activeSet = new Set(activePlayers);
    const effectiveOwners = (Array.isArray(round.owners) ? round.owners : []).filter((o) => activeSet.has(o));
    return Math.max(1, effectiveOwners.length);
  }

  sanitizeRoundForClient(round) {
    if (!round) return null;
    const requiredCount = this.computeRequiredCount(round);
    return {
      id: round.id,
      type: round.type,
      videoId: round.videoId,
      soundId: round.soundId,
      url: round.url,
      embedUrl: round.embedUrl,
      name: round.name,
      title: round.title,
      authorName: round.authorName,
      isSuperFavorite: round.isSuperFavorite,
      requiredCount,
      roundDuration: this.stateData.config.roundDuration,
      startedAt: this.stateData.roundStartedAt,
      endsAt: this.stateData.roundEndsAt,
      hintAt: this.stateData.roundHintAt,
      hint: this.stateData.hintSent ? { label: formatHintLabel(round), isMadrugada: round.isMadrugada } : null,
    };
  }

  buildRoomSnapshot(role, playerId = null) {
    const currentRound =
      this.stateData.currentRoundIndex >= 0 && this.stateData.currentRoundIndex < this.stateData.batch.length
        ? this.stateData.batch[this.stateData.currentRoundIndex]
        : null;

    const poolBreakdown = this.getPoolBreakdown();
    const eligibleCount = poolBreakdown.total;
    const connectedPlayers = this.getPlayersList();
    const leaderboard = this.getLeaderboard();

    const snapshot = {
      type: "ROOM_STATE",
      roomCode: this.stateData.roomCode,
      phase: this.stateData.phase,
      batchNumber: this.stateData.batchNumber,
      config: this.stateData.config,
      allFriends: this.stateData.allFriends,
      availableYears: this.stateData.availableYears,
      datasetLoaded: this.stateData.dataset.length > 0,
      availablePoolCount: eligibleCount,
      poolBreakdown,
      playedCount: this.stateData.playedIds.length,
      brokenCount: (this.stateData.brokenIds || []).length,
      totalRoundsPlayed: this.stateData.totalRoundsPlayed,
      connectedPlayers,
      leaderboard,
      roundNumber: this.stateData.currentRoundIndex + 1,
      totalRounds: this.stateData.batch.length,
      candidates: this.stateData.config.activePlayers,
    };

    if (this.stateData.phase === "round" && currentRound) {
      snapshot.round = this.sanitizeRoundForClient(currentRound);
      snapshot.requiredCount = snapshot.round.requiredCount;
      const connectedIds = this.getConnectedPlayerIds();
      const votedIds = Object.keys(this.stateData.currentVotes);
      snapshot.voteProgress = {
        votedCount: votedIds.length,
        totalConnected: connectedIds.size,
        votedNames: votedIds.map((pid) => this.stateData.players[pid]?.name).filter(Boolean),
      };
      if (role === "player" && playerId) {
        const myVote = this.stateData.currentVotes[playerId];
        snapshot.myVote = myVote ? myVote.selectedOwners : null;
      }
    } else if (this.stateData.phase === "reveal" && this.stateData.lastReveal) {
      snapshot.isLastRound = this.stateData.currentRoundIndex >= this.stateData.batch.length - 1;
      snapshot.reveal = this.stateData.lastReveal.reveal;
      if (role === "host") {
        snapshot.results = this.stateData.lastReveal.results;
      } else if (playerId) {
        snapshot.personal = this.stateData.lastReveal.byPlayer[playerId] || null;
      }
    } else if (this.stateData.phase === "podium") {
      snapshot.remainingPoolCount = eligibleCount;
      snapshot.awards = this.computePodiumAwards();
    }

    if (role === "player" && playerId && this.stateData.players[playerId]) {
      const me = this.stateData.players[playerId];
      snapshot.currentStreak = me.currentStreak ?? me.streak ?? 0;
      snapshot.maxStreak = me.maxStreak ?? 0;
    }

    return snapshot;
  }

  /**
   * Calcula los 9 premios / títulos absurdos del Podio Final a partir del historial
   * real de la partida (omitiendo limpiamente los que no tengan datos válidos).
   */
  computePodiumAwards() {
    const playersList = Object.values(this.stateData.players || {});
    const history = Array.isArray(this.stateData.roundHistory) ? this.stateData.roundHistory : [];
    const activePlayers = Array.isArray(this.stateData.config.activePlayers)
      ? this.stateData.config.activePlayers
      : [];
    const awards = [];

    // Mapa auxiliar de nombre normalizado -> playerId conectado/registrado (para casar premios en el móvil)
    const playerIdByNormName = new Map();
    for (const p of playersList) {
      playerIdByNormName.set(normalizePlayerKey(p.name), p.id);
    }

    const resolveIdsForNames = (names) => {
      const ids = [];
      for (const n of names) {
        const pid = playerIdByNormName.get(normalizePlayerKey(n));
        if (pid && !ids.includes(pid)) ids.push(pid);
      }
      return ids;
    };

    // -----------------------------------------------------------------------
    // 1. 🦉 El Búho: Quien más ítems de madrugada (01:00-06:00) tenía en rondas jugadas
    //    (o en el dataset activo si empataron a 0 en una tanda corta)
    // -----------------------------------------------------------------------
    {
      const owlCounts = new Map();
      for (const round of history) {
        const owners = Array.isArray(round.owners) ? round.owners : [];
        for (const owner of owners) {
          const od = round.ownerMadrugada || {};
          const isMad = od[owner] !== undefined ? Boolean(od[owner]) : Boolean(round.isMadrugada);
          if (isMad) {
            owlCounts.set(owner, (owlCounts.get(owner) || 0) + 1);
          }
        }
      }

      let fromDatasetFallback = false;
      let maxOwl = 0;
      for (const c of owlCounts.values()) {
        if (c > maxOwl) maxOwl = c;
      }

      if (maxOwl === 0 && activePlayers.length > 0) {
        const activeSet = new Set(activePlayers);
        const allItems = [...(this.stateData.dataset || []), ...(this.stateData.backupPool || [])];
        const seen = new Set();
        for (const item of allItems) {
          if (!item || !item.id || seen.has(item.id)) continue;
          seen.add(item.id);
          const owners = (Array.isArray(item.owners) ? item.owners : []).filter((o) => activeSet.has(o));
          for (const owner of owners) {
            const od = (item.ownerDetails && item.ownerDetails[owner]) || {};
            const isMad = od.isMadrugada !== undefined ? Boolean(od.isMadrugada) : Boolean(item.isMadrugada);
            if (isMad) {
              owlCounts.set(owner, (owlCounts.get(owner) || 0) + 1);
            }
          }
        }
        for (const c of owlCounts.values()) {
          if (c > maxOwl) maxOwl = c;
        }
        fromDatasetFallback = maxOwl > 0;
      }

      if (maxOwl > 0) {
        const winners = [...owlCounts.entries()]
          .filter(([, c]) => c === maxOwl)
          .map(([name]) => name)
          .slice(0, 2);
        const winnerDisplay = formatListWithAnd(winners.map(formatPlayerWithEmoji));
        const suffix = fromDatasetFallback ? " en su historial" : "";
        const statText = `${maxOwl} TikTok${maxOwl === 1 ? "" : "s"} guardados de madrugada${suffix}`;
        awards.push({
          id: "el_buho",
          icon: "🦉",
          title: "El Búho",
          winnerNames: winners,
          winnerIds: resolveIdsForNames(winners),
          winnerDisplay,
          statText,
          description: `${winnerDisplay} — ${statText}`,
        });
      }
    }

    // -----------------------------------------------------------------------
    // 2. ⚡ Dedo más rápido: Tiempo medio más bajo al acertar
    // -----------------------------------------------------------------------
    {
      const calcFastest = (allowPartial) => {
        const stats = new Map();
        for (const round of history) {
          for (const v of round.votes || []) {
            const ok = v.status === "exact" || (allowPartial && v.status === "partial");
            if (!ok || v.responseTimeMs === null || v.responseTimeMs === undefined) continue;
            const cur = stats.get(v.playerId) || { id: v.playerId, name: v.playerName, sumMs: 0, count: 0 };
            cur.sumMs += v.responseTimeMs;
            cur.count += 1;
            stats.set(v.playerId, cur);
          }
        }
        let best = null;
        for (const entry of stats.values()) {
          const avgMs = entry.sumMs / entry.count;
          if (!best || avgMs < best.avgMs || (avgMs === best.avgMs && entry.count > best.count)) {
            best = { ...entry, avgMs };
          }
        }
        return best;
      };

      const bestFast = calcFastest(false) || calcFastest(true);
      if (bestFast) {
        const winnerDisplay = formatPlayerWithEmoji(bestFast.name);
        const statText = `Media de ${formatSecondsEs(bestFast.avgMs)}s al acertar`;
        awards.push({
          id: "dedo_mas_rapido",
          icon: "⚡",
          title: "Dedo más rápido",
          winnerNames: [bestFast.name],
          winnerIds: [bestFast.id],
          winnerDisplay,
          statText,
          description: `${winnerDisplay} — ${statText}`,
        });
      }
    }

    // -----------------------------------------------------------------------
    // 3. 🕵️ El Stalker: Mayor % de acierto sobre los ítems de OTRA persona concreta
    //    (exigiendo >= 2 apariciones de esa persona objetivo si las hubo)
    // -----------------------------------------------------------------------
    {
      const pairStats = new Map(); // `${voterId}||${targetOwner}` -> { voterId, voterName, targetOwner, hits, total }
      for (const round of history) {
        const owners = Array.isArray(round.owners) ? round.owners : [];
        for (const targetOwner of owners) {
          const targetNorm = normalizePlayerKey(targetOwner);
          for (const v of round.votes || []) {
            if (normalizePlayerKey(v.playerName) === targetNorm) continue; // Solo otra persona
            const key = `${v.playerId}||${targetOwner}`;
            const cur = pairStats.get(key) || {
              voterId: v.playerId,
              voterName: v.playerName,
              targetOwner,
              hits: 0,
              total: 0,
            };
            cur.total += 1;
            if (Array.isArray(v.correctPicks) && v.correctPicks.includes(targetOwner)) {
              cur.hits += 1;
            }
            pairStats.set(key, cur);
          }
        }
      }

      const allPairs = [...pairStats.values()].filter((e) => e.hits > 0);
      const twoPlus = allPairs.filter((e) => e.total >= 2);
      const pool = twoPlus.length > 0 ? twoPlus : allPairs;

      let bestStalker = null;
      for (const entry of pool) {
        const rate = entry.hits / entry.total;
        if (
          !bestStalker ||
          rate > bestStalker.rate ||
          (rate === bestStalker.rate && entry.hits > bestStalker.hits) ||
          (rate === bestStalker.rate && entry.hits === bestStalker.hits && entry.total > bestStalker.total)
        ) {
          bestStalker = { ...entry, rate };
        }
      }

      if (bestStalker) {
        const pct = Math.round(bestStalker.rate * 100);
        const voterDisplay = formatPlayerWithEmoji(bestStalker.voterName);
        const targetDisplay = formatPlayerWithEmoji(bestStalker.targetOwner);
        const statText = `Acertó el ${pct}% de los vídeos de ${targetDisplay}`;
        awards.push({
          id: "el_stalker",
          icon: "🕵️",
          title: "El Stalker",
          winnerNames: [bestStalker.voterName],
          winnerIds: [bestStalker.voterId],
          winnerDisplay: voterDisplay,
          statText,
          description: `${voterDisplay} acertó el ${pct}% de los vídeos de ${targetDisplay}`,
        });
      }
    }

    // -----------------------------------------------------------------------
    // 4. 💀 El Incomprendido: Persona cuyos ítems tuvieron menor tasa de acierto global
    // -----------------------------------------------------------------------
    {
      const ownerStats = new Map(); // owner -> { owner, hits, total, rounds }
      for (const round of history) {
        const votes = Array.isArray(round.votes) ? round.votes : [];
        if (votes.length === 0) continue;
        for (const owner of round.owners || []) {
          const cur = ownerStats.get(owner) || { owner, hits: 0, total: 0, rounds: 0 };
          cur.rounds += 1;
          for (const v of votes) {
            cur.total += 1;
            if (Array.isArray(v.correctPicks) && v.correctPicks.includes(owner)) {
              cur.hits += 1;
            }
          }
          ownerStats.set(owner, cur);
        }
      }

      const candidates = [...ownerStats.values()].filter((e) => e.total > 0 && e.hits < e.total);
      const twoPlusRounds = candidates.filter((e) => e.rounds >= 2);
      const pool = twoPlusRounds.length > 0 ? twoPlusRounds : candidates;

      let worstOwner = null;
      for (const entry of pool) {
        const rate = entry.hits / entry.total;
        if (
          !worstOwner ||
          rate < worstOwner.rate ||
          (rate === worstOwner.rate && entry.total > worstOwner.total)
        ) {
          worstOwner = { ...entry, rate };
        }
      }

      if (worstOwner) {
        const pct = Math.round(worstOwner.rate * 100);
        const ownerDisplay = formatPlayerWithEmoji(worstOwner.owner);
        const statText = `Solo acertaron el ${pct}% de sus TikToks`;
        awards.push({
          id: "el_incomprendido",
          icon: "💀",
          title: "El Incomprendido",
          winnerNames: [worstOwner.owner],
          winnerIds: resolveIdsForNames([worstOwner.owner]),
          winnerDisplay: ownerDisplay,
          statText,
          description: `${ownerDisplay} — ${statText}`,
        });
      }
    }

    // -----------------------------------------------------------------------
    // 5. 🪞 El Narcisista: Más veces se votó a sí mismo cuando el ítem NO era suyo
    // -----------------------------------------------------------------------
    {
      const selfWrong = new Map();
      for (const round of history) {
        const ownerNorms = new Set((round.owners || []).map(normalizePlayerKey));
        for (const v of round.votes || []) {
          const myNorm = normalizePlayerKey(v.playerName);
          if (ownerNorms.has(myNorm)) continue; // Sí era suyo
          const pickedSelf = (v.selectedOwners || []).some((s) => normalizePlayerKey(s) === myNorm);
          if (pickedSelf) {
            const cur = selfWrong.get(v.playerId) || { id: v.playerId, name: v.playerName, count: 0 };
            cur.count += 1;
            selfWrong.set(v.playerId, cur);
          }
        }
      }

      let bestNarc = null;
      for (const entry of selfWrong.values()) {
        if (!bestNarc || entry.count > bestNarc.count) {
          bestNarc = entry;
        }
      }

      if (bestNarc && bestNarc.count > 0) {
        const winnerDisplay = formatPlayerWithEmoji(bestNarc.name);
        const statText = `Se votó a sí mismo/a ${bestNarc.count} ${bestNarc.count === 1 ? "vez" : "veces"} sin ser suyo`;
        awards.push({
          id: "el_narcisista",
          icon: "🪞",
          title: "El Narcisista",
          winnerNames: [bestNarc.name],
          winnerIds: [bestNarc.id],
          winnerDisplay,
          statText,
          description: `${winnerDisplay} — ${statText}`,
        });
      }
    }

    // -----------------------------------------------------------------------
    // 6. 🐢 El Reflexivo: Tiempo medio más lento (o quien más veces agotó el tiempo)
    // -----------------------------------------------------------------------
    {
      const paceStats = new Map();
      for (const round of history) {
        for (const v of round.votes || []) {
          const cur = paceStats.get(v.playerId) || {
            id: v.playerId,
            name: v.playerName,
            sumMs: 0,
            votedCount: 0,
            missedCount: 0,
          };
          if (v.voted && v.responseTimeMs !== null && v.responseTimeMs !== undefined) {
            cur.sumMs += v.responseTimeMs;
            cur.votedCount += 1;
          } else {
            cur.missedCount += 1;
          }
          paceStats.set(v.playerId, cur);
        }
      }

      let slowest = null;
      let mostTimeouts = null;
      for (const entry of paceStats.values()) {
        if (entry.votedCount > 0) {
          const avgMs = entry.sumMs / entry.votedCount;
          if (!slowest || avgMs > slowest.avgMs) {
            slowest = { ...entry, avgMs };
          }
        }
        if (entry.missedCount > 0) {
          if (!mostTimeouts || entry.missedCount > mostTimeouts.missedCount) {
            mostTimeouts = entry;
          }
        }
      }

      // Si hay alguien que agotó tiempo repetidamente (>=2 y más de la mitad) o no llegó a votar nunca, destacarlo
      if (mostTimeouts && (!slowest || (mostTimeouts.missedCount >= 2 && mostTimeouts.votedCount === 0))) {
        const winnerDisplay = formatPlayerWithEmoji(mostTimeouts.name);
        const statText = `Agotó el tiempo ${mostTimeouts.missedCount} ${mostTimeouts.missedCount === 1 ? "vez" : "veces"} sin votar`;
        awards.push({
          id: "el_reflexivo",
          icon: "🐢",
          title: "El Reflexivo",
          winnerNames: [mostTimeouts.name],
          winnerIds: [mostTimeouts.id],
          winnerDisplay,
          statText,
          description: `${winnerDisplay} — ${statText}`,
        });
      } else if (slowest) {
        const winnerDisplay = formatPlayerWithEmoji(slowest.name);
        const statText = `Media de ${formatSecondsEs(slowest.avgMs)}s por voto`;
        awards.push({
          id: "el_reflexivo",
          icon: "🐢",
          title: "El Reflexivo",
          winnerNames: [slowest.name],
          winnerIds: [slowest.id],
          winnerDisplay,
          statText,
          description: `${winnerDisplay} — ${statText}`,
        });
      }
    }

    // -----------------------------------------------------------------------
    // 7. 🎰 El Francotirador: Entre quienes menos aciertos/votos totales tuvieron,
    //    quien clavó en solitario (o con muy pocos) el ítem más difícil de la partida
    // -----------------------------------------------------------------------
    {
      const totalHitsByPlayer = new Map();
      const totalVotesByPlayer = new Map();
      for (const round of history) {
        for (const v of round.votes || []) {
          if (v.voted) totalVotesByPlayer.set(v.playerId, (totalVotesByPlayer.get(v.playerId) || 0) + 1);
          if (v.status === "exact") totalHitsByPlayer.set(v.playerId, (totalHitsByPlayer.get(v.playerId) || 0) + 1);
        }
      }

      const hardRounds = [];
      for (const round of history) {
        const votes = Array.isArray(round.votes) ? round.votes : [];
        if (votes.length < 2) continue;
        const exactVoters = votes.filter((v) => v.status === "exact");
        if (exactVoters.length === 0 || exactVoters.length >= votes.length) continue;
        const hitRate = exactVoters.length / votes.length;
        if (hitRate <= 0.5 || exactVoters.length === 1) {
          hardRounds.push({ hitRate, exactVoters, totalVoters: votes.length });
        }
      }

      if (hardRounds.length > 0) {
        hardRounds.sort((a, b) => a.hitRate - b.hitRate || a.exactVoters.length - b.exactVoters.length);
        const minRate = hardRounds[0].hitRate;
        const hardestGroup = hardRounds.filter((r) => Math.abs(r.hitRate - minRate) < 1e-6);

        let bestSniper = null;
        for (const hr of hardestGroup) {
          for (const v of hr.exactVoters) {
            const pHits = totalHitsByPlayer.get(v.playerId) || 1;
            const pVotes = totalVotesByPlayer.get(v.playerId) || 1;
            if (
              !bestSniper ||
              pHits < bestSniper.pHits ||
              (pHits === bestSniper.pHits && pVotes < bestSniper.pVotes)
            ) {
              bestSniper = {
                id: v.playerId,
                name: v.playerName,
                hitRate: hr.hitRate,
                solo: hr.exactVoters.length === 1,
                pHits,
                pVotes,
              };
            }
          }
        }

        if (bestSniper) {
          const pct = Math.max(1, Math.round(bestSniper.hitRate * 100));
          const winnerDisplay = formatPlayerWithEmoji(bestSniper.name);
          const statText = bestSniper.solo
            ? `Clavó en solitario el vídeo más difícil (solo acertó el ${pct}%)`
            : `Clavó el vídeo más difícil (solo acertó el ${pct}%)`;
          awards.push({
            id: "el_francotirador",
            icon: "🎰",
            title: "El Francotirador",
            winnerNames: [bestSniper.name],
            winnerIds: [bestSniper.id],
            winnerDisplay,
            statText,
            description: `${winnerDisplay} — ${statText}`,
          });
        }
      }
    }

    // -----------------------------------------------------------------------
    // 8. 🔥 El Imparable: Racha máxima (maxStreak >= 2) de aciertos al 100% seguidos
    // -----------------------------------------------------------------------
    {
      let bestStreakVal = 0;
      for (const p of playersList) {
        const ms = p.maxStreak || 0;
        if (ms > bestStreakVal) bestStreakVal = ms;
      }
      if (bestStreakVal >= 2) {
        const winners = playersList.filter((p) => (p.maxStreak || 0) === bestStreakVal).slice(0, 2);
        const winnerNames = winners.map((p) => p.name);
        const winnerIds = winners.map((p) => p.id);
        const winnerDisplay = formatListWithAnd(winnerNames.map(formatPlayerWithEmoji));
        const statText = `${bestStreakVal} aciertos seguidos`;
        awards.push({
          id: "el_imparable",
          icon: "🔥",
          title: "El Imparable",
          winnerNames,
          winnerIds,
          winnerDisplay,
          statText,
          description: `${winnerDisplay} — ${statText}`,
        });
      }
    }

    // -----------------------------------------------------------------------
    // 9. 👯 Almas Gemelas: Pareja que más veces coincidió exactamente en el mismo voto
    // -----------------------------------------------------------------------
    {
      const pairMatches = new Map();
      const totalRoundsCount = history.length;

      for (const round of history) {
        const votedList = (round.votes || []).filter((v) => v.voted && Array.isArray(v.selectedOwners) && v.selectedOwners.length > 0);
        for (let i = 0; i < votedList.length; i++) {
          for (let j = i + 1; j < votedList.length; j++) {
            const a = votedList[i];
            const b = votedList[j];
            const [first, second] = a.playerId < b.playerId ? [a, b] : [b, a];
            const pairKey = `${first.playerId}||${second.playerId}`;
            const cur = pairMatches.get(pairKey) || {
              idA: first.playerId,
              nameA: first.playerName,
              idB: second.playerId,
              nameB: second.playerName,
              matches: 0,
              commonRounds: 0,
            };
            cur.commonRounds += 1;

            const sigA = [...first.selectedOwners].map(normalizePlayerKey).sort().join("|");
            const sigB = [...second.selectedOwners].map(normalizePlayerKey).sort().join("|");
            if (sigA && sigA === sigB) {
              cur.matches += 1;
            }
            pairMatches.set(pairKey, cur);
          }
        }
      }

      let bestPair = null;
      for (const entry of pairMatches.values()) {
        if (entry.matches <= 0) continue;
        const ratio = entry.commonRounds > 0 ? entry.matches / entry.commonRounds : 0;
        if (
          !bestPair ||
          entry.matches > bestPair.matches ||
          (entry.matches === bestPair.matches && ratio > bestPair.ratio)
        ) {
          bestPair = { ...entry, ratio };
        }
      }

      if (bestPair && bestPair.matches > 0) {
        const winnerDisplay = `${formatPlayerWithEmoji(bestPair.nameA)} y ${formatPlayerWithEmoji(bestPair.nameB)}`;
        const statText = `Coincidieron en ${bestPair.matches} de ${totalRoundsCount} rondas`;
        awards.push({
          id: "almas_gemelas",
          icon: "👯",
          title: "Almas Gemelas",
          winnerNames: [bestPair.nameA, bestPair.nameB],
          winnerIds: [bestPair.idA, bestPair.idB],
          winnerDisplay,
          statText,
          description: `${winnerDisplay} — ${statText}`,
        });
      }
    }

    return awards;
  }

  async startRound(roundIndex) {
    if (roundIndex >= this.stateData.batch.length) {
      await this.enterPodium();
      return;
    }

    const round = this.stateData.batch[roundIndex];
    round.requiredCount = this.computeRequiredCount(round);
    const durationMs = Math.max(10, Number(this.stateData.config.roundDuration) || 30) * 1000;
    const now = Date.now();

    this.stateData.phase = "round";
    this.stateData.currentRoundIndex = roundIndex;
    this.stateData.roundStartedAt = now;
    this.stateData.roundEndsAt = now + durationMs;
    this.stateData.roundHintAt = now + Math.floor(durationMs / 2);
    this.stateData.hintSent = false;
    this.stateData.currentVotes = {};
    this.stateData.lastReveal = null;

    if (!this.stateData.playedIds.includes(round.id)) {
      this.stateData.playedIds.push(round.id);
    }
    this.stateData.totalRoundsPlayed += 1;

    this.saveCoreState();

    // Programar alarma para pista intermedia (50% del tiempo)
    await this.ctx.storage.setAlarm(this.stateData.roundHintAt);

    const sanitized = this.sanitizeRoundForClient(round);
    const connectedIds = this.getConnectedPlayerIds();

    this.broadcastToAll({
      type: "ROUND_START",
      batchNumber: this.stateData.batchNumber,
      roundNumber: roundIndex + 1,
      totalRounds: this.stateData.batch.length,
      requiredCount: sanitized.requiredCount,
      round: sanitized,
      candidates: this.stateData.config.activePlayers,
      totalConnected: connectedIds.size,
    });
  }

  async revealCurrentRound(reason = "timeout") {
    if (this.stateData.phase !== "round") return;
    await this.ctx.storage.deleteAlarm();

    const round = this.stateData.batch[this.stateData.currentRoundIndex];
    if (!round) return;

    this.stateData.phase = "reveal";

    const results = [];
    const byPlayer = {};

    const historyVotes = [];

    for (const player of Object.values(this.stateData.players)) {
      const vote = this.stateData.currentVotes[player.id];
      const scored = scoreVote({
        selectedOwners: vote ? vote.selectedOwners : [],
        trueOwners: round.owners,
        isSuperFavorite: round.isSuperFavorite,
        votedAt: vote ? vote.votedAt : this.stateData.roundEndsAt,
        startedAt: this.stateData.roundStartedAt,
        endsAt: this.stateData.roundEndsAt,
      });

      // IMPORTANTE: La racha es únicamente visual (sin multiplicador ni bonus de puntos).
      // Solo cuenta rondas acertadas al 100% (`exact`); parcial, fallo o sin voto reinicia a 0.
      player.score += scored.pointsEarned;
      if (scored.status === "exact") {
        player.currentStreak = (player.currentStreak ?? player.streak ?? 0) + 1;
        player.streak = player.currentStreak;
        if (player.currentStreak > (player.maxStreak || 0)) {
          player.maxStreak = player.currentStreak;
        }
        player.exactHits += 1;
        if (
          scored.responseTimeMs !== null &&
          (player.fastestCorrectMs === null || scored.responseTimeMs < player.fastestCorrectMs)
        ) {
          player.fastestCorrectMs = scored.responseTimeMs;
        }
      } else {
        player.currentStreak = 0;
        player.streak = 0;
      }

      historyVotes.push({
        playerId: player.id,
        playerName: player.name,
        selectedOwners: [...scored.selectedOwners],
        status: scored.status,
        correctPicks: [...scored.correctPicks],
        wrongPicks: [...scored.wrongPicks],
        responseTimeMs: scored.responseTimeMs,
        voted: scored.selectedOwners.length > 0,
      });

      results.push({
        playerId: player.id,
        name: player.name,
        emoji: getPlayerEmoji(player.name),
        colorIndex: player.colorIndex,
        ...scored,
        totalScore: player.score,
        currentStreak: player.currentStreak,
        streak: player.currentStreak,
        maxStreak: player.maxStreak || 0,
      });
    }

    // Registrar ronda en el historial para los 9 premios del Podio Final
    const ownerMadrugada = {};
    for (const owner of round.owners || []) {
      const od = (round.ownerDetails && round.ownerDetails[owner]) || {};
      ownerMadrugada[owner] = od.isMadrugada !== undefined ? Boolean(od.isMadrugada) : Boolean(round.isMadrugada);
    }
    if (!Array.isArray(this.stateData.roundHistory)) {
      this.stateData.roundHistory = [];
    }
    this.stateData.roundHistory.push({
      roundId: round.id,
      type: round.type,
      owners: [...(round.owners || [])],
      ownerMadrugada,
      isMadrugada: Boolean(round.isMadrugada),
      votes: historyVotes,
      roundDurationMs: Math.max(1000, this.stateData.roundEndsAt - this.stateData.roundStartedAt),
    });

    const leaderboard = this.getLeaderboard();
    const rankMap = new Map(leaderboard.map((entry) => [entry.id, entry.rank]));
    const totalPlayers = leaderboard.length;

    for (const r of results) {
      r.rank = rankMap.get(r.playerId) || totalPlayers;
      r.totalPlayers = totalPlayers;
      byPlayer[r.playerId] = r;
    }

    // Ordenar resultados de la ronda por puntos ganados descendente
    results.sort((a, b) => b.pointsEarned - a.pointsEarned || b.totalScore - a.totalScore);

    const revealPayload = {
      id: round.id,
      type: round.type,
      name: round.name,
      title: round.title,
      url: round.url,
      owners: round.owners,
      ownerDetails: round.ownerDetails,
      sources: round.sources,
      isSuperFavorite: round.isSuperFavorite,
      superFavoriteOwners: round.superFavoriteOwners,
      date: round.date,
      isMadrugada: round.isMadrugada,
      madrugadaTime: round.madrugadaTime,
      reason,
    };

    this.stateData.lastReveal = {
      reveal: revealPayload,
      results,
      byPlayer,
    };
    this.saveCoreState();

    const isLastRound = this.stateData.currentRoundIndex >= this.stateData.batch.length - 1;

    // Enviar revelación completa al Host
    this.broadcastToHosts({
      type: "ROUND_REVEAL",
      roundNumber: this.stateData.currentRoundIndex + 1,
      totalRounds: this.stateData.batch.length,
      isLastRound,
      reveal: revealPayload,
      results,
      leaderboard,
    });

    // Enviar feedback personalizado a cada jugador
    for (const ws of this.getPlayerSockets()) {
      const att = ws.deserializeAttachment();
      if (!att || !att.playerId) continue;
      this.safeSend(ws, {
        type: "ROUND_REVEAL",
        roundNumber: this.stateData.currentRoundIndex + 1,
        totalRounds: this.stateData.batch.length,
        isLastRound,
        reveal: {
          owners: revealPayload.owners,
          sources: revealPayload.sources,
          isSuperFavorite: revealPayload.isSuperFavorite,
          date: revealPayload.date,
          isMadrugada: revealPayload.isMadrugada,
        },
        personal: byPlayer[att.playerId] || null,
        leaderboard,
      });
    }
  }

  async enterPodium() {
    await this.ctx.storage.deleteAlarm();
    this.stateData.phase = "podium";
    this.saveCoreState();

    const leaderboard = this.getLeaderboard();
    const poolBreakdown = this.getPoolBreakdown();
    const remainingPoolCount = Math.max(poolBreakdown.total, poolBreakdown.videosRelaxed);
    const awards = this.computePodiumAwards();

    this.broadcastToAll({
      type: "PODIUM",
      batchNumber: this.stateData.batchNumber,
      leaderboard,
      playedCount: this.stateData.playedIds.length,
      remainingPoolCount,
      poolBreakdown,
      totalRoundsPlayed: this.stateData.totalRoundsPlayed,
      awards,
    });
  }

  async alarm() {
    if (this.stateData.phase !== "round") return;
    const now = Date.now();
    const round = this.stateData.batch[this.stateData.currentRoundIndex];
    if (!round) return;

    if (now >= this.stateData.roundEndsAt - 250) {
      await this.revealCurrentRound("timeout");
      return;
    }

    if (!this.stateData.hintSent && now >= this.stateData.roundHintAt - 250) {
      this.stateData.hintSent = true;
      this.saveCoreState();

      this.broadcastToAll({
        type: "ROUND_HINT",
        hint: {
          label: formatHintLabel(round),
          isMadrugada: round.isMadrugada,
          month: round.month,
          year: round.year,
        },
      });
      await this.ctx.storage.setAlarm(this.stateData.roundEndsAt);
      return;
    }

    // Reprogramar al siguiente hito si la alarma despertó antes
    const nextWake = this.stateData.hintSent ? this.stateData.roundEndsAt : this.stateData.roundHintAt;
    if (nextWake > now) {
      await this.ctx.storage.setAlarm(nextWake);
    } else {
      await this.revealCurrentRound("timeout");
    }
  }

  applyConfigUpdate(newCfg) {
    if (!newCfg || typeof newCfg !== "object") return;
    const current = this.stateData.config;

    if (Array.isArray(newCfg.activePlayers)) {
      current.activePlayers = [...new Set(newCfg.activePlayers.filter((x) => typeof x === "string" && x.trim()))];
    }
    if (newCfg.roundsPerBatch !== undefined) {
      const n = Number(newCfg.roundsPerBatch);
      if (Number.isFinite(n) && n >= 1 && n <= 50) current.roundsPerBatch = Math.round(n);
    }
    if (newCfg.roundDuration !== undefined) {
      const s = Number(newCfg.roundDuration);
      if (Number.isFinite(s) && s >= 10 && s <= 120) current.roundDuration = Math.round(s);
    }
    for (const key of [
      "includeLikedVideos",
      "includeSavedVideos",
      "includeCollections",
      "includeSounds",
      "includeLocations",
      "includeSuperFavorites",
      "madrugadaOnly",
    ]) {
      if (typeof newCfg[key] === "boolean") {
        current[key] = newCfg[key];
      }
    }
    for (const pctKey of ["mixLikedPct", "mixSavedPct", "mixSpecialPct"]) {
      if (newCfg[pctKey] !== undefined) {
        const val = Number(newCfg[pctKey]);
        if (Number.isFinite(val) && val >= 0 && val <= 100) {
          current[pctKey] = Math.round(val);
        }
      }
    }
    if (newCfg.yearFilter !== undefined) {
      current.yearFilter = String(newCfg.yearFilter);
    }
  }

  applyDatasetPayload(payload) {
    if (!payload || typeof payload !== "object") return;
    if (Array.isArray(payload.items)) {
      this.stateData.dataset = payload.items;
    }
    if (Array.isArray(payload.backupItems)) {
      this.stateData.backupPool = payload.backupItems;
    }
    if (Array.isArray(payload.allFriends)) {
      this.stateData.allFriends = payload.allFriends;
    } else if (Array.isArray(payload.players)) {
      this.stateData.allFriends = payload.players;
    }
    if (Array.isArray(payload.years)) {
      this.stateData.availableYears = payload.years;
    }
    if (this.stateData.config.activePlayers.length === 0 && this.stateData.allFriends.length > 0) {
      this.stateData.config.activePlayers = [...this.stateData.allFriends];
    }
    if (payload.config) {
      this.applyConfigUpdate(payload.config);
    }
  }

  async handleHostMessage(ws, data) {
    switch (data.type) {
      case "PING": {
        this.safeSend(ws, { type: "PONG", ts: Date.now() });
        return;
      }

      case "SET_DATASET": {
        this.applyDatasetPayload(data);
        this.saveAll();
        const poolBreakdown = this.getPoolBreakdown();
        this.broadcastToHosts({
          type: "CONFIG_UPDATED",
          config: this.stateData.config,
          availablePoolCount: poolBreakdown.total,
          poolBreakdown,
          playedCount: this.stateData.playedIds.length,
          datasetLoaded: this.stateData.dataset.length > 0,
        });
        return;
      }

      case "UPDATE_CONFIG": {
        this.applyConfigUpdate(data.config);
        this.saveCoreState();
        const poolBreakdown = this.getPoolBreakdown();
        this.broadcastToHosts({
          type: "CONFIG_UPDATED",
          config: this.stateData.config,
          availablePoolCount: poolBreakdown.total,
          poolBreakdown,
          playedCount: this.stateData.playedIds.length,
          datasetLoaded: this.stateData.dataset.length > 0,
        });
        return;
      }

      case "START_GAME": {
        if (this.stateData.config.activePlayers.length === 0) {
          this.safeSend(ws, { type: "ERROR", code: "NO_ACTIVE_FRIENDS", message: "Selecciona al menos un amigo en el lobby." });
          return;
        }
        const batch = this.selectSmartBatch(this.stateData.config.roundsPerBatch);
        if (batch.length === 0) {
          this.safeSend(ws, {
            type: "ERROR",
            code: "EMPTY_POOL",
            message: "No hay vídeos ni elementos disponibles con los filtros seleccionados.",
          });
          return;
        }
        this.stateData.batchNumber += 1;
        this.stateData.batch = batch;
        await this.startRound(0);
        return;
      }

      case "SKIP_TO_REVEAL": {
        if (this.stateData.phase === "round") {
          await this.revealCurrentRound("host_skip");
        }
        return;
      }

      case "SKIP_BROKEN_ITEM": {
        if (this.stateData.phase === "round") {
          await this.replaceBrokenCurrentRound(data.itemId || null, data.reason || "unavailable", Boolean(data.auto));
        }
        return;
      }

      case "NEXT_ROUND": {
        if (this.stateData.phase !== "reveal") return;
        const nextIdx = this.stateData.currentRoundIndex + 1;
        if (nextIdx < this.stateData.batch.length) {
          await this.startRound(nextIdx);
        } else {
          await this.enterPodium();
        }
        return;
      }

      case "NEXT_BATCH": {
        if (data.config && typeof data.config === "object") {
          this.applyConfigUpdate(data.config);
        }
        if (data.roundsPerBatch) {
          this.applyConfigUpdate({ roundsPerBatch: data.roundsPerBatch });
        }
        if (this.stateData.config.activePlayers.length === 0) {
          this.safeSend(ws, {
            type: "ERROR",
            code: "NO_ACTIVE_FRIENDS",
            message: "Selecciona al menos un amigo antes de lanzar la nueva tanda.",
          });
          return;
        }
        if (data.resetScores) {
          for (const p of Object.values(this.stateData.players)) {
            p.score = 0;
            p.currentStreak = 0;
            p.streak = 0;
            p.maxStreak = 0;
            p.exactHits = 0;
            p.fastestCorrectMs = null;
          }
          this.stateData.roundHistory = [];
          this.broadcastToAll({
            type: "PLAYERS_UPDATED",
            connectedPlayers: this.getPlayersList(),
          });
        }
        const batch = this.selectSmartBatch(this.stateData.config.roundsPerBatch);
        if (batch.length === 0) {
          this.safeSend(ws, {
            type: "ERROR",
            code: "NO_MORE_ITEMS",
            message: "¡Ya habéis jugado todos los elementos disponibles con estos filtros sin repetir!",
          });
          return;
        }
        this.stateData.batchNumber += 1;
        this.stateData.batch = batch;
        await this.startRound(0);
        return;
      }

      case "KICK_PLAYER": {
        const pid = data.playerId;
        if (!pid || !this.stateData.players[pid]) return;
        for (const pws of this.getPlayerSockets(pid)) {
          this.safeSend(pws, { type: "GAME_ENDED", reason: "Has sido desconectado de la sala por el anfitrión." });
          try {
            pws.close(4001, "Kicked by host");
          } catch {
            // noop
          }
        }
        delete this.stateData.players[pid];
        delete this.stateData.currentVotes[pid];
        this.saveCoreState();
        this.broadcastToAll({
          type: "PLAYERS_UPDATED",
          connectedPlayers: this.getPlayersList(),
        });
        return;
      }

      case "END_GAME": {
        await this.ctx.storage.deleteAlarm();
        this.stateData.phase = "ended";
        this.saveCoreState();
        this.broadcastToAll({
          type: "GAME_ENDED",
          reason: "El anfitrión ha terminado la partida.",
        });
        return;
      }

      default:
        this.safeSend(ws, { type: "ERROR", code: "UNKNOWN_EVENT", message: `Evento desconocido: ${data.type}` });
    }
  }

  async handlePlayerMessage(ws, att, data) {
    if (data.type === "PING") {
      this.safeSend(ws, { type: "PONG", ts: Date.now() });
      return;
    }

    if (data.type === "SUBMIT_VOTE") {
      if (this.stateData.phase !== "round") {
        this.safeSend(ws, { type: "ERROR", code: "NOT_VOTING", message: "La ronda ya se ha cerrado." });
        return;
      }
      const activeRound = this.stateData.batch[this.stateData.currentRoundIndex];
      if (data.roundId && activeRound && data.roundId !== activeRound.id) {
        // Voto en vuelo correspondiente a un vídeo recién sustituido: ignorar silenciosamente
        return;
      }
      const playerId = att.playerId;
      if (this.stateData.currentVotes[playerId]) {
        this.safeSend(ws, {
          type: "VOTE_ACK",
          selectedOwners: this.stateData.currentVotes[playerId].selectedOwners,
          locked: true,
        });
        return;
      }

      const activeSet = new Set(this.stateData.config.activePlayers);
      const rawSelection = Array.isArray(data.selectedOwners) ? data.selectedOwners : [];
      const cleanedSelection = [...new Set(rawSelection.filter((name) => activeSet.has(name)))];
      const requiredCount = this.computeRequiredCount(activeRound);

      if (cleanedSelection.length < 1) {
        this.safeSend(ws, { type: "ERROR", code: "EMPTY_VOTE", message: "Selecciona al menos a un amigo antes de confirmar." });
        return;
      }
      if (cleanedSelection.length > requiredCount) {
        this.safeSend(ws, {
          type: "ERROR",
          code: "TOO_MANY_SELECTIONS",
          message:
            requiredCount === 1
              ? "En esta ronda solo puedes elegir 1 persona."
              : `En esta ronda puedes elegir como máximo ${requiredCount} personas.`,
        });
        return;
      }

      this.stateData.currentVotes[playerId] = {
        selectedOwners: cleanedSelection,
        votedAt: Date.now(),
      };
      this.saveCoreState();

      this.safeSend(ws, {
        type: "VOTE_ACK",
        selectedOwners: cleanedSelection,
        locked: true,
      });

      const connectedIds = this.getConnectedPlayerIds();
      const votedIds = Object.keys(this.stateData.currentVotes);
      this.broadcastToHosts({
        type: "VOTE_PROGRESS",
        votedCount: votedIds.length,
        totalConnected: connectedIds.size,
        votedNames: votedIds.map((pid) => this.stateData.players[pid]?.name).filter(Boolean),
      });

      // Si todos los jugadores conectados han votado, revelar inmediatamente
      if (connectedIds.size > 0) {
        let allConnectedVoted = true;
        for (const cid of connectedIds) {
          if (!this.stateData.currentVotes[cid]) {
            allConnectedVoted = false;
            break;
          }
        }
        if (allConnectedVoted) {
          await this.revealCurrentRound("all_voted");
        }
      }
    }
  }

  async webSocketMessage(ws, rawMessage) {
    let data;
    try {
      const text = typeof rawMessage === "string" ? rawMessage : new TextDecoder().decode(rawMessage);
      data = JSON.parse(text);
    } catch {
      this.safeSend(ws, { type: "ERROR", code: "BAD_JSON", message: "Mensaje JSON inválido." });
      return;
    }

    if (!data || typeof data.type !== "string") return;
    const att = ws.deserializeAttachment();
    if (!att) return;

    if (att.role === "host") {
      await this.handleHostMessage(ws, data);
    } else if (att.role === "player") {
      await this.handlePlayerMessage(ws, att, data);
    }
  }

  async webSocketClose(ws) {
    const att = ws.deserializeAttachment();
    try {
      ws.close();
    } catch {
      // Ya cerrado
    }

    if (!att || att.role !== "player") return;

    this.broadcastToAll({
      type: "PLAYERS_UPDATED",
      connectedPlayers: this.getPlayersList(ws),
    });

    // Comprobar si tras la desconexión ya han votado todos los jugadores restantes
    if (this.stateData.phase === "round") {
      const connectedIds = this.getConnectedPlayerIds(ws);
      const votedIds = Object.keys(this.stateData.currentVotes);
      this.broadcastToHosts({
        type: "VOTE_PROGRESS",
        votedCount: votedIds.length,
        totalConnected: connectedIds.size,
        votedNames: votedIds.map((pid) => this.stateData.players[pid]?.name).filter(Boolean),
      });
      if (connectedIds.size > 0) {
        let allVoted = true;
        for (const cid of connectedIds) {
          if (!this.stateData.currentVotes[cid]) {
            allVoted = false;
            break;
          }
        }
        if (allVoted) {
          await this.revealCurrentRound("all_voted");
        }
      }
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }

  async fetch(request) {
    const url = new URL(request.url);

    // 1. Inicialización interna desde POST /create-room
    if (url.pathname === "/internal/init" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      if (this.stateData.initialized && this.stateData.phase !== "ended") {
        const ageMs = Date.now() - (this.stateData.createdAt || 0);
        // Si la sala sigue activa (menos de 12h), evitar colisión de código
        if (ageMs < 12 * 60 * 60 * 1000) {
          return jsonResponse({ ok: false, error: "ROOM_IN_USE" }, 409);
        }
      }

      const fresh = defaultRoomState(body.roomCode);
      fresh.initialized = true;
      fresh.hostToken = body.hostToken || crypto.randomUUID();
      fresh.createdAt = Date.now();
      this.stateData = fresh;

      if (body.items || body.config) {
        this.applyDatasetPayload(body);
      }
      this.saveAll();
      return jsonResponse({ ok: true, roomCode: this.stateData.roomCode, hostToken: this.stateData.hostToken });
    }

    // 2. Información pública de la sala (GET /room/:code/info)
    if (url.pathname === "/internal/info" && request.method === "GET") {
      return jsonResponse({
        exists: this.stateData.initialized && this.stateData.phase !== "ended",
        roomCode: this.stateData.roomCode,
        phase: this.stateData.phase,
        playerCount: this.getConnectedPlayerIds().size,
      });
    }

    // 3. Carga HTTP del dataset para el Host (POST /room/:code/dataset)
    if (url.pathname === "/internal/dataset" && request.method === "POST") {
      const token = request.headers.get("X-Host-Token") || "";
      if (!this.stateData.initialized) {
        return jsonResponse({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
      }
      if (this.stateData.hostToken && token !== this.stateData.hostToken) {
        return jsonResponse({ ok: false, error: "UNAUTHORIZED_HOST" }, 403);
      }
      const body = await request.json().catch(() => null);
      if (!body || !Array.isArray(body.items)) {
        return jsonResponse({ ok: false, error: "INVALID_DATASET" }, 400);
      }
      this.applyDatasetPayload(body);
      this.saveAll();
      const poolBreakdown = this.getPoolBreakdown();
      this.broadcastToHosts({
        type: "CONFIG_UPDATED",
        config: this.stateData.config,
        availablePoolCount: poolBreakdown.total,
        poolBreakdown,
        playedCount: this.stateData.playedIds.length,
        datasetLoaded: this.stateData.dataset.length > 0,
      });
      return jsonResponse({
        ok: true,
        itemsLoaded: this.stateData.dataset.length,
        availablePoolCount: poolBreakdown.total,
        poolBreakdown,
      });
    }

    // 4. Conexión WebSocket (/ws?room=XXXX&role=host|player...)
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }

      const role = url.searchParams.get("role") || "player";
      const roomCode = normalizeRoomCode(url.searchParams.get("room"));

      if (role === "host") {
        const providedToken = url.searchParams.get("hostToken") || "";
        if (!this.stateData.initialized || this.stateData.phase === "ended") {
          // Permite crear la sala directamente al abrir el WS del Host
          const fresh = defaultRoomState(roomCode);
          fresh.initialized = true;
          fresh.hostToken = providedToken || crypto.randomUUID();
          fresh.createdAt = Date.now();
          this.stateData = fresh;
          this.saveAll();
        } else if (this.stateData.hostToken && providedToken && providedToken !== this.stateData.hostToken) {
          return jsonResponse({ ok: false, error: "UNAUTHORIZED_HOST" }, 403);
        }

        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);
        this.ctx.acceptWebSocket(server, ["host"]);
        server.serializeAttachment({ role: "host", connectedAt: Date.now() });

        this.safeSend(server, {
          ...this.buildRoomSnapshot("host"),
          hostToken: this.stateData.hostToken,
        });

        return new Response(null, { status: 101, webSocket: client });
      }

      // Role === player
      if (!this.stateData.initialized || this.stateData.phase === "ended") {
        return jsonResponse({ ok: false, error: "ROOM_NOT_FOUND", message: "No existe ninguna sala activa con ese código." }, 404);
      }

      const name = sanitizePlayerName(url.searchParams.get("name"));
      if (!name) {
        return jsonResponse({ ok: false, error: "INVALID_NAME", message: "Introduce tu nombre para unirte." }, 400);
      }

      const requestedId = (url.searchParams.get("playerId") || "").trim().slice(0, 64);
      const connectedIds = this.getConnectedPlayerIds();
      let playerId = null;

      // 1) Reconexión por playerId exacto
      if (requestedId && this.stateData.players[requestedId]) {
        playerId = requestedId;
        this.stateData.players[playerId].name = name;
      } else {
        // 2) Buscar si ya existía alguien con ese nombre (insensible a mayúsculas)
        const existing = Object.values(this.stateData.players).find(
          (p) => p.name.toLowerCase() === name.toLowerCase()
        );
        if (existing) {
          if (connectedIds.has(existing.id)) {
            return jsonResponse(
              { ok: false, error: "NAME_TAKEN", message: `Ya hay alguien conectado como "${name}". Elige otro nombre.` },
              409
            );
          }
          // Reconectar jugador que se cayó
          playerId = existing.id;
        }
      }

      if (!playerId) {
        playerId = requestedId || crypto.randomUUID();
        const colorIndex = Object.keys(this.stateData.players).length % 10;
        this.stateData.players[playerId] = {
          id: playerId,
          name,
          score: 0,
          currentStreak: 0,
          streak: 0,
          maxStreak: 0,
          exactHits: 0,
          fastestCorrectMs: null,
          colorIndex,
          joinedAt: Date.now(),
        };
      }

      // Cerrar sockets duplicados previos del mismo playerId si existieran
      for (const oldWs of this.getPlayerSockets(playerId)) {
        try {
          oldWs.close(4000, "Replaced by new session");
        } catch {
          // noop
        }
      }

      this.saveCoreState();

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, [`player:${playerId}`]);
      server.serializeAttachment({ role: "player", playerId, name });

      // Enviar estado actual al jugador recién conectado
      this.safeSend(server, {
        ...this.buildRoomSnapshot("player", playerId),
        playerId,
        playerName: this.stateData.players[playerId].name,
      });

      // Notificar a Host y jugadores que la lista de conectados cambió
      this.broadcastToAll({
        type: "PLAYERS_UPDATED",
        connectedPlayers: this.getPlayersList(),
      });

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("Not found", { status: 404, headers: CORS_HEADERS });
  }
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    // Health check
    if (url.pathname === "/" || url.pathname === "/health") {
      return jsonResponse({
        ok: true,
        service: "pablotok-worker",
        endpoints: ["POST /create-room", "POST /room/:code/dataset", "GET /room/:code/info", "GET /ws"],
      });
    }

    // Crear nueva sala con código aleatorio de 4 caracteres
    if (url.pathname === "/create-room" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const hostToken = crypto.randomUUID();

      for (let attempt = 0; attempt < 6; attempt++) {
        const roomCode = generateRoomCode();
        const stub = env.GAME_ROOMS.getByName(roomCode);
        const initResp = await stub.fetch("https://room.internal/internal/init", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...body, roomCode, hostToken }),
        });

        if (initResp.status === 200) {
          const data = await initResp.json();
          return jsonResponse({
            ok: true,
            roomCode: data.roomCode,
            hostToken: data.hostToken,
          });
        }
      }

      return jsonResponse({ ok: false, error: "COULD_NOT_ALLOCATE_ROOM" }, 503);
    }

    // Rutas /room/:code/dataset y /room/:code/info
    const roomMatch = /^\/room\/([A-Za-z0-9]{3,6})\/(dataset|info)$/.exec(url.pathname);
    if (roomMatch) {
      const roomCode = normalizeRoomCode(roomMatch[1]);
      const action = roomMatch[2];
      const stub = env.GAME_ROOMS.getByName(roomCode);
      const forwardUrl = `https://room.internal/internal/${action}`;
      const headers = new Headers();
      if (request.headers.get("Content-Type")) {
        headers.set("Content-Type", request.headers.get("Content-Type"));
      }
      if (request.headers.get("X-Host-Token")) {
        headers.set("X-Host-Token", request.headers.get("X-Host-Token"));
      }

      return stub.fetch(forwardUrl, {
        method: request.method,
        headers,
        body: request.method === "POST" ? request.body : undefined,
      });
    }

    // Enrutamiento WebSocket -> Durable Object por código de sala
    if (url.pathname === "/ws") {
      const roomCode = normalizeRoomCode(url.searchParams.get("room"));
      if (!roomCode || roomCode.length < 3) {
        return jsonResponse({ ok: false, error: "INVALID_ROOM_CODE", message: "Código de sala inválido." }, 400);
      }
      const stub = env.GAME_ROOMS.getByName(roomCode);
      return stub.fetch(request);
    }

    return jsonResponse({ ok: false, error: "NOT_FOUND" }, 404);
  },
};
