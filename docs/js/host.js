/**
 * PabloTok — Lógica de la Pantalla Anfitrión (TV / PC)
 * Conecta con el Cloudflare Worker (Durable Object GameRoom) vía REST + WebSocket.
 */
(function () {
  const cfg = window.PabloTokConfig;
  const SESSION_ROOM_KEY = "pablotok_host_room";
  const SESSION_TOKEN_KEY = "pablotok_host_token";

  const MEDIA_LOAD_TIMEOUT_MS = 6000;
  const MAX_CONSECUTIVE_AUTO_SKIPS = 3;

  const state = {
    dataset: null,
    roomCode: null,
    hostToken: null,
    ws: null,
    reconnectTimer: null,
    reconnectAttempts: 0,
    heartbeatTimer: null,
    timerInterval: null,
    mediaWatchTimer: null,
    mediaWatchToken: 0,
    replacedNoticeTimer: null,
    brokenSkipSentForId: null,
    consecutiveAutoSkips: 0,
    phase: "lobby",
    batchNumber: 0,
    isConfiguringNextBatch: false,
    lastPodiumMsg: null,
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
    availablePoolCount: 0,
    lastPoolBreakdown: null,
    playedCount: 0,
    connectedPlayers: [],
    currentRound: null,
    roundNumber: 0,
    totalRounds: 0,
    isLastRound: false,
    manualClose: false,
  };

  // Referencias DOM
  const els = {
    topbarRoomPill: document.getElementById("topbar-room-pill"),
    topbarPlayedPill: document.getElementById("topbar-played-pill"),
    wsDot: document.getElementById("host-ws-dot"),
    wsLabel: document.getElementById("host-ws-label"),
    newRoomBtn: document.getElementById("host-new-room-btn"),
    errorBanner: document.getElementById("host-error-banner"),
    errorTitle: document.getElementById("host-error-title"),
    errorDesc: document.getElementById("host-error-desc"),
    retryBtn: document.getElementById("host-retry-btn"),

    // Vistas
    viewLobby: document.getElementById("view-lobby"),
    viewRound: document.getElementById("view-round"),
    viewReveal: document.getElementById("view-reveal"),
    viewPodium: document.getElementById("view-podium"),

    // Lobby / Config
    nextBatchBanner: document.getElementById("next-batch-banner"),
    nextBatchTitle: document.getElementById("next-batch-title"),
    nextBatchSubtitle: document.getElementById("next-batch-subtitle"),
    backToPodiumBtn: document.getElementById("back-to-podium-btn"),
    lobbyRoomCode: document.getElementById("lobby-room-code"),
    lobbyJoinUrl: document.getElementById("lobby-join-url"),
    lobbyQrCard: document.getElementById("lobby-qr-card"),
    lobbyQrCode: document.getElementById("lobby-qr-code"),
    copyInviteBtn: document.getElementById("copy-invite-btn"),
    lobbyPlayerCount: document.getElementById("lobby-player-count"),
    lobbyPlayersGrid: document.getElementById("lobby-players-grid"),
    friendsCheckboxList: document.getElementById("friends-checkbox-list"),
    selectAllFriends: document.getElementById("select-all-friends"),
    selectNoneFriends: document.getElementById("select-none-friends"),
    roundsSegmented: document.getElementById("rounds-segmented"),
    durationSegmented: document.getElementById("duration-segmented"),
    yearFilterSelect: document.getElementById("year-filter-select"),
    toggleLiked: document.getElementById("toggle-liked"),
    toggleSaved: document.getElementById("toggle-saved"),
    toggleCollections: document.getElementById("toggle-collections"),
    toggleSounds: document.getElementById("toggle-sounds"),
    toggleLocations: document.getElementById("toggle-locations"),
    toggleSuperfavs: document.getElementById("toggle-superfavs"),
    toggleMadrugada: document.getElementById("toggle-madrugada"),
    presetMixDefault: document.getElementById("preset-mix-default"),
    presetOnlyVideos: document.getElementById("preset-only-videos"),
    mixLikedPct: document.getElementById("mix-liked-pct"),
    mixSavedPct: document.getElementById("mix-saved-pct"),
    mixSpecialPct: document.getElementById("mix-special-pct"),
    lobbyPoolCount: document.getElementById("lobby-pool-count"),
    poolStatVideos: document.getElementById("pool-stat-videos"),
    poolStatLiked: document.getElementById("pool-stat-liked"),
    poolStatSaved: document.getElementById("pool-stat-saved"),
    poolStatFolders: document.getElementById("pool-stat-folders"),
    poolStatSounds: document.getElementById("pool-stat-sounds"),
    poolStatLocations: document.getElementById("pool-stat-locations"),
    lobbyPoolWarning: document.getElementById("lobby-pool-warning"),
    lobbyResetScoresRow: document.getElementById("lobby-reset-scores-row"),
    lobbyResetScores: document.getElementById("lobby-reset-scores"),
    startGameBtn: document.getElementById("start-game-btn"),

    // Ronda
    roundCounterBadge: document.getElementById("round-counter-badge"),
    roundTypeBadge: document.getElementById("round-type-badge"),
    roundRequiredBadge: document.getElementById("round-required-badge"),
    roundSuperfavBadge: document.getElementById("round-superfav-badge"),
    roundTimerPill: document.getElementById("round-timer-pill"),
    roundTimerBar: document.getElementById("round-timer-bar"),
    roundVotesPill: document.getElementById("round-votes-pill"),
    skipRevealBtn: document.getElementById("skip-reveal-btn"),
    stageVideoContainer: document.getElementById("stage-video-container"),
    roundFloatingActions: document.getElementById("round-floating-actions"),
    stageOpenTiktok: document.getElementById("stage-open-tiktok"),
    stageSkipBrokenVideo: document.getElementById("stage-skip-broken-video"),
    stageTiktokIframe: document.getElementById("stage-tiktok-iframe"),
    stagePromptCard: document.getElementById("stage-prompt-card"),
    stagePromptIcon: document.getElementById("stage-prompt-icon"),
    stagePromptKicker: document.getElementById("stage-prompt-kicker"),
    stagePromptText: document.getElementById("stage-prompt-text"),
    stageSoundBars: document.getElementById("stage-sound-bars"),
    stagePromptLink: document.getElementById("stage-prompt-link"),
    stageReplacedNotice: document.getElementById("stage-replaced-notice"),
    stageHintBanner: document.getElementById("stage-hint-banner"),
    stageCandidatesList: document.getElementById("stage-candidates-list"),
    stageCandidatesNote: document.getElementById("stage-candidates-note"),

    // Revelación
    revealRoundBadge: document.getElementById("reveal-round-badge"),
    revealMetaBadges: document.getElementById("reveal-meta-badges"),
    revealOwnersRow: document.getElementById("reveal-owners-row"),
    revealItemSummary: document.getElementById("reveal-item-summary"),
    revealResultsList: document.getElementById("reveal-results-list"),
    revealLeaderboard: document.getElementById("reveal-leaderboard"),
    nextRoundBtn: document.getElementById("next-round-btn"),

    // Podio
    podiumBatchBadge: document.getElementById("podium-batch-badge"),
    podiumSessionMeta: document.getElementById("podium-session-meta"),
    podiumPedestals: document.getElementById("podium-pedestals"),
    podiumAwardsSection: document.getElementById("podium-awards-section"),
    podiumAwards: document.getElementById("podium-awards"),
    podiumFullRanking: document.getElementById("podium-full-ranking"),
    continueBatchBtn: document.getElementById("continue-batch-btn"),
    endGameBtn: document.getElementById("end-game-btn"),

    // Modal Worker
    serverBtn: document.getElementById("host-server-btn"),
    configWorkerBtn: document.getElementById("host-config-worker-btn"),
    workerModal: document.getElementById("host-worker-modal"),
    workerUrlInput: document.getElementById("host-worker-url-input"),
    workerCancelBtn: document.getElementById("host-worker-cancel"),
    workerSaveBtn: document.getElementById("host-worker-save"),
  };

  function setWsStatus(status, label) {
    els.wsDot.className = `status-dot ${status}`;
    els.wsLabel.textContent = label;
  }

  function showErrorBanner(title, desc) {
    els.errorTitle.textContent = title;
    els.errorDesc.textContent = desc;
    els.errorBanner.classList.remove("hidden");
  }

  function hideErrorBanner() {
    els.errorBanner.classList.add("hidden");
  }

  function stopRoundTimer() {
    if (state.timerInterval) {
      clearInterval(state.timerInterval);
      state.timerInterval = null;
    }
  }

  function clearMediaWatch() {
    state.mediaWatchToken += 1;
    if (state.mediaWatchTimer) {
      clearTimeout(state.mediaWatchTimer);
      state.mediaWatchTimer = null;
    }
    els.stageTiktokIframe.onload = null;
    els.stageTiktokIframe.onerror = null;
  }

  function hideReplacedNotice() {
    if (state.replacedNoticeTimer) {
      clearTimeout(state.replacedNoticeTimer);
      state.replacedNoticeTimer = null;
    }
    els.stageReplacedNotice.classList.add("hidden");
    els.stageReplacedNotice.textContent = "";
  }

  function showReplacedNotice(text) {
    if (state.replacedNoticeTimer) {
      clearTimeout(state.replacedNoticeTimer);
    }
    els.stageReplacedNotice.textContent = text;
    els.stageReplacedNotice.classList.remove("hidden");
    state.replacedNoticeTimer = setTimeout(() => {
      els.stageReplacedNotice.classList.add("hidden");
      state.replacedNoticeTimer = null;
    }, 4800);
  }

  function requestSkipBrokenItem(itemId, reason = "manual_skip", auto = false) {
    if (state.phase !== "round" || !state.currentRound) return;
    const targetId = itemId || state.currentRound.id;
    if (!targetId || state.currentRound.id !== targetId) return;
    if (state.brokenSkipSentForId === targetId) return;

    if (auto) {
      if (state.consecutiveAutoSkips >= MAX_CONSECUTIVE_AUTO_SKIPS) {
        cfg.showToast(
          "Varios vídeos tardaron en cargar. Usa «↗ Abrir en TikTok» o pulsa «⏭️ Falló / Saltar».",
          "info",
          4500
        );
        return;
      }
      state.consecutiveAutoSkips += 1;
    } else {
      state.consecutiveAutoSkips = 0;
    }

    state.brokenSkipSentForId = targetId;
    clearMediaWatch();
    sendWs({
      type: "SKIP_BROKEN_ITEM",
      itemId: targetId,
      reason,
      auto: Boolean(auto),
    });
  }

  function watchVideoEmbed(round) {
    clearMediaWatch();
    const watchToken = state.mediaWatchToken;
    const targetId = round.id;
    let iframeLoaded = false;

    els.stageTiktokIframe.onload = () => {
      if (watchToken !== state.mediaWatchToken) return;
      if (state.phase !== "round" || state.currentRound?.id !== targetId) return;
      iframeLoaded = true;
      if (state.mediaWatchTimer) {
        clearTimeout(state.mediaWatchTimer);
        state.mediaWatchTimer = null;
      }
      // Si tras cargar no llega ningún postMessage de error en 1.5s, reiniciamos contador de autosaltos
      setTimeout(() => {
        if (watchToken === state.mediaWatchToken && state.phase === "round" && state.currentRound?.id === targetId) {
          state.consecutiveAutoSkips = 0;
        }
      }, 1500);
    };

    els.stageTiktokIframe.onerror = () => {
      if (watchToken !== state.mediaWatchToken) return;
      requestSkipBrokenItem(targetId, "embed_error", true);
    };

    // Temporizador de comprobación (6s) por si el iframe queda bloqueado o no responde
    state.mediaWatchTimer = setTimeout(() => {
      if (watchToken !== state.mediaWatchToken) return;
      if (state.phase !== "round" || state.currentRound?.id !== targetId) return;
      if (!iframeLoaded) {
        requestSkipBrokenItem(targetId, "embed_timeout", true);
      }
    }, MEDIA_LOAD_TIMEOUT_MS);
  }

  function handleTikTokPostMessage(event) {
    if (state.phase !== "round" || !state.currentRound || state.currentRound.type !== "video") return;
    if (!event.origin || event.origin === "null") return;
    let originHost = "";
    try {
      originHost = new URL(event.origin).hostname;
    } catch {
      return;
    }
    if (!/(^|\.)tiktok(v)?\.com$/i.test(originHost)) return;

    let payload = event.data;
    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload);
      } catch {
        // Algunos mensajes pueden ser texto plano
      }
    }

    const rawText = typeof payload === "string" ? payload.toLowerCase() : JSON.stringify(payload || "").toLowerCase();
    const msgType = typeof payload === "object" && payload ? String(payload.type || payload.event || "").toLowerCase() : "";

    const isExplicitError =
      msgType === "onerror" ||
      msgType === "error" ||
      msgType === "onvideoerror" ||
      (msgType === "onstatechange" && payload && (payload.value === -1 || String(payload.value).toLowerCase() === "error")) ||
      rawText.includes("currently unavailable") ||
      rawText.includes("video_unavailable") ||
      rawText.includes("not_found");

    if (isExplicitError) {
      requestSkipBrokenItem(state.currentRound.id, "embed_player_error", true);
      return;
    }

    if (
      msgType === "onplayerready" ||
      (msgType === "onstatechange" && payload && (payload.value === 1 || payload.value === 2))
    ) {
      state.consecutiveAutoSkips = 0;
      if (state.mediaWatchTimer) {
        clearTimeout(state.mediaWatchTimer);
        state.mediaWatchTimer = null;
      }
    }
  }

  function stopIframePlayback() {
    clearMediaWatch();
    // Detiene el sonido/reproducción del iframe de TikTok al cambiar de vista
    if (els.stageTiktokIframe.src && els.stageTiktokIframe.src !== "about:blank") {
      els.stageTiktokIframe.src = "about:blank";
    }
  }

  function setPhaseView(phase) {
    state.phase = phase;
    els.viewLobby.classList.toggle("hidden", phase !== "lobby");
    els.viewRound.classList.toggle("hidden", phase !== "round");
    els.viewReveal.classList.toggle("hidden", phase !== "reveal");
    els.viewPodium.classList.toggle("hidden", phase !== "podium");

    if (phase !== "round") {
      stopRoundTimer();
      stopIframePlayback();
      hideReplacedNotice();
      els.roundFloatingActions.classList.add("hidden");
    }
    if (phase !== "lobby") {
      state.isConfiguringNextBatch = false;
      els.nextBatchBanner.classList.add("hidden");
      els.lobbyResetScoresRow.classList.add("hidden");
    }
    updateStartButtonLabel();
  }

  function updateStartButtonLabel() {
    if (state.isConfiguringNextBatch) {
      const nextBatchNum = (state.batchNumber || 1) + 1;
      const rounds = state.config.roundsPerBatch || 10;
      els.startGameBtn.textContent = `🚀 Lanzar Tanda #${nextBatchNum} (+${rounds} rondas sin repetir)`;
    } else {
      els.startGameBtn.textContent = "🚀 Empezar partida";
    }
  }

  function enterNextBatchConfigMode() {
    state.isConfiguringNextBatch = true;
    els.viewPodium.classList.add("hidden");
    els.viewRound.classList.add("hidden");
    els.viewReveal.classList.add("hidden");
    els.viewLobby.classList.remove("hidden");
    state.phase = "lobby";

    const nextBatchNum = (state.batchNumber || 1) + 1;
    els.nextBatchTitle.textContent = `🔁 Configurar Tanda #${nextBatchNum}`;
    els.nextBatchSubtitle.textContent = `${state.playedCount || 0} ítems ya jugados en esta sesión (no se repetirán).`;
    els.nextBatchBanner.classList.remove("hidden");
    els.lobbyResetScoresRow.classList.remove("hidden");

    applyConfigToControls(state.config);
    updateStartButtonLabel();
    // Pedir conteo actualizado al Worker descontando playedIds y brokenIds
    sendConfigUpdate();
  }

  function exitNextBatchConfigMode(returnToPodium = false) {
    state.isConfiguringNextBatch = false;
    els.nextBatchBanner.classList.add("hidden");
    els.lobbyResetScoresRow.classList.add("hidden");
    updateStartButtonLabel();
    if (returnToPodium && state.lastPodiumMsg) {
      renderPodium(state.lastPodiumMsg);
    }
  }

  const PRODUCTION_PLAY_URL = "https://PabloTok.pabloinfo1.com/play.html";

  function isLocalOrigin() {
    const host = window.location.hostname;
    return window.location.protocol === "file:" || host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  }

  function buildJoinLink(roomCode) {
    const customWorker = new URLSearchParams(window.location.search).get("worker");
    if (isLocalOrigin()) {
      const base = new URL("./play.html", window.location.href);
      base.searchParams.set("room", roomCode);
      if (customWorker) base.searchParams.set("worker", customWorker);
      return base.toString();
    }
    const qs = new URLSearchParams({ room: roomCode });
    if (customWorker) qs.set("worker", customWorker);
    return `${PRODUCTION_PLAY_URL}?${qs.toString()}`;
  }

  function renderLobbyQr(joinUrl) {
    if (!els.lobbyQrCode) return;
    if (!joinUrl) {
      els.lobbyQrCode.innerHTML = `<div class="qr-placeholder">Generando QR…</div>`;
      return;
    }
    if (typeof window.qrcode === "function") {
      try {
        const qr = window.qrcode(0, "M");
        qr.addData(joinUrl);
        qr.make();
        els.lobbyQrCode.innerHTML = qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
        const svg = els.lobbyQrCode.querySelector("svg");
        if (svg) {
          svg.setAttribute("role", "img");
          svg.setAttribute("aria-label", `Código QR para unirse a la sala ${state.roomCode || ""}`);
        }
        return;
      } catch (err) {
        console.warn("[Host] Error generando código QR:", err);
      }
    }
    els.lobbyQrCode.innerHTML = `<div class="qr-placeholder">QR no disponible</div>`;
  }

  function updateRoomCodeUI(code) {
    state.roomCode = code;
    els.lobbyRoomCode.textContent = code || "----";
    els.topbarRoomPill.textContent = `Sala: ${code || "----"}`;
    els.topbarRoomPill.classList.toggle("hidden", !code);

    if (code) {
      const joinLink = buildJoinLink(code);
      els.lobbyJoinUrl.textContent = joinLink.replace(/^https?:\/\//i, "");
      renderLobbyQr(joinLink);
    } else {
      els.lobbyJoinUrl.textContent = "—";
      renderLobbyQr("");
    }
  }

  function updatePlayedPill() {
    if (state.playedCount > 0) {
      els.topbarPlayedPill.textContent = `${state.playedCount} jugados sin repetir`;
      els.topbarPlayedPill.classList.remove("hidden");
    } else {
      els.topbarPlayedPill.classList.add("hidden");
    }
  }

  // ---------- Carga del dataset local (/data/game_data.json) ----------
  async function loadLocalDataset() {
    try {
      const res = await fetch("./data/game_data.json", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data || !Array.isArray(data.items)) {
        throw new Error("Formato de game_data.json inválido.");
      }
      state.dataset = data;
      const friends = Array.isArray(data.players) ? data.players : [];
      if (state.config.activePlayers.length === 0) {
        state.config.activePlayers = [...friends];
      }
      renderFriendsCheckboxes(friends);
      renderYearOptions(data.years || []);
      recomputeLocalPoolPreview();
      return data;
    } catch (err) {
      showErrorBanner(
        "No se pudo cargar public/data/game_data.json",
        `Ejecuta "python scripts/build_data.py" o "--generate-sample". Detalle: ${err.message}`
      );
      return null;
    }
  }

  function renderFriendsCheckboxes(friends) {
    if (!friends || friends.length === 0) {
      els.friendsCheckboxList.innerHTML = `<span style="color:var(--text-dim)">No hay amigos en game_data.json</span>`;
      return;
    }

    const activeSet = new Set(state.config.activePlayers);
    els.friendsCheckboxList.innerHTML = friends
      .map((friend) => {
        const checked = activeSet.has(friend);
        const color = cfg.getColorForName(friend);
        return `
          <label class="friend-pill ${checked ? "checked" : ""}" data-friend="${cfg.escapeHtml(friend)}">
            <input type="checkbox" value="${cfg.escapeHtml(friend)}" ${checked ? "checked" : ""} />
            <span class="dot" style="background:${color}"></span>
            <span>${cfg.escapeHtml(cfg.formatPlayerName(friend))}</span>
          </label>
        `;
      })
      .join("");

    els.friendsCheckboxList.querySelectorAll("input[type='checkbox']").forEach((cb) => {
      cb.addEventListener("change", () => {
        const label = cb.closest(".friend-pill");
        if (label) label.classList.toggle("checked", cb.checked);
        syncActivePlayersFromUI();
      });
    });
  }

  function renderYearOptions(years) {
    const currentVal = state.config.yearFilter || "all";
    els.yearFilterSelect.innerHTML =
      `<option value="all">Todos los años</option>` +
      years.map((y) => `<option value="${y}">${y}</option>`).join("");
    els.yearFilterSelect.value = currentVal;
  }

  function syncActivePlayersFromUI() {
    const selected = [];
    els.friendsCheckboxList.querySelectorAll("input[type='checkbox']:checked").forEach((cb) => {
      selected.push(cb.value);
    });
    state.config.activePlayers = selected;
    recomputeLocalPoolPreview();
    sendConfigUpdate();
  }

  function recomputeLocalPoolPreview() {
    if (!state.dataset) return;
    const activeSet = new Set(state.config.activePlayers);
    const yearFilter = state.config.yearFilter !== "all" ? Number(state.config.yearFilter) : null;
    const breakdown = {
      total: 0,
      videos: 0,
      likedVideos: 0,
      savedVideos: 0,
      folders: 0,
      collections: 0,
      sounds: 0,
      locations: 0,
      videosRelaxed: 0,
    };

    const allowLiked = state.config.includeLikedVideos !== false;
    const allowSaved = state.config.includeSavedVideos !== false;
    const seen = new Set();
    const allLocalItems = [
      ...(state.dataset.items || []),
      ...(Array.isArray(state.dataset.backupItems) ? state.dataset.backupItems : []),
    ];
    for (const item of allLocalItems) {
      if (!item || !item.id || seen.has(item.id)) continue;
      seen.add(item.id);
      const owners = (item.owners || []).filter((o) => activeSet.has(o));
      if (owners.length === 0) continue;

      let hasLike = false;
      let hasFav = false;
      let matchesMadrugada = false;
      let matchesYear = yearFilter === null;

      for (const o of owners) {
        const od = (item.ownerDetails && item.ownerDetails[o]) || {};
        if (od.liked) hasLike = true;
        if (od.saved) hasFav = true;
        if (od.isMadrugada) matchesMadrugada = true;
        const dates = od.dates || (od.earliestDate ? [od.earliestDate] : []);
        for (const d of dates) {
          if (yearFilter !== null && Number(d.slice(0, 4)) === yearFilter) matchesYear = true;
        }
      }
      if (item.type === "video") {
        if (!hasLike && !hasFav && Array.isArray(item.sources)) {
          hasLike = item.sources.includes("like");
          hasFav = item.sources.includes("favorite");
        }
        const matchesSource = (allowLiked && hasLike) || (allowSaved && hasFav) || (!hasLike && !hasFav && (allowLiked || allowSaved));
        if (!matchesSource) continue;
        breakdown.videosRelaxed++;
      }

      if (item.type === "collection" && !state.config.includeCollections) continue;
      if (item.type === "sound" && !state.config.includeSounds) continue;
      if (item.type === "location" && !state.config.includeLocations) continue;

      if (!matchesMadrugada && Object.keys(item.ownerDetails || {}).length === 0 && item.isMadrugada) {
        matchesMadrugada = true;
      }
      if (!matchesYear && item.year && Number(item.year) === yearFilter) matchesYear = true;

      if (!matchesYear) continue;
      if (state.config.madrugadaOnly && !matchesMadrugada) continue;

      breakdown.total++;
      if (item.type === "video") {
        breakdown.videos++;
        if (hasLike) breakdown.likedVideos++;
        if (hasFav) breakdown.savedVideos++;
      } else if (item.type === "collection") {
        breakdown.folders++;
        breakdown.collections++;
      } else if (item.type === "sound") breakdown.sounds++;
      else if (item.type === "location") breakdown.locations++;
    }

    // Si aún no hemos recibido conteo del servidor, mostramos la estimación local
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      updatePoolUI(Math.max(0, breakdown.total - state.playedCount), breakdown);
    }
  }

  function updatePoolUI(count, breakdown = null) {
    state.availablePoolCount = count;
    if (breakdown) state.lastPoolBreakdown = breakdown;
    const effectivePlayable = breakdown ? Math.max(count, breakdown.videosRelaxed || 0) : count;

    els.lobbyPoolCount.textContent = `${count} ítem${count === 1 ? "" : "s"}`;
    els.lobbyPoolCount.style.color = effectivePlayable > 0 ? "var(--cyan)" : "var(--pink)";

    if (breakdown) {
      const videos = breakdown.videos ?? 0;
      const liked = breakdown.likedVideos ?? 0;
      const saved = breakdown.savedVideos ?? 0;
      const folders = breakdown.folders ?? breakdown.collections ?? 0;
      const sounds = breakdown.sounds ?? 0;
      const locations = breakdown.locations ?? 0;
      const relaxedVideos = breakdown.videosRelaxed ?? videos;

      els.poolStatVideos.textContent = `🎬 Vídeos: ${videos}`;
      els.poolStatVideos.classList.toggle("videos-ok", videos > 0);
      els.poolStatVideos.classList.toggle("videos-empty", videos === 0);

      els.poolStatLiked.textContent = `❤️ Me gusta: ${liked}`;
      els.poolStatLiked.classList.toggle("hidden", state.config.includeLikedVideos === false && liked === 0);

      els.poolStatSaved.textContent = `🔖 Guardados: ${saved}`;
      els.poolStatSaved.classList.toggle("hidden", state.config.includeSavedVideos === false && saved === 0);

      els.poolStatFolders.textContent = `📁 Carpetas: ${folders}`;
      els.poolStatFolders.classList.toggle("hidden", !state.config.includeCollections && folders === 0);

      els.poolStatSounds.textContent = `🎵 Sonidos: ${sounds}`;
      els.poolStatSounds.classList.toggle("hidden", !state.config.includeSounds && sounds === 0);

      els.poolStatLocations.textContent = `📍 Ubicaciones: ${locations}`;
      els.poolStatLocations.classList.toggle("hidden", !state.config.includeLocations && locations === 0);

      const videosWanted = state.config.includeLikedVideos !== false || state.config.includeSavedVideos !== false;
      if (videosWanted && videos === 0 && state.config.activePlayers.length > 0) {
        if (relaxedVideos > 0) {
          els.lobbyPoolWarning.textContent =
            `⚠️ 0 vídeos con estos filtros exactos. Al empezar se usarán automáticamente hasta ${relaxedVideos} vídeos de otros años/horarios para evitar una partida solo de carpetas.`;
        } else {
          els.lobbyPoolWarning.textContent =
            "⚠️ 0 vídeos disponibles para los amigos seleccionados. Revisa los filtros o regenera docs/data/game_data.json.";
        }
        els.lobbyPoolWarning.classList.remove("hidden");
      } else {
        els.lobbyPoolWarning.classList.add("hidden");
        els.lobbyPoolWarning.textContent = "";
      }
    }

    updateStartButtonLabel();

    const canStart =
      state.ws &&
      state.ws.readyState === WebSocket.OPEN &&
      state.config.activePlayers.length > 0 &&
      effectivePlayable > 0;
    els.startGameBtn.disabled = !canStart;
  }

  function applyConfigToControls(config) {
    if (!config) return;
    state.config = { ...state.config, ...config };

    // Checkboxes de amigos
    const activeSet = new Set(state.config.activePlayers || []);
    els.friendsCheckboxList.querySelectorAll(".friend-pill").forEach((pill) => {
      const name = pill.dataset.friend;
      const cb = pill.querySelector("input");
      const isChecked = activeSet.has(name);
      if (cb) cb.checked = isChecked;
      pill.classList.toggle("checked", isChecked);
    });

    // Segmented buttons
    els.roundsSegmented.querySelectorAll(".seg-btn").forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.value) === Number(state.config.roundsPerBatch));
    });
    els.durationSegmented.querySelectorAll(".seg-btn").forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.value) === Number(state.config.roundDuration));
    });

    els.yearFilterSelect.value = state.config.yearFilter || "all";
    els.toggleLiked.checked = state.config.includeLikedVideos !== false;
    els.toggleSaved.checked = state.config.includeSavedVideos !== false;
    els.toggleCollections.checked = Boolean(state.config.includeCollections);
    els.toggleSounds.checked = Boolean(state.config.includeSounds);
    els.toggleLocations.checked = Boolean(state.config.includeLocations);
    els.toggleSuperfavs.checked = Boolean(state.config.includeSuperFavorites);
    els.toggleMadrugada.checked = Boolean(state.config.madrugadaOnly);

    els.mixLikedPct.value = String(state.config.mixLikedPct ?? 70);
    els.mixSavedPct.value = String(state.config.mixSavedPct ?? 20);
    els.mixSpecialPct.value = String(state.config.mixSpecialPct ?? 10);
    updateStartButtonLabel();
  }

  function sendWs(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  function sendConfigUpdate() {
    sendWs({ type: "UPDATE_CONFIG", config: state.config });
  }

  // ---------- Creación de sala y subida de dataset ----------
  async function createOrResumeRoom(forceNew = false) {
    hideErrorBanner();
    setWsStatus("checking", "Creando sala…");
    const base = cfg.getWorkerBaseUrl();

    if (!forceNew) {
      const savedRoom = sessionStorage.getItem(SESSION_ROOM_KEY);
      const savedToken = sessionStorage.getItem(SESSION_TOKEN_KEY);
      if (savedRoom && savedToken) {
        try {
          const infoRes = await fetch(`${base}/room/${savedRoom}/info`);
          if (infoRes.ok) {
            const info = await infoRes.json();
            if (info.exists) {
              state.roomCode = savedRoom;
              state.hostToken = savedToken;
              updateRoomCodeUI(savedRoom);
              connectHostWebSocket();
              return;
            }
          }
        } catch {
          // Intentar crear nueva abajo
        }
      }
    }

    try {
      const res = await fetch(`${base}/create-room`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config: state.config }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data.ok || !data.roomCode) throw new Error(data.error || "No se pudo crear la sala");

      state.roomCode = data.roomCode;
      state.hostToken = data.hostToken;
      sessionStorage.setItem(SESSION_ROOM_KEY, state.roomCode);
      sessionStorage.setItem(SESSION_TOKEN_KEY, state.hostToken);
      updateRoomCodeUI(state.roomCode);

      await uploadDatasetToRoom();
      connectHostWebSocket();
    } catch (err) {
      setWsStatus("offline", "Sin conexión");
      showErrorBanner(
        `No se pudo conectar al Worker (${base})`,
        "Inicia el backend con `cd worker && npm run dev` o configura la URL de tu Worker desplegado."
      );
      console.error("[Host] Error creando sala:", err);
    }
  }

  async function uploadDatasetToRoom() {
    if (!state.dataset || !state.roomCode || !state.hostToken) return;
    const base = cfg.getWorkerBaseUrl();
    const res = await fetch(`${base}/room/${state.roomCode}/dataset`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Host-Token": state.hostToken,
      },
      body: JSON.stringify({
        items: state.dataset.items,
        backupItems: Array.isArray(state.dataset.backupItems) ? state.dataset.backupItems : [],
        allFriends: state.dataset.players || [],
        years: state.dataset.years || [],
        config: state.config,
      }),
    });
    if (!res.ok) {
      throw new Error(`Error subiendo dataset (${res.status})`);
    }
    const result = await res.json();
    if (typeof result.availablePoolCount === "number") {
      updatePoolUI(result.availablePoolCount, result.poolBreakdown || null);
    }
  }

  function connectHostWebSocket() {
    if (state.ws) {
      state.manualClose = true;
      try {
        state.ws.close();
      } catch {
        // noop
      }
      state.ws = null;
    }
    clearTimeout(state.reconnectTimer);
    clearInterval(state.heartbeatTimer);

    const qs = new URLSearchParams({
      room: state.roomCode,
      role: "host",
      hostToken: state.hostToken || "",
    });
    const wsUrl = cfg.getWsUrl(`/ws?${qs.toString()}`);

    setWsStatus("checking", "Conectando WS…");
    state.manualClose = false;
    const ws = new WebSocket(wsUrl);
    state.ws = ws;

    ws.addEventListener("open", () => {
      state.reconnectAttempts = 0;
      setWsStatus("online", "Conectado");
      hideErrorBanner();
      state.heartbeatTimer = setInterval(() => {
        sendWs({ type: "PING" });
      }, 25000);
    });

    ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      handleServerMessage(msg);
    });

    ws.addEventListener("close", () => {
      clearInterval(state.heartbeatTimer);
      if (state.manualClose) return;
      setWsStatus("offline", "Reconectando…");
      const delay = Math.min(8000, 1000 * Math.pow(1.6, state.reconnectAttempts++));
      state.reconnectTimer = setTimeout(() => {
        connectHostWebSocket();
      }, delay);
    });

    ws.addEventListener("error", () => {
      setWsStatus("offline", "Error WS");
    });
  }

  // ---------- Manejo de mensajes del Worker ----------
  async function handleServerMessage(msg) {
    switch (msg.type) {
      case "PONG":
        return;

      case "ROOM_STATE": {
        if (msg.hostToken) {
          state.hostToken = msg.hostToken;
          sessionStorage.setItem(SESSION_TOKEN_KEY, msg.hostToken);
        }
        updateRoomCodeUI(msg.roomCode || state.roomCode);
        state.batchNumber = msg.batchNumber || 0;
        state.playedCount = msg.playedCount || 0;
        updatePlayedPill();

        // Si el DO no tenía dataset aún (ej. reconexión tras reiniciar), lo subimos ahora
        if (!msg.datasetLoaded && state.dataset) {
          try {
            await uploadDatasetToRoom();
          } catch (err) {
            cfg.showToast(err.message, "error");
          }
        }

        if (msg.config) applyConfigToControls(msg.config);
        renderLobbyPlayers(msg.connectedPlayers || []);
        updatePoolUI(msg.availablePoolCount ?? 0, msg.poolBreakdown || null);

        if (msg.phase === "round" && msg.round) {
          renderRoundStart({
            roundNumber: msg.roundNumber,
            totalRounds: msg.totalRounds,
            requiredCount: msg.requiredCount ?? msg.round.requiredCount,
            round: msg.round,
            candidates: msg.candidates || state.config.activePlayers,
            totalConnected: msg.voteProgress ? msg.voteProgress.totalConnected : countOnlinePlayers(msg.connectedPlayers),
          });
          if (msg.voteProgress) {
            updateVoteProgress(msg.voteProgress.votedCount, msg.voteProgress.totalConnected);
          }
        } else if (msg.phase === "reveal" && msg.reveal) {
          renderReveal({
            roundNumber: msg.roundNumber,
            totalRounds: msg.totalRounds,
            isLastRound: msg.isLastRound,
            reveal: msg.reveal,
            results: msg.results || [],
            leaderboard: msg.leaderboard || [],
          });
        } else if (msg.phase === "podium") {
          const podiumSnapshot = {
            batchNumber: msg.batchNumber || 1,
            leaderboard: msg.leaderboard || [],
            playedCount: msg.playedCount || 0,
            remainingPoolCount: msg.remainingPoolCount ?? 0,
            totalRoundsPlayed: msg.totalRoundsPlayed || 0,
            awards: Array.isArray(msg.awards) ? msg.awards : [],
          };
          if (state.isConfiguringNextBatch) {
            state.lastPodiumMsg = podiumSnapshot;
          } else {
            renderPodium(podiumSnapshot);
          }
        } else {
          setPhaseView("lobby");
        }
        return;
      }

      case "PLAYERS_UPDATED": {
        renderLobbyPlayers(msg.connectedPlayers || []);
        if (state.phase === "round") {
          const online = countOnlinePlayers(msg.connectedPlayers);
          const currentVoted = Number(els.roundVotesPill.dataset.voted || 0);
          updateVoteProgress(currentVoted, online);
        }
        return;
      }

      case "LOBBY_UPDATE":
      case "CONFIG_UPDATED": {
        if (msg.config) applyConfigToControls(msg.config);
        state.playedCount = msg.playedCount ?? state.playedCount;
        updatePlayedPill();
        updatePoolUI(msg.availablePoolCount ?? 0, msg.poolBreakdown || null);
        return;
      }

      case "NEW_ROUND":
      case "ROUND_START": {
        state.consecutiveAutoSkips = 0;
        state.playedCount += 1;
        updatePlayedPill();
        renderRoundStart(msg);
        return;
      }

      case "ROUND_REPLACED": {
        state.playedCount += 1;
        updatePlayedPill();
        const typeNoun =
          msg.replacedType === "sound"
            ? "Sonido"
            : msg.replacedType === "video"
              ? "Vídeo"
              : "Contenido";
        const noticeText = msg.autoReplaced
          ? `⚠️ ${typeNoun} no disponible — sustituido automáticamente sin perder la ronda`
          : `⏭️ ${typeNoun} marcado como no disponible — mostrando otro en esta misma ronda`;
        showReplacedNotice(noticeText);
        renderRoundStart(msg, { preserveReplacedNotice: true });
        return;
      }

      case "VOTE_PROGRESS": {
        updateVoteProgress(msg.votedCount, msg.totalConnected);
        return;
      }

      case "ROUND_HINT": {
        if (msg.hint && msg.hint.label) {
          showHintBanner(msg.hint.label, Boolean(msg.hint.isMadrugada));
        }
        return;
      }

      case "ROUND_REVEAL": {
        renderReveal(msg);
        return;
      }

      case "PODIUM": {
        renderPodium(msg);
        return;
      }

      case "GAME_ENDED": {
        cfg.showToast(msg.reason || "Partida terminada.", "info");
        sessionStorage.removeItem(SESSION_ROOM_KEY);
        sessionStorage.removeItem(SESSION_TOKEN_KEY);
        setPhaseView("lobby");
        createOrResumeRoom(true);
        return;
      }

      case "ERROR": {
        cfg.showToast(msg.message || "Error en la sala.", "error");
        return;
      }
    }
  }

  function countOnlinePlayers(players) {
    return (players || []).filter((p) => p.connected).length;
  }

  function renderLobbyPlayers(players) {
    state.connectedPlayers = players;
    const onlineCount = countOnlinePlayers(players);
    els.lobbyPlayerCount.textContent = `${onlineCount} conectado${onlineCount === 1 ? "" : "s"}`;

    if (players.length === 0) {
      els.lobbyPlayersGrid.innerHTML = `
        <div class="empty-players">
          Esperando a que tus amigos entren con el código <strong>${cfg.escapeHtml(state.roomCode || "----")}</strong> desde sus móviles…
        </div>
      `;
      return;
    }

    els.lobbyPlayersGrid.innerHTML = players
      .map((p) => {
        const color = cfg.getColorForIndex(p.colorIndex);
        return `
          <div class="player-chip ${p.connected ? "" : "offline"}">
            <span class="player-avatar" style="background:${color}">${cfg.escapeHtml(cfg.getInitials(p.name))}</span>
            <span>${cfg.escapeHtml(cfg.formatPlayerName(p.name))}</span>
            ${p.connected ? "" : `<span style="font-size:0.74rem;color:var(--text-dim)">(offline)</span>`}
            <button type="button" class="kick-btn" data-kick-id="${cfg.escapeHtml(p.id)}" title="Expulsar jugador">×</button>
          </div>
        `;
      })
      .join("");

    els.lobbyPlayersGrid.querySelectorAll("[data-kick-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        sendWs({ type: "KICK_PLAYER", playerId: btn.dataset.kickId });
      });
    });
  }

  // ---------- Renderizado de Ronda Activa ----------
  function renderRoundStart(msg, options = {}) {
    const round = msg.round;
    state.currentRound = round;
    state.roundNumber = msg.roundNumber;
    state.totalRounds = msg.totalRounds;
    state.brokenSkipSentForId = null;

    setPhaseView("round");
    if (!options.preserveReplacedNotice) {
      hideReplacedNotice();
    }

    els.roundCounterBadge.textContent = `Ronda ${msg.roundNumber} / ${msg.totalRounds}`;
    els.roundSuperfavBadge.classList.toggle("hidden", !round.isSuperFavorite);

    const requiredCount = Math.max(1, Number(msg.requiredCount ?? round.requiredCount ?? 1));
    if (requiredCount === 1) {
      els.roundRequiredBadge.textContent = "👤 Elige 1 persona";
      els.roundRequiredBadge.classList.remove("shared");
      els.stageCandidatesNote.textContent = "Elige 1 persona desde tu móvil.";
    } else {
      els.roundRequiredBadge.textContent = `👥 ¡Compartido! Elige ${requiredCount} personas`;
      els.roundRequiredBadge.classList.add("shared");
      els.stageCandidatesNote.innerHTML = `<strong>¡Compartido!</strong> Marca exactamente <strong>${requiredCount} personas</strong> desde tu móvil.`;
    }

    const typeLabels = {
      video: "🎬 Vídeo TikTok",
      collection: "📁 Carpeta de favoritos",
      sound: "🎵 Sonido guardado",
      location: "📍 Ubicación guardada",
    };
    els.roundTypeBadge.textContent = typeLabels[round.type] || "TikTok";

    updateVoteProgress(0, msg.totalConnected ?? countOnlinePlayers(state.connectedPlayers));

    // Ocultar pista previa o restaurar si ya estaba enviada
    if (round.hint && round.hint.label) {
      showHintBanner(round.hint.label, Boolean(round.hint.isMadrugada));
    } else {
      els.stageHintBanner.classList.add("hidden");
      els.stageHintBanner.textContent = "";
    }

    // Mostrar reproductor embebido o tarjeta visual según tipo + barra fija inferior derecha
    els.roundFloatingActions.classList.remove("hidden");
    els.stageOpenTiktok.classList.add("hidden");

    if (round.type === "video" && round.videoId) {
      els.stagePromptCard.classList.add("hidden");
      els.stageVideoContainer.classList.remove("hidden");
      els.stageVideoContainer.classList.toggle("superfav", Boolean(round.isSuperFavorite));

      const embedSrc = round.embedUrl || `https://www.tiktok.com/embed/v2/${round.videoId}`;
      const shareUrl = round.url || `https://www.tiktokv.com/share/video/${round.videoId}/`;
      els.stageOpenTiktok.href = shareUrl;
      els.stageOpenTiktok.textContent = "↗ Abrir en TikTok";
      els.stageOpenTiktok.classList.remove("hidden");
      watchVideoEmbed(round);
      els.stageTiktokIframe.src = embedSrc;
    } else {
      stopIframePlayback();
      els.stageVideoContainer.classList.add("hidden");
      els.stagePromptCard.classList.remove("hidden");
      els.stageSoundBars.classList.add("hidden");
      els.stagePromptLink.classList.add("hidden");

      if (round.type === "collection") {
        els.stagePromptIcon.textContent = "📁";
        els.stagePromptKicker.textContent = "¿Quién creó la carpeta de favoritos?";
        els.stagePromptText.textContent = `«${round.name || "Sin nombre"}»`;
      } else if (round.type === "location") {
        els.stagePromptIcon.textContent = "📍";
        els.stagePromptKicker.textContent = "¿Quién guardó esta ubicación?";
        els.stagePromptText.textContent = round.name || "Ubicación secreta";
      } else if (round.type === "sound") {
        els.stagePromptIcon.textContent = "🎵";
        els.stagePromptKicker.textContent = "¿Quién guardó este sonido?";
        els.stagePromptText.textContent = round.title || "Sonido de TikTok";
        els.stageSoundBars.classList.remove("hidden");
        if (round.url) {
          els.stagePromptLink.href = round.url;
          els.stagePromptLink.classList.remove("hidden");
          els.stageOpenTiktok.href = round.url;
          els.stageOpenTiktok.textContent = "↗ Abrir en TikTok";
          els.stageOpenTiktok.classList.remove("hidden");
        } else {
          // Sonido sin URL válida: sustituir automáticamente
          setTimeout(() => requestSkipBrokenItem(round.id, "sound_missing_url", true), 300);
        }
      }
    }

    // Lista lateral de amigos candidatos
    const candidates = msg.candidates || state.config.activePlayers || [];
    els.stageCandidatesList.innerHTML = candidates
      .map((name) => {
        const color = cfg.getColorForName(name);
        return `
          <div class="candidate-tag">
            <span class="player-avatar" style="background:${color}">${cfg.escapeHtml(cfg.getInitials(name))}</span>
            <span>${cfg.escapeHtml(cfg.formatPlayerName(name))}</span>
          </div>
        `;
      })
      .join("");

    startRoundTimer(round.startedAt, round.endsAt);
  }

  function updateVoteProgress(voted, total) {
    els.roundVotesPill.dataset.voted = String(voted);
    els.roundVotesPill.textContent = `${voted} / ${total} votos`;
  }

  function showHintBanner(label, isMadrugada) {
    els.stageHintBanner.textContent = label;
    els.stageHintBanner.classList.toggle("madrugada", Boolean(isMadrugada));
    els.stageHintBanner.classList.remove("hidden");
  }

  function startRoundTimer(startedAt, endsAt) {
    stopRoundTimer();
    const totalMs = Math.max(1000, endsAt - startedAt);

    function tick() {
      const now = Date.now();
      const remainingMs = Math.max(0, endsAt - now);
      const seconds = Math.ceil(remainingMs / 1000);
      const pct = Math.max(0, Math.min(100, (remainingMs / totalMs) * 100));

      els.roundTimerPill.textContent = `${seconds}s`;
      els.roundTimerBar.style.width = `${pct}%`;

      els.roundTimerPill.classList.toggle("warning", seconds <= 10 && seconds > 5);
      els.roundTimerPill.classList.toggle("danger", seconds <= 5);

      if (remainingMs <= 0) {
        stopRoundTimer();
      }
    }

    tick();
    state.timerInterval = setInterval(tick, 100);
  }

  // ---------- Renderizado de Revelación ----------
  function renderReveal(msg) {
    state.isLastRound = Boolean(msg.isLastRound);
    setPhaseView("reveal");

    const reveal = msg.reveal || {};
    els.revealRoundBadge.textContent = `Resultado Ronda ${msg.roundNumber} / ${msg.totalRounds}`;
    els.nextRoundBtn.textContent = state.isLastRound ? "Ver podio final 🏆" : "Siguiente ronda →";

    // Badges de contexto (Guardado / Me gusta / Superfavorito / Madrugada / Fecha)
    const metaBadges = [];
    if (reveal.isSuperFavorite) {
      metaBadges.push(`<span class="badge badge-gold">⭐ SUPERFAVORITO x2</span>`);
    } else if (Array.isArray(reveal.sources)) {
      if (reveal.sources.includes("favorite")) metaBadges.push(`<span class="badge badge-cyan">🔖 Guardado</span>`);
      if (reveal.sources.includes("like")) metaBadges.push(`<span class="badge badge-pink">❤️ Me gusta</span>`);
      if (reveal.sources.includes("collection")) metaBadges.push(`<span class="badge badge-cyan">📁 Carpeta</span>`);
      if (reveal.sources.includes("sound")) metaBadges.push(`<span class="badge badge-purple">🎵 Sonido</span>`);
      if (reveal.sources.includes("location")) metaBadges.push(`<span class="badge badge-green">📍 Ubicación</span>`);
    }
    if (reveal.isMadrugada) {
      metaBadges.push(`<span class="badge badge-purple">🌙 De madrugada${reveal.madrugadaTime ? ` (${reveal.madrugadaTime})` : ""}</span>`);
    }
    if (reveal.date) {
      metaBadges.push(`<span class="badge">📅 ${cfg.escapeHtml(cfg.formatDateShort(reveal.date))}</span>`);
    }
    els.revealMetaBadges.innerHTML = metaBadges.join("");

    // Dueños reales con detalle individual
    const owners = reveal.owners || [];
    const ownerDetails = reveal.ownerDetails || {};
    els.revealOwnersRow.innerHTML = owners
      .map((owner) => {
        const od = ownerDetails[owner] || {};
        const tags = [];
        if (od.isSuperFavorite || (od.liked && od.saved)) tags.push("⭐ Superfavorito");
        else {
          if (od.saved) tags.push("🔖 Guardado");
          if (od.liked) tags.push("❤️ Me gusta");
        }
        if (od.earliestDate) tags.push(cfg.formatDateShort(od.earliestDate));
        const color = cfg.getColorForName(owner);
        return `
          <div class="owner-big-badge" style="border-color:${color}">
            <span class="player-avatar" style="width:38px;height:38px;font-size:1rem;background:${color}">
              ${cfg.escapeHtml(cfg.getInitials(owner))}
            </span>
            <div>
              <div>${cfg.escapeHtml(cfg.formatPlayerName(owner))}</div>
              ${tags.length ? `<span class="owner-submeta">${cfg.escapeHtml(tags.join(" · "))}</span>` : ""}
            </div>
          </div>
        `;
      })
      .join("");

    // Referencia al elemento jugado (enlace por si quieren volver a verlo)
    if (reveal.url) {
      els.revealItemSummary.innerHTML = `<a href="${cfg.escapeHtml(reveal.url)}" target="_blank" rel="noopener noreferrer" style="color:var(--cyan);text-decoration:underline;">↗ Abrir este contenido en TikTok</a>`;
    } else if (reveal.name) {
      els.revealItemSummary.textContent = `Elemento: «${reveal.name}»`;
    } else {
      els.revealItemSummary.textContent = "";
    }

    // Resultados de cada jugador
    const results = msg.results || [];
    if (results.length === 0) {
      els.revealResultsList.innerHTML = `<div class="empty-players">No hubo jugadores conectados en esta ronda.</div>`;
    } else {
      els.revealResultsList.innerHTML = results
        .map((r) => {
          const icon = r.status === "exact" ? "✅" : r.status === "partial" ? "⚡" : "❌";
          const pickedText =
            r.selectedOwners && r.selectedOwners.length > 0
              ? `Votó: ${r.selectedOwners.map((name) => cfg.formatPlayerName(name)).join(", ")}`
              : "No votó a tiempo";
          const curStreak = Number(r.currentStreak ?? r.streak ?? 0);
          const streakBadge =
            curStreak >= 2
              ? ` <span class="badge badge-streak" title="Racha visual de ${curStreak} aciertos seguidos">🔥 ${curStreak}</span>`
              : "";
          const color = cfg.getColorForIndex(r.colorIndex);
          return `
            <div class="result-row ${cfg.escapeHtml(r.status)}">
              <div style="display:flex;align-items:center;gap:12px;min-width:0;">
                <span class="player-avatar" style="background:${color}">${cfg.escapeHtml(cfg.getInitials(r.name))}</span>
                <div style="min-width:0;">
                  <div style="font-weight:700;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <span>${icon} ${cfg.escapeHtml(cfg.formatPlayerName(r.name))}</span>${streakBadge}
                  </div>
                  <div class="result-picks">${cfg.escapeHtml(pickedText)}</div>
                </div>
              </div>
              <div class="result-pts ${r.pointsEarned > 0 ? "positive" : ""}">
                ${r.pointsEarned > 0 ? `+${cfg.formatNumber(r.pointsEarned)} pts` : "0 pts"}
              </div>
            </div>
          `;
        })
        .join("");
    }

    renderLeaderboard(els.revealLeaderboard, msg.leaderboard || []);
  }

  function renderLeaderboard(container, leaderboard) {
    if (!leaderboard || leaderboard.length === 0) {
      container.innerHTML = `<div class="empty-players">Sin puntuaciones todavía.</div>`;
      return;
    }
    const medals = ["🥇", "🥈", "🥉"];
    container.innerHTML = leaderboard
      .map((entry, idx) => {
        const rankStr = medals[idx] || `#${entry.rank}`;
        const color = cfg.getColorForIndex(entry.colorIndex);
        const curStreak = Number(entry.currentStreak ?? entry.streak ?? 0);
        const streakBadge =
          curStreak >= 2
            ? ` <span class="badge badge-streak" title="Racha de ${curStreak} aciertos seguidos">🔥 ${curStreak}</span>`
            : "";
        return `
          <div class="leaderboard-row ${idx === 0 ? "top-1" : ""}">
            <div style="display:flex;align-items:center;gap:10px;min-width:0;flex-wrap:wrap;">
              <span class="leaderboard-rank">${rankStr}</span>
              <span class="player-avatar" style="background:${color}">${cfg.escapeHtml(cfg.getInitials(entry.name))}</span>
              <span style="font-weight:700;">${cfg.escapeHtml(cfg.formatPlayerName(entry.name))}</span>${streakBadge}
            </div>
            <span class="leaderboard-score">${cfg.formatNumber(entry.score)} pts</span>
          </div>
        `;
      })
      .join("");
  }

  // ---------- Renderizado de Podio Final ----------
  function renderPodium(msg) {
    state.lastPodiumMsg = msg;
    state.batchNumber = msg.batchNumber || state.batchNumber || 1;
    state.playedCount = msg.playedCount ?? state.playedCount;
    updatePlayedPill();
    setPhaseView("podium");

    const leaderboard = msg.leaderboard || [];
    const remaining = msg.remainingPoolCount ?? 0;

    els.podiumBatchBadge.textContent = `🏆 Fin de la tanda #${state.batchNumber}`;
    els.podiumSessionMeta.textContent = `${state.playedCount || 0} ítems jugados en esta sesión · Quedan ${remaining} sin repetir con estos filtros`;

    // Pedestales orden visual: #2 (izq), #1 (centro), #3 (der)
    const top3 = [
      { entry: leaderboard[1], rank: 2, medal: "🥈" },
      { entry: leaderboard[0], rank: 1, medal: "🥇" },
      { entry: leaderboard[2], rank: 3, medal: "🥉" },
    ].filter((slot) => Boolean(slot.entry));

    if (top3.length === 0) {
      els.podiumPedestals.innerHTML = `<div class="empty-players" style="grid-column:1/-1;">No hay jugadores en la clasificación.</div>`;
    } else {
      els.podiumPedestals.innerHTML = top3
        .map(
          (slot) => `
          <div class="pedestal rank-${slot.rank}">
            <div class="pedestal-name">${cfg.escapeHtml(cfg.formatPlayerName(slot.entry.name))}</div>
            <div class="pedestal-score">${cfg.formatNumber(slot.entry.score)} pts</div>
            <div class="pedestal-block">${slot.medal}</div>
          </div>
        `
        )
        .join("");
    }

    // Premios / títulos absurdos de la partida
    const awardsList = Array.isArray(msg.awards) ? msg.awards : [];
    if (els.podiumAwardsSection) {
      els.podiumAwardsSection.classList.toggle("hidden", awardsList.length === 0);
    }
    els.podiumAwards.innerHTML = awardsList
      .map(
        (award, idx) => `
        <article class="award-card" data-award-id="${cfg.escapeHtml(award.id || "")}" style="animation-delay:${idx * 55}ms">
          <div class="award-card-top">
            <span class="award-card-icon" aria-hidden="true">${cfg.escapeHtml(award.icon || "🏅")}</span>
            <h3 class="award-card-title">${cfg.escapeHtml(award.title || "Premio")}</h3>
          </div>
          <div class="award-card-winner">${cfg.escapeHtml(award.winnerDisplay || "")}</div>
          <p class="award-card-stat">${cfg.escapeHtml(award.statText || award.description || "")}</p>
        </article>
      `
      )
      .join("");

    renderLeaderboard(els.podiumFullRanking, leaderboard);

    const totalDatasetSize =
      (state.dataset?.items?.length || 0) + (Array.isArray(state.dataset?.backupItems) ? state.dataset.backupItems.length : 0);
    const hasAnyUnplayedInDataset = remaining > 0 || totalDatasetSize > (state.playedCount || 0);

    if (hasAnyUnplayedInDataset) {
      els.continueBatchBtn.disabled = false;
      els.continueBatchBtn.textContent = "🔁 Seguir jugando (editar ajustes y añadir rondas)";
    } else {
      els.continueBatchBtn.disabled = true;
      els.continueBatchBtn.textContent = "✅ ¡Ya habéis jugado todos los ítems!";
    }
  }

  // ---------- Eventos UI ----------
  function bindEvents() {
    els.copyInviteBtn.addEventListener("click", async () => {
      if (!state.roomCode) return;
      const link = buildJoinLink(state.roomCode);
      try {
        await navigator.clipboard.writeText(link);
        cfg.showToast("¡Enlace de invitación copiado!", "success");
      } catch {
        cfg.showToast(`Enlace: ${link}`, "info", 5000);
      }
    });

    els.selectAllFriends.addEventListener("click", () => {
      els.friendsCheckboxList.querySelectorAll("input[type='checkbox']").forEach((cb) => {
        cb.checked = true;
        cb.closest(".friend-pill")?.classList.add("checked");
      });
      syncActivePlayersFromUI();
    });

    els.selectNoneFriends.addEventListener("click", () => {
      els.friendsCheckboxList.querySelectorAll("input[type='checkbox']").forEach((cb) => {
        cb.checked = false;
        cb.closest(".friend-pill")?.classList.remove("checked");
      });
      syncActivePlayersFromUI();
    });

    els.roundsSegmented.addEventListener("click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      state.config.roundsPerBatch = Number(btn.dataset.value);
      applyConfigToControls(state.config);
      sendConfigUpdate();
    });

    els.durationSegmented.addEventListener("click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      state.config.roundDuration = Number(btn.dataset.value);
      applyConfigToControls(state.config);
      sendConfigUpdate();
    });

    els.yearFilterSelect.addEventListener("change", () => {
      state.config.yearFilter = els.yearFilterSelect.value;
      recomputeLocalPoolPreview();
      sendConfigUpdate();
    });

    const toggleMap = [
      [els.toggleLiked, "includeLikedVideos"],
      [els.toggleSaved, "includeSavedVideos"],
      [els.toggleCollections, "includeCollections"],
      [els.toggleSounds, "includeSounds"],
      [els.toggleLocations, "includeLocations"],
      [els.toggleSuperfavs, "includeSuperFavorites"],
      [els.toggleMadrugada, "madrugadaOnly"],
    ];
    for (const [inputEl, key] of toggleMap) {
      inputEl.addEventListener("change", () => {
        state.config[key] = inputEl.checked;
        recomputeLocalPoolPreview();
        sendConfigUpdate();
      });
    }

    const mixInputs = [
      [els.mixLikedPct, "mixLikedPct"],
      [els.mixSavedPct, "mixSavedPct"],
      [els.mixSpecialPct, "mixSpecialPct"],
    ];
    for (const [inputEl, key] of mixInputs) {
      inputEl.addEventListener("change", () => {
        const v = Math.max(0, Math.min(100, Math.round(Number(inputEl.value) || 0)));
        inputEl.value = String(v);
        state.config[key] = v;
        sendConfigUpdate();
      });
    }

    els.presetMixDefault.addEventListener("click", () => {
      state.config.includeLikedVideos = true;
      state.config.includeSavedVideos = true;
      state.config.includeCollections = true;
      state.config.includeSounds = true;
      state.config.includeLocations = true;
      state.config.mixLikedPct = 70;
      state.config.mixSavedPct = 20;
      state.config.mixSpecialPct = 10;
      applyConfigToControls(state.config);
      recomputeLocalPoolPreview();
      sendConfigUpdate();
    });

    els.presetOnlyVideos.addEventListener("click", () => {
      state.config.includeLikedVideos = true;
      state.config.includeSavedVideos = true;
      state.config.includeCollections = false;
      state.config.includeSounds = false;
      state.config.includeLocations = false;
      state.config.mixLikedPct = 75;
      state.config.mixSavedPct = 25;
      state.config.mixSpecialPct = 0;
      applyConfigToControls(state.config);
      recomputeLocalPoolPreview();
      sendConfigUpdate();
    });

    els.backToPodiumBtn.addEventListener("click", () => {
      exitNextBatchConfigMode(true);
    });

    els.startGameBtn.addEventListener("click", () => {
      if (countOnlinePlayers(state.connectedPlayers) === 0) {
        cfg.showToast("Iniciando sin jugadores móviles conectados (modo prueba).", "info");
      }
      if (state.isConfiguringNextBatch) {
        sendWs({
          type: "NEXT_BATCH",
          config: state.config,
          resetScores: Boolean(els.lobbyResetScores.checked),
          roundsPerBatch: state.config.roundsPerBatch,
        });
      } else {
        sendWs({ type: "START_GAME" });
      }
    });

    els.skipRevealBtn.addEventListener("click", () => {
      sendWs({ type: "SKIP_TO_REVEAL" });
    });

    // Abrir en TikTok (respaldo) NO marca el vídeo como roto; además cancela el timeout automático
    els.stageOpenTiktok.addEventListener("click", () => {
      clearMediaWatch();
      state.consecutiveAutoSkips = 0;
    });

    els.stagePromptLink.addEventListener("click", () => {
      clearMediaWatch();
      state.consecutiveAutoSkips = 0;
    });

    // Botón fijo inferior derecho "⏭️ Falló / Saltar" para vídeos, sonidos o ítems rotos
    els.stageSkipBrokenVideo.addEventListener("click", () => {
      if (state.currentRound) {
        const reason =
          state.currentRound.type === "sound"
            ? "manual_sound_unavailable"
            : state.currentRound.type === "video"
              ? "manual_video_unavailable"
              : "manual_item_skip";
        requestSkipBrokenItem(state.currentRound.id, reason, false);
      }
    });

    window.addEventListener("message", handleTikTokPostMessage);

    els.nextRoundBtn.addEventListener("click", () => {
      sendWs({ type: "NEXT_ROUND" });
    });

    els.continueBatchBtn.addEventListener("click", () => {
      enterNextBatchConfigMode();
    });

    els.endGameBtn.addEventListener("click", () => {
      sendWs({ type: "END_GAME" });
    });

    els.newRoomBtn.addEventListener("click", () => {
      sessionStorage.removeItem(SESSION_ROOM_KEY);
      sessionStorage.removeItem(SESSION_TOKEN_KEY);
      state.playedCount = 0;
      state.batchNumber = 0;
      state.isConfiguringNextBatch = false;
      state.lastPodiumMsg = null;
      els.lobbyResetScores.checked = false;
      updatePlayedPill();
      setPhaseView("lobby");
      createOrResumeRoom(true);
    });

    els.retryBtn.addEventListener("click", () => {
      createOrResumeRoom(false);
    });

    // Atajo de teclado TV/PC: Enter o Espacio en Revelación -> siguiente ronda
    document.addEventListener("keydown", (e) => {
      if (state.phase === "reveal" && (e.key === "Enter" || e.key === " ")) {
        if (document.activeElement?.tagName !== "INPUT") {
          e.preventDefault();
          sendWs({ type: "NEXT_ROUND" });
        }
      }
    });

    // Modal Worker
    const openWorkerModal = () => {
      els.workerUrlInput.value = cfg.getWorkerBaseUrl();
      els.workerModal.classList.remove("hidden");
    };
    els.serverBtn.addEventListener("click", openWorkerModal);
    els.configWorkerBtn.addEventListener("click", openWorkerModal);
    els.workerCancelBtn.addEventListener("click", () => els.workerModal.classList.add("hidden"));
    els.workerModal.addEventListener("click", (e) => {
      if (e.target === els.workerModal) els.workerModal.classList.add("hidden");
    });
    els.workerSaveBtn.addEventListener("click", () => {
      cfg.setWorkerBaseUrl(els.workerUrlInput.value);
      els.workerModal.classList.add("hidden");
      createOrResumeRoom(true);
    });
  }

  // ---------- Arranque ----------
  async function init() {
    bindEvents();
    await loadLocalDataset();
    await createOrResumeRoom(false);
  }

  init();
})();
