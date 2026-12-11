/**
 * agents-panel.js - Gestionează panoul plutitor și sertarul de comandă al agenților:
 *  - Butoane Start / Stop / Reia / Resetare
 *  - Buget de timp și cronometru activ
 *  - Indicator de ritm (Deep, Normal, Fast, Triage, Finishing)
 *  - Bare de progres individuale
 *  - Flux de mesaje și dezbateri în timp real
 */

const AgentsPanel = {
  isDrawerOpen: false,
  currentPace: 'normal',
  chatStickToBottom: true,
  lastRenderedSignature: '',

  init() {
    this.bindEvents();
    this.refreshStatus();
    this.listenWebSocket();

    // Polling continuu la fiecare 3 secunde pentru a asigura actualizarea fluidă a progresului și chat-ului
    setInterval(() => {
      this.refreshStatus();
    }, 3000);
  },

  bindEvents() {
    const btnExpand = document.getElementById('bar-btn-expand');
    const btnCloseDrawer = document.getElementById('drawer-close-btn');
    const drawer = document.getElementById('agent-drawer');

    const toggleDrawer = () => {
      this.isDrawerOpen = !this.isDrawerOpen;
      drawer.classList.toggle('open', this.isDrawerOpen);
      const isEn = !window.I18N || window.I18N.lang === 'en';
    btnExpand.textContent = this.isDrawerOpen ? (isEn ? '▼ Hide' : '▼ Ascunde') : (isEn ? '▲ Details' : '▲ Detalii');
    };

    btnExpand.addEventListener('click', toggleDrawer);
    btnCloseDrawer.addEventListener('click', toggleDrawer);
    const btnToggleTop = document.getElementById('btn-toggle-agents');
    if (btnToggleTop) {
      btnToggleTop.addEventListener('click', toggleDrawer);
    }

    // Butoane de control
    document.getElementById('bar-btn-start').addEventListener('click', () => this.handleStart());
    document.getElementById('bar-btn-stop').addEventListener('click', () => this.handleStop());
    document.getElementById('bar-btn-resume').addEventListener('click', () => this.handleResume());
    document.getElementById('btn-reset-agents').addEventListener('click', () => this.handleReset());

    // 3 Butoane Reload Reconsiderare Agenți AI (Extractor, Secvențiator, Critic)
    const btnRecExtractor = document.getElementById('btn-reconsider-extractor');
    const btnRecSequencer = document.getElementById('btn-reconsider-sequencer');
    const btnRecCritic = document.getElementById('btn-reconsider-critic');

    if (btnRecExtractor) {
      btnRecExtractor.addEventListener('click', () => this.handleReconsider('extractor', btnRecExtractor));
    }
    if (btnRecSequencer) {
      btnRecSequencer.addEventListener('click', () => this.handleReconsider('sequencer', btnRecSequencer));
    }
    if (btnRecCritic) {
      btnRecCritic.addEventListener('click', () => this.handleReconsider('critic', btnRecCritic));
    }

    document.getElementById('btn-apply-budget').addEventListener('click', () => {
      const min = parseFloat(document.getElementById('input-budget-min').value) || 0;
      this.handleStart(min);
    });

    // Formular prompt utilizator -> agenți
    const chatForm = document.getElementById('agent-chat-form');
    const chatInput = document.getElementById('agent-chat-input');
    const chatTarget = document.getElementById('agent-chat-target');

    if (chatInput) {
      // Mărește zona de prompt în sus pe măsură ce utilizatorul tastează
      const autoResize = () => {
        chatInput.style.height = 'auto';
        const newH = Math.min(chatInput.scrollHeight, 180);
        chatInput.style.height = `${Math.max(26, newH)}px`;
      };
      chatInput.addEventListener('input', autoResize);

      // Trimitere cu tasta Enter (Shift+Enter inserează rând nou)
      chatInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          chatForm.dispatchEvent(new Event('submit', { cancelable: true }));
        }
      });
    }

    if (chatForm && chatInput) {
      chatForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const text = (chatInput.value || '').trim();
        if (!text) return;

        // Resetăm inputul și înălțimea lui
        chatInput.value = '';
        chatInput.style.height = '26px';

        await this.handleUserInstruction(text);
      });
    }

    // Urmărim poziția de scroll a utilizatorului în lista de conversații
    const feed = document.getElementById('agent-chat-feed');
    if (feed) {
      feed.addEventListener('scroll', () => {
        const distFromBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight;
        this.chatStickToBottom = distFromBottom <= 36;
      });
    }
  },

  async handleStart(budget = null) {
    const min = budget !== null ? budget : parseFloat(document.getElementById('input-budget-min').value) || null;
    const selectedIds = window.getSelectedDisciplineIds ? window.getSelectedDisciplineIds() : null;
    try {
      await API.startAgents(min > 0 ? min : null, selectedIds);
      // Deschidem automat panoul de detalii pentru ca utilizatorul să vadă activitatea agenților
      const drawer = document.getElementById('agent-drawer');
      const btnExpand = document.getElementById('bar-btn-expand');
      if (drawer && !this.isDrawerOpen) {
        this.isDrawerOpen = true;
        drawer.classList.add('open');
        const isEn = !window.I18N || window.I18N.lang === 'en';
      if (btnExpand) btnExpand.textContent = isEn ? '▼ Hide' : '▼ Ascunde';
      }
      this.refreshStatus();
    } catch (e) {
      alert(`Nu s-a putut porni: ${e.message}`);
    }
  },

  async handleStop() {
    try {
      if (this._reconsiderAbort) {
        try {
          this._reconsiderAbort.abort();
        } catch (_) {}
        this._reconsiderAbort = null;
      }
      await API.stopAgents();
      this.refreshStatus();
    } catch (e) {
      alert(`Eroare la oprire: ${e.message}`);
    }
  },

  async handleResume() {
    const selectedIds = window.getSelectedDisciplineIds ? window.getSelectedDisciplineIds() : null;
    try {
      await API.resumeAgents(selectedIds);
      this.refreshStatus();
    } catch (e) {
      alert(`Eroare la reluare: ${e.message}`);
    }
  },

  async handleReconsider(agentName, btnElement) {
    if (!window.treeMap) return;
    const currentKind = window.treeMap.currentKind || 'topics';
    const isDisciplineSequencer = (currentKind === 'disciplines' && agentName === 'sequencer');
    const scope = window.treeMap.getVisibleScope();
    const topicCount = (scope && scope.topic_ids) ? scope.topic_ids.length : 0;
    const discCount = (scope && scope.discipline_ids) ? scope.discipline_ids.length : 0;

    if (!isDisciplineSequencer && topicCount === 0 && discCount === 0) {
      if (window.treeMap && window.treeMap.showToast) {
        window.treeMap.showToast('Selectați cel puțin o materie sau afișați tematici pe ecran.');
      } else {
        alert('Nu există tematici vizibile pe ecran de reconsiderat.');
      }
      return;
    }

    const agentLabels = {
      extractor: 'Extractorul reanalizează tematicile vizibile...',
      sequencer: 'Secvențiatorul regândește conexiunile și ordinea de învățare...',
      critic: 'Criticul evaluează și corectează după bibliografie și web...',
    };

    if (btnElement) {
      btnElement.classList.add('is-spinning');
      btnElement.disabled = true;
    }
    if (window.treeMap && window.treeMap.showToast) {
      window.treeMap.showToast(agentLabels[agentName] || 'Agentul reconsideră ecranul...');
    }

    // Actualizare imediată bară de stare pe starea activă (PORNIT + Afișare buton Stop)
    const pill = document.getElementById('agent-status-pill');
    const text = document.getElementById('agent-status-text');
    if (pill) pill.className = 'status-pill running';
    if (text) text.textContent = 'PORNIT';
    const btnStart = document.getElementById('bar-btn-start');
    const btnStop = document.getElementById('bar-btn-stop');
    const btnResume = document.getElementById('bar-btn-resume');
    if (btnStart) btnStart.style.display = 'none';
    if (btnResume) btnResume.style.display = 'none';
    if (btnStop) btnStop.style.display = 'inline-flex';

    this._reconsiderAbort = new AbortController();

    try {
      const res = await API.reconsiderAgent(
        agentName,
        scope.topic_ids,
        scope.discipline_ids,
        this._reconsiderAbort.signal,
        currentKind
      );
      if (res && res.status === 'ok') {
        const successMessages = {
          extractor: `✓ Extractorul a reconsiderat tematicile (${res.topics_count} analizate)!`,
          sequencer: `✓ Secvențiatorul a regândit ordinea de învățare!`,
          critic: `✓ Criticul a verificat și corectat conform bibliografiei!`,
        };
        if (window.treeMap && window.treeMap.showToast) {
          window.treeMap.showToast(successMessages[agentName] || '✓ Reconsiderare finalizată!');
        }
        if (window.treeMap && window.treeMap.loadKind) {
          await window.treeMap.loadKind(window.treeMap.currentKind, true);
        }
        this.refreshStatus();
      } else {
        alert(res.message || 'Reconsiderarea nu a produs modificări.');
      }
    } catch (err) {
      if (err.name === 'AbortError' || (err.message && err.message.includes('aborted'))) {
        if (window.treeMap && window.treeMap.showToast) {
          window.treeMap.showToast('Reconsiderarea a fost oprită.');
        }
      } else {
        alert(`Eroare la reconsiderare (${agentName}): ${err.message}`);
      }
    } finally {
      this._reconsiderAbort = null;
      if (btnElement) {
        btnElement.classList.remove('is-spinning');
        btnElement.disabled = false;
      }
      this.refreshStatus();
    }
  },

  async handleUserInstruction(text) {
    const scope = (window.treeMap && window.treeMap.getVisibleScope) ? window.treeMap.getVisibleScope() : { topic_ids: [], discipline_ids: [] };

    // 1. Repornim sistemul AI: starea devine PORNIT, arătăm butonul Stop
    const pill = document.getElementById('agent-status-pill');
    const statusText = document.getElementById('agent-status-text');
    if (pill) pill.className = 'status-pill running';
    if (statusText) statusText.textContent = 'PORNIT';

    const btnStart = document.getElementById('bar-btn-start');
    const btnStop = document.getElementById('bar-btn-stop');
    const btnResume = document.getElementById('bar-btn-resume');
    if (btnStart) btnStart.style.display = 'none';
    if (btnResume) btnResume.style.display = 'none';
    if (btnStop) btnStop.style.display = 'inline-flex';

    const sendBtn = document.getElementById('agent-chat-send');
    if (sendBtn) {
      sendBtn.disabled = true;
      sendBtn.textContent = 'Se execută...';
    }

    if (window.treeMap && window.treeMap.showToast) {
      window.treeMap.showToast('Criticul analizează punctual cerința...');
    }

    this._reconsiderAbort = new AbortController();

    try {
      const res = await API.sendUserMessage(
        text,
        'critic',
        scope.topic_ids || [],
        scope.discipline_ids || [],
        this._reconsiderAbort.signal
      );
      if (res && res.status === 'ok') {
        if (window.treeMap && window.treeMap.showToast) {
          window.treeMap.showToast('✓ Sarcina a fost executată conform indicațiilor!');
        }
        if (window.treeMap && window.treeMap.loadKind) {
          await window.treeMap.loadKind(window.treeMap.currentKind, true);
        }
      }
    } catch (err) {
      if (err.name === 'AbortError' || (err.message && err.message.includes('aborted'))) {
        if (window.treeMap && window.treeMap.showToast) {
          window.treeMap.showToast('Execuția a fost oprită.');
        }
      } else {
        alert(`Eroare la executarea corecturii: ${err.message}`);
      }
    } finally {
      this._reconsiderAbort = null;
      if (sendBtn) {
        sendBtn.disabled = false;
        sendBtn.textContent = 'Trimite';
      }
      // Sistemul se stinge automat la finalizarea sarcinii
      this.refreshStatus();
    }
  },

  async handleReset() {
    if (confirm('Sigur doriți să resetați complet graful și munca agenților?')) {
      try {
        await API.resetAgents();
        if (window.reloadExplorerTree) {
          await window.reloadExplorerTree();
        }
        this.refreshStatus();
        window.treeMap.loadKind(window.treeMap.currentKind);
      } catch (e) {
        alert(`Eroare la resetare: ${e.message}`);
      }
    }
  },

  async refreshStatus() {
    try {
      const status = await API.fetchAgentStatus();
      this.updateUI(status);

      if (window.updateExplorerGeneratedState && Array.isArray(status.disciplines_with_topics)) {
        window.updateExplorerGeneratedState(status.disciplines_with_topics);
      }

      // Încărcăm ultimele mesaje
      const msgs = await API.fetchMessages(60);
      this.renderMessages(msgs);

      // Dacă utilizatorul este pe tabul de tematici și au apărut tematici noi, reîmprospătăm harta fără a reseta camera
      if (window.treeMap && window.treeMap.currentKind === 'topics') {
        const currentCount = window.treeMap.graphData?.nodes?.length || 0;
        const newCount = status.counts?.total_topics || 0;
        if (newCount !== currentCount) {
          window.treeMap.loadKind('topics', true);
        }
      } else if (window.treeMap && window.treeMap.currentKind === 'disciplines') {
        const curDiscEdges = window.treeMap.graphData?.edges?.length || 0;
        const newDiscEdges = status.counts?.discipline_edges || 0;
        const curGenerated = (window.treeMap.graphData?.nodes || []).filter((n) => n.has_topics).length;
        const newGenerated = status.counts?.extracted_disciplines || 0;
        if (newDiscEdges !== curDiscEdges || newGenerated !== curGenerated) {
          window.treeMap.loadKind('disciplines', true);
        }
      }

      // Păstrăm eticheta curată 'Topics' / 'Tematici' (fără număr)
      const btnTopics = document.getElementById('toggle-topics');
      const topicsLabel = window.I18N ? window.I18N.t('kind.topics') : 'Topics';
      if (btnTopics && btnTopics.textContent !== topicsLabel) {
        btnTopics.textContent = topicsLabel;
      }
    } catch (e) {
      console.warn('Nu s-a putut prelua starea agenților:', e);
    }
  },

  updateUI(status) {
    if (!status) return;

    const isRunning = status.is_running;
    const run = status.run || {};
    const pace = status.pace || {};
    const counts = status.counts || {};
    const progress = status.progress || {};

    // 1. Pastila de stare
    const pill = document.getElementById('agent-status-pill');
    const text = document.getElementById('agent-status-text');
    const isEn = !window.I18N || window.I18N.lang === 'en';
    pill.className = `status-pill ${isRunning ? 'running' : run.status === 'stopped' ? 'stopped' : 'idle'}`;
    text.textContent = isRunning
      ? (isEn ? 'RUNNING' : 'PORNIT')
      : run.status === 'stopped'
        ? (isEn ? 'PAUSED' : 'PAUZĂ')
        : (isEn ? 'Idle' : 'Inactiv');

    // 2. Butoane
    document.getElementById('bar-btn-start').style.display = !isRunning && run.status !== 'stopped' ? 'inline-flex' : 'none';
    document.getElementById('bar-btn-stop').style.display = isRunning ? 'inline-flex' : 'none';
    document.getElementById('bar-btn-resume').style.display = !isRunning && run.status === 'stopped' ? 'inline-flex' : 'none';

    // 3. Ritm (variabilă ascunsă) și Buget
    this.currentPace = pace.level || 'normal';
    const timerEl = document.getElementById('drawer-timer');

    const isEnPace = !window.I18N || window.I18N.lang === 'en';
    if (pace.remaining_min && pace.remaining_min < 900) {
      timerEl.textContent = isEnPace
        ? `Remaining time: ${pace.remaining_min.toFixed(1)} min`
        : `Timp rămas: ${pace.remaining_min.toFixed(1)} min`;
    } else {
      timerEl.textContent = isEnPace ? 'Remaining time: Unlimited' : 'Timp rămas: Nelimitat';
    }

    // 4. Statistici bară
    const selDiscCount = counts.selected_disciplines || 0;
    const selExtCount = counts.selected_extracted_disciplines || 0;
    const shownDone = selDiscCount > 0 ? selExtCount : (counts.extracted_disciplines || 0);
    const shownTarget = selDiscCount > 0 ? selDiscCount : (counts.total_disciplines || 0);
    document.getElementById('stat-disc').textContent = `${shownDone} / ${shownTarget}`;
    document.getElementById('stat-topics').textContent = counts.total_topics || 0;

    // 5. Bare de progres în sertar (raportate la materiile selectate pentru generare dacă există selecție)
    const targetDisc = shownTarget || 1;
    const extPct = shownTarget > 0 ? Math.min(100, Math.round((shownDone / targetDisc) * 100)) : 0;
    document.getElementById('progress-extractor').style.width = `${extPct}%`;
    document.getElementById('card-extractor-status').textContent = isEnPace
      ? `${shownDone} / ${shownTarget} courses (${extPct}%)`
      : `${shownDone} / ${shownTarget} materii (${extPct}%)`;

    const totalTopics = counts.total_topics || 1;
    const seqPct = Math.min(100, Math.round(((progress.sequenced || []).length / totalTopics) * 100));
    document.getElementById('progress-sequencer').style.width = `${seqPct}%`;
    document.getElementById('card-sequencer-status').textContent = isEnPace
      ? `${(progress.sequenced || []).length} / ${totalTopics} topics`
      : `${(progress.sequenced || []).length} / ${totalTopics} tematici`;

    const proposedCount = counts.topic_edges || 1;
    const revPct = Math.min(100, Math.round(((progress.reviewed || []).length / proposedCount) * 100));
    document.getElementById('progress-critic').style.width = `${revPct}%`;
    document.getElementById('card-critic-status').textContent = isEnPace
      ? `${(progress.reviewed || []).length} edges verified`
      : `${(progress.reviewed || []).length} muchii verificate`;
  },

  renderMessages(messages) {
    const feed = document.getElementById('agent-chat-feed');
    if (!feed || !Array.isArray(messages)) return;

    const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
    const sig = lastMsg ? `${messages.length}:${lastMsg.id || lastMsg.ts}` : '0';

    // Dacă lista de mesaje nu s-a schimbat, nu reconstruim DOM-ul și nu atingem poziția de scroll
    if (sig === this.lastRenderedSignature) return;

    const prevScrollTop = feed.scrollTop;
    const shouldScrollBottom = this.chatStickToBottom || !this.lastRenderedSignature;
    this.lastRenderedSignature = sig;

    feed.innerHTML = '';
    messages.forEach((m) => {
      const bubble = document.createElement('div');
      const isUser = (m.from === 'user');
      bubble.className = `chat-bubble ${isUser ? 'chat-bubble-user' : ''}`;

      const timeStr = new Date(m.ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const senderNames = {
        extractor: 'EXTRACTOR',
        sequencer: 'SECVENȚIATOR',
        critic: 'CRITIC',
        orchestrator: 'ORCHESTRATOR',
        user: 'UTILIZATOR (CORECTURĂ)',
      };
      const sender = senderNames[m.from] || m.from.toUpperCase();
      const recipient = m.to === 'all' ? 'TOȚI AGENȚII' : m.to.toUpperCase();

      bubble.innerHTML = `
        <div class="chat-meta"><span class="chat-route">${sender} → ${recipient}</span><span class="chat-time">${timeStr}</span></div>
        <div class="chat-text">${m.text}</div>
      `;
      feed.appendChild(bubble);
    });

    if (shouldScrollBottom) {
      feed.scrollTop = feed.scrollHeight;
    } else {
      feed.scrollTop = prevScrollTop;
    }
  },

  listenWebSocket() {
    WS.on('message', (evt) => {
      if (evt.message) {
        const feed = document.getElementById('agent-chat-feed');
        if (!feed) return;
        const shouldScrollBottom = this.chatStickToBottom;
        const bubble = document.createElement('div');
        const isUser = (evt.message.from === 'user');
        bubble.className = `chat-bubble ${isUser ? 'chat-bubble-user' : ''}`;
        const senderNames = {
          extractor: 'EXTRACTOR',
          sequencer: 'SECVENȚIATOR',
          critic: 'CRITIC',
          orchestrator: 'ORCHESTRATOR',
          user: 'UTILIZATOR (CORECTURĂ)',
        };
        const sender = senderNames[evt.message.from] || evt.message.from.toUpperCase();
        const recipient = evt.message.to === 'all' ? 'TOȚI AGENȚII' : evt.message.to.toUpperCase();
        const timeStr = new Date((evt.message.ts || Date.now() / 1000) * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        bubble.innerHTML = `
          <div class="chat-meta"><span class="chat-route">${sender} → ${recipient}</span><span class="chat-time">${timeStr}</span></div>
          <div class="chat-text">${evt.message.text}</div>
        `;
        feed.appendChild(bubble);
        this.lastRenderedSignature = `${feed.children.length}:${evt.message.id || evt.message.ts || ''}`;
        if (shouldScrollBottom) {
          feed.scrollTop = feed.scrollHeight;
        }
      }
    });

    WS.on('pacer_update', (evt) => {
      if (evt.pace) {
        this.currentPace = evt.pace.level || 'normal';
        const timerEl = document.getElementById('drawer-timer');
        if (evt.pace.remaining_min && evt.pace.remaining_min < 900) {
          timerEl.textContent = `Timp rămas: ${evt.pace.remaining_min.toFixed(1)} min`;
        }
      }
    });

    WS.on('run', (evt) => {
      this.refreshStatus();
    });

    WS.on('progress_changed', () => {
      this.refreshStatus();
    });

    WS.on('graph', () => {
      // Reîncărcăm graful la modificări majore, dar păstrăm poziția și zoom-ul utilizatorului
      if (window.treeMap) {
        window.treeMap.loadKind(window.treeMap.currentKind, true);
      }
      this.refreshStatus();
    });
  },
};
