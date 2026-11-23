/**
 * settings.js - Gestionează fereastra modală de setări pentru cei 3 agenți (Extractor, Secvențiator, Critic).
 */

const SettingsModal = {
  currentSettings: null,
  selectedTheme: 'dark',
  agentsList: ['extractor', 'sequencer', 'critic'],

  async init() {
    let mode = 'dark';
    try {
      const cachedTheme = localStorage.getItem('academic_tree_theme');
      if (cachedTheme === 'dark' || cachedTheme === 'light') {
        mode = cachedTheme;
      }
    } catch (_) {}
    this.applyTheme(mode);

    this.bindEvents();

    // Sincronizează cu setările salvate pe disc
    try {
      const s = await API.fetchSettings();
      if (s && (s.theme === 'dark' || s.theme === 'light')) {
        this.applyTheme(s.theme);
      }
    } catch (_) {}
  },

  applyTheme(theme) {
    const mode = theme === 'light' ? 'light' : 'dark';
    this.selectedTheme = mode;
    document.documentElement.setAttribute('data-theme', mode);
    document.documentElement.classList.toggle('dark-mode', mode === 'dark');
    if (document.body) {
      document.body.classList.toggle('dark-mode', mode === 'dark');
    }

    const group = document.getElementById('theme-toggle-group');
    if (group) {
      group.setAttribute('data-theme', mode);
      group.querySelectorAll('.theme-toggle-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.getAttribute('data-theme-val') === mode);
      });
    }

    try {
      localStorage.setItem('academic_tree_theme', mode);
    } catch (_) {}

    if (API && API.setGeminiTheme) {
      API.setGeminiTheme(mode).catch(() => {});
    }
  },

  bindEvents() {
    const btnOpen = document.getElementById('btn-open-settings');
    const btnClose = document.getElementById('settings-close-btn');
    const btnCancel = document.getElementById('settings-cancel-btn');
    const btnSave = document.getElementById('settings-save-btn');

    if (btnOpen) btnOpen.addEventListener('click', () => this.open());
    if (btnClose) btnClose.addEventListener('click', () => this.close());
    if (btnCancel) btnCancel.addEventListener('click', () => this.close());
    if (btnSave) btnSave.addEventListener('click', () => this.save());

    // Toggle Light Mode / Dark Mode
    document.querySelectorAll('.theme-toggle-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.getAttribute('data-theme-val');
        this.applyTheme(val);
        API.updateSettings({ theme: this.selectedTheme }).catch(() => {});
      });
    });

    // Comutare tab-uri (Extractor / Secvențiator / Critic)
    const tabBtns = document.querySelectorAll('.settings-tab-btn');
    tabBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const targetTab = btn.getAttribute('data-tab');
        this.switchTab(targetTab);
      });
    });

    // Butoane de testare pentru fiecare din cele 3 chei
    this.agentsList.forEach((agent) => {
      const btnTest = document.getElementById(`test-key-${agent}`);
      if (btnTest) {
        btnTest.addEventListener('click', () => this.testAgentKey(agent));
      }
    });

    // Dropdown-uri moderne pentru Model și Nivel de utilizare
    this.initCustomDropdowns();
  },

  closeAllDropdowns(exceptEl = null) {
    document.querySelectorAll('.model-combobox.open, .level-dropdown.open').forEach((el) => {
      if (el !== exceptEl) el.classList.remove('open');
    });
  },

  initCustomDropdowns() {
    // 1. Combobox-uri pentru Model (pe toată lungimea chenarului, text centrat)
    document.querySelectorAll('.model-combobox').forEach((combo) => {
      const agent = combo.getAttribute('data-agent');
      const input = document.getElementById(`model-${agent}`);
      const chevronBtn = combo.querySelector('.combo-chevron-btn');
      const items = combo.querySelectorAll('.custom-dropdown-item');

      const syncActiveModel = () => {
        const cur = (input.value || '').trim().toLowerCase();
        items.forEach((it) => {
          it.classList.toggle('active', it.getAttribute('data-value').toLowerCase() === cur);
        });
      };

      const openCombo = () => {
        this.closeAllDropdowns(combo);
        syncActiveModel();
        combo.classList.add('open');
      };

      if (input) {
        input.addEventListener('focus', () => openCombo());
        input.addEventListener('click', (e) => {
          e.stopPropagation();
          openCombo();
        });
        input.addEventListener('input', () => syncActiveModel());
      }

      if (chevronBtn) {
        chevronBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const willOpen = !combo.classList.contains('open');
          this.closeAllDropdowns(combo);
          if (willOpen) {
            syncActiveModel();
            combo.classList.add('open');
          } else {
            combo.classList.remove('open');
          }
        });
      }

      items.forEach((item) => {
        item.addEventListener('mousedown', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const val = item.getAttribute('data-value');
          this._setVal(`model-${agent}`, val);
          combo.classList.remove('open');
        });
      });
    });

    // 2. Dropdown-uri pentru Nivel de utilizare (low / medium / high)
    document.querySelectorAll('.level-dropdown').forEach((drop) => {
      const agent = drop.getAttribute('data-agent');
      const trigger = drop.querySelector('.level-attached-select');
      const items = drop.querySelectorAll('.custom-dropdown-item');

      if (trigger) {
        trigger.addEventListener('click', (e) => {
          e.stopPropagation();
          const willOpen = !drop.classList.contains('open');
          this.closeAllDropdowns(drop);
          drop.classList.toggle('open', willOpen);
        });
      }

      items.forEach((item) => {
        item.addEventListener('mousedown', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const val = item.getAttribute('data-value');
          this._setVal(`level-${agent}`, val);
          drop.classList.remove('open');
        });
      });
    });

    // Închide dropdown-urile la click în afara lor
    document.addEventListener('mousedown', (e) => {
      if (!e.target.closest('.model-combobox') && !e.target.closest('.level-dropdown')) {
        this.closeAllDropdowns();
      }
    });
  },

  switchTab(tabName) {
    this.closeAllDropdowns();
    document.querySelectorAll('.settings-tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-tab') === tabName);
    });
    document.querySelectorAll('.settings-tab-pane').forEach((pane) => {
      pane.classList.toggle('active', pane.id === `tab-${tabName}`);
    });
  },

  async testAgentKey(agent) {
    const key = this._val(`key-${agent}`);
    const model = this._val(`model-${agent}`, 'gemini-4-argon');
    const level = this._val(`level-${agent}`, 'medium');
    const resultSpan = this._el(`test-result-${agent}`);

    if (!resultSpan) return;
    resultSpan.style.color = 'var(--text-muted)';
    resultSpan.textContent = 'Testare conexiune în curs...';

    try {
      const res = await API.testKey(key, model, level, agent);
      resultSpan.style.color = res.ok ? 'var(--accent-green)' : 'var(--accent-red)';
      resultSpan.textContent = res.message;
      if (key) {
        try {
          localStorage.setItem(`academic_tree_key_${agent}`, key);
        } catch (_) {}
      }
    } catch (err) {
      resultSpan.style.color = 'var(--accent-red)';
      resultSpan.textContent = `Eroare: ${err.message}`;
    }
  },

  async open() {
    try {
      this.currentSettings = await API.fetchSettings();
      this.populateForm(this.currentSettings);
      const modal = this._el('settings-modal');
      if (modal) modal.classList.add('open');
    } catch (e) {
      alert(`Eroare la încărcarea setărilor: ${e.message}`);
    }
  },

  close() {
    this.closeAllDropdowns();
    const modal = this._el('settings-modal');
    if (modal) modal.classList.remove('open');
  },

  _el(id) {
    return document.getElementById(id);
  },
  _val(id, defaultVal = '') {
    const el = this._el(id);
    return el ? el.value.trim() : defaultVal;
  },
  _setVal(id, val) {
    const el = this._el(id);
    if (el) el.value = val;

    if (id.startsWith('level-')) {
      const agent = id.replace('level-', '');
      const labelEl = this._el(`level-label-${agent}`);
      if (labelEl) labelEl.textContent = val;
      const drop = document.querySelector(`.level-dropdown[data-agent="${agent}"]`);
      if (drop) {
        drop.querySelectorAll('.custom-dropdown-item').forEach((it) => {
          it.classList.toggle('active', it.getAttribute('data-value') === val);
        });
      }
    } else if (id.startsWith('model-')) {
      const agent = id.replace('model-', '');
      const combo = document.querySelector(`.model-combobox[data-agent="${agent}"]`);
      if (combo) {
        combo.querySelectorAll('.custom-dropdown-item').forEach((it) => {
          it.classList.toggle('active', it.getAttribute('data-value') === val);
        });
      }
    }
  },

  populateForm(s) {
    if (s && (s.theme === 'dark' || s.theme === 'light')) {
      this.applyTheme(s.theme);
    }
    const agents = (s && s.agents) || {};

    this.agentsList.forEach((agent) => {
      const cfg = agents[agent] || {};
      let savedKey = cfg.api_key || '';
      if (!savedKey) {
        try {
          savedKey = localStorage.getItem(`academic_tree_key_${agent}`) || '';
        } catch (_) {}
      }

      this._setVal(`key-${agent}`, savedKey);
      this._setVal(`model-${agent}`, cfg.model || 'gemini-4-argon');
      this._setVal(`level-${agent}`, cfg.level || 'medium');

      const res = this._el(`test-result-${agent}`);
      if (res) res.textContent = '';
    });
  },

  async save() {
    const update = {
      theme: this.selectedTheme,
      shared_key: false,
      use_vertex_ai: false,
      agents: {},
    };

    this.agentsList.forEach((agent) => {
      const key = this._val(`key-${agent}`);
      const model = this._val(`model-${agent}`, 'gemini-4-argon');
      const level = this._val(`level-${agent}`, 'medium');

      update.agents[agent] = {
        api_key: key,
        clear_key: key === '',
        model,
        level,
      };

      try {
        if (key) {
          localStorage.setItem(`academic_tree_key_${agent}`, key);
        } else {
          localStorage.removeItem(`academic_tree_key_${agent}`);
        }
      } catch (_) {}
    });

    try {
      await API.updateSettings(update);
      this.close();
      if (typeof AgentsPanel !== 'undefined') {
        AgentsPanel.refreshStatus();
      }
    } catch (e) {
      alert(`Eroare la salvarea setărilor: ${e.message}`);
    }
  },
};
