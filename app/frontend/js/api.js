/**
 * api.js - Client REST pentru comunicarea cu serverul FastAPI.
 */

const API = {
  async get(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Eroare HTTP ${res.status}: ${await res.text()}`);
    return res.json();
  },

  async post(url, data = {}, signal = null) {
    const opts = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    };
    if (signal) opts.signal = signal;
    const res = await fetch(url, opts);
    if (!res.ok) throw new Error(`Eroare HTTP ${res.status}: ${await res.text()}`);
    return res.json();
  },

  async put(url, data = {}) {
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    if (!res.ok) throw new Error(`Eroare HTTP ${res.status}: ${await res.text()}`);
    return res.json();
  },

  async delete(url) {
    const res = await fetch(url, { method: 'DELETE' });
    if (!res.ok) throw new Error(`Eroare HTTP ${res.status}`);
    return res.json();
  },

  // Rute specifice
  fetchDisciplines() {
    return this.get('/api/disciplines');
  },

  openPdfFolder() {
    return this.post('/api/open-pdf-folder');
  },

  fetchGraph(kind) {
    return this.get(`/api/graph/${kind}`);
  },

  fetchLineage(kind, nid) {
    return this.get(`/api/node/${kind}/${nid}/lineage`);
  },

  fetchAgentStatus() {
    return this.get('/api/agents/status');
  },

  startAgents(budgetMinutes = null) {
    return this.post('/api/agents/start', { budget_minutes: budgetMinutes });
  },

  stopAgents() {
    return this.post('/api/agents/stop');
  },

  resumeAgents() {
    return this.post('/api/agents/resume');
  },

  resetAgents() {
    return this.post('/api/agents/reset');
  },

  reconsiderAgent(agent, topicIds = [], disciplineIds = [], signal = null) {
    return this.post('/api/agents/reconsider', {
      agent,
      topic_ids: topicIds,
      discipline_ids: disciplineIds,
    }, signal);
  },

  sendUserMessage(text, target = 'all', topicIds = [], disciplineIds = [], signal = null) {
    return this.post('/api/agents/user-message', {
      text,
      target,
      topic_ids: topicIds,
      discipline_ids: disciplineIds,
    }, signal);
  },

  fetchMessages(limit = 100) {
    return this.get(`/api/messages?limit=${limit}`);
  },

  fetchSettings() {
    return this.get('/api/settings');
  },
  editTopic(tid, data) {
    return this.put('/api/topic/' + encodeURIComponent(tid), data);
  },

  editDiscipline(did, data) {
    return this.put('/api/discipline/' + did, data);
  },

  addEdge(kind, src, dst) {
    return this.post('/api/edges/add', { kind: kind, src: src, dst: dst });
  },

  removeEdge(kind, id) {
    return this.post('/api/edges/remove', { kind: kind, id: id });
  },


  updateSettings(data) {
    return this.put('/api/settings', data);
  },

  testKey(apiKey, model = 'gemini-4-argon', level = 'medium', agent = 'extractor') {
    return this.post('/api/settings/test-key', {
      api_key: apiKey,
      model,
      level,
      agent,
    });
  },

  saveOverride(kind, id, xy) {
    return this.put('/api/layout/override', { kind, id, xy });
  },

  resetOverrides(kind) {
    return this.delete(`/api/layout/override/${kind}`);
  },

  extractText() {
    return this.post('/api/extract-text');
  },

  exportProgressUrl() {
    return '/api/progress/export';
  },

  exportViaDialog() {
    return this.post('/api/progress/export-dialog');
  },

  importProgress(state) {
    return this.post('/api/progress/import', { state });
  },

  // Controale Fereastră Desktop
  minimizeWindow() {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.minimize) {
      return window.pywebview.api.minimize();
    }
    return this.post('/api/window/minimize');
  },

  maximizeWindow() {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.maximize) {
      return window.pywebview.api.maximize();
    }
    return this.post('/api/window/maximize');
  },

  closeWindow() {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.close) {
      return window.pywebview.api.close();
    }
    return this.post('/api/window/close');
  },

  async startDrag() {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.start_drag) {
      try {
        return await window.pywebview.api.start_drag();
      } catch (e) {
        return false;
      }
    }
    try {
      const res = await this.post('/api/window/start_drag');
      return res && res.native === true;
    } catch (e) {
      return false;
    }
  },

  dragWindow(dx, dy) {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.drag) {
      return window.pywebview.api.drag(dx, dy);
    }
    return this.post('/api/window/drag', { dx, dy });
  },

  async startNativeResize(direction) {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.start_native_resize) {
      try {
        return await window.pywebview.api.start_native_resize(direction);
      } catch (e) {
        return false;
      }
    }
    try {
      const res = await this.post('/api/window/start_native_resize', { direction });
      return res && res.native === true;
    } catch (e) {
      return false;
    }
  },

  resizeWindow(dx, dy, direction) {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.resize_delta) {
      return window.pywebview.api.resize_delta(dx, dy, direction);
    }
    return this.post('/api/window/resize_delta', { dx, dy, direction });
  },

  async openGeminiPanel(theme) {
    const activeTheme = theme || document.documentElement.getAttribute('data-theme') || (document.body && document.body.classList.contains('dark-mode') ? 'dark' : 'light');
    if (window.pywebview && window.pywebview.api && window.pywebview.api.open_gemini_panel) {
      try {
        const ok = await window.pywebview.api.open_gemini_panel(activeTheme);
        if (ok) return true;
      } catch (e) {}
    }
    try {
      const res = await this.post('/api/gemini-panel/open', { theme: activeTheme });
      return res && res.status === 'ok';
    } catch (e) {
      return this.openGeminiPopup();
    }
  },

  async closeGeminiPanel() {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.close_gemini_panel) {
      try {
        await window.pywebview.api.close_gemini_panel();
        return true;
      } catch (e) {}
    }
    try {
      const res = await this.post('/api/gemini-panel/close');
      return res && res.status === 'ok';
    } catch (e) {
      return false;
    }
  },

  async setGeminiTheme(theme) {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.set_gemini_theme) {
      try {
        await window.pywebview.api.set_gemini_theme(theme);
        return true;
      } catch (e) {}
    }
    try {
      const res = await this.post('/api/gemini-panel/theme', { theme });
      return res && res.status === 'ok';
    } catch (e) {
      return false;
    }
  },

  async openGeminiPopup() {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.open_gemini_panel) {
      try {
        const ok = await window.pywebview.api.open_gemini_panel();
        if (ok) return true;
      } catch (e) {}
    }
    if (window.pywebview && window.pywebview.api && window.pywebview.api.open_gemini_window) {
      try {
        const ok = await window.pywebview.api.open_gemini_window();
        if (ok) return true;
      } catch (e) {}
    }
    try {
      const res = await this.post('/api/gemini-panel/open');
      if (res && res.status === 'ok') return true;
    } catch (e) {}
    try {
      const res = await this.post('/api/open-gemini-popup');
      return res && res.status === 'ok';
    } catch (e) {
      window.open('https://gemini.google.com/app', 'GeminiMiniBrowser', 'width=1040,height=780,menubar=no,toolbar=no,location=no,status=no');
      return true;
    }
  },
};
