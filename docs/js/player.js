/**
 * PabloTok — Lógica del Mando Jugador (Móvil)
 * Soporta unión rápida, reconexión automática, votación multiselección y feedback en tiempo real.
 */
(function () {
  const cfg = window.PabloTokConfig;
  const SESSION_KEY = "pablotok_player_session";

  const state = {
    roomCode: "",
    playerName: "",
    playerId: "",
    ws: null,
    manualClose: false,
    reconnectTimer: null,
    reconnectAttempts: 0,
    heartbeatTimer: null,
    timerInterval: null,
    phase: "join",
    currentRoundId: null,
    requiredCount: 1,
    candidates: [],
    selectedOwners: new Set(),
    voteLocked: false,
    score: 0,
    currentStreak: 0,
    maxStreak: 0,
  };

  const els = {
    nameBadge: document.getElementById("player-name-badge"),
    streakBadge: document.getElementById("player-streak-badge"),
    roomBadge: document.getElementById("player-room-badge"),
    scoreBadge: document.getElementById("player-score-badge"),
    reconnectBanner: document.getElementById("player-reconnect-banner"),
    reconnectText: document.getElementById("player-reconnect-text"),

    // Vistas
    viewJoin: document.getElementById("pview-join"),
    viewLobby: document.getElementById("pview-lobby"),
    viewVote: document.getElementById("pview-vote"),
    viewFeedback: document.getElementById("pview-feedback"),
    viewPodium: document.getElementById("pview-podium"),

    // Join
    joinForm: document.getElementById("player-join-form"),
    roomInput: document.getElementById("p-room-input"),
    nameInput: document.getElementById("p-name-input"),
    joinSubmit: document.getElementById("p-join-submit"),

    // Lobby
    lobbyGreeting: document.getElementById("p-lobby-greeting"),
    lobbyPlayers: document.getElementById("p-lobby-players"),
    leaveBtn: document.getElementById("p-leave-btn"),

    // Vote
    roundBadge: document.getElementById("p-round-badge"),
    superfavBadge: document.getElementById("p-superfav-badge"),
    timerText: document.getElementById("p-timer-text"),
    timerBar: document.getElementById("p-timer-bar"),
    voteQuestion: document.getElementById("p-vote-question"),
    voteHint: document.getElementById("p-vote-hint"),
    requiredBanner: document.getElementById("p-required-banner"),
    requiredText: document.getElementById("p-required-text"),
    requiredProgress: document.getElementById("p-required-progress"),
    voteGridWrapper: document.getElementById("p-vote-grid-wrapper"),
    voteGrid: document.getElementById("p-vote-grid"),
    selectionSummary: document.getElementById("p-selection-summary"),
    confirmVoteBtn: document.getElementById("p-confirm-vote-btn"),
    voteLocked: document.getElementById("p-vote-locked"),
    lockedPicks: document.getElementById("p-locked-picks"),

    // Feedback
    feedbackBanner: document.getElementById("p-feedback-banner"),
    feedbackEmoji: document.getElementById("p-feedback-emoji"),
    feedbackTitle: document.getElementById("p-feedback-title"),
    feedbackPoints: document.getElementById("p-feedback-points"),
    feedbackBreakdown: document.getElementById("p-feedback-breakdown"),
    feedbackStreak: document.getElementById("p-feedback-streak"),
    feedbackOwners: document.getElementById("p-feedback-owners"),
    feedbackRank: document.getElementById("p-feedback-rank"),
    feedbackTotal: document.getElementById("p-feedback-total"),

    // Podium
    podiumMedal: document.getElementById("p-podium-medal"),
    podiumTitle: document.getElementById("p-podium-title"),
    podiumScore: document.getElementById("p-podium-score"),
    podiumAwards: document.getElementById("p-podium-awards"),
    podiumSubtitle: document.getElementById("p-podium-subtitle"),
    podiumHomeBtn: document.getElementById("p-podium-home-btn"),
  };

  function vibrate(ms = 14) {
    try {
      if (navigator.vibrate) navigator.vibrate(ms);
    } catch {
      // No soportado
    }
  }

  function saveSession() {
    try {
      sessionStorage.setItem(
        SESSION_KEY,
        JSON.stringify({
          roomCode: state.roomCode,
          playerName: state.playerName,
          playerId: state.playerId,
        })
      );
    } catch {
      // noop
    }
  }

  function clearSession() {
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {
      // noop
    }
  }

  function loadSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function stopTimer() {
    if (state.timerInterval) {
      clearInterval(state.timerInterval);
      state.timerInterval = null;
    }
  }

  function setView(viewName) {
    state.phase = viewName;
    els.viewJoin.classList.toggle("hidden", viewName !== "join");
    els.viewLobby.classList.toggle("hidden", viewName !== "lobby");
    els.viewVote.classList.toggle("hidden", viewName !== "vote");
    els.viewFeedback.classList.toggle("hidden", viewName !== "feedback");
    els.viewPodium.classList.toggle("hidden", viewName !== "podium");

    if (viewName !== "vote") {
      stopTimer();
    }
  }

  function updateHeaderBadges() {
    const inRoom = Boolean(state.roomCode && state.phase !== "join");
    els.nameBadge.textContent = state.playerName ? cfg.formatPlayerName(state.playerName) : "";
    els.nameBadge.classList.toggle("hidden", !inRoom || !state.playerName);
    const showStreak = inRoom && state.currentStreak >= 2;
    els.streakBadge.textContent = `🔥 ${state.currentStreak}`;
    els.streakBadge.title = `Racha visual de ${state.currentStreak} aciertos seguidos`;
    els.streakBadge.classList.toggle("hidden", !showStreak);
    els.roomBadge.textContent = state.roomCode || "----";
    els.roomBadge.classList.toggle("hidden", !inRoom);
    els.scoreBadge.textContent = `${cfg.formatNumber(state.score)} pts`;
    els.scoreBadge.classList.toggle("hidden", !inRoom);
  }

  function sendWs(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  // ---------- Conexión WebSocket ----------
  async function joinRoom(roomCode, playerName, existingPlayerId = "") {
    const cleanCode = roomCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    const cleanName = playerName.trim().replace(/\s+/g, " ").slice(0, 24);
    if (cleanCode.length < 3 || !cleanName) {
      cfg.showToast("Introduce un código de sala válido y tu nombre.", "error");
      return;
    }

    els.joinSubmit.disabled = true;
    els.joinSubmit.textContent = "Conectando…";

    // Verificar previamente que la sala existe para dar un error claro al móvil
    try {
      const base = cfg.getWorkerBaseUrl();
      const infoRes = await fetch(`${base}/room/${cleanCode}/info`);
      if (infoRes.ok) {
        const info = await infoRes.json();
        if (!info.exists) {
          els.joinSubmit.disabled = false;
          els.joinSubmit.textContent = "Entrar a la sala";
          cfg.showToast(`No existe ninguna sala activa con el código "${cleanCode}".`, "error");
          return;
        }
      }
    } catch {
      els.joinSubmit.disabled = false;
      els.joinSubmit.textContent = "Entrar a la sala";
      cfg.showToast("No se puede contactar con el servidor de PabloTok.", "error");
      return;
    }

    state.roomCode = cleanCode;
    state.playerName = cleanName;
    state.playerId = existingPlayerId || state.playerId || "";
    connectPlayerWebSocket();
  }

  function connectPlayerWebSocket() {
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
      role: "player",
      name: state.playerName,
    });
    if (state.playerId) qs.set("playerId", state.playerId);

    const wsUrl = cfg.getWsUrl(`/ws?${qs.toString()}`);
    state.manualClose = false;

    const ws = new WebSocket(wsUrl);
    state.ws = ws;

    ws.addEventListener("open", () => {
      state.reconnectAttempts = 0;
      els.reconnectBanner.classList.add("hidden");
      els.joinSubmit.disabled = false;
      els.joinSubmit.textContent = "Entrar a la sala";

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

    ws.addEventListener("close", (event) => {
      clearInterval(state.heartbeatTimer);
      els.joinSubmit.disabled = false;
      els.joinSubmit.textContent = "Entrar a la sala";

      if (state.manualClose || event.code === 4001) return;

      // Si cerró antes de recibir ROOM_STATE (ej. nombre duplicado o sala cerrada)
      if (state.phase === "join") {
        cfg.showToast("No se pudo entrar en la sala (código inválido o nombre en uso).", "error");
        return;
      }

      els.reconnectText.textContent = "Conexión perdida · Reconectando con la sala…";
      els.reconnectBanner.classList.remove("hidden");
      const delay = Math.min(7000, 1000 * Math.pow(1.5, state.reconnectAttempts++));
      state.reconnectTimer = setTimeout(() => {
        connectPlayerWebSocket();
      }, delay);
    });

    ws.addEventListener("error", () => {
      // El evento close gestiona la reconexión o feedback
    });
  }

  // ---------- Manejo de eventos del servidor ----------
  function handleServerMessage(msg) {
    switch (msg.type) {
      case "PONG":
        return;

      case "ROOM_STATE": {
        if (msg.playerId) state.playerId = msg.playerId;
        if (msg.playerName) state.playerName = msg.playerName;
        if (msg.roomCode) state.roomCode = msg.roomCode;
        saveSession();

        // Sincronizar puntuación y racha propia desde el leaderboard / snapshot
        const me = (msg.leaderboard || []).find((p) => p.id === state.playerId);
        if (me) {
          state.score = me.score;
          state.currentStreak = Number(me.currentStreak ?? me.streak ?? 0);
          state.maxStreak = Number(me.maxStreak ?? 0);
        }
        if (typeof msg.currentStreak === "number") state.currentStreak = msg.currentStreak;
        if (typeof msg.maxStreak === "number") state.maxStreak = msg.maxStreak;

        els.lobbyGreeting.textContent = `¡Hola, ${cfg.formatPlayerName(state.playerName)}!`;
        renderLobbyPlayers(msg.connectedPlayers || []);

        if (msg.phase === "round" && msg.round) {
          renderVoteScreen({
            roundNumber: msg.roundNumber,
            totalRounds: msg.totalRounds,
            requiredCount: msg.requiredCount ?? msg.round.requiredCount,
            round: msg.round,
            candidates: msg.candidates || [],
            myVote: msg.myVote || null,
          });
        } else if (msg.phase === "reveal" && msg.personal) {
          renderFeedback(msg);
        } else if (msg.phase === "podium") {
          renderPodium(msg);
        } else {
          setView("lobby");
        }
        updateHeaderBadges();
        return;
      }

      case "PLAYERS_UPDATED": {
        const players = msg.connectedPlayers || [];
        const me = players.find((p) => p.id === state.playerId);
        if (me) {
          if (typeof me.score === "number") state.score = me.score;
          if (typeof me.currentStreak === "number") state.currentStreak = me.currentStreak;
          if (typeof me.maxStreak === "number") state.maxStreak = me.maxStreak;
          updateHeaderBadges();
        }
        renderLobbyPlayers(players);
        return;
      }

      case "NEW_ROUND":
      case "ROUND_START": {
        vibrate(25);
        renderVoteScreen({
          roundNumber: msg.roundNumber,
          totalRounds: msg.totalRounds,
          requiredCount: msg.requiredCount ?? msg.round?.requiredCount,
          round: msg.round,
          candidates: msg.candidates || [],
          myVote: null,
        });
        updateHeaderBadges();
        return;
      }

      case "ROUND_REPLACED": {
        vibrate(20);
        renderVoteScreen({
          roundNumber: msg.roundNumber,
          totalRounds: msg.totalRounds,
          requiredCount: msg.requiredCount ?? msg.round?.requiredCount,
          round: msg.round,
          candidates: msg.candidates || [],
          myVote: null,
        });
        updateHeaderBadges();
        cfg.showToast("🔄 Contenido no disponible — sustituido por otro en esta ronda.", "info", 3200);
        return;
      }

      case "ROUND_HINT": {
        if (msg.hint && msg.hint.label) {
          els.voteHint.textContent = msg.hint.label;
          els.voteHint.classList.toggle("madrugada", Boolean(msg.hint.isMadrugada));
          els.voteHint.classList.remove("hidden");
        }
        return;
      }

      case "VOTE_ACK": {
        lockVoteView(msg.selectedOwners || [...state.selectedOwners]);
        return;
      }

      case "ROUND_REVEAL": {
        vibrate(30);
        renderFeedback(msg);
        updateHeaderBadges();
        return;
      }

      case "PODIUM": {
        vibrate(40);
        renderPodium(msg);
        updateHeaderBadges();
        return;
      }

      case "GAME_ENDED": {
        clearSession();
        state.manualClose = true;
        state.currentStreak = 0;
        state.maxStreak = 0;
        try {
          state.ws?.close();
        } catch {
          // noop
        }
        setView("podium");
        els.podiumMedal.textContent = "👋";
        els.podiumTitle.textContent = "Partida finalizada";
        els.podiumScore.textContent = `${cfg.formatNumber(state.score)} pts`;
        els.podiumAwards.innerHTML = "";
        els.podiumAwards.classList.add("hidden");
        els.podiumSubtitle.textContent = msg.reason || "El anfitrión ha cerrado la sala.";
        els.podiumHomeBtn.classList.remove("hidden");
        updateHeaderBadges();
        return;
      }

      case "ERROR": {
        cfg.showToast(msg.message || "Error al procesar la acción.", "error");
        return;
      }
    }
  }

  function renderLobbyPlayers(players) {
    const online = (players || []).filter((p) => p.connected);
    els.lobbyPlayers.innerHTML = online
      .map((p) => {
        const color = cfg.getColorForIndex(p.colorIndex);
        const isMe = p.id === state.playerId;
        return `
          <div class="player-chip" style="${isMe ? `border-color:${color}` : ""}">
            <span class="player-avatar" style="background:${color}">${cfg.escapeHtml(cfg.getInitials(p.name))}</span>
            <span>${cfg.escapeHtml(cfg.formatPlayerName(p.name))}${isMe ? " (tú)" : ""}</span>
          </div>
        `;
      })
      .join("");
  }

  // ---------- Pantalla de votación adaptativa (única o múltiple limitada) ----------
  function renderVoteScreen({ roundNumber, totalRounds, requiredCount, round, candidates, myVote }) {
    setView("vote");
    state.currentRoundId = round?.id || null;
    state.candidates = Array.isArray(candidates) ? candidates : [];
    const rawRequired = Math.max(1, Number(requiredCount ?? round?.requiredCount ?? 1) || 1);
    state.requiredCount = state.candidates.length > 0 ? Math.min(rawRequired, state.candidates.length) : rawRequired;

    const initialPicks = Array.isArray(myVote) ? myVote.slice(0, state.requiredCount) : [];
    state.selectedOwners = new Set(initialPicks);
    state.voteLocked = initialPicks.length > 0;

    els.roundBadge.textContent = `Ronda ${roundNumber} / ${totalRounds}`;
    els.superfavBadge.classList.toggle("hidden", !round.isSuperFavorite);

    const questionByType = {
      video: "¿De quién es este TikTok?",
      collection: `¿Quién creó la carpeta «${round.name || ""}»?`,
      sound: "¿Quién guardó este sonido?",
      location: `¿Quién guardó «${round.name || ""}»?`,
    };
    els.voteQuestion.textContent = questionByType[round.type] || "¿De quién es esto?";

    if (round.hint && round.hint.label) {
      els.voteHint.textContent = round.hint.label;
      els.voteHint.classList.toggle("madrugada", Boolean(round.hint.isMadrugada));
      els.voteHint.classList.remove("hidden");
    } else {
      els.voteHint.classList.add("hidden");
      els.voteHint.textContent = "";
    }

    // Construir cuadrícula adaptable (soporta 3, 5, 8 o más amigos)
    els.voteGrid.style.gridTemplateColumns =
      state.candidates.length >= 9 ? "repeat(3, minmax(0, 1fr))" : "repeat(2, minmax(0, 1fr))";

    els.voteGrid.innerHTML = state.candidates
      .map((friend) => {
        const color = cfg.getColorForName(friend);
        const isSelected = state.selectedOwners.has(friend);
        return `
          <button
            type="button"
            class="vote-option-btn ${isSelected ? "selected" : ""}"
            data-owner="${cfg.escapeHtml(friend)}"
            aria-pressed="${isSelected ? "true" : "false"}"
          >
            <span class="opt-check">✓</span>
            <span class="opt-avatar" style="background:${color}">${cfg.escapeHtml(cfg.getInitials(friend))}</span>
            <span>${cfg.escapeHtml(cfg.formatPlayerName(friend))}</span>
          </button>
        `;
      })
      .join("");

    els.voteGrid.querySelectorAll(".vote-option-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (state.voteLocked) return;
        const owner = btn.dataset.owner;

        if (state.requiredCount === 1) {
          // Modo selección única (comportamiento tipo radio button)
          if (state.selectedOwners.has(owner)) {
            state.selectedOwners.delete(owner);
          } else {
            state.selectedOwners.clear();
            state.selectedOwners.add(owner);
          }
          vibrate(12);
          updateSelectionUI();
          return;
        }

        // Modo selección múltiple limitada a requiredCount
        if (state.selectedOwners.has(owner)) {
          state.selectedOwners.delete(owner);
          vibrate(10);
          updateSelectionUI();
          return;
        }

        if (state.selectedOwners.size >= state.requiredCount) {
          vibrate(20);
          cfg.showToast(
            `Máximo ${state.requiredCount} personas en esta ronda. Desmarca una para cambiar.`,
            "info",
            2200
          );
          return;
        }

        state.selectedOwners.add(owner);
        vibrate(12);
        updateSelectionUI();
      });
    });

    if (state.voteLocked) {
      updateSelectionUI();
      lockVoteView([...state.selectedOwners]);
    } else {
      els.voteGridWrapper.classList.remove("hidden");
      els.voteLocked.classList.add("hidden");
      updateSelectionUI();
    }

    startVoteTimer(round.startedAt, round.endsAt);
  }

  function updateSelectionUI() {
    const selected = [...state.selectedOwners];
    const req = Math.max(1, state.requiredCount || 1);
    const count = selected.length;
    const isComplete = count === req;
    const reachedCap = req >= 2 && count >= req;

    // Sincronizar estado visual de todos los botones de la cuadrícula
    els.voteGrid.querySelectorAll(".vote-option-btn").forEach((btn) => {
      const owner = btn.dataset.owner;
      const isSelected = state.selectedOwners.has(owner);
      const isCapped = reachedCap && !isSelected;
      btn.classList.toggle("selected", isSelected);
      btn.classList.toggle("capped", isCapped);
      btn.setAttribute("aria-pressed", isSelected ? "true" : "false");
      btn.setAttribute("aria-disabled", isCapped ? "true" : "false");
    });

    // Actualizar banner superior de instrucción y progreso en vivo
    if (req === 1) {
      els.requiredText.textContent = "👤 Elige 1 persona";
      els.requiredProgress.textContent = `${count} / 1`;
      els.requiredBanner.classList.remove("shared");
    } else {
      els.requiredText.textContent = `👥 ¡TikTok compartido! Elige ${req} personas`;
      els.requiredProgress.textContent = `Seleccionados: ${count} / ${req}`;
      els.requiredBanner.classList.add("shared");
    }
    els.requiredBanner.classList.toggle("ready", isComplete);

    // Botón Confirmar voto y resumen inferior
    els.confirmVoteBtn.disabled = !isComplete;
    if (req === 1) {
      els.confirmVoteBtn.textContent = "Confirmar voto";
      els.selectionSummary.textContent =
        count === 0 ? "Elige 1 persona para votar" : `Seleccionado: ${cfg.formatPlayerName(selected[0])}`;
    } else {
      const missing = Math.max(0, req - count);
      const formattedSelected = selected.map((name) => cfg.formatPlayerName(name)).join(", ");
      if (missing > 0) {
        els.confirmVoteBtn.textContent = `Elige ${missing} más`;
        els.selectionSummary.textContent =
          count === 0
            ? `Seleccionados: 0 / ${req}`
            : `Seleccionados (${count}/${req}): ${formattedSelected}`;
      } else {
        els.confirmVoteBtn.textContent = `Confirmar voto (${req}/${req})`;
        els.selectionSummary.textContent = `Listo: ${formattedSelected}`;
      }
    }
  }

  function lockVoteView(picks) {
    state.voteLocked = true;
    els.voteGridWrapper.classList.add("hidden");
    els.voteLocked.classList.remove("hidden");
    els.lockedPicks.innerHTML = picks
      .map((name) => {
        const color = cfg.getColorForName(name);
        return `
          <span class="badge" style="border-color:${color};padding:8px 14px;font-size:0.95rem;">
            ${cfg.escapeHtml(cfg.formatPlayerName(name))}
          </span>
        `;
      })
      .join("");
  }

  function startVoteTimer(startedAt, endsAt) {
    stopTimer();
    const totalMs = Math.max(1000, endsAt - startedAt);

    function tick() {
      const remainingMs = Math.max(0, endsAt - Date.now());
      const seconds = Math.ceil(remainingMs / 1000);
      const pct = Math.max(0, Math.min(100, (remainingMs / totalMs) * 100));
      els.timerText.textContent = `${seconds}s`;
      els.timerBar.style.width = `${pct}%`;
      els.timerText.style.color = seconds <= 5 ? "var(--pink)" : seconds <= 10 ? "var(--amber)" : "var(--text)";
      if (remainingMs <= 0) stopTimer();
    }

    tick();
    state.timerInterval = setInterval(tick, 100);
  }

  // ---------- Feedback inmediato tras la ronda ----------
  function renderFeedback(msg) {
    setView("feedback");
    const p = msg.personal || {
      status: "missed",
      pointsEarned: 0,
      basePoints: 0,
      speedBonus: 0,
      multiplier: 1,
      wrongPicks: [],
      missedPicks: [],
      totalScore: state.score,
      rank: "-",
      totalPlayers: (msg.leaderboard || []).length,
      currentStreak: 0,
      maxStreak: state.maxStreak,
      streak: 0,
    };

    state.score = p.totalScore ?? state.score;
    const curStreak = Number(p.currentStreak ?? p.streak ?? 0);
    state.currentStreak = curStreak;
    if (typeof p.maxStreak === "number") {
      state.maxStreak = p.maxStreak;
    } else if (curStreak > state.maxStreak) {
      state.maxStreak = curStreak;
    }

    els.feedbackBanner.className = `feedback-banner ${p.status}`;
    if (p.status === "exact") {
      els.feedbackEmoji.textContent = p.multiplier > 1 ? "🌟" : "🎯";
      els.feedbackTitle.textContent = "¡CLAVADO!";
      els.feedbackPoints.textContent = `+${cfg.formatNumber(p.pointsEarned)} pts`;
      const x2 = p.multiplier > 1 ? ` ×2 Superfavorito` : "";
      els.feedbackBreakdown.textContent = `${p.basePoints} base + ${p.speedBonus} velocidad${x2}`;
    } else if (p.status === "partial") {
      els.feedbackEmoji.textContent = "⚡";
      els.feedbackTitle.textContent = "¡Acierto parcial!";
      els.feedbackPoints.textContent = `+${cfg.formatNumber(p.pointsEarned)} pts`;
      const missedNote = p.missedPicks?.length
        ? ` · Te faltó: ${p.missedPicks.map((n) => cfg.formatPlayerName(n)).join(", ")}`
        : "";
      els.feedbackBreakdown.textContent = `Sin fallos${p.multiplier > 1 ? " (×2)" : ""}${missedNote}`;
    } else if (p.status === "wrong") {
      els.feedbackEmoji.textContent = "💀";
      els.feedbackTitle.textContent = "¡Fallaste!";
      els.feedbackPoints.textContent = "0 pts";
      els.feedbackBreakdown.textContent =
        p.wrongPicks?.length > 0
          ? `Marcaste erróneamente a: ${p.wrongPicks.map((n) => cfg.formatPlayerName(n)).join(", ")}`
          : "Selección incorrecta";
    } else {
      els.feedbackEmoji.textContent = "⏱️";
      els.feedbackTitle.textContent = "¡Sin tiempo!";
      els.feedbackPoints.textContent = "0 pts";
      els.feedbackBreakdown.textContent = "No confirmaste tu voto a tiempo";
    }

    if (curStreak >= 2) {
      els.feedbackStreak.textContent = `🔥 Racha de ${curStreak} seguidas`;
      els.feedbackStreak.classList.remove("hidden");
    } else {
      els.feedbackStreak.textContent = "";
      els.feedbackStreak.classList.add("hidden");
    }

    const trueOwners = (msg.reveal && msg.reveal.owners) || [];
    els.feedbackOwners.innerHTML = trueOwners
      .map((owner) => {
        const color = cfg.getColorForName(owner);
        return `<span class="badge" style="border-color:${color};padding:8px 14px;font-size:0.95rem;">${cfg.escapeHtml(cfg.formatPlayerName(owner))}</span>`;
      })
      .join("");

    els.feedbackRank.textContent = `#${p.rank} de ${p.totalPlayers}`;
    els.feedbackTotal.textContent = `${cfg.formatNumber(state.score)} pts`;
  }

  // ---------- Podio final en móvil ----------
  function renderPodium(msg) {
    setView("podium");
    const leaderboard = msg.leaderboard || [];
    const me = leaderboard.find((entry) => entry.id === state.playerId);
    const rank = me ? me.rank : "-";
    const total = leaderboard.length;
    if (me) {
      state.score = me.score;
      state.currentStreak = Number(me.currentStreak ?? me.streak ?? state.currentStreak ?? 0);
      state.maxStreak = Number(me.maxStreak ?? state.maxStreak ?? 0);
    }

    const medals = { 1: "🥇", 2: "🥈", 3: "🥉" };
    els.podiumMedal.textContent = medals[rank] || "🎉";
    els.podiumTitle.textContent =
      rank === 1 ? "¡GANADOR DE PABLOTOK!" : rank === "-" ? "¡Fin de la tanda!" : `Has quedado #${rank} de ${total}`;
    els.podiumScore.textContent = `${cfg.formatNumber(state.score)} pts`;

    // Mostrar los premios ganados por este jugador en concreto
    const allAwards = Array.isArray(msg.awards) ? msg.awards : [];
    const myNorm = cfg.normalizePlayerKey(state.playerName);
    const myAwards = allAwards.filter((award) => {
      const byId = Array.isArray(award.winnerIds) && state.playerId && award.winnerIds.includes(state.playerId);
      const byName =
        Array.isArray(award.winnerNames) &&
        myNorm &&
        award.winnerNames.some((n) => cfg.normalizePlayerKey(n) === myNorm);
      return byId || byName;
    });

    if (myAwards.length > 0) {
      els.podiumAwards.innerHTML =
        `<div class="mobile-awards-heading">🏅 ${myAwards.length === 1 ? "Tu premio en esta partida" : "Tus premios en esta partida"}</div>` +
        myAwards
          .map((award) => {
            const detailText =
              Array.isArray(award.winnerNames) && award.winnerNames.length > 1
                ? award.description || `${award.winnerDisplay} — ${award.statText}`
                : award.statText || award.description || "";
            return `
            <div class="mobile-award-card" data-award-id="${cfg.escapeHtml(award.id || "")}">
              <div class="mobile-award-top">
                <span class="mobile-award-icon" aria-hidden="true">${cfg.escapeHtml(award.icon || "🏅")}</span>
                <strong class="mobile-award-title">${cfg.escapeHtml(award.title || "Premio")}</strong>
              </div>
              <div class="mobile-award-stat">${cfg.escapeHtml(detailText)}</div>
            </div>
          `;
          })
          .join("");
      els.podiumAwards.classList.remove("hidden");
    } else {
      els.podiumAwards.innerHTML = "";
      els.podiumAwards.classList.add("hidden");
    }

    els.podiumSubtitle.textContent =
      msg.remainingPoolCount > 0
        ? "¡Mira el podio en la TV! Esperando si el anfitrión lanza otra tanda sin repetir…"
        : "¡Habéis jugado todos los TikToks disponibles!";
    els.podiumHomeBtn.classList.add("hidden");
  }

  // ---------- Eventos UI ----------
  function bindEvents() {
    els.roomInput.addEventListener("input", () => {
      els.roomInput.value = els.roomInput.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
    });

    els.joinForm.addEventListener("submit", (e) => {
      e.preventDefault();
      joinRoom(els.roomInput.value, els.nameInput.value);
    });

    els.confirmVoteBtn.addEventListener("click", () => {
      if (state.voteLocked || state.selectedOwners.size !== state.requiredCount) return;
      vibrate(25);
      const selectedOwners = [...state.selectedOwners].slice(0, state.requiredCount);
      const sent = sendWs({
        type: "SUBMIT_VOTE",
        roundId: state.currentRoundId,
        selectedOwners,
      });
      if (sent) {
        lockVoteView(selectedOwners);
      } else {
        cfg.showToast("Sin conexión con la sala. Reintentando…", "error");
      }
    });

    els.leaveBtn.addEventListener("click", () => {
      clearSession();
      state.manualClose = true;
      try {
        state.ws?.close();
      } catch {
        // noop
      }
      state.roomCode = "";
      state.score = 0;
      state.currentStreak = 0;
      state.maxStreak = 0;
      setView("join");
      updateHeaderBadges();
    });
  }

  // ---------- Arranque ----------
  function init() {
    bindEvents();
    const params = new URLSearchParams(window.location.search);
    const paramRoom = (params.get("room") || "")
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 6);
    const paramName = (params.get("name") || "").trim();
    const saved = loadSession();

    if (paramRoom) els.roomInput.value = paramRoom;
    if (paramName) els.nameInput.value = paramName;

    // Auto-reconexión si coincide la sala guardada en sessionStorage o vienen ambos query params
    if (paramRoom && paramName) {
      const reuseId = saved && saved.roomCode === paramRoom && saved.playerName === paramName ? saved.playerId : "";
      joinRoom(paramRoom, paramName, reuseId);
    } else if (saved && saved.roomCode && saved.playerName && (!paramRoom || paramRoom === saved.roomCode)) {
      els.roomInput.value = saved.roomCode;
      els.nameInput.value = saved.playerName;
      joinRoom(saved.roomCode, saved.playerName, saved.playerId);
    } else {
      setView("join");
      if (paramRoom && !paramName) {
        // Viene de escanear QR: código ya rellenado, dejamos el foco listo en el nombre
        setTimeout(() => {
          els.nameInput.focus();
        }, 40);
      }
    }
  }

  init();
})();
