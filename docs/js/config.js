/**
 * PabloTok — Configuración compartida del Frontend (GitHub Pages <-> Cloudflare Worker)
 *
 * Al desplegar tu Cloudflare Worker (`cd worker && npx wrangler deploy`),
 * actualiza `PRODUCTION_WORKER_URL` con la URL que te devuelva Wrangler,
 * o configúrala desde la rueda de ajustes en index.html (o con ?worker=https://...).
 */
(function (global) {
  const PRODUCTION_WORKER_URL = "https://pablotok-worker.pabloinfo1.workers.dev";
  const LOCAL_WORKER_URL = "http://127.0.0.1:8787";
  const STORAGE_KEY = "pablotok_worker_url";

  const PLAYER_COLORS = [
    "#25f4ee",
    "#fe2c55",
    "#a855f7",
    "#fbbf24",
    "#22c55e",
    "#38bdf8",
    "#fb7185",
    "#f97316",
    "#34d399",
    "#818cf8",
  ];

  function sanitizeWorkerUrl(url) {
    if (!url || typeof url !== "string") return "";
    return url.trim().replace(/\/+$/, "");
  }

  function isLocalHost() {
    const h = global.location.hostname;
    return h === "localhost" || h === "127.0.0.1" || h === "" || global.location.protocol === "file:";
  }

  function getWorkerBaseUrl() {
    const params = new URLSearchParams(global.location.search);
    const fromQuery = sanitizeWorkerUrl(params.get("worker"));
    if (fromQuery) {
      try {
        global.localStorage.setItem(STORAGE_KEY, fromQuery);
      } catch {
        // Ignorar si storage está bloqueado
      }
      return fromQuery;
    }

    try {
      const saved = sanitizeWorkerUrl(global.localStorage.getItem(STORAGE_KEY));
      if (saved) return saved;
    } catch {
      // Ignorar
    }

    return isLocalHost() ? LOCAL_WORKER_URL : PRODUCTION_WORKER_URL;
  }

  function setWorkerBaseUrl(url) {
    const clean = sanitizeWorkerUrl(url);
    try {
      if (clean) {
        global.localStorage.setItem(STORAGE_KEY, clean);
      } else {
        global.localStorage.removeItem(STORAGE_KEY);
      }
    } catch {
      // Ignorar
    }
    return getWorkerBaseUrl();
  }

  function getWsUrl(pathAndQuery) {
    const base = getWorkerBaseUrl();
    const wsBase = base.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
    const suffix = pathAndQuery.startsWith("/") ? pathAndQuery : `/${pathAndQuery}`;
    return `${wsBase}${suffix}`;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function getColorForIndex(idx) {
    const safe = Math.abs(Number(idx) || 0) % PLAYER_COLORS.length;
    return PLAYER_COLORS[safe];
  }

  function getColorForName(name) {
    let hash = 0;
    const text = String(name || "");
    for (let i = 0; i < text.length; i++) {
      hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
    }
    return PLAYER_COLORS[hash % PLAYER_COLORS.length];
  }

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
    const key = normalizePlayerKey(name);
    return PLAYER_EMOJIS[key] || DEFAULT_PLAYER_EMOJI;
  }

  function formatPlayerName(name) {
    const clean = String(name || "").trim();
    if (!clean) return DEFAULT_PLAYER_EMOJI;
    return `${clean} ${getPlayerEmoji(clean)}`;
  }

  function getInitials(name) {
    const parts = String(name || "?")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (parts.length === 0) return "?";
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }

  const MONTHS_SHORT = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

  function formatDateShort(dateStr) {
    if (!dateStr || typeof dateStr !== "string") return "";
    const match = /^(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{2}:\d{2}))?/.exec(dateStr.trim());
    if (!match) return dateStr;
    const year = match[1];
    const month = MONTHS_SHORT[Number(match[2]) - 1] || match[2];
    const day = Number(match[3]);
    const time = match[4] ? ` · ${match[4]}` : "";
    return `${day} ${month} ${year}${time}`;
  }

  function formatNumber(n) {
    return Number(n || 0).toLocaleString("es-ES");
  }

  function showToast(message, variant = "info", durationMs = 3600) {
    let container = document.getElementById("toast-container");
    if (!container) {
      container = document.createElement("div");
      container.id = "toast-container";
      container.className = "toast-container";
      document.body.appendChild(container);
    }
    const toast = document.createElement("div");
    toast.className = `toast ${variant}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transition = "opacity 0.25s ease";
      setTimeout(() => toast.remove(), 260);
    }, durationMs);
  }

  global.PabloTokConfig = {
    PRODUCTION_WORKER_URL,
    LOCAL_WORKER_URL,
    PLAYER_COLORS,
    PLAYER_EMOJIS,
    DEFAULT_PLAYER_EMOJI,
    normalizePlayerKey,
    getPlayerEmoji,
    formatPlayerName,
    getWorkerBaseUrl,
    setWorkerBaseUrl,
    getWsUrl,
    escapeHtml,
    getColorForIndex,
    getColorForName,
    getInitials,
    formatDateShort,
    formatNumber,
    showToast,
  };
})(window);
