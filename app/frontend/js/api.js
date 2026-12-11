/**
 * api.js - Client REST pentru comunicarea cu serverul FastAPI.
 */

const API = {
  async get(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP Error ${res.status}: ${await res.text()}`);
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
    if (!res.ok) throw new Error(`HTTP Error ${res.status}: ${await res.text()}`);
    return res.json();
  },

  async put(url, data = {}) {
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    if (!res.ok) throw new Error(`HTTP Error ${res.status}: ${await res.text()}`);
    return res.json();
  },

  async delete(url) {
    const res = await fetch(url, { method: 'DELETE' });
    if (!res.ok) throw new Error(`HTTP Error ${res.status}`);
    return res.json();
  },

  // Discipline & Graf
  fetchDisciplines() {
    return this.get('/api/disciplines');
  },

  updateDisciplineSelection(selectedIds) {
    return this.put('/api/disciplines/selection', { selected_ids: selectedIds || [] });
  },

  openPdfFolder() {
    return this.post('/api/open-pdf-folder');
  },

  openDisciplinePdf(did) {
    return this.post('/api/open-discipline-pdf/' + String(did).split('/').map(encodeURIComponent).join('/'));
  },

  uploadDisciplinePdf(did, filename, dataBase64) {
    return this.post('/api/discipline-pdf/' + String(did).split('/').map(encodeURIComponent).join('/'), {
      filename: filename || 'fisa.pdf',
      content_base64: dataBase64 || '',
    });
  },

  fetchGraph(kind) {
    return this.get(`/api/graph/${kind}`);
  },

  fetchLineage(kind, nid) {
    return this.get(`/api/node/${kind}/${encodeURIComponent(nid)}/lineage`);
  },

  // Agenți & Mesaje
  fetchAgentStatus() {
    return this.get('/api/agents/status');
  },

  fetchMessages(limit = 150) {
    return this.get(`/api/messages?limit=${limit}`);
  },

  startAgents(budgetMinutes = 0) {
    return this.post('/api/agents/start', { budget_minutes: budgetMinutes });
  },

  stopAgents() {
    return this.post('/api/agents/stop');
  },

  resumeAgents(budgetMinutes = null) {
    const payload = { budget_minutes: budgetMinutes };
    return this.post('/api/agents/resume', payload);
  },

  resetAgents() {
    return this.post('/api/agents/reset');
  },

  reconsiderAgent(agent, topicIds = [], instruction = '', signal = null, kind = 'topics') {
    return this.post('/api/agents/reconsider', {
      agent,
      topic_ids: topicIds || [],
      instruction: instruction || '',
      kind: kind || 'topics',
    }, signal);
  },

  sendUserMessage(message, topicIds = []) {
    return this.post('/api/agents/user-message', { message, topic_ids: topicIds });
  },

  // Muchii & Istoric
  addEdge(kind, src, dst, reason = '') {
    return this.post('/api/edges/add', { kind, src, dst, reason });
  },

  removeEdge(kind, src, dst) {
    return this.post('/api/edges/remove', { kind, src, dst });
  },

  undoHistory() {
    return this.post('/api/history/undo');
  },

  redoHistory() {
    return this.post('/api/history/redo');
  },

  // Editare Noduri, Taguri, Software, Hardware, Note, Banner
  editTopic(tid, data) {
    return this.put('/api/topic/' + encodeURIComponent(tid), data);
  },

  deleteTopic(tid) {
    return this.delete('/api/topic/' + String(tid).split('/').map(encodeURIComponent).join('/'));
  },

  editDiscipline(did, data) {
    return this.put('/api/discipline/' + String(did).split('/').map(encodeURIComponent).join('/'), data);
  },

  deleteDiscipline(did) {
    return this.delete('/api/discipline/' + String(did).split('/').map(encodeURIComponent).join('/'));
  },

  editCourse(nid, data) {
    return this.put('/api/course/' + String(nid).split('/').map(encodeURIComponent).join('/'), data || {});
  },

  updateCourseSettings(nid, data) {
    return this.put('/api/course-settings/' + String(nid).split('/').map(encodeURIComponent).join('/'), data || {});
  },

  updateTopicSettings(tid, data) {
    return this.put('/api/topic-settings/' + String(tid).split('/').map(encodeURIComponent).join('/'), data || {});
  },

  editDisciplineItem(did, itemKey, data) {
    return this.put('/api/discipline-items/edit', { discipline_id: did, item_key: itemKey, ...(data || {}) });
  },

  reorderDisciplineItems(did, orderedKeys) {
    return this.post('/api/discipline-items/reorder', { discipline_id: did, ordered_keys: orderedKeys || [] });
  },

  updateDisciplineBibliography(did, bibliography, indexMap = null) {
    return this.put('/api/discipline-bibliography', {
      discipline_id: did,
      bibliography: bibliography || [],
      index_map: indexMap || null,
    });
  },

  addManualDiscipline(data) {
    return this.post('/api/disciplines/manual', data || {});
  },

  addManualItem(data) {
    return this.post('/api/discipline-items/manual', data || {});
  },

  deleteManualItem(did, itemKey) {
    return this.post('/api/discipline-items/delete', { discipline_id: did, item_key: itemKey });
  },

  addManualTopic(data) {
    return this.post('/api/topics/manual', data || {});
  },

  updateNodeTags(nid, data) {
    return this.put('/api/node-tags/' + String(nid).split('/').map(encodeURIComponent).join('/'), data || {});
  },

  fetchAppsCatalog() {
    return this.get('/api/apps-catalog');
  },

  updateAppsCatalog(apps) {
    return this.put('/api/apps-catalog', { apps: apps || [] });
  },

  updateNodeApps(nid, data) {
    return this.put('/api/node-apps/' + String(nid).split('/').map(encodeURIComponent).join('/'), data || {});
  },

  fetchHardwareCatalog() {
    return this.get('/api/hardware-catalog');
  },

  updateHardwareCatalog(hardware) {
    return this.put('/api/hardware-catalog', { hardware: hardware || [] });
  },

  updateNodeHardware(nid, data) {
    return this.put('/api/node-hardware/' + String(nid).split('/').map(encodeURIComponent).join('/'), data || {});
  },

  updateNodeEmoji(nid, emoji) {
    return this.put('/api/node-emoji/' + String(nid).split('/').map(encodeURIComponent).join('/'), { emoji: emoji || '' });
  },

  updateNodeNotes(nid, notes) {
    return this.put('/api/node-notes/' + String(nid).split('/').map(encodeURIComponent).join('/'), { notes: notes || '' });
  },

  updateNodeBanner(nid, banner) {
    return this.put('/api/node-banner/' + String(nid).split('/').map(encodeURIComponent).join('/'), { banner: banner || '' });
  },

  // Note & Grupuri pe hartă, Taburi, Gantt, Canvas-uri
  saveMapNote(note) {
    return this.post('/api/map-notes', note || {});
  },

  deleteMapNote(kind, noteId) {
    return this.delete(`/api/map-notes/${encodeURIComponent(kind)}/${encodeURIComponent(noteId)}`);
  },

  saveMapGroup(group) {
    return this.post('/api/map-groups', group || {});
  },

  deleteMapGroup(kind, groupId) {
    return this.delete(`/api/map-groups/${encodeURIComponent(kind)}/${encodeURIComponent(groupId)}`);
  },

  saveTabPrefs(kind, tabs) {
    return this.put(`/api/tab-prefs/${encodeURIComponent(kind)}`, { tabs: tabs || [] });
  },

  getGanttPrefs() {
    return this.get('/api/gantt-prefs');
  },

  saveGanttPrefs(prefs) {
    return this.put('/api/gantt-prefs', prefs || {});
  },

  listCanvases() {
    return this.get('/api/canvases');
  },

  createCanvas(name, kind) {
    return this.post('/api/canvases', { name, kind });
  },

  saveCanvas(cid, data) {
    return this.put(`/api/canvases/${encodeURIComponent(cid)}`, data || {});
  },

  deleteCanvas(cid) {
    return this.delete(`/api/canvases/${encodeURIComponent(cid)}`);
  },

  // Fișiere & Foldere & Linkuri
  uploadDisciplineFile(did, data) {
    return this.post('/api/discipline-files/upload', { discipline_id: did, ...(data || {}) });
  },

  moveDisciplineFile(did, fileId, fromKey, toKey) {
    return this.post('/api/discipline-files/move', {
      discipline_id: did,
      file_id: fileId,
      from_key: fromKey || '',
      to_key: toKey || '',
    });
  },

  deleteDisciplineFile(did, fileId, itemKey) {
    return this.post('/api/discipline-files/delete', {
      discipline_id: did,
      file_id: fileId,
      item_key: itemKey || '',
    });
  },

  openDisciplineFile(did, fileId, itemKey) {
    return this.post('/api/discipline-files/open', {
      discipline_id: did,
      file_id: fileId,
      item_key: itemKey || '',
    });
  },

  renameDisciplineFile(did, fileId, itemKey, newName) {
    return this.post('/api/discipline-files/rename', {
      discipline_id: did,
      file_id: fileId,
      item_key: itemKey || '',
      new_name: newName,
    });
  },

  setDisciplineFileFolder(did, fileId, itemKey, folderId) {
    return this.post('/api/discipline-files/set-folder', {
      discipline_id: did,
      file_id: fileId,
      item_key: itemKey || '',
      folder_id: folderId || '',
    });
  },

  reorderDisciplineFiles(did, orderedRefs) {
    return this.post('/api/discipline-files/reorder', {
      discipline_id: did,
      ordered_refs: orderedRefs || [],
    });
  },

  addDisciplineFolder(did, name, parentId = '', itemKey = '') {
    return this.post('/api/discipline-folders/add', {
      discipline_id: did,
      name,
      parent_id: parentId || '',
      item_key: itemKey || '',
    });
  },

  updateDisciplineFolder(did, folderId, updates) {
    return this.post('/api/discipline-folders/update', {
      discipline_id: did,
      folder_id: folderId,
      ...(updates || {}),
    });
  },

  renameDisciplineFolder(did, folderId, newName) {
    return this.post('/api/discipline-folders/rename', {
      discipline_id: did,
      folder_id: folderId,
      new_name: newName,
    });
  },

  deleteDisciplineFolder(did, folderId) {
    return this.post('/api/discipline-folders/delete', {
      discipline_id: did,
      folder_id: folderId,
    });
  },

  openDisciplineRootFolder(did) {
    return this.post('/api/discipline-files/open-root-folder', { discipline_id: did });
  },

  getAllFilesIndex() {
    return this.get('/api/all-files-index');
  },

  updateTopicFileRefs(topicId, action, item) {
    return this.post('/api/topic-file-refs', { topic_id: topicId, action, item });
  },

  openDisciplineFileByRef(did, ref) {
    return this.post('/api/discipline-files/open-by-ref', { discipline_id: did, ref });
  },

  addDisciplineLink(did, itemKey, url, title = '') {
    return this.post('/api/discipline-links/add', {
      discipline_id: did,
      item_key: itemKey || '',
      url,
      title: title || '',
    });
  },

  renameDisciplineLink(did, linkId, itemKey, newTitle) {
    return this.post('/api/discipline-links/rename', {
      discipline_id: did,
      link_id: linkId,
      item_key: itemKey || '',
      new_title: newTitle,
    });
  },

  deleteDisciplineLink(did, linkId, itemKey) {
    return this.post('/api/discipline-links/delete', {
      discipline_id: did,
      link_id: linkId,
      item_key: itemKey || '',
    });
  },

  reorderDisciplineLinks(did, itemKey, orderedIds) {
    return this.post('/api/discipline-links/reorder', {
      discipline_id: did,
      item_key: itemKey || '',
      ordered_ids: orderedIds || [],
    });
  },

  moveDisciplineLink(did, linkId, fromKey, toKey) {
    return this.post('/api/discipline-links/move', {
      discipline_id: did,
      link_id: linkId,
      from_key: fromKey || '',
      to_key: toKey || '',
    });
  },

  addTopicLink(topicId, url, title = '') {
    return this.post('/api/topic-links/add', { topic_id: topicId, url, title: title || '' });
  },

  renameTopicLink(topicId, linkId, newTitle) {
    return this.post('/api/topic-links/rename', { topic_id: topicId, link_id: linkId, new_title: newTitle });
  },

  deleteTopicLink(topicId, linkId) {
    return this.post('/api/topic-links/delete', { topic_id: topicId, link_id: linkId });
  },

  reorderTopicLinks(topicId, orderedIds) {
    return this.post('/api/topic-links/reorder', { topic_id: topicId, ordered_ids: orderedIds || [] });
  },

  formatMarkdownWithAI(text, fieldType = 'text') {
    return this.post('/api/ai/format-markdown', { text, field_type: fieldType });
  },

  // Setări & Layout & Extragere
  fetchSettings() {
    return this.get('/api/settings');
  },

  updateSettings(data) {
    return this.put('/api/settings', data);
  },

  browseDataDir() {
    return this.post('/api/settings/browse-data-dir');
  },

  openDataDir() {
    return this.post('/api/settings/open-data-dir');
  },

  testKey(apiKey, model, level, agent = 'extractor') {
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

  openExternalUrl(url) {
    return this.post('/api/open-external-url', { url });
  },

  addStudyPeriod(program, year, semester = 1) {
    return this.post('/api/curriculum-structure/period', { program, year, semester });
  },

  removeStudyPeriod(program, year, semester = null) {
    const q = new URLSearchParams({ program, year: String(year) });
    if (semester !== null && semester !== undefined) q.set('semester', String(semester));
    return this.delete(`/api/curriculum-structure/period?${q.toString()}`);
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

  startDrag() {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.start_drag) {
      return window.pywebview.api.start_drag();
    }
    return this.post('/api/window/start_drag');
  },

  dragWindow(dx, dy) {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.drag) {
      return window.pywebview.api.drag(dx, dy);
    }
    return this.post('/api/window/drag', { dx, dy });
  },

  startNativeResize(dir) {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.start_native_resize) {
      return window.pywebview.api.start_native_resize(dir);
    }
    return this.post('/api/window/start_native_resize', { dir });
  },

  resizeWindow(dir, dx, dy) {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.resize_delta) {
      return window.pywebview.api.resize_delta(dir, dx, dy);
    }
    return this.post('/api/window/resize_delta', { dir, dx, dy });
  },

  setGeminiTheme(theme) {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.set_gemini_theme) {
      try { window.pywebview.api.set_gemini_theme(theme); } catch (e) {}
    }
    return this.post('/api/gemini-panel/theme', { theme }).catch(() => {});
  },

  closeGeminiPanel() {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.close_gemini_panel) {
      try { window.pywebview.api.close_gemini_panel(); } catch (e) {}
    }
    return this.post('/api/gemini-panel/close').catch(() => {});
  },

  async openGeminiPanel(payload = {}) {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.open_gemini_panel) {
      try {
        const ok = await window.pywebview.api.open_gemini_panel(payload || {});
        if (ok) return true;
      } catch (e) {}
    }
    try {
      const res = await this.post('/api/gemini-panel/open', payload || {});
      if (res && res.status === 'ok') return true;
    } catch (e) {}
    return this.openGeminiPopup();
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
