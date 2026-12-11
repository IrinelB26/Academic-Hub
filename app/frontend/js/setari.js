/**
 * settings.js - Gestionează fereastra modală de setări pentru cei 3 agenți (Extractor, Secvențiator, Critic).
 */

const SettingsModal = {
  currentSettings: null,
  selectedTheme: 'dark',
  selectedLang: 'en',
  selectedCurrency: 'EUR',
  agentsList: ['extractor', 'sequencer', 'critic'],
  agentDefaults: {
    extractor: { model: 'gemini-4-argon', level: 'medium' },
    sequencer: { model: 'gemini-4-argon', level: 'medium' },
    critic: { model: 'gemini-4-carbon', level: 'high' },
  },
  defaultShortcuts: {
    undo: 'Ctrl+Z',
    redo: 'Ctrl+Y',
    delete_hold: 'Ctrl+D',
    save_note: 'Ctrl+Enter',
    cancel_draw: 'Escape',
    focus_search: 'Ctrl+F',
    reload_app: 'F5',
  },
  shortcuts: {
    undo: 'Ctrl+Z',
    redo: 'Ctrl+Y',
    delete_hold: 'Ctrl+D',
    save_note: 'Ctrl+Enter',
    cancel_draw: 'Escape',
    focus_search: 'Ctrl+F',
    reload_app: 'F5',
  },

  async init() {
    let mode = 'dark';
    try {
      const cachedTheme = localStorage.getItem('academic_tree_theme');
      if (cachedTheme === 'dark' || cachedTheme === 'light') {
        mode = cachedTheme;
      }
    } catch (_) {}
    this.applyTheme(mode);
    this.applyLang((window.I18N && window.I18N.lang) || 'en');
    this.applyCurrency('EUR');

    this.bindEvents();

    // Sincronizează cu setările salvate pe disc
    try {
      const s = await API.fetchSettings();
      if (s && (s.language === 'en' || s.language === 'ro')) {
        this.applyLang(s.language);
      }
      if (s && (s.currency === 'EUR' || s.currency === 'USD' || s.currency === 'RON')) {
        this.applyCurrency(s.currency);
      }
      if (s && (s.theme === 'dark' || s.theme === 'light')) {
        this.applyTheme(s.theme);
      }
      if (s && typeof s.snap_to_grid === 'boolean') {
        this.applySnapToGrid(s.snap_to_grid);
      }
      if (s && s.shortcuts && typeof s.shortcuts === 'object') {
        this.applyShortcuts(s.shortcuts);
      }
    } catch (_) {}
  },

  applyShortcuts(sc) {
    this.shortcuts = { ...this.defaultShortcuts, ...(sc || {}) };
    window._appShortcuts = this.shortcuts;
    this.renderShortcutsList();
  },

  getShortcut(id) {
    return (this.shortcuts && this.shortcuts[id]) || this.defaultShortcuts[id] || '';
  },

  formatEventShortcut(e) {
    if (!e || !e.key) return '';
    const k = e.key;
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(k)) return '';
    const parts = [];
    if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    let keyName = k;
    if (keyName === ' ') keyName = 'Space';
    else if (keyName.length === 1) keyName = keyName.toUpperCase();
    parts.push(keyName);
    return parts.join('+');
  },

  matchesShortcut(e, id) {
    const target = this.getShortcut(id);
    if (!target || !e || !e.key) return false;
    const tokens = target.split('+').map((t) => t.trim().toLowerCase()).filter(Boolean);
    const needCtrl = tokens.includes('ctrl');
    const needAlt = tokens.includes('alt');
    const needShift = tokens.includes('shift');
    const keyTok = tokens.find((t) => !['ctrl', 'alt', 'shift'].includes(t)) || '';
    if (Boolean(e.ctrlKey || e.metaKey) !== needCtrl) return false;
    if (Boolean(e.altKey) !== needAlt) return false;
    if (Boolean(e.shiftKey) !== needShift) return false;
    let pressed = e.key.toLowerCase();
    if (pressed === ' ') pressed = 'space';
    return pressed === keyTok;
  },

  renderShortcutsList() {
    const listEl = this._el('settings-shortcuts-list');
    if (!listEl) return;
    const resetTitle = window.I18N ? window.I18N.t('settings.shortcuts.reset') : 'Reset to default';
    const keys = Object.keys(this.defaultShortcuts);
    listEl.innerHTML = keys.map((id) => {
      const label = window.I18N ? window.I18N.t(`shortcut.${id}`) : id;
      const val = this.getShortcut(id);
      return `
        <div class="shortcut-row" data-shortcut-id="${id}">
          <span class="shortcut-label">${this._escapeHtml(label)}</span>
          <div class="shortcut-controls">
            <button type="button" class="shortcut-capture-btn" data-shortcut-id="${id}">${this._escapeHtml(val)}</button>
            <button type="button" class="cmd-btn shortcut-reset-btn" data-shortcut-id="${id}" title="${this._escapeHtml(resetTitle)}">↺</button>
          </div>
        </div>
      `;
    }).join('');
  },

  applyLang(lang) {
    const l = lang === 'ro' ? 'ro' : 'en';
    this.selectedLang = l;
    if (window.I18N) {
      window.I18N.setLanguage(l);
    }
    const group = document.getElementById('lang-toggle-group');
    if (group) {
      group.setAttribute('data-lang', l);
      group.querySelectorAll('.lang-toggle-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.getAttribute('data-lang-val') === l);
      });
    }
    this._updateHardwarePricePlaceholder();
    this.renderAppsCatalog();
    this.renderHardwareCatalog();
    this.renderShortcutsList();
    if (window.treeMap && typeof window.treeMap.refreshLanguage === 'function') {
      window.treeMap.refreshLanguage();
    }
    if (typeof AgentsPanel !== 'undefined' && typeof AgentsPanel.refreshStatus === 'function') {
      AgentsPanel.refreshStatus();
    }
  },

  applyCurrency(currency) {
    const c = ['EUR', 'USD', 'RON'].includes(String(currency || '').toUpperCase())
      ? String(currency).toUpperCase()
      : 'EUR';
    this.selectedCurrency = c;
    window._appCurrency = c;
    const group = document.getElementById('currency-toggle-group');
    if (group) {
      group.setAttribute('data-currency', c);
      group.querySelectorAll('.currency-toggle-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.getAttribute('data-currency-val') === c);
      });
    }
    this._updateHardwarePricePlaceholder();
    this.renderHardwareCatalog();
    if (window.treeMap && typeof window.treeMap.refreshCurrency === 'function') {
      window.treeMap.refreshCurrency(c);
    }
  },

  _updateHardwarePricePlaceholder() {
    const priceInput = this._el('hw-catalog-price');
    if (priceInput && window.I18N) {
      const curLabel = window.I18N.currencyLabel(this.selectedCurrency);
      priceInput.setAttribute('placeholder', window.I18N.t('settings.hardware.price_ph', { cur: curLabel }));
    }
  },

  applySnapToGrid(enabled) {
    const val = Boolean(enabled);
    const snapCb = this._el('setting-snap-grid');
    if (snapCb) snapCb.checked = val;
    if (window.treeMap) window.treeMap.snapToGrid = val;
    try {
      localStorage.setItem('academic_tree_snap_to_grid', val ? 'true' : 'false');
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

    // Toggle Limbă: English / Română
    document.querySelectorAll('.lang-toggle-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.getAttribute('data-lang-val');
        this.applyLang(val);
        API.updateSettings({ language: this.selectedLang }).catch(() => {});
      });
    });

    // Toggle Light Mode / Dark Mode
    document.querySelectorAll('.theme-toggle-btn').forEach((btn) => {
      if (btn.classList.contains('lang-toggle-btn') || btn.classList.contains('currency-toggle-btn')) return;
      btn.addEventListener('click', () => {
        const val = btn.getAttribute('data-theme-val');
        this.applyTheme(val);
        API.updateSettings({ theme: this.selectedTheme }).catch(() => {});
      });
    });

    // Toggle Monedă: EUR / USD / RON
    document.querySelectorAll('.currency-toggle-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.getAttribute('data-currency-val');
        this.applyCurrency(val);
        API.updateSettings({ currency: this.selectedCurrency }).catch(() => {});
      });
    });

    // Comutare tab-uri categorii Setări (General / Agents / Software / Hardware)
    document.querySelectorAll('.settings-cat-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cat = btn.getAttribute('data-settings-cat');
        this.switchCategoryTab(cat);
      });
    });

    // Comutare sub-tab-uri agenți (Extractor / Secvențiator / Critic)
    const tabBtns = document.querySelectorAll('.agent-subtab-btn');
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

    // Tab Programe / Aplicații & Hardware & Shortcuturi
    this.bindAppsEvents();
    this.bindHardwareEvents();
    this.bindShortcutsEvents();

    const snapCb = this._el('setting-snap-grid');
    if (snapCb) {
      snapCb.addEventListener('change', () => {
        const enabled = Boolean(snapCb.checked);
        this.applySnapToGrid(enabled);
        API.updateSettings({ snap_to_grid: enabled }).catch(() => {});
      });
    }

    const browseDataBtn = this._el('btn-browse-data-dir');
    const openDataBtn = this._el('btn-open-data-dir');
    const dataDirInp = this._el('setting-data-dir');
    if (browseDataBtn && dataDirInp) {
      browseDataBtn.addEventListener('click', async () => {
        try {
          const res = await API.browseDataDir();
          if (res && res.status === 'selected' && res.path) {
            dataDirInp.value = res.path;
          }
        } catch (err) {
          alert(window.I18N ? window.I18N.t('settings.browse_err', { err: err.message }) : err.message);
        }
      });
    }
    if (openDataBtn) {
      openDataBtn.addEventListener('click', async () => {
        try {
          await API.openDataDir();
        } catch (err) {
          alert(window.I18N ? window.I18N.t('settings.open_err', { err: err.message }) : err.message);
        }
      });
    }
  },

  appCatalog: [],
  _pendingAppIconDataUrl: '',
  hardwareCatalog: [],
  _pendingHwImageDataUrl: '',

  _escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  },

  _renderIconHtml(icon, title = '') {
    const ic = String(icon || '').trim();
    if (ic.startsWith('data:image/') || ic.startsWith('http://') || ic.startsWith('https://') || ic.startsWith('/')) {
      return `<img class="app-icon-img" src="${this._escapeHtml(ic)}" alt="${this._escapeHtml(title)}">`;
    }
    if (ic) {
      return `<span class="app-icon-emoji">${this._escapeHtml(ic)}</span>`;
    }
    const ch = (title || '?').trim().charAt(0).toUpperCase() || '?';
    return `<span class="app-icon-fallback">${this._escapeHtml(ch)}</span>`;
  },

  bindAppsEvents() {
    const fileInput = this._el('app-catalog-icon-file');
    const previewEl = this._el('app-catalog-icon-preview');
    const titleInput = this._el('app-catalog-title');
    const urlInput = this._el('app-catalog-url-input');
    const btnAdd = this._el('btn-add-catalog-app');
    const listEl = this._el('apps-catalog-list');

    const updatePreview = () => {
      if (!previewEl) return;
      const ic = this._pendingAppIconDataUrl;
      const t = titleInput ? titleInput.value.trim() : '';
      previewEl.innerHTML = ic ? this._renderIconHtml(ic, t) : '⚙';
    };

    if (fileInput) {
      fileInput.addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (ev) => {
          const dataUrl = String(ev.target.result || '');
          if (!dataUrl) return;
          if (file.type === 'image/svg+xml' || dataUrl.startsWith('data:image/svg+xml')) {
            this._pendingAppIconDataUrl = dataUrl;
            updatePreview();
            return;
          }
          // Redimensionăm imaginile raster la max 48x48 pentru a rămâne compacte și rapide
          const img = new Image();
          img.onload = () => {
            const size = 48;
            const canvas = document.createElement('canvas');
            canvas.width = size;
            canvas.height = size;
            const ctx = canvas.getContext('2d');
            const scale = Math.min(size / img.width, size / img.height);
            const dw = img.width * scale;
            const dh = img.height * scale;
            ctx.clearRect(0, 0, size, size);
            ctx.drawImage(img, (size - dw) / 2, (size - dh) / 2, dw, dh);
            this._pendingAppIconDataUrl = canvas.toDataURL('image/png');
            updatePreview();
          };
          img.onerror = () => {
            this._pendingAppIconDataUrl = dataUrl;
            updatePreview();
          };
          img.src = dataUrl;
        };
        reader.readAsDataURL(file);
      });
    }

    const addApp = async () => {
      const title = titleInput ? titleInput.value.trim() : '';
      if (!title) {
        alert(window.I18N ? window.I18N.t('settings.software.need_title') : 'Please enter the software title.');
        return;
      }
      const iconVal = this._pendingAppIconDataUrl || '';
      const downloadUrl = urlInput ? urlInput.value.trim() : '';
      const newId = `app_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      this.appCatalog.push({ id: newId, title, icon: iconVal, download_url: downloadUrl });
      if (titleInput) titleInput.value = '';
      if (urlInput) urlInput.value = '';
      if (fileInput) fileInput.value = '';
      this._pendingAppIconDataUrl = '';
      updatePreview();
      this.renderAppsCatalog();
      await this.saveAppsCatalog();
    };

    if (btnAdd) btnAdd.addEventListener('click', addApp);
    [titleInput, urlInput].forEach((inp) => {
      if (!inp) return;
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          addApp();
        }
      });
    });

    if (listEl) {
      listEl.addEventListener('click', async (e) => {
        const delBtn = e.target.closest('.apps-catalog-remove-btn');
        if (delBtn) {
          const appId = delBtn.getAttribute('data-app-id');
          this.appCatalog = this.appCatalog.filter((a) => a.id !== appId);
          this.renderAppsCatalog();
          await this.saveAppsCatalog();
          return;
        }
        const linkEditBtn = e.target.closest('.apps-catalog-edit-link-btn');
        if (linkEditBtn) {
          const appId = linkEditBtn.getAttribute('data-app-id');
          const appObj = this.appCatalog.find((a) => a.id === appId);
          if (!appObj) return;
          const promptTxt = window.I18N
            ? window.I18N.t('settings.software.prompt_dl', { title: appObj.title })
            : `Download link for "${appObj.title}":`;
          const nextUrl = prompt(promptTxt, appObj.download_url || '');
          if (nextUrl === null) return;
          appObj.download_url = nextUrl.trim();
          this.renderAppsCatalog();
          await this.saveAppsCatalog();
          return;
        }
        const openTitle = e.target.closest('.apps-catalog-item-title.has-link');
        if (openTitle) {
          const url = openTitle.getAttribute('data-open-url') || '';
          if (url && API.openExternalUrl) API.openExternalUrl(url).catch(() => {});
        }
      });
    }
  },

  async loadAppsCatalog() {
    try {
      const res = await API.fetchAppsCatalog();
      this.appCatalog = Array.isArray(res && res.apps) ? res.apps : [];
    } catch (_) {
      this.appCatalog = [];
    }
    this.renderAppsCatalog();
  },

  renderAppsCatalog() {
    const listEl = this._el('apps-catalog-list');
    if (!listEl) return;
    if (this.appCatalog.length === 0) {
      const emptyTxt = window.I18N ? window.I18N.t('settings.software.empty') : 'No software added yet.';
      listEl.innerHTML = `<div class="apps-catalog-empty">${this._escapeHtml(emptyTxt)}</div>`;
      return;
    }
    const linkSvg = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>';
    listEl.innerHTML = this.appCatalog
      .map((app) => {
        const dUrl = String(app.download_url || '').trim();
        const openTitle = window.I18N ? window.I18N.t('settings.software.open_dl', { url: dUrl }) : `Open download: ${dUrl}`;
        const editTitle = dUrl
          ? (window.I18N ? window.I18N.t('settings.software.edit_dl', { url: dUrl }) : `Edit download link (${dUrl})`)
          : (window.I18N ? window.I18N.t('settings.software.add_dl') : 'Add download link');
        const removeTitle = window.I18N ? window.I18N.t('settings.software.remove') : 'Remove software';
        return `
          <div class="apps-catalog-item" data-app-id="${this._escapeHtml(app.id)}">
            <span class="apps-catalog-item-icon">${this._renderIconHtml(app.icon, app.title)}</span>
            <span class="apps-catalog-item-title ${dUrl ? 'has-link' : ''}" ${dUrl ? `data-open-url="${this._escapeHtml(dUrl)}" title="${this._escapeHtml(openTitle)}"` : ''}>${this._escapeHtml(app.title)}</span>
            <button type="button" class="apps-catalog-edit-link-btn ${dUrl ? 'has-url' : ''}" data-app-id="${this._escapeHtml(app.id)}" title="${this._escapeHtml(editTitle)}">${linkSvg}</button>
            <button type="button" class="apps-catalog-remove-btn" data-app-id="${this._escapeHtml(app.id)}" title="${this._escapeHtml(removeTitle)}">×</button>
          </div>
        `;
      })
      .join('');
  },

  async saveAppsCatalog() {
    try {
      const res = await API.updateAppsCatalog(this.appCatalog);
      if (res && Array.isArray(res.apps)) {
        this.appCatalog = res.apps;
      }
      if (window.treeMap && typeof window.treeMap.setAppCatalog === 'function') {
        window.treeMap.setAppCatalog(this.appCatalog);
      }
    } catch (err) {
      alert(window.I18N ? window.I18N.t('settings.software.save_err', { err: err.message }) : err.message);
    }
  },

  bindHardwareEvents() {
    const fileInput = this._el('hw-catalog-image-file');
    const previewEl = this._el('hw-catalog-image-preview');
    const titleInput = this._el('hw-catalog-title');
    const priceInput = this._el('hw-catalog-price');
    const urlInput = this._el('hw-catalog-url-input');
    const btnAdd = this._el('btn-add-catalog-hw');
    const listEl = this._el('hw-catalog-list');

    const updatePreview = () => {
      if (!previewEl) return;
      const ic = this._pendingHwImageDataUrl;
      const t = titleInput ? titleInput.value.trim() : '';
      previewEl.innerHTML = ic ? this._renderIconHtml(ic, t) : '🖥';
    };

    if (fileInput) {
      fileInput.addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (ev) => {
          const dataUrl = String(ev.target.result || '');
          if (!dataUrl) return;
          if (file.type === 'image/svg+xml' || dataUrl.startsWith('data:image/svg+xml')) {
            this._pendingHwImageDataUrl = dataUrl;
            updatePreview();
            return;
          }
          // Păstrăm rezoluție generoasă (max 720px) pentru preview-ul mare al imaginii hardware
          const img = new Image();
          img.onload = () => {
            const maxDim = 720;
            const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
            const dw = Math.max(1, Math.round(img.width * scale));
            const dh = Math.max(1, Math.round(img.height * scale));
            const canvas = document.createElement('canvas');
            canvas.width = dw;
            canvas.height = dh;
            const ctx = canvas.getContext('2d');
            ctx.clearRect(0, 0, dw, dh);
            ctx.drawImage(img, 0, 0, dw, dh);
            const mimeOut = file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
            this._pendingHwImageDataUrl = canvas.toDataURL(mimeOut, 0.88);
            updatePreview();
          };
          img.onerror = () => {
            this._pendingHwImageDataUrl = dataUrl;
            updatePreview();
          };
          img.src = dataUrl;
        };
        reader.readAsDataURL(file);
      });
    }

    const addHw = async () => {
      const title = titleInput ? titleInput.value.trim() : '';
      if (!title) {
        alert(window.I18N ? window.I18N.t('settings.hardware.need_title') : 'Please enter the hardware title.');
        return;
      }
      const imageVal = this._pendingHwImageDataUrl || '';
      const priceVal = priceInput ? priceInput.value.trim() : '';
      const buyUrlVal = urlInput ? urlInput.value.trim() : '';
      const newId = `hw_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      this.hardwareCatalog.push({
        id: newId,
        title,
        image: imageVal,
        price: priceVal,
        buy_url: buyUrlVal,
      });
      if (titleInput) titleInput.value = '';
      if (priceInput) priceInput.value = '';
      if (urlInput) urlInput.value = '';
      if (fileInput) fileInput.value = '';
      this._pendingHwImageDataUrl = '';
      updatePreview();
      this.renderHardwareCatalog();
      await this.saveHardwareCatalog();
    };

    if (btnAdd) btnAdd.addEventListener('click', addHw);
    [titleInput, priceInput, urlInput].forEach((inp) => {
      if (!inp) return;
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          addHw();
        }
      });
    });

    if (listEl) {
      listEl.addEventListener('click', async (e) => {
        const delBtn = e.target.closest('.hw-catalog-remove-btn');
        if (delBtn) {
          const hwId = delBtn.getAttribute('data-hw-id');
          this.hardwareCatalog = this.hardwareCatalog.filter((h) => h.id !== hwId);
          this.renderHardwareCatalog();
          await this.saveHardwareCatalog();
          return;
        }
        const editBtn = e.target.closest('.hw-catalog-edit-btn');
        if (editBtn) {
          const hwId = editBtn.getAttribute('data-hw-id');
          const hwObj = this.hardwareCatalog.find((h) => h.id === hwId);
          if (!hwObj) return;
          const curLabel = window.I18N ? window.I18N.currencyLabel(this.selectedCurrency) : this.selectedCurrency;
          const pPrice = window.I18N
            ? window.I18N.t('settings.hardware.prompt_price', { cur: curLabel, title: hwObj.title })
            : `Price in ${curLabel} for "${hwObj.title}":`;
          const nextPrice = prompt(pPrice, hwObj.price || '');
          if (nextPrice !== null) hwObj.price = nextPrice.trim();
          const pBuy = window.I18N
            ? window.I18N.t('settings.hardware.prompt_buy', { title: hwObj.title })
            : `Purchase link for "${hwObj.title}":`;
          const nextUrl = prompt(pBuy, hwObj.buy_url || '');
          if (nextUrl !== null) hwObj.buy_url = nextUrl.trim();
          this.renderHardwareCatalog();
          await this.saveHardwareCatalog();
          return;
        }
        const iconClick = e.target.closest('.hw-catalog-preview-trigger');
        if (iconClick) {
          const hwId = iconClick.getAttribute('data-hw-id');
          const hwObj = this.hardwareCatalog.find((h) => h.id === hwId);
          if (hwObj && window.treeMap && typeof window.treeMap.openHardwareImagePreview === 'function') {
            window.treeMap.openHardwareImagePreview(hwObj);
          }
          return;
        }
        const openTitle = e.target.closest('.apps-catalog-item-title.has-link');
        if (openTitle) {
          const url = openTitle.getAttribute('data-open-url') || '';
          if (url && API.openExternalUrl) API.openExternalUrl(url).catch(() => {});
        }
      });
    }
  },

  async loadHardwareCatalog() {
    try {
      const res = await API.fetchHardwareCatalog();
      this.hardwareCatalog = Array.isArray(res && res.hardware) ? res.hardware : [];
    } catch (_) {
      this.hardwareCatalog = [];
    }
    this.renderHardwareCatalog();
  },

  _formatHardwarePrice(rawPrice) {
    if (window.I18N) {
      return window.I18N.formatPrice(rawPrice, this.selectedCurrency);
    }
    const s = String(rawPrice || '').trim();
    return s ? `${s} €` : '';
  },

  renderHardwareCatalog() {
    const listEl = this._el('hw-catalog-list');
    if (!listEl) return;
    if (this.hardwareCatalog.length === 0) {
      const curLabel = window.I18N ? window.I18N.currencyLabel(this.selectedCurrency) : this.selectedCurrency;
      const emptyTxt = window.I18N
        ? window.I18N.t('settings.hardware.empty', { cur: curLabel })
        : 'No hardware added yet.';
      listEl.innerHTML = `<div class="apps-catalog-empty">${this._escapeHtml(emptyTxt)}</div>`;
      return;
    }
    const linkSvg = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>';
    const previewTitle = window.I18N ? window.I18N.t('settings.hardware.click_preview') : 'Click to preview image';
    const editTitle = window.I18N ? window.I18N.t('settings.hardware.edit') : 'Edit price / purchase link';
    const removeTitle = window.I18N ? window.I18N.t('settings.hardware.remove') : 'Remove hardware';
    listEl.innerHTML = this.hardwareCatalog
      .map((hw) => {
        const bUrl = String(hw.buy_url || '').trim();
        const priceStr = this._formatHardwarePrice(hw.price);
        const openTitle = window.I18N ? window.I18N.t('settings.hardware.open_buy', { url: bUrl }) : `Open purchase page: ${bUrl}`;
        return `
          <div class="apps-catalog-item hw-catalog-item" data-hw-id="${this._escapeHtml(hw.id)}">
            <span class="apps-catalog-item-icon hw-catalog-preview-trigger" data-hw-id="${this._escapeHtml(hw.id)}" title="${this._escapeHtml(previewTitle)}">${this._renderIconHtml(hw.image, hw.title)}</span>
            <span class="apps-catalog-item-title ${bUrl ? 'has-link' : ''}" ${bUrl ? `data-open-url="${this._escapeHtml(bUrl)}" title="${this._escapeHtml(openTitle)}"` : ''}>${this._escapeHtml(hw.title)}</span>
            ${priceStr ? `<span class="hw-catalog-price-tag">${this._escapeHtml(priceStr)}</span>` : ''}
            <button type="button" class="apps-catalog-edit-link-btn hw-catalog-edit-btn ${bUrl ? 'has-url' : ''}" data-hw-id="${this._escapeHtml(hw.id)}" title="${this._escapeHtml(editTitle)}">${linkSvg}</button>
            <button type="button" class="apps-catalog-remove-btn hw-catalog-remove-btn" data-hw-id="${this._escapeHtml(hw.id)}" title="${this._escapeHtml(removeTitle)}">×</button>
          </div>
        `;
      })
      .join('');
  },

  async saveHardwareCatalog() {
    try {
      const res = await API.updateHardwareCatalog(this.hardwareCatalog);
      if (res && Array.isArray(res.hardware)) {
        this.hardwareCatalog = res.hardware;
      }
      if (window.treeMap && typeof window.treeMap.setHardwareCatalog === 'function') {
        window.treeMap.setHardwareCatalog(this.hardwareCatalog);
      }
    } catch (err) {
      alert(window.I18N ? window.I18N.t('settings.hardware.save_err', { err: err.message }) : err.message);
    }
  },

  bindShortcutsEvents() {
    const listEl = this._el('settings-shortcuts-list');
    if (!listEl) return;
    let listeningId = null;

    const stopListening = () => {
      if (!listeningId) return;
      listeningId = null;
      this.renderShortcutsList();
    };

    listEl.addEventListener('click', (e) => {
      const resetBtn = e.target.closest('.shortcut-reset-btn');
      if (resetBtn) {
        const id = resetBtn.getAttribute('data-shortcut-id');
        if (id && this.defaultShortcuts[id]) {
          this.shortcuts[id] = this.defaultShortcuts[id];
          this.renderShortcutsList();
        }
        return;
      }
      const capBtn = e.target.closest('.shortcut-capture-btn');
      if (capBtn) {
        const id = capBtn.getAttribute('data-shortcut-id');
        listeningId = id;
        listEl.querySelectorAll('.shortcut-capture-btn').forEach((b) => b.classList.remove('is-listening'));
        capBtn.classList.add('is-listening');
        capBtn.textContent = window.I18N ? window.I18N.t('settings.shortcuts.press') : 'Press keys...';
      }
    });

    window.addEventListener('keydown', (e) => {
      if (!listeningId) return;
      e.preventDefault();
      e.stopPropagation();
      const combo = this.formatEventShortcut(e);
      if (!combo) return;
      this.shortcuts[listeningId] = combo;
      stopListening();
    }, true);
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

  switchCategoryTab(catName) {
    this.closeAllDropdowns();
    document.querySelectorAll('.settings-cat-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-settings-cat') === catName);
    });
    document.querySelectorAll('.settings-cat-pane').forEach((pane) => {
      pane.classList.toggle('active', pane.id === `settings-cat-${catName}`);
    });
  },

  switchTab(tabName) {
    this.closeAllDropdowns();
    document.querySelectorAll('.agent-subtab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-tab') === tabName);
    });
    document.querySelectorAll('#settings-cat-agents .settings-tab-pane').forEach((pane) => {
      pane.classList.toggle('active', pane.id === `tab-${tabName}`);
    });
  },

  async testAgentKey(agent) {
    const def = this.agentDefaults[agent] || { model: 'gemini-4-argon', level: 'medium' };
    const key = this._val(`key-${agent}`);
    const model = this._val(`model-${agent}`, def.model);
    const level = this._val(`level-${agent}`, def.level);
    const resultSpan = this._el(`test-result-${agent}`);

    if (!resultSpan) return;
    resultSpan.style.color = 'var(--text-muted)';
    resultSpan.textContent = window.I18N ? window.I18N.t('settings.testing') : 'Testing connection...';

    try {
      const res = await API.testKey(key, model, level, agent);
      resultSpan.style.color = res.ok ? 'var(--accent-green)' : 'var(--accent-red)';
      resultSpan.textContent = res.message;
    } catch (err) {
      resultSpan.style.color = 'var(--accent-red)';
      resultSpan.textContent = `Error: ${err.message}`;
    }
  },

  async open(focusSection = null) {
    try {
      this.currentSettings = await API.fetchSettings();
      this.populateForm(this.currentSettings);
      await this.loadAppsCatalog();
      await this.loadHardwareCatalog();
      const modal = this._el('settings-modal');
      if (modal) modal.classList.add('open');
      if (focusSection === 'apps') {
        this.switchCategoryTab('software');
      } else if (focusSection === 'hardware') {
        this.switchCategoryTab('hardware');
      } else if (focusSection === 'agents') {
        this.switchCategoryTab('agents');
      } else {
        this.switchCategoryTab('general');
      }
    } catch (e) {
      alert(window.I18N ? window.I18N.t('settings.load_err', { err: e.message }) : e.message);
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
    if (s && (s.language === 'en' || s.language === 'ro')) {
      this.applyLang(s.language);
    }
    if (s && (s.currency === 'EUR' || s.currency === 'USD' || s.currency === 'RON')) {
      this.applyCurrency(s.currency);
    }
    if (s && (s.theme === 'dark' || s.theme === 'light')) {
      this.applyTheme(s.theme);
    }
    const snapCb = this._el('setting-snap-grid');
    if (snapCb) {
      let snapVal = false;
      if (s && typeof s.snap_to_grid === 'boolean') {
        snapVal = s.snap_to_grid;
      } else {
        try { snapVal = localStorage.getItem('academic_tree_snap_to_grid') === 'true'; } catch (_) {}
      }
      snapCb.checked = snapVal;
      if (window.treeMap) window.treeMap.snapToGrid = snapVal;
    }
    const dataDirInp = this._el('setting-data-dir');
    if (dataDirInp && s && typeof s.data_dir === 'string') {
      dataDirInp.value = s.data_dir;
    }
    if (s && s.shortcuts && typeof s.shortcuts === 'object') {
      this.applyShortcuts(s.shortcuts);
    } else {
      this.applyShortcuts(this.defaultShortcuts);
    }
    const agents = (s && s.agents) || {};

    this.agentsList.forEach((agent) => {
      const def = this.agentDefaults[agent] || { model: 'gemini-4-argon', level: 'medium' };
      const cfg = agents[agent] || {};
      const savedKey = cfg.api_key || '';

      this._setVal(`key-${agent}`, savedKey);
      this._setVal(`model-${agent}`, cfg.model || def.model);
      this._setVal(`level-${agent}`, cfg.level || def.level);

      const res = this._el(`test-result-${agent}`);
      if (res) res.textContent = '';
    });
  },

  async save() {
    const snapCb = this._el('setting-snap-grid');
    const snapEnabled = snapCb ? Boolean(snapCb.checked) : false;
    try { localStorage.setItem('academic_tree_snap_to_grid', snapEnabled ? 'true' : 'false'); } catch (_) {}
    if (window.treeMap) window.treeMap.snapToGrid = snapEnabled;

    const prevDataDir = (this.currentSettings && this.currentSettings.data_dir) || '';
    const nextDataDir = this._val('setting-data-dir');

    const update = {
      language: this.selectedLang,
      theme: this.selectedTheme,
      currency: this.selectedCurrency,
      snap_to_grid: snapEnabled,
      shortcuts: { ...this.shortcuts },
      shared_key: false,
      use_vertex_ai: false,
      agents: {},
    };
    if (nextDataDir) {
      update.data_dir = nextDataDir;
    }

    this.agentsList.forEach((agent) => {
      const def = this.agentDefaults[agent] || { model: 'gemini-4-argon', level: 'medium' };
      const key = this._val(`key-${agent}`);
      const model = this._val(`model-${agent}`, def.model);
      const level = this._val(`level-${agent}`, def.level);

      update.agents[agent] = {
        api_key: key,
        clear_key: key === '',
        model,
        level,
      };

      try {
        localStorage.removeItem(`academic_tree_key_${agent}`);
      } catch (_) {}
    });

    try {
      await API.updateSettings(update);
      this.close();
      if (nextDataDir && nextDataDir !== prevDataDir) {
        if (window.reloadExplorerTree) await window.reloadExplorerTree();
        if (window.treeMap && window.treeMap.loadKind) {
          await window.treeMap.loadKind(window.treeMap.currentKind || 'disciplines', false);
        }
      }
      if (typeof AgentsPanel !== 'undefined') {
        AgentsPanel.refreshStatus();
      }
    } catch (e) {
      alert(window.I18N ? window.I18N.t('settings.save_err', { err: e.message }) : e.message);
    }
  },
};
