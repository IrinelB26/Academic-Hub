/**
 * map.js - Motorul de randare interactiv pentru arborii HOI4:
 *  - Pan & Zoom fluid centrat pe cursor
 *  - Drag & drop pe noduri cu salvarea pozitiei suprascrise
 *  - Randare muchii ortogonale (Bézier pas cu pas) conform reducerii tranzitive
 *  - Evidențiere completă a strămoșilor (ancestors) la click și diminuarea restului hărții
 *  - Minimap cu dreptunghi de vizualizare
 */

class TreeMap {
  constructor(viewportEl, worldEl, svgEl, nodesContainerEl) {
    this.viewport = viewportEl;
    this.world = worldEl;
    this.svg = svgEl;
    this.nodesContainer = nodesContainerEl;

    this.currentKind = 'disciplines'; // 'disciplines' | 'courses' | 'topics'
    this.graphData = null;
    this.activeView = null; // { nodes, edges, layout, stubsMap }
    this.selectedNodeId = null;
    this.isolatedNodeId = null;
    this._savedCameraBeforeIsolate = null;
    this.highlightedDisciplineId = null;
    this.disabledDisciplines = new Set();
    this.ancestorIds = new Set();
    this.descendantIds = new Set();
    this._nodeMap = new Map();

    // Transform camera
    this.x = 80;
    this.y = 80;
    this.scale = 1.0;
    this.minScale = 0.15;
    this.maxScale = 2.5;

    // Pan state
    this.isPanning = false;
    this.panStartX = 0;
    this.panStartY = 0;

    // Poziții manuale temporare pentru noduri mutate prin drag & drop pe hartă
    this.manualPositions = new Map();
    this.snapToGrid = (() => {
      try { return localStorage.getItem('academic_tree_snap_to_grid') === 'true'; } catch (_) { return false; }
    })();
    this.gridStep = 24;
    this.isDraggingNode = false;
    this.draggedNodeId = null;
    this.dragNodeEl = null;
    this.dragStartMouseX = 0;
    this.dragStartMouseY = 0;
    this.dragNodeOrigX = 0;
    this.dragNodeOrigY = 0;
    this._hasDraggedNode = false;

    // Conexiuni manuale interactive (drag-to-connect din buline)
    this.isConnecting = false;
    this.connectFromId = null;
    this.connectPortType = null;

    // Meniuri de chenare multiple simultan
    this._inspectorPanels = new Map();
    this._activeInspectorPanel = null;
    this._topInspectorZ = 150;
    this.activeCanvas = null;

    this.initEvents();
    this._initCanvasUI();
    this._initGanttUI();
  }

  initEvents() {
    // Pan & Drag (Click stânga în gol resetează selecția; Click dreapta păstrează selecția și permite drag & drop pe hartă)
    this.viewport.addEventListener('mousedown', (e) => this.onMouseDown(e));
    this.viewport.addEventListener('contextmenu', (e) => e.preventDefault());
    this.viewport.addEventListener('auxclick', (e) => {
      if (e.button === 1) e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => this.onMouseMove(e));
    window.addEventListener('mouseup', (e) => this.onMouseUp(e));
    window.addEventListener('blur', () => this.onMouseUp());

    // Resetare sigură la părăsirea ferestrei
    window.addEventListener('mouseleave', () => {
      if (this.isPanning) {
        this.isPanning = false;
        this.viewport.classList.remove('panning');
        document.body.classList.remove('is-panning');
      }
    });

    // Zoom cu roata centrat pe cursor
    this.viewport.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });

    // Ascultători pentru tasta Ctrl (pentru ștergerea conexiunilor la click)
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Control' || e.key === 'Meta') {
        document.body.classList.add('ctrl-pressed');
      }
    });
    window.addEventListener('keyup', (e) => {
      if (e.key === 'Control' || e.key === 'Meta') {
        document.body.classList.remove('ctrl-pressed');
      }
    });

    // Prindere globală în faza de captură pentru Ctrl + Click pe conexiuni (pentru a nu fi interceptat de pan)
    window.addEventListener('mousedown', (e) => {
      if (e.button === 0 && (e.ctrlKey || e.metaKey)) {
        const hit = e.target.closest && e.target.closest('.edge-group, .edge-path, .edge-hit-area');
        if (hit) {
          e.stopPropagation();
          e.preventDefault();
          const edgeId = hit.getAttribute('data-edge-id') || (hit.id ? hit.id.replace('edge-', '') : null);
          if (edgeId) {
            this.handleRemoveConnection(edgeId);
          }
        }
      }
    }, true);

    window.addEventListener('click', (e) => {
      if (e.button === 0 && (e.ctrlKey || e.metaKey)) {
        const hit = e.target.closest && e.target.closest('.edge-group, .edge-path, .edge-hit-area');
        if (hit) {
          e.stopPropagation();
          e.preventDefault();
        }
      }
    }, true);

    // Meniurile chenarelor sunt create dinamic per nod prin _getOrCreateInspectorPanel()

    // Închide popover-ul de emoji și meniurile notițelor/grupurilor la click în afara lor
    document.addEventListener('mousedown', (e) => {
      if (!e.target.closest('.inspector-emoji-picker-wrap')) {
        document.querySelectorAll('.inspector-emoji-popover.open').forEach((p) => p.classList.remove('open'));
      }
      if (!e.target.closest('.map-note-menu-wrap')) {
        document.querySelectorAll('.map-note-menu.open').forEach((m) => m.classList.remove('open'));
      }
      if (!e.target.closest('.map-group-menu-wrap')) {
        document.querySelectorAll('.map-group-menu.open').forEach((m) => m.classList.remove('open'));
      }
      if (!e.target.closest('.inspector-banner-picker-wrap')) {
        document.querySelectorAll('.inspector-banner-popover.open').forEach((p) => p.classList.remove('open'));
      }
      if (!e.target.closest('.inspector-node-settings-wrap')) {
        document.querySelectorAll('.inspector-node-settings-popover.open').forEach((p) => p.classList.remove('open'));
      }
      if (!e.target.closest('.inspector-tab-add-wrap')) {
        document.querySelectorAll('.inspector-tab-add-menu.open').forEach((m) => m.classList.remove('open'));
      }
    });

    // Deschidere link-uri externe (browser default) și fișiere din baza de date din textul Markdown
    document.addEventListener('click', async (e) => {
      const extLink = e.target.closest && e.target.closest('a.md-external-link');
      if (extLink) {
        e.preventDefault();
        e.stopPropagation();
        const url = extLink.getAttribute('data-external-url') || extLink.getAttribute('href') || '';
        if (url) {
          try {
            await API.openExternalUrl(url);
          } catch (err) {
            alert(`Nu s-a putut deschide linkul: ${err.message}`);
          }
        }
        return;
      }
      const dbLink = e.target.closest && e.target.closest('a.md-db-file-link');
      if (dbLink) {
        e.preventDefault();
        e.stopPropagation();
        const ref = dbLink.getAttribute('data-db-file-ref') || '';
        const panel = dbLink.closest('.inspector-panel-instance');
        const pNode = panel && panel._inspectedNode;
        const prefDid = pNode ? (this.currentKind === 'disciplines' ? pNode.id : (pNode.discipline_id || pNode.owner_discipline || '')) : '';
        if (ref) {
          try {
            await API.openDisciplineFileByRef(prefDid, ref);
          } catch (err) {
            alert(`Nu s-a putut deschide fișierul: ${err.message}`);
          }
        }
      }
    });

    window.addEventListener('keydown', (e) => {
      if (this.isDrawingGroupMode && (typeof SettingsModal !== 'undefined' ? SettingsModal.matchesShortcut(e, 'cancel_draw') : e.key === 'Escape')) {
        this.toggleDrawGroupMode(false);
        return;
      }
      // Undo & Redo globale când nu se tastează într-un câmp de text
      const activeEl = document.activeElement;
      const isTyping = activeEl && (
        activeEl.tagName === 'INPUT' ||
        activeEl.tagName === 'TEXTAREA' ||
        activeEl.tagName === 'SELECT' ||
        activeEl.isContentEditable
      );
      if (!isTyping) {
        if (typeof SettingsModal !== 'undefined' && SettingsModal.matchesShortcut(e, 'undo')) {
          e.preventDefault();
          this.performUndo();
        } else if (typeof SettingsModal !== 'undefined' && (SettingsModal.matchesShortcut(e, 'redo') || ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'z'))) {
          e.preventDefault();
          this.performRedo();
        } else if (typeof SettingsModal === 'undefined' && (e.ctrlKey || e.metaKey) && !e.altKey) {
          const k = e.key.toLowerCase();
          if (k === 'z' && !e.shiftKey) {
            e.preventDefault();
            this.performUndo();
          } else if (k === 'y' || (k === 'z' && e.shiftKey)) {
            e.preventDefault();
            this.performRedo();
          }
        }
      }
    });

    // Resize window
    window.addEventListener('resize', () => {
      this.updateEdges();
      this.renderMinimap();
    });

    // Drop din panoul lateral pe Canvas-ul activ
    this.viewport.addEventListener('dragover', (e) => {
      if (!this.activeCanvas || !window._draggedSidebarNode) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    this.viewport.addEventListener('drop', async (e) => {
      if (!this.activeCanvas || !window._draggedSidebarNode) return;
      e.preventDefault();
      e.stopPropagation();
      const drag = window._draggedSidebarNode;
      window._draggedSidebarNode = null;
      const rect = this.viewport.getBoundingClientRect();
      let wx = Math.round((e.clientX - rect.left - this.x) / this.scale - 120);
      let wy = Math.round((e.clientY - rect.top - this.y) / this.scale - 44);
      if (this.snapToGrid) {
        [wx, wy] = this._snapToHalfCardGrid(wx, wy);
      }
      await this._addSidebarDragToCanvas(drag, wx, wy);
    });
  }

  _initCanvasUI() {
    const scopeCont = document.getElementById('scope-toggle-container');
    const btnGlobal = document.getElementById('toggle-scope-global');
    const btnCanvas = document.getElementById('toggle-scope-canvas');
    const menuEl = document.getElementById('canvas-dropdown-menu');
    const btnCreate = document.getElementById('btn-create-canvas');
    const nameInp = document.getElementById('canvas-new-name');
    const kindSel = document.getElementById('canvas-new-kind');
    const savedList = document.getElementById('canvas-saved-list');
    const titleEl = document.getElementById('active-canvas-title');

    const syncScopeUI = () => {
      const mode = this.activeCanvas ? 'canvas' : 'global';
      if (scopeCont) scopeCont.setAttribute('data-active', mode);
      if (btnGlobal) btnGlobal.classList.toggle('active', mode === 'global');
      if (btnCanvas) btnCanvas.classList.toggle('active', mode === 'canvas');
      if (titleEl) {
        if (this.activeCanvas) {
          titleEl.textContent = this.activeCanvas.name || 'Canvas';
          titleEl.style.display = 'block';
        } else {
          titleEl.textContent = '';
          titleEl.style.display = 'none';
        }
      }
    };
    this._syncCanvasPill = syncScopeUI;

    const renderSavedList = async () => {
      if (!savedList) return;
      const kindLabels = { disciplines: 'Discipline', courses: 'Cursuri', topics: 'Tematici' };
      try {
        const res = await API.listCanvases();
        const canvases = (res && Array.isArray(res.canvases)) ? res.canvases : [];
        if (canvases.length === 0) {
          savedList.innerHTML = '<div class="canvas-list-empty">Niciun canvas salvat</div>';
          return;
        }
        savedList.innerHTML = canvases.map((c) => `
          <div class="canvas-saved-item ${this.activeCanvas && this.activeCanvas.id === c.id ? 'active' : ''}" data-canvas-id="${this.escapeHtmlAttr(c.id)}">
            <span class="canvas-saved-name">${this.escapeHtmlAttr(c.name)}</span>
            <span class="canvas-saved-kind">${kindLabels[c.kind] || c.kind}</span>
            <span class="tree-count-badge">${(c.node_ids || []).length}</span>
            <button type="button" class="canvas-saved-del-btn" data-del-id="${this.escapeHtmlAttr(c.id)}" title="Șterge canvas">✕</button>
          </div>
        `).join('');
        savedList.querySelectorAll('.canvas-saved-item').forEach((row) => {
          row.addEventListener('click', async (e) => {
            if (e.target.closest('.canvas-saved-del-btn')) return;
            e.stopPropagation();
            const cid = row.getAttribute('data-canvas-id');
            const target = canvases.find((x) => x.id === cid);
            if (target) {
              if (menuEl) menuEl.classList.remove('open');
              await this.activateCanvas(target);
            }
          });
        });
        savedList.querySelectorAll('.canvas-saved-del-btn').forEach((delBtn) => {
          delBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const cid = delBtn.getAttribute('data-del-id');
            if (!cid || !confirm('Ștergi acest canvas?')) return;
            await API.deleteCanvas(cid);
            if (this.activeCanvas && this.activeCanvas.id === cid) {
              await this.exitCanvas();
            }
            await renderSavedList();
          });
        });
      } catch (err) {
        savedList.innerHTML = `<div class="canvas-list-empty">Eroare: ${this.escapeHtmlAttr(err.message)}</div>`;
      }
    };

    if (btnGlobal) {
      btnGlobal.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (menuEl) menuEl.classList.remove('open');
        if (this.activeCanvas) {
          await this.exitCanvas();
        } else {
          syncScopeUI();
        }
      });
    }
    if (btnCanvas && menuEl) {
      btnCanvas.addEventListener('click', (e) => {
        e.stopPropagation();
        if (scopeCont) scopeCont.setAttribute('data-active', 'canvas');
        if (btnGlobal) btnGlobal.classList.remove('active');
        btnCanvas.classList.add('active');
        const willOpen = !menuEl.classList.contains('open');
        menuEl.classList.toggle('open', willOpen);
        if (willOpen) {
          if (kindSel) kindSel.value = this.currentKind || 'disciplines';
          renderSavedList();
          if (nameInp) nameInp.focus();
        } else {
          syncScopeUI();
        }
      });
    }
    if (btnCreate && nameInp && kindSel) {
      const doCreate = async () => {
        const name = (nameInp.value || '').trim() || 'Canvas nou';
        const kind = kindSel.value || 'disciplines';
        const res = await API.createCanvas(name, kind);
        nameInp.value = '';
        if (menuEl) menuEl.classList.remove('open');
        if (res && res.canvas) {
          await this.activateCanvas(res.canvas);
          this.showToast(`✓ Canvas „${res.canvas.name}” creat!`);
        }
      };
      btnCreate.addEventListener('click', (e) => { e.stopPropagation(); doCreate(); });
      nameInp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doCreate(); } });
    }
    document.addEventListener('mousedown', (e) => {
      if (menuEl && menuEl.classList.contains('open') && !e.target.closest('#canvas-dropdown-menu, #scope-toggle-container')) {
        menuEl.classList.remove('open');
        syncScopeUI();
      }
    });
  }

  async activateCanvas(canvasObj) {
    this.activeCanvas = {
      ...canvasObj,
      node_ids: Array.isArray(canvasObj.node_ids) ? [...canvasObj.node_ids] : [],
      positions: { ...(canvasObj.positions || {}) },
      edges: Array.isArray(canvasObj.edges) ? [...canvasObj.edges] : [],
      notes: Array.isArray(canvasObj.notes) ? [...canvasObj.notes] : [],
      groups: Array.isArray(canvasObj.groups) ? [...canvasObj.groups] : [],
    };
    if (this._syncCanvasPill) this._syncCanvasPill();
    const toggleCont = document.getElementById('tree-toggle-container');
    if (toggleCont) {
      toggleCont.setAttribute('data-active', this.activeCanvas.kind);
      toggleCont.querySelectorAll('.tree-toggle-btn').forEach((b) => {
        b.classList.toggle('active', b.getAttribute('data-kind') === this.activeCanvas.kind);
      });
    }
    await this.loadKind(this.activeCanvas.kind, false);
  }

  async exitCanvas() {
    this.activeCanvas = null;
    if (this._syncCanvasPill) this._syncCanvasPill();
    await this.loadKind(this.currentKind, false);
  }

  async saveActiveCanvas() {
    if (!this.activeCanvas) return;
    try {
      await API.saveCanvas(this.activeCanvas.id, {
        node_ids: this.activeCanvas.node_ids,
        positions: this.activeCanvas.positions,
        edges: this.activeCanvas.edges,
        notes: this.activeCanvas.notes,
        groups: this.activeCanvas.groups,
      });
    } catch (err) {
      console.warn('Eroare la salvarea canvasului:', err);
    }
  }

  async _addSidebarDragToCanvas(drag, wx, wy) {
    if (!this.activeCanvas || !this.graphData) return;
    const allNodes = this.graphData.nodes || [];
    const kind = this.activeCanvas.kind;
    let toAdd = [];
    if (kind === 'disciplines') {
      if (drag.discId && allNodes.some((n) => n.id === drag.discId)) {
        toAdd = [drag.discId];
      }
    } else if (kind === 'courses') {
      if (drag.type === 'item' && drag.itemKey) {
        const cid = `${drag.discId}::${drag.itemKey}`;
        if (allNodes.some((n) => n.id === cid)) toAdd = [cid];
      } else if (drag.discId) {
        toAdd = allNodes.filter((n) => n.discipline_id === drag.discId).map((n) => n.id);
      }
    } else if (kind === 'topics') {
      toAdd = allNodes.filter((n) => {
        const belongs = n.owner_discipline === drag.discId || (Array.isArray(n.disciplines) && n.disciplines.some((d) => d.id === drag.discId));
        if (!belongs) return false;
        if (drag.type === 'item' && drag.itemKey) {
          if (n.course_ref === drag.itemKey) return true;
          return Array.isArray(n.sources) && n.sources.some((s) => (s.ref === drag.itemKey) || (Array.isArray(s.items) && s.items.includes(drag.itemKey)));
        }
        return true;
      }).map((n) => n.id);
    }
    let addedCount = 0;
    toAdd.forEach((nid, idx) => {
      if (!this.activeCanvas.node_ids.includes(nid)) {
        this.activeCanvas.node_ids.push(nid);
        this.activeCanvas.positions[nid] = [wx + (idx % 4) * 276, wy + Math.floor(idx / 4) * 128];
        addedCount++;
      }
    });
    if (addedCount > 0) {
      await this.saveActiveCanvas();
      this.render();
      this.showToast(`✓ Adăugat în canvas (${addedCount})`);
    }
  }

  async loadKind(kind, preserveCamera = false) {
    const isDifferentKind = this.currentKind !== kind;
    const isInitialLoad = !this.graphData;
    this.currentKind = kind;

    if (isDifferentKind) {
      if (this.activeCanvas && this.activeCanvas.kind !== kind) {
        this.activeCanvas = null;
        if (this._syncCanvasPill) this._syncCanvasPill();
      }
      this.manualPositions.clear();
      this.selectedNodeId = null;
      this.isolatedNodeId = null;
      this._savedCameraBeforeIsolate = null;
      this.highlightedDisciplineId = null;
      this.ancestorIds.clear();
      this.descendantIds.clear();
      this._closeAllInspectorPanels();
      document.querySelectorAll('.tree-level-subj.active-focus').forEach((el) => el.classList.remove('active-focus'));
    }

    try {
      this.graphData = await API.fetchGraph(kind);
      if (this.graphData && this.graphData.tab_prefs) {
        if (!this._tabPrefsByKind) this._tabPrefsByKind = {};
        const srvPrefs = this.graphData.tab_prefs;
        if ((srvPrefs.order && srvPrefs.order.length > 0) || (srvPrefs.hidden && srvPrefs.hidden.length > 0)) {
          this._tabPrefsByKind[kind] = srvPrefs;
          try {
            localStorage.setItem(`academic_tree_tabs_kind_${kind}`, JSON.stringify(srvPrefs));
          } catch (_) {}
        }
      }
      if (this.graphData && this.graphData.gantt_prefs && Object.keys(this.graphData.gantt_prefs).length > 0) {
        this._applyRemoteGanttPrefs(this.graphData.gantt_prefs);
      }
      if (Array.isArray(this.graphData?.app_catalog)) {
        this.appCatalog = this.graphData.app_catalog;
      }
      if (Array.isArray(this.graphData?.hardware_catalog)) {
        this.hardwareCatalog = this.graphData.hardware_catalog;
      }
      if (this.activeCanvas) {
        this.mapNotes = Array.isArray(this.activeCanvas.notes) ? this.activeCanvas.notes : [];
        this.mapGroups = Array.isArray(this.activeCanvas.groups) ? this.activeCanvas.groups : [];
      } else {
        if (Array.isArray(this.graphData?.map_notes)) {
          this.mapNotes = this.graphData.map_notes;
        } else {
          this.mapNotes = [];
        }
        if (Array.isArray(this.graphData?.map_groups)) {
          this.mapGroups = this.graphData.map_groups;
        } else {
          this.mapGroups = [];
        }
      }
      this._nodeMap.clear();
      if (this.graphData && Array.isArray(this.graphData.nodes)) {
        this.graphData.nodes.forEach((n) => this._nodeMap.set(n.id, n));
      }
      this.render();
      this.renderMapGroups();
      this.renderMapNotes();

      if (isInitialLoad || (!preserveCamera && isDifferentKind)) {
        this.fitToScreen();
      } else {
        this.applyTransform();
        this.updateEdges();
        this.renderMinimap();
      }
    } catch (err) {
      console.error(`Eroare la încărcarea grafului (${kind}):`, err);
    }
  }

  setDisabledDisciplines(disabledSet) {
    this._disciplineFilterReady = true;
    this.disabledDisciplines = new Set(disabledSet || []);
    // Poziționarea manuală este temporară; la actualizarea disciplinelor vizibile se recalculează layout-ul
    this.manualPositions.clear();
    if (this.highlightedDisciplineId && this.disabledDisciplines.has(this.highlightedDisciplineId)) {
      this.highlightedDisciplineId = null;
    }
    if (this.graphData) {
      if (this.isolatedNodeId) {
        const isoNode = this._nodeMap.get(this.isolatedNodeId);
        if (!isoNode || !this.isNodeVisible(isoNode)) {
          this.isolatedNodeId = null;
          this._savedCameraBeforeIsolate = null;
        }
      }
      if (this.selectedNodeId) {
        const selNode = this._nodeMap.get(this.selectedNodeId);
        if (!selNode || !this.isNodeVisible(selNode)) {
          this.clearSelection();
        }
      }
      this.render();
      this.fitToScreen();
    }
  }

  isNodeVisible(node) {
    if (!node) return false;
    // Implicit toate disciplinele sunt deselectate până la inițializarea filtrului din explorator
    if (!this._disciplineFilterReady) return false;
    if (this.disabledDisciplines.size === 0) return true;
    if (this.currentKind === 'disciplines') {
      return !this.disabledDisciplines.has(node.id);
    }
    if (this.currentKind === 'courses') {
      return !this.disabledDisciplines.has(node.discipline_id);
    }
    return !this.disabledDisciplines.has(node.owner_discipline);
  }

  isTopicNodeVisible(node) {
    return this.isNodeVisible(node);
  }

  getVisibleScope() {
    if (!this.graphData) return { topic_ids: [], discipline_ids: [] };

    if (this.currentKind === 'topics') {
      const active = this.activeView || this.computeActiveView();
      const visibleNodes = (active && Array.isArray(active.nodes)) ? active.nodes : (this.graphData.nodes || []);
      const topicIds = new Set(visibleNodes.map((n) => n.id));

      // Adăugăm tematicile materiilor invizibile puse ca precondiții pe ecran
      if (active && active.stubsMap && typeof active.stubsMap.forEach === 'function') {
        active.stubsMap.forEach((stubs) => {
          if (stubs && Array.isArray(stubs.top)) {
            stubs.top.forEach((discEntry) => {
              if (discEntry && Array.isArray(discEntry.nodes)) {
                discEntry.nodes.forEach((hn) => {
                  if (hn && hn.id) topicIds.add(hn.id);
                });
              }
            });
          }
        });
      }

      // Adunăm și disciplinele asociate acestor tematici
      const discIds = new Set();
      topicIds.forEach((tid) => {
        const node = this._nodeMap.get(tid);
        if (node) {
          if (node.owner_discipline) discIds.add(node.owner_discipline);
          if (Array.isArray(node.disciplines)) {
            node.disciplines.forEach((d) => {
              if (typeof d === 'string') discIds.add(d);
              else if (d && d.id) discIds.add(d.id);
            });
          }
        }
      });

      return {
        topic_ids: Array.from(topicIds),
        discipline_ids: Array.from(discIds),
      };
    } else {
      // Modul Discipline: selectăm disciplinele active din filtru
      const activeDiscIds = new Set();
      (this.graphData.nodes || []).forEach((d) => {
        if (!this.disabledDisciplines || !this.disabledDisciplines.has(d.id)) {
          activeDiscIds.add(d.id);
        }
      });
      return {
        topic_ids: [],
        discipline_ids: Array.from(activeDiscIds),
      };
    }
  }

  nodeBelongsToDiscipline(node, discId) {
    if (!node || !discId) return false;
    if (this.currentKind === 'disciplines') return node.id === discId;
    if (this.currentKind === 'courses') return node.discipline_id === discId;
    if (node.owner_discipline === discId) return true;
    if (Array.isArray(node.disciplines) && node.disciplines.some((d) => d && d.id === discId)) {
      return true;
    }
    return false;
  }

  computeLocalLineage(nid) {
    const ancestors = new Set();
    const descendants = new Set();
    if (!this.graphData || !nid) return { ancestors, descendants };

    const allNodes = this.graphData.nodes || [];
    const allEdges = this.graphData.edges || [];
    const succ = new Map();
    const pred = new Map();
    allNodes.forEach((n) => {
      succ.set(n.id, []);
      pred.set(n.id, []);
    });
    allEdges.forEach((e) => {
      if (succ.has(e.src) && succ.has(e.dst) && e.src !== e.dst) {
        succ.get(e.src).push(e.dst);
        pred.get(e.dst).push(e.src);
      }
    });

    const backStack = [nid];
    while (backStack.length > 0) {
      const cur = backStack.pop();
      (pred.get(cur) || []).forEach((p) => {
        if (p !== nid && !ancestors.has(p)) {
          ancestors.add(p);
          backStack.push(p);
        }
      });
    }

    const fwdStack = [nid];
    while (fwdStack.length > 0) {
      const cur = fwdStack.pop();
      (succ.get(cur) || []).forEach((c) => {
        if (c !== nid && !descendants.has(c)) {
          descendants.add(c);
          fwdStack.push(c);
        }
      });
    }

    return { ancestors, descendants };
  }

  computeActiveView() {
    if (!this.graphData) return null;

    if (this.activeCanvas) {
      const idSet = new Set(this.activeCanvas.node_ids || []);
      const cNodes = (this.graphData.nodes || []).filter((n) => idSet.has(n.id));
      const pos = {};
      cNodes.forEach((n, i) => {
        const p = (this.activeCanvas.positions || {})[n.id];
        pos[n.id] = Array.isArray(p) ? [p[0], p[1]] : [80 + (i % 4) * 276, 80 + Math.floor(i / 4) * 128];
      });
      const cEdges = (this.activeCanvas.edges || [])
        .filter((e) => idSet.has(e.src) && idSet.has(e.dst))
        .map((e) => ({ ...e, status: 'accepted', is_reduced: true }));
      const nw = this.activeCanvas.kind === 'disciplines' ? 240 : 250;
      const nh = this.activeCanvas.kind === 'disciplines' ? 92 : 96;
      const allP = Object.values(pos);
      const bounds = allP.length > 0
        ? [Math.min(...allP.map((p) => p[0])), Math.min(...allP.map((p) => p[1])) - 30, Math.max(...allP.map((p) => p[0])) + nw, Math.max(...allP.map((p) => p[1])) + nh + 30]
        : [0, 0, 1000, 800];
      return {
        nodes: cNodes,
        edges: cEdges,
        layout: { positions: pos, bounds, node_w: nw, node_h: nh },
        stubsMap: new Map(),
      };
    }

    const hasDisabledDiscs = !this._disciplineFilterReady || this.disabledDisciplines.size > 0;
    const hasIsolatedTree = Boolean(this.isolatedNodeId);

    if (!hasDisabledDiscs && !hasIsolatedTree) {
      return {
        nodes: this.graphData.nodes || [],
        edges: this.graphData.edges || [],
        layout: this.graphData.layout || { positions: {}, bounds: [0, 0, 1000, 800], node_w: 240, node_h: 92 },
        stubsMap: new Map(),
      };
    }

    const allNodes = this.graphData.nodes || [];
    const allEdges = this.graphData.edges || [];
    const baseLayout = this.graphData.layout || {};
    const defaultW = this.currentKind === 'disciplines' ? 240 : 250;
    const defaultH = this.currentKind === 'disciplines' ? 92 : 96;
    const nodeW = baseLayout.node_w || defaultW;
    const nodeH = baseLayout.node_h || defaultH;

    let isoTreeIds = null;
    if (hasIsolatedTree) {
      const isoLin = this.computeLocalLineage(this.isolatedNodeId);
      isoTreeIds = new Set([this.isolatedNodeId, ...isoLin.ancestors, ...isoLin.descendants]);
    }

    const visibleNodes = allNodes.filter((n) => {
      if (!this.isNodeVisible(n)) return false;
      if (isoTreeIds && !isoTreeIds.has(n.id)) return false;
      return true;
    });
    const visibleIds = new Set(visibleNodes.map((n) => n.id));

    // Adiacență completă în graful de tematici (toate muchiile active)
    const fullSucc = new Map();
    const fullPred = new Map();
    allNodes.forEach((n) => {
      fullSucc.set(n.id, []);
      fullPred.set(n.id, []);
    });
    allEdges.forEach((e) => {
      if (fullSucc.has(e.src) && fullSucc.has(e.dst) && e.src !== e.dst) {
        fullSucc.get(e.src).push(e.dst);
        fullPred.get(e.dst).push(e.src);
      }
    });

    // Reachability cache pentru determinarea conexiunilor directe/tranzitive
    const reachCache = new Map();
    const getReachable = (startId) => {
      if (reachCache.has(startId)) return reachCache.get(startId);
      const seen = new Set();
      const stack = [startId];
      while (stack.length > 0) {
        const cur = stack.pop();
        const nexts = fullSucc.get(cur) || [];
        for (let i = 0; i < nexts.length; i++) {
          const nxt = nexts[i];
          if (!seen.has(nxt)) {
            seen.add(nxt);
            stack.push(nxt);
          }
        }
      }
      reachCache.set(startId, seen);
      return seen;
    };

    // Calculăm pentru fiecare tematică vizibilă dacă are precondiții sau legături ulterioare cu o materie invizibilă
    const stubsMap = new Map();

    if (this.currentKind === 'topics' && hasDisabledDiscs) {
      visibleNodes.forEach((vNode) => {
        const vid = vNode.id;

        // Toți strămoșii vizibili ai lui vid (w != vid care pot ajunge la vid)
        const visibleAncestors = [];
        visibleIds.forEach((wid) => {
          if (wid !== vid && getReachable(wid).has(vid)) {
            visibleAncestors.push(wid);
          }
        });

        // Toți descendenții vizibili ai lui vid (w != vid la care vid poate ajunge)
        const vidReach = getReachable(vid);
        const visibleDescendants = [];
        visibleIds.forEach((wid) => {
          if (wid !== vid && vidReach.has(wid)) {
            visibleDescendants.push(wid);
          }
        });

        // 1. Precondiții din materii ascunse (backwards BFS doar prin noduri ascunse)
        const topDiscMap = new Map();
        const visitedBack = new Set();
        const backStack = [];
        (fullPred.get(vid) || []).forEach((pid) => {
          if (!visibleIds.has(pid) && (!isoTreeIds || isoTreeIds.has(pid))) {
            // Ignorăm dacă pid ajunge deja la vid printr-un alt nod vizibil w
            const pidReach = getReachable(pid);
            const subsumedByVisible = visibleAncestors.some((wid) => pidReach.has(wid));
            if (!subsumedByVisible) {
              visitedBack.add(pid);
              backStack.push(pid);
            }
          }
        });

        while (backStack.length > 0) {
          const hid = backStack.pop();
          const hNode = this._nodeMap.get(hid);
          if (hNode && hNode.owner_discipline && this.disabledDisciplines.has(hNode.owner_discipline)) {
            const did = hNode.owner_discipline;
            const dInfo = (hNode.disciplines || []).find((d) => d.id === did);
            if (!topDiscMap.has(did)) {
              topDiscMap.set(did, {
                id: did,
                initials: hNode.initials || (dInfo && dInfo.initials) || 'MAT',
                title: (dInfo && dInfo.title) || hNode.initials || did,
                color: hNode.color || '#64748b',
                nodes: [hNode],
              });
            } else {
              const entry = topDiscMap.get(did);
              if (hNode.id && !entry.nodes.some((n) => n.id === hNode.id)) {
                entry.nodes.push(hNode);
              }
            }
          }
          (fullPred.get(hid) || []).forEach((prevId) => {
            if (!visibleIds.has(prevId) && !visitedBack.has(prevId) && (!isoTreeIds || isoTreeIds.has(prevId))) {
              const prevReach = getReachable(prevId);
              const subsumed = visibleAncestors.some((wid) => prevReach.has(wid));
              if (!subsumed) {
                visitedBack.add(prevId);
                backStack.push(prevId);
              }
            }
          });
        }

        // 2. Legături ulterioare spre materii ascunse (forward BFS doar prin noduri ascunse)
        const bottomDiscMap = new Map();
        const visitedFwd = new Set();
        const fwdStack = [];
        (fullSucc.get(vid) || []).forEach((cid) => {
          if (!visibleIds.has(cid) && (!isoTreeIds || isoTreeIds.has(cid))) {
            const subsumedByVisible = visibleDescendants.some((wid) => getReachable(wid).has(cid));
            if (!subsumedByVisible) {
              visitedFwd.add(cid);
              fwdStack.push(cid);
            }
          }
        });

        while (fwdStack.length > 0) {
          const hid = fwdStack.pop();
          const hNode = this._nodeMap.get(hid);
          if (hNode && hNode.owner_discipline && this.disabledDisciplines.has(hNode.owner_discipline)) {
            const did = hNode.owner_discipline;
            const dInfo = (hNode.disciplines || []).find((d) => d.id === did);
            if (!bottomDiscMap.has(did)) {
              bottomDiscMap.set(did, {
                id: did,
                initials: hNode.initials || (dInfo && dInfo.initials) || 'MAT',
                title: (dInfo && dInfo.title) || hNode.initials || did,
                color: hNode.color || '#64748b',
                nodes: [hNode],
              });
            } else {
              const entry = bottomDiscMap.get(did);
              if (hNode.id && !entry.nodes.some((n) => n.id === hNode.id)) {
                entry.nodes.push(hNode);
              }
            }
          }
          (fullSucc.get(hid) || []).forEach((nextId) => {
            if (!visibleIds.has(nextId) && !visitedFwd.has(nextId) && (!isoTreeIds || isoTreeIds.has(nextId))) {
              const subsumed = visibleDescendants.some((wid) => getReachable(wid).has(nextId));
              if (!subsumed) {
                visitedFwd.add(nextId);
                fwdStack.push(nextId);
              }
            }
          });
        }

        // Sortăm tematicile precondițiilor ascunse din punct de vedere ierarhic pe hartă:
        // Cele mai de sus pe hartă (Y mai mic / learning_rank mai mic) sunt primele (sus în listă),
        // iar cele mai apropiate de tematica selectată (Y mai mare) sunt puse la final (jos în listă).
        const basePositions = (this.graphData && this.graphData.layout && this.graphData.layout.positions) || {};
        const compareMapTopToBottom = (a, b) => {
          const yA = basePositions[a.id] ? basePositions[a.id][1] : (typeof a.learning_rank === 'number' ? a.learning_rank * 100 : 999999);
          const yB = basePositions[b.id] ? basePositions[b.id][1] : (typeof b.learning_rank === 'number' ? b.learning_rank * 100 : 999999);
          if (yA !== yB) return yA - yB;
          const rankA = typeof a.learning_rank === 'number' ? a.learning_rank : 999999;
          const rankB = typeof b.learning_rank === 'number' ? b.learning_rank : 999999;
          if (rankA !== rankB) return rankA - rankB;
          return (a.title || '').localeCompare(b.title || '');
        };

        topDiscMap.forEach((entry) => {
          entry.nodes.sort(compareMapTopToBottom);
          entry.topics = entry.nodes.map((n) => n.title);
        });

        bottomDiscMap.forEach((entry) => {
          entry.nodes.sort(compareMapTopToBottom);
          entry.topics = entry.nodes.map((n) => n.title);
        });

        if (topDiscMap.size > 0 || bottomDiscMap.size > 0) {
          stubsMap.set(vid, {
            top: Array.from(topDiscMap.values()),
            bottom: Array.from(bottomDiscMap.values()),
          });
        }
      });
    }

    // Filtrăm muchiile între nodurile vizibile (și adăugăm muchii induse dacă două noduri vizibile erau legate printr-un nod ascuns)
    const directEdgeMap = new Map();
    allEdges.forEach((e) => {
      if (visibleIds.has(e.src) && visibleIds.has(e.dst) && e.src !== e.dst) {
        directEdgeMap.set(`${e.src}>${e.dst}`, { ...e });
      }
    });

    // Dacă u (vizibil) ajunge la v (vizibil) în graful complet, ne asigurăm că relația de ordine se păstrează
    // (pentru 'courses' muchiile sunt deja directe per materie și nu există noduri intermediare ascunse)
    if (this.currentKind !== 'courses') {
      visibleNodes.forEach((u) => {
        const uReach = getReachable(u.id);
        visibleNodes.forEach((v) => {
          if (u.id !== v.id && uReach.has(v.id)) {
            const key = `${u.id}>${v.id}`;
            if (!directEdgeMap.has(key)) {
              directEdgeMap.set(key, {
                id: `induced:${u.id}>${v.id}`,
                kind: 'topic',
                src: u.id,
                dst: v.id,
                status: 'accepted',
                is_reduced: false,
              });
            }
          }
        });
      });
    }

    // Reducere tranzitivă pe subgraful vizibil
    const visSucc = new Map();
    const visPred = new Map();
    visibleNodes.forEach((n) => {
      visSucc.set(n.id, []);
      visPred.set(n.id, []);
    });
    directEdgeMap.forEach((e) => {
      visSucc.get(e.src).push(e.dst);
      visPred.get(e.dst).push(e.src);
    });

    const visibleEdges = [];
    if (this.currentKind === 'courses' && !hasIsolatedTree) {
      directEdgeMap.forEach((e) => {
        visibleEdges.push({ ...e, is_reduced: true });
      });
    } else {
      const visReach = new Map();
      visibleNodes.forEach((n) => {
        const seen = new Set();
        const st = [...(visSucc.get(n.id) || [])];
        while (st.length > 0) {
          const c = st.pop();
          if (!seen.has(c)) {
            seen.add(c);
            (visSucc.get(c) || []).forEach((nx) => st.push(nx));
          }
        }
        visReach.set(n.id, seen);
      });

      directEdgeMap.forEach((e) => {
        const children = visSucc.get(e.src) || [];
        const redundant = children.some((w) => w !== e.dst && visReach.get(w) && visReach.get(w).has(e.dst));
        visibleEdges.push({
          ...e,
          is_reduced: !redundant,
        });
      });
    }

    // Calculăm un layout ierarhic compact pentru nodurile vizibile (orizontal pe rânduri la Discipline, eșalonat la Tematici)
    const compactLayout = this.computeCompactLayout(
      visibleNodes,
      visibleEdges,
      nodeW,
      nodeH,
      this.currentKind === 'topics'
    );

    return {
      nodes: visibleNodes,
      edges: visibleEdges,
      layout: compactLayout,
      stubsMap,
    };
  }

  computeCompactLayout(nodes, edges, nodeW = 250, nodeH = 96, staggerRows = true) {
    if (!nodes || nodes.length === 0) {
      return { positions: {}, bounds: [0, 0, 1000, 800], node_w: nodeW, node_h: nodeH };
    }

    const nodeById = new Map();
    nodes.forEach((n) => nodeById.set(n.id, n));

    const getLearningOrderScore = (id) => {
      const n = nodeById.get(id);
      if (n && typeof n.learning_rank === 'number') {
        return n.learning_rank;
      }
      return 999999;
    };

    const compareLearningOrder = (a, b) => {
      const sa = getLearningOrderScore(a);
      const sb = getLearningOrderScore(b);
      if (sa !== sb) return sa - sb;
      return a.localeCompare(b);
    };

    const nodeIds = nodes.map((n) => n.id);
    const nodeSet = new Set(nodeIds);
    const reducedEdges = edges.filter((e) => nodeSet.has(e.src) && nodeSet.has(e.dst) && e.src !== e.dst);

    const connected = new Set();
    reducedEdges.forEach((e) => {
      connected.add(e.src);
      connected.add(e.dst);
    });

    const mainIds = nodeIds.filter((id) => connected.has(id));
    const orphanIds = nodeIds.filter((id) => !connected.has(id)).sort(compareLearningOrder);

    const succ = new Map();
    const pred = new Map();
    mainIds.forEach((id) => {
      succ.set(id, []);
      pred.set(id, []);
    });
    reducedEdges.forEach((e) => {
      if (succ.has(e.src) && succ.has(e.dst)) {
        succ.get(e.src).push(e.dst);
        pred.get(e.dst).push(e.src);
      }
    });

    // Ordine topologică și niveluri (longest path)
    const indeg = new Map();
    mainIds.forEach((id) => indeg.set(id, (pred.get(id) || []).length));
    const queue = mainIds.filter((id) => indeg.get(id) === 0).sort(compareLearningOrder);
    const topo = [];
    while (queue.length > 0) {
      queue.sort(compareLearningOrder);
      const u = queue.shift();
      topo.push(u);
      (succ.get(u) || []).forEach((v) => {
        indeg.set(v, indeg.get(v) - 1);
        if (indeg.get(v) === 0) {
          queue.push(v);
        }
      });
    }
    if (topo.length < mainIds.length) {
      const inTopo = new Set(topo);
      mainIds.forEach((id) => {
        if (!inTopo.has(id)) topo.push(id);
      });
    }

    const layers = new Map();
    mainIds.forEach((id) => layers.set(id, 0));
    topo.forEach((u) => {
      const lu = layers.get(u) || 0;
      (succ.get(u) || []).forEach((v) => {
        if ((layers.get(v) || 0) < lu + 1) {
          layers.set(v, lu + 1);
        }
      });
    });

    // Strângem rădăcinile secundare (fără părinți dar cu copii pe niveluri mai adânci) imediat deasupra primului lor copil
    mainIds.forEach((id) => {
      const pList = pred.get(id) || [];
      const sList = succ.get(id) || [];
      if (pList.length === 0 && sList.length > 0) {
        const minChildLayer = Math.min(...sList.map((c) => layers.get(c) || 0));
        if (minChildLayer > 1) {
          layers.set(id, minChildLayer - 1);
        }
      }
    });

    const byLayer = new Map();
    let maxLayer = -1;
    mainIds.forEach((id) => {
      const l = layers.get(id) || 0;
      if (l > maxLayer) maxLayer = l;
      if (!byLayer.has(l)) byLayer.set(l, []);
      byLayer.get(l).push(id);
    });
    byLayer.forEach((row) => row.sort(compareLearningOrder));

    // Heuristica barycenter pentru minimizarea încrucișărilor
    const posIdx = new Map();
    const refreshIdx = () => {
      byLayer.forEach((row) => {
        row.forEach((id, i) => {
          posIdx.set(id, row.length > 1 ? i / (row.length - 1) : 0.5);
        });
      });
    };
    refreshIdx();

    if (maxLayer > 0) {
      for (let it = 0; it < 6; it++) {
        const down = it % 2 === 0;
        const startL = down ? 1 : maxLayer - 1;
        const endL = down ? maxLayer + 1 : -1;
        const stepL = down ? 1 : -1;
        for (let L = startL; down ? L < endL : L > endL; L += stepL) {
          const row = byLayer.get(L);
          if (!row) continue;
          row.sort((a, b) => {
            const na = (down ? pred.get(a) : succ.get(a)) || [];
            const nb = (down ? pred.get(b) : succ.get(b)) || [];
            const ba = na.length ? na.reduce((s, m) => s + (posIdx.get(m) ?? 0.5), 0) / na.length : (posIdx.get(a) ?? 0.5);
            const bb = nb.length ? nb.reduce((s, m) => s + (posIdx.get(m) ?? 0.5), 0) / nb.length : (posIdx.get(b) ?? 0.5);
            if (Math.abs(ba - bb) > 1e-4) return ba - bb;
            return compareLearningOrder(a, b);
          });
          row.forEach((id, i) => {
            posIdx.set(id, row.length > 1 ? i / (row.length - 1) : 0.5);
          });
        }
      }
    }

    const gapX = staggerRows ? 24 : 36;
    const gapY = 120;
    const stepX = nodeW + gapX;
    const staggerStepY = staggerRows ? Math.round(nodeH * 0.5) : 0;
    const maxPerRow = staggerRows
      ? Math.max(4, Math.min(7, Math.ceil(Math.sqrt(nodes.length * 1.3))))
      : 12;

    const positions = {};
    let prevLastY = null;
    let curRowY = 36;

    for (let L = 0; L <= maxLayer; L++) {
      const row = byLayer.get(L) || [];
      for (let cStart = 0; cStart < row.length; cStart += maxPerRow) {
        const chunk = row.slice(cStart, cStart + maxPerRow);
        if (chunk.length === 0) continue;
        const desired = chunk.map((id, i) => {
          const pCoords = (pred.get(id) || []).filter((p) => positions[p]).map((p) => positions[p][0]);
          if (pCoords.length > 0) {
            return pCoords.reduce((a, b) => a + b, 0) / pCoords.length;
          }
          return (i - (chunk.length - 1) / 2) * stepX;
        });

        const xs = [...desired];
        for (let i = 1; i < xs.length; i++) {
          xs[i] = Math.max(xs[i], xs[i - 1] + stepX);
        }
        const sumDesired = desired.reduce((a, b) => a + b, 0);
        const sumXs = xs.reduce((a, b) => a + b, 0);
        const shift = (sumDesired - sumXs) / xs.length;

        const xMap = new Map();
        chunk.forEach((id, idx) => {
          xMap.set(id, Math.round(xs[idx] + shift));
        });

        if (staggerRows) {
          // Ierarhizare pe verticală cu pas de o jumătate de chenar (0.5 * nodeH)
          const orderedChunk = [...chunk].sort(compareLearningOrder);
          let baseY = prevLastY === null ? 36 : prevLastY + staggerStepY;
          orderedChunk.forEach((id, r) => {
            const nx = xMap.get(id);
            (pred.get(id) || []).forEach((p) => {
              if (positions[p]) {
                const reqY = positions[p][1] + nodeH + staggerStepY - r * staggerStepY;
                if (reqY > baseY) baseY = reqY;
              }
            });
            Object.entries(positions).forEach(([m, [mx, my]]) => {
              if (Math.abs(nx - mx) < nodeW + 12) {
                const reqY = my + nodeH + staggerStepY - r * staggerStepY;
                if (reqY > baseY) baseY = reqY;
              }
            });
          });

          orderedChunk.forEach((id, r) => {
            positions[id] = [xMap.get(id), Math.round(baseY + r * staggerStepY)];
          });
          prevLastY = baseY + (orderedChunk.length - 1) * staggerStepY;
        } else {
          chunk.forEach((id) => {
            positions[id] = [xMap.get(id), Math.round(curRowY)];
          });
          curRowY += nodeH + gapY * 0.55;
        }
      }
      if (!staggerRows && row.length > 0) {
        curRowY += gapY * 0.45;
      }
    }

    // Normalizare X >= 0
    const mainCoords = Object.values(positions);
    if (mainCoords.length > 0) {
      const minX = Math.min(...mainCoords.map((p) => p[0]));
      mainCoords.forEach((p) => {
        p[0] = Math.round(p[0] - minX);
      });
    }

    // Plasare noduri fără legături vizibile
    if (orphanIds.length > 0) {
      const cols = Math.max(1, Math.min(staggerRows ? 5 : 6, orphanIds.length));
      const ox = mainCoords.length > 0
        ? Math.max(...mainCoords.map((p) => p[0])) + nodeW + gapX * (staggerRows ? 2 : 3)
        : 0;
      if (staggerRows) {
        const colLastY = new Map();
        let lastOy = null;
        orphanIds.forEach((id, i) => {
          const c = i % cols;
          let oy = lastOy === null ? 36 : lastOy + staggerStepY;
          if (colLastY.has(c)) {
            oy = Math.max(oy, colLastY.get(c) + nodeH + staggerStepY);
          }
          positions[id] = [Math.round(ox + c * stepX), Math.round(oy)];
          colLastY.set(c, oy);
          lastOy = oy;
        });
      } else {
        orphanIds.forEach((id, i) => {
          const c = i % cols;
          const r = Math.floor(i / cols);
          positions[id] = [Math.round(ox + c * stepX), Math.round(36 + r * (nodeH + 28))];
        });
      }
    }

    const allPos = Object.values(positions);
    const bounds = allPos.length > 0
      ? [
          Math.min(...allPos.map((p) => p[0])),
          Math.min(...allPos.map((p) => p[1])) - 30,
          Math.max(...allPos.map((p) => p[0])) + nodeW,
          Math.max(...allPos.map((p) => p[1])) + nodeH + 30,
        ]
      : [0, 0, 1000, 800];

    return {
      positions,
      bounds,
      node_w: nodeW,
      node_h: nodeH,
    };
  }

  render() {
    if (!this.graphData) return;

    this.activeView = this.computeActiveView();
    this.nodesContainer.innerHTML = '';
    this.svg.innerHTML = '';

    const { nodes, edges, layout, stubsMap } = this.activeView;
    const positions = layout.positions || {};
    const nodeW = layout.node_w || 240;
    const nodeH = layout.node_h || 88;

    // Aplicăm poziționările manuale temporare
    if (this.manualPositions && this.manualPositions.size > 0) {
      for (const [nid, mpos] of this.manualPositions.entries()) {
        positions[nid] = [mpos[0], mpos[1]];
      }
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const p of Object.values(positions)) {
        if (p[0] < minX) minX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[0] + nodeW > maxX) maxX = p[0] + nodeW;
        if (p[1] + nodeH > maxY) maxY = p[1] + nodeH;
      }
      if (minX !== Infinity) {
        layout.bounds = [minX - 100, minY - 100, maxX + 100, maxY + 100];
      }
    }

    // Calculăm conexiunile de intrare și ieșire pentru afișarea bulinelor de conectare
    const inDegree = new Map();
    const outDegree = new Map();
    (edges || []).forEach((e) => {
      if (e.status !== 'rejected') {
        inDegree.set(e.dst, (inDegree.get(e.dst) || 0) + 1);
        outDegree.set(e.src, (outDegree.get(e.src) || 0) + 1);
      }
    });

    // Determinăm ce noduri au muchii vizibile care intră / ies pentru a alinia elegant firul de materie invizibilă
    const hasVisibleIn = new Set();
    const hasVisibleOut = new Set();
    edges.forEach((e) => {
      if (e.is_reduced) {
        hasVisibleIn.add(e.dst);
        hasVisibleOut.add(e.src);
      }
    });

    // 1. Creare noduri HTML
    nodes.forEach((node) => {
      const pos = positions[node.id] || [0, 0];
      const el = document.createElement('div');
      let nodeCls = 'tree-node';
      if (this.currentKind === 'disciplines') {
        const hasTopics = Boolean(node.has_topics);
        const isDiscSelected = this._disciplineFilterReady
          ? !this.disabledDisciplines.has(node.id)
          : Boolean(node.selected);
        if (!hasTopics && !this.activeCanvas) {
          nodeCls += ' no-topics';
        }
        if (isDiscSelected) {
          nodeCls += ' disc-selected';
        }
      }
      el.className = nodeCls;
      el.id = `node-${node.id}`;
      el.style.width = `${nodeW}px`;
      el.style.height = `${nodeH}px`;
      el.style.transform = `translate3d(${pos[0]}px, ${pos[1]}px, 0)`;
      el.style.setProperty('--node-color', node.color || '#2563eb');
      el.style.borderColor = node.color || '#2563eb';

      const initials = node.initials || '';
      let badgesHtml = '<span></span>';
      const isEnNode = !window.I18N || window.I18N.lang === 'en';
      const openExpTitle = isEnNode ? 'Open in explorer' : 'Deschide în explorator';
      const formatNodeProg = (p) => {
        if (p === 'master') return 'Master';
        if (p === 'liceu') return isEnNode ? 'High School' : 'Liceu';
        if (p === 'generala') return isEnNode ? 'Middle School' : 'Generală';
        return isEnNode ? 'Bachelor' : 'Licență';
      };
      const formatNodeYear = (p, y) => {
        const prefix = (p === 'generala' || p === 'liceu')
          ? (isEnNode ? 'Grade' : 'Clasa')
          : (isEnNode ? 'Year' : 'An');
        return `${prefix} ${y || 1}`;
      };
      if (this.currentKind === 'disciplines') {
        const progLabel = formatNodeProg(node.program);
        const yearLabel = formatNodeYear(node.program, node.year);
        const semLabel = `Sem ${node.semester || 1}`;
        badgesHtml = `
          <div class="node-tags">
            <span class="node-badge clickable-tag" data-disc-id="${node.id}" data-level="program" title="${openExpTitle}">${progLabel}</span>
            <span class="node-badge clickable-tag" data-disc-id="${node.id}" data-level="year" title="${openExpTitle}">${yearLabel}</span>
            <span class="node-badge clickable-tag" data-disc-id="${node.id}" data-level="semester" title="${openExpTitle}">${semLabel}</span>
          </div>
        `;
      } else if (this.currentKind === 'courses') {
        const yearLabel = formatNodeYear(node.program, node.year);
        const semLabel = `Sem ${node.semester || 1}`;
        const kindCls = node.item_kind ? `course-kind-badge kind-${node.item_kind}` : '';
        badgesHtml = `
          <div class="node-tags">
            <span class="node-badge clickable-tag ${kindCls}" data-disc-id="${node.discipline_id || ''}" data-item-key="${node.item_key || ''}" title="${openExpTitle}: ${this.escapeHtmlAttr(this._translateItemLabel(node.item_label || ''))}">${this.escapeHtmlAttr(this._translateItemLabel(node.item_label || ''))}</span>
            <span class="node-badge clickable-tag" data-disc-id="${node.discipline_id || ''}" data-level="year" title="${openExpTitle}">${yearLabel}</span>
            <span class="node-badge clickable-tag" data-disc-id="${node.discipline_id || ''}" data-level="semester" title="${openExpTitle}">${semLabel}</span>
          </div>
        `;
      } else if (this.currentKind === 'topics') {
        const srcItems = this.getTopicSourceItems(node);
        if (srcItems.length > 0) {
          const visibleItems = srcItems.slice(0, 2);
          const extraCount = srcItems.length - visibleItems.length;
          badgesHtml = `
            <div class="node-tags">
              ${visibleItems.map((si) => `<span class="node-badge clickable-tag" data-disc-id="${si.discId || node.owner_discipline || ''}" data-item-key="${si.itemKey || ''}" title="${openExpTitle}: ${si.label}">${si.label}</span>`).join('')}
              ${extraCount > 0 ? `<span class="node-badge clickable-tag" data-disc-id="${node.owner_discipline || ''}" title="${openExpTitle}">+${extraCount}</span>` : ''}
            </div>
          `;
        }
      } else if (node.label) {
        badgesHtml = `<span class="node-badge">${node.label}</span>`;
      }

      // Fire mici + etichete pentru precondiții / legături ulterioare cu materii invizibile
      let topStubsHtml = '';
      let bottomStubsHtml = '';
      const nodeStubs = stubsMap ? stubsMap.get(node.id) : null;
      if (nodeStubs) {
        if (Array.isArray(nodeStubs.top) && nodeStubs.top.length > 0) {
          const offsetCls = hasVisibleIn.has(node.id) ? 'offset-right' : '';
          topStubsHtml = `
            <div class="hidden-disc-stubs stub-top ${offsetCls}">
              ${nodeStubs.top
                .map((st) => {
                  const cardsHtml = (st.topics || [])
                    .map((tTitle) => `<div class="stub-topic-card">${tTitle}</div>`)
                    .join('');
                  return `
                    <div class="hidden-disc-stub-item" style="--stub-color: ${st.color};">
                      <span class="hidden-disc-badge clickable-tag" data-disc-id="${st.id}" title="Deschide materia în explorator" style="--stub-color: ${st.color};">${st.initials}</span>
                      <span class="hidden-disc-wire" style="--stub-color: ${st.color};"></span>
                      <div class="stub-hover-popup popup-top">${cardsHtml}</div>
                    </div>
                  `;
                })
                .join('')}
            </div>
          `;
        }
        if (Array.isArray(nodeStubs.bottom) && nodeStubs.bottom.length > 0) {
          const offsetCls = hasVisibleOut.has(node.id) ? 'offset-right' : '';
          bottomStubsHtml = `
            <div class="hidden-disc-stubs stub-bottom ${offsetCls}">
              ${nodeStubs.bottom
                .map((st) => {
                  const cardsHtml = (st.topics || [])
                    .map((tTitle) => `<div class="stub-topic-card">${tTitle}</div>`)
                    .join('');
                  return `
                    <div class="hidden-disc-stub-item" style="--stub-color: ${st.color};">
                      <span class="hidden-disc-wire" style="--stub-color: ${st.color};"></span>
                      <span class="hidden-disc-badge clickable-tag" data-disc-id="${st.id}" title="Deschide materia în explorator" style="--stub-color: ${st.color};">${st.initials}</span>
                      <div class="stub-hover-popup popup-bottom">${cardsHtml}</div>
                    </div>
                  `;
                })
                .join('')}
            </div>
          `;
        }
      }

      const initialsDiscId = this.currentKind === 'disciplines'
        ? node.id
        : (this.currentKind === 'courses'
          ? (node.discipline_id || '')
          : (node.owner_discipline || (node.disciplines?.[0]?.id) || ''));

      // Vizibilitate buline: afișate dacă nodul nu e conectat SAU dacă nodul este selectat (în focus)
      const hasIn = (inDegree.get(node.id) || 0) > 0;
      const hasOut = (outDegree.get(node.id) || 0) > 0;
      const isFocused = this.selectedNodeId === node.id;
      if (isFocused || !hasIn) el.classList.add('show-port-top');
      if (isFocused || !hasOut) el.classList.add('show-port-bottom');

      const appsIconsHtml = this.renderNodeAppsIconsHtml(node);
      const emojiCornerHtml = this.renderNodeEmojiBtnHtml(node);

      const nodePct = this.currentKind === 'disciplines'
        ? Math.max(0, Math.min(100, Number(node.completion_pct || 0)))
        : (this.currentKind === 'courses' ? Math.max(0, Math.min(100, Number(node.progress || 0))) : null);
      const progressBarHtml = nodePct !== null
        ? `<div class="node-progress-track" title="${isEnNode ? 'Completion' : 'Completare'}: ${nodePct}%"><div class="node-progress-fill" style="width:${nodePct}%;"></div></div>`
        : '';

      el.innerHTML = `
        <div class="node-port port-top" data-port="top" title="${isEnNode ? 'Incoming connection (prerequisite)' : 'Conexiune intrare (precondiție)'}"></div>
        ${topStubsHtml}
        ${emojiCornerHtml}
        <div class="node-header">
          <div class="node-title" title="${this.escapeHtmlAttr(node.title || '')}">${node.title}</div>
        </div>
        ${appsIconsHtml}
        <div class="node-meta">
          ${badgesHtml}
          <span class="node-initials-badge clickable-tag" data-disc-id="${initialsDiscId}" title="${isEnNode ? 'Open course in explorer' : 'Deschide materia în explorator'}">${initials}</span>
        </div>
        ${progressBarHtml}
        ${bottomStubsHtml}
        <div class="node-port port-bottom" data-port="bottom" title="${isEnNode ? 'Drag a connection from here' : 'Trage o conexiune de aici'}"></div>
      `;

      const emojiBtn = el.querySelector('.node-emoji-btn');
      if (emojiBtn) {
        emojiBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const curEmoji = (node.emoji || '').trim();
          const nextEmoji = curEmoji ? '' : '⭐';
          this.setDisciplineEmoji(node, nextEmoji);
        });
      }

      // Buline de conectare (cap și coadă)
      el.querySelectorAll('.node-port').forEach((portEl) => {
        portEl.addEventListener('mousedown', (e) => {
          if (e.button !== 0) return;
          e.stopPropagation();
          e.preventDefault();
          const portType = portEl.getAttribute('data-port');
          this.startConnecting(node.id, portType, e);
        });
      });

      // Mousedown pe nod: permite tragerea manuală (drag & drop) a chenarului pe hartă
      el.addEventListener('mousedown', (e) => {
        if (e.target.closest('.clickable-tag, .node-edit-btn, .node-port, .node-emoji-btn')) {
          return;
        }
        if (e.button === 0) {
          if (e.shiftKey) e.preventDefault();
          e.stopPropagation();
          this.isDraggingNode = true;
          this.draggedNodeId = node.id;
          this.dragNodeEl = el;
          this.dragStartMouseX = e.clientX;
          this.dragStartMouseY = e.clientY;
          const curP = (this.activeView?.layout?.positions?.[node.id]) || [0, 0];
          this.dragNodeOrigX = curP[0];
          this.dragNodeOrigY = curP[1];
          this._hasDraggedNode = false;
          document.body.classList.add('is-dragging-node');
        }
      });

      // Click pe nod: selectează sau deschide etichetă (dacă nu a fost doar o deplasare drag)
      el.addEventListener('click', (e) => {
        if (this._hasDraggedNode) {
          this._hasDraggedNode = false;
          return;
        }
        const tag = e.target.closest('.clickable-tag');
        if (tag) {
          e.stopPropagation();
          const discId = tag.getAttribute('data-disc-id');
          const catKey = tag.getAttribute('data-cat-key');
          const itemKey = tag.getAttribute('data-item-key');
          const level = tag.getAttribute('data-level');
          const program = tag.getAttribute('data-program');
          const year = tag.getAttribute('data-year');
          const semester = tag.getAttribute('data-semester');
          if (window.openExplorerAt) {
            window.openExplorerAt({ discId, catKey, itemKey, level, program, year, semester });
          }
          return;
        }

        if (this._justFinishedConnecting) {
          return;
        }
        if (this.activeCanvas && (e.ctrlKey || e.metaKey)) {
          e.stopPropagation();
          this.activeCanvas.node_ids = (this.activeCanvas.node_ids || []).filter((id) => id !== node.id);
          if (this.activeCanvas.positions) delete this.activeCanvas.positions[node.id];
          this.activeCanvas.edges = (this.activeCanvas.edges || []).filter((ed) => ed.src !== node.id && ed.dst !== node.id);
          this.saveActiveCanvas();
          this.render();
          this.showToast('✓ Chenar scos din canvas!');
          return;
        }
        e.stopPropagation();
        if (e.shiftKey) {
          this.isolateNodeTree(node.id);
        } else {
          this.selectNode(node.id);
        }
      });

      this.nodesContainer.appendChild(el);
    });

    this.applyHighlights();

    // 2. Randare muchii
    this.updateEdges();

    // 3. Randare minimap
    this.renderMinimap();

    this.applyTransform();
  }

  updateEdges() {
    const view = this.activeView || this.graphData;
    if (!view) return;
    this.svg.innerHTML = '';

    const { edges, layout } = view;
    const positions = layout.positions || {};
    const nodeW = layout.node_w || 240;
    const nodeH = layout.node_h || 88;

    // Determinăm dimensiunea bounding box-ului SVG
    const bounds = layout.bounds || [0, 0, 3000, 2000];
    this.svg.setAttribute('width', Math.max(bounds[2] + 400, 3000));
    this.svg.setAttribute('height', Math.max(bounds[3] + 400, 2500));

    // Doar muchiile active reduse tranzitiv se trasează ca linii vizibile (atât neselectate, cât și la selecție)!
    edges.forEach((edge) => {
      if (!edge.is_reduced) return;

      const p1 = positions[edge.src];
      const p2 = positions[edge.dst];
      if (!p1 || !p2) return;

      const x1 = p1[0] + nodeW / 2;
      const y1 = p1[1] + nodeH;
      const x2 = p2[0] + nodeW / 2;
      const y2 = p2[1];

      // Curba ortogonală în stil HOI4 (vertical -> orizontal -> vertical)
      const midY = (y1 + y2) / 2;
      const d = `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;

      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      path.setAttribute('id', `edge-${edge.id}`);

      let cls = `edge-path ${edge.status || 'accepted'}${edge.dashed ? ' edge-dashed' : ''}`;
      if (this.selectedNodeId) {
        if (this.ancestorIds.has(edge.src) && (this.ancestorIds.has(edge.dst) || edge.dst === this.selectedNodeId)) {
          cls += ' highlight-ancestor';
        } else if (this.descendantIds.has(edge.dst) && (this.descendantIds.has(edge.src) || edge.src === this.selectedNodeId)) {
          cls += ' highlight-descendant';
        } else {
          cls += ' dimmed';
        }
      } else if (this.highlightedDisciplineId && (this.currentKind === 'topics' || this.currentKind === 'courses')) {
        const srcNode = this._nodeMap.get(edge.src);
        const dstNode = this._nodeMap.get(edge.dst);
        const srcBelongs = this.nodeBelongsToDiscipline(srcNode, this.highlightedDisciplineId);
        const dstBelongs = this.nodeBelongsToDiscipline(dstNode, this.highlightedDisciplineId);
        if (srcBelongs && dstBelongs) {
          cls += ' highlight-ancestor';
        } else if (!srcBelongs && !dstBelongs) {
          cls += ' dimmed';
        }
      }

      const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      g.setAttribute('class', 'edge-group');
      g.setAttribute('data-edge-id', edge.id);
      g.setAttribute('title', 'Ctrl + Click pentru a șterge conexiunea');

      // Muchie invizibilă mai groasă pentru selecție și click precis (hit-area)
      const hitPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      hitPath.setAttribute('d', d);
      hitPath.setAttribute('class', 'edge-hit-area');
      hitPath.setAttribute('data-edge-id', edge.id);

      path.setAttribute('class', cls);
      path.setAttribute('data-edge-id', edge.id);

      g.appendChild(hitPath);
      g.appendChild(path);

      const handleEdgeTrigger = (e) => {
        if (e.button === 0 && (e.ctrlKey || e.metaKey)) {
          e.stopPropagation();
          e.preventDefault();
          this.handleRemoveConnection(edge.id);
        }
      };

      g.addEventListener('mousedown', handleEdgeTrigger);
      g.addEventListener('click', handleEdgeTrigger);
      path.addEventListener('mousedown', handleEdgeTrigger);
      path.addEventListener('click', handleEdgeTrigger);
      hitPath.addEventListener('mousedown', handleEdgeTrigger);
      hitPath.addEventListener('click', handleEdgeTrigger);

      this.svg.appendChild(g);
    });
  }

  isEdgeSelected(edge) {
    if (!this.selectedNodeId) return false;
    return (this.ancestorIds.has(edge.src) && this.ancestorIds.has(edge.dst)) ||
           (edge.src === this.selectedNodeId || edge.dst === this.selectedNodeId);
  }

  _translateItemLabel(raw) {
    const s = String(raw || '').trim();
    if (!s || (window.I18N && window.I18N.lang === 'ro')) return s;
    const m = s.match(/^(curs|laborator|lab|seminar|proiect|tema|temă|bibliografie|sursa|sursă)[_\s-]*(.*)$/i);
    if (!m) return s;
    const map = {
      curs: 'Lecture',
      laborator: 'Lab',
      lab: 'Lab',
      seminar: 'Seminar',
      proiect: 'Project',
      tema: 'Homework',
      'temă': 'Homework',
      bibliografie: 'Source',
      sursa: 'Source',
      'sursă': 'Source',
    };
    const word = map[m[1].toLowerCase()] || m[1];
    return m[2] ? `${word} ${m[2]}` : word;
  }

  formatSourceItem(raw) {
    const s = String(raw || '').trim();
    const m = s.match(/^(curs|laborator|seminar|proiect|tema|bibliografie)[_\s-]*(\d+)$/i);
    if (!m) return s;
    const isEn = !window.I18N || window.I18N.lang === 'en';
    const kindMap = isEn
      ? { curs: 'Lecture', laborator: 'Lab', seminar: 'Seminar', proiect: 'Project', tema: 'Homework', bibliografie: 'Source' }
      : { curs: 'Curs', laborator: 'Laborator', seminar: 'Seminar', proiect: 'Proiect', tema: 'Temă', bibliografie: 'Sursă' };
    const kind = kindMap[m[1].toLowerCase()] || m[1];
    return `${kind} ${m[2]}`;
  }

  getTopicSourceLabels(node) {
    const labels = [];
    if (!node || !Array.isArray(node.sources)) return labels;
    node.sources.forEach((srcObj) => {
      const items = (srcObj && Array.isArray(srcObj.items)) ? srcObj.items : [];
      items.forEach((it) => {
        const formatted = this.formatSourceItem(it);
        if (formatted && !labels.includes(formatted)) {
          labels.push(formatted);
        }
      });
    });
    return labels;
  }

  getTopicSourceItems(node) {
    const items = [];
    if (!node || !Array.isArray(node.sources)) return items;
    node.sources.forEach((srcObj) => {
      const discId = srcObj.discipline_id || node.owner_discipline;
      const itList = Array.isArray(srcObj.items) ? srcObj.items : [];
      itList.forEach((it) => {
        const raw = String(it || '').trim();
        const formatted = this.formatSourceItem(raw);
        const m = raw.match(/^(curs|laborator|seminar|proiect|bibliografie)[_\s-]*(\d+)$/i);
        const itemKey = m ? `${m[1].toLowerCase()}_${m[2]}` : raw.toLowerCase();
        if (formatted && !items.some((x) => x.label === formatted)) {
          items.push({ label: formatted, discId, itemKey });
        }
      });
    });
    return items;
  }

  showToast(message) {
    let toast = document.getElementById('academic-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'academic-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add('visible');
    clearTimeout(this._toastTimeout);
    this._toastTimeout = setTimeout(() => {
      toast.classList.remove('visible');
    }, 2800);
  }

  fallbackCopyText(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    } catch (e) {
      console.warn('Eroare copiere clipboard:', e);
    }
  }

  escapeHtmlAttr(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  colorToHex(colorStr) {
    const s = String(colorStr || '').trim();
    if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
    if (/^#[0-9a-f]{3}$/i.test(s)) {
      return '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
    }
    const hslMatch = s.match(/^hsla?\(\s*([\d.]+)[,\s]+([\d.]+)%[,\s]+([\d.]+)%/i);
    if (hslMatch) {
      const h = ((parseFloat(hslMatch[1]) % 360) + 360) % 360;
      const sat = Math.max(0, Math.min(100, parseFloat(hslMatch[2]))) / 100;
      const lit = Math.max(0, Math.min(100, parseFloat(hslMatch[3]))) / 100;
      const a = sat * Math.min(lit, 1 - lit);
      const f = (n) => {
        const k = (n + h / 30) % 12;
        const val = lit - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
        return Math.round(255 * val).toString(16).padStart(2, '0');
      };
      return `#${f(0)}${f(8)}${f(4)}`;
    }
    const rgbMatch = s.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i);
    if (rgbMatch) {
      const toHex = (v) => Math.max(0, Math.min(255, parseInt(v, 10))).toString(16).padStart(2, '0');
      return `#${toHex(rgbMatch[1])}${toHex(rgbMatch[2])}${toHex(rgbMatch[3])}`;
    }
    return '#2563eb';
  }

  applyDisciplineColorLocally(discId, newColor) {
    if (!discId || !newColor) return;
    if (this.graphData && Array.isArray(this.graphData.nodes)) {
      this.graphData.nodes.forEach((n) => {
        if (this.nodeBelongsToDiscipline(n, discId)) {
          n.color = newColor;
        }
      });
    }
    this._nodeMap.forEach((n) => {
      if (this.nodeBelongsToDiscipline(n, discId)) {
        n.color = newColor;
      }
    });
    this.nodesContainer.querySelectorAll('.tree-node').forEach((el) => {
      const nid = el.id.replace('node-', '');
      const n = this._nodeMap.get(nid);
      if (n && this.nodeBelongsToDiscipline(n, discId)) {
        el.style.setProperty('--node-color', newColor);
        el.style.borderColor = newColor;
      }
    });
    this._inspectorPanels.forEach((panel) => {
      const pNode = panel && panel._inspectedNode;
      if (pNode && this.nodeBelongsToDiscipline(pNode, discId)) {
        panel.style.setProperty('--node-color', newColor);
        const initBadge = panel.querySelector('.inspector-title-initials-badge');
        if (initBadge) {
          initBadge.style.color = newColor;
          initBadge.style.borderColor = newColor;
        }
      }
    });
    const sidebarRow = document.querySelector(`.tree-level-subj[data-disc-id="${CSS.escape ? CSS.escape(discId) : discId}"] .tree-subj-badge`);
    if (sidebarRow) {
      sidebarRow.style.borderColor = newColor;
      sidebarRow.style.color = newColor;
    }
    this.renderMinimap();
  }

  renderActionsHtml(text, fieldType = 'text', fieldIndex = -1) {
    const isEn = !window.I18N || window.I18N.lang === 'en';
    const safeText = this.escapeHtmlAttr(text);
    return `
      <span class="inspector-actions-group" data-text="${safeText}" data-field="${fieldType}" data-index="${fieldIndex}">
        <button class="inspector-action-btn btn-inline-edit" type="button" title="${isEn ? 'Edit this text' : 'Editează acest text'}">
          <svg class="action-icon icon-pencil" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 20h9"></path>
            <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
          </svg>
        </button>
        <button class="inspector-action-btn btn-gemini-prompt" type="button" title="${isEn ? 'Copy to clipboard and open Gemini' : 'Copiază în clipboard și deschide Gemini'}">
          <svg class="action-icon icon-gemini" width="18" height="18" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
            <defs>
              <linearGradient id="gem-icon-grad" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="#4E82EE"/>
                <stop offset="50%" stop-color="#9B72CB"/>
                <stop offset="100%" stop-color="#D96570"/>
              </linearGradient>
            </defs>
            <path d="M12 2C12 7.52 7.52 12 2 12C7.52 12 12 16.48 12 22C12 16.48 16.48 12 22 12C16.48 12 12 7.52 12 2Z" fill="url(#gem-icon-grad)"/>
            <path d="M19 16C19 17.65 17.65 19 16 19C17.65 19 19 20.35 19 22C19 20.35 20.35 19 22 19C20.35 19 19 17.65 19 16Z" fill="url(#gem-icon-grad)" opacity="0.85"/>
          </svg>
        </button>
      </span>
    `;
  }

  highlightDisciplineTopics(discId) {
    if (!this.graphData) return;

    // Închidem fereastra de detalii dacă era deschisă
    const panel = document.getElementById('inspector-panel');
    if (panel) panel.classList.remove('open');

    const wasIsolated = Boolean(this.isolatedNodeId);
    this.isolatedNodeId = null;
    this._savedCameraBeforeIsolate = null;
    this.selectedNodeId = null;
    this.ancestorIds.clear();
    this.descendantIds.clear();
    this.highlightedDisciplineId = discId;

    if (wasIsolated) {
      this.render();
    } else {
      this.applyHighlights();
      this.updateEdges();
    }

    // Centrăm camera pe grupul de tematici vizibile care aparțin materiei selectate
    const view = this.activeView || this.graphData;
    const positions = (view && view.layout && view.layout.positions) ? view.layout.positions : {};
    const nodeW = (view && view.layout && view.layout.node_w) || 250;
    const nodeH = (view && view.layout && view.layout.node_h) || 96;

    const matchingCoords = (view.nodes || [])
      .filter((n) => this.nodeBelongsToDiscipline(n, discId) && positions[n.id])
      .map((n) => positions[n.id]);

    if (matchingCoords.length > 0) {
      const minX = Math.min(...matchingCoords.map((p) => p[0]));
      const minY = Math.min(...matchingCoords.map((p) => p[1]));
      const maxX = Math.max(...matchingCoords.map((p) => p[0])) + nodeW;
      const maxY = Math.max(...matchingCoords.map((p) => p[1])) + nodeH;

      const centerX = (minX + maxX) / 2;
      const centerY = (minY + maxY) / 2;
      const rect = this.viewport.getBoundingClientRect();

      this.x = rect.width / 2 - centerX * this.scale;
      this.y = rect.height / 2 - centerY * this.scale;
      this.applyTransform();
      this.renderMinimap();
    }
  }

  async focusNode(nid) {
    if (this.isolatedNodeId) {
      const curPositions = (this.activeView && this.activeView.layout && this.activeView.layout.positions) || {};
      if (!curPositions[nid]) {
        this.isolatedNodeId = null;
        this._savedCameraBeforeIsolate = null;
        this.render();
      }
    }
    const view = this.activeView || this.graphData;
    if (!view || !view.layout || !view.layout.positions) return;
    const pos = view.layout.positions[nid];
    if (!pos) return;

    // Nu deschidem fereastra descriptivă (o închidem dacă era deschisă)
    const panel = document.getElementById('inspector-panel');
    if (panel) panel.classList.remove('open');

    this.highlightedDisciplineId = null;
    this.selectedNodeId = nid;
    try {
      const lineage = await API.fetchLineage(this.currentKind, nid);
      this.ancestorIds = new Set(lineage.ancestors || []);
      this.descendantIds = new Set(lineage.descendants || []);
    } catch (e) {
      const localLin = this.computeLocalLineage(nid);
      this.ancestorIds = localLin.ancestors;
      this.descendantIds = localLin.descendants;
    }

    this.applyHighlights();
    this.updateEdges();

    // Centrăm camera pe nodul selectat
    const nodeW = view.layout.node_w || 240;
    const nodeH = view.layout.node_h || 92;
    const rect = this.viewport.getBoundingClientRect();
    const centerX = pos[0] + nodeW / 2;
    const centerY = pos[1] + nodeH / 2;

    this.x = rect.width / 2 - centerX * this.scale;
    this.y = rect.height / 2 - centerY * this.scale;
    this.applyTransform();
    this.renderMinimap();
  }

  isolateNodeTree(nid) {
    if (!this.graphData || !nid) return;
    if (!this.isolatedNodeId) {
      this._savedCameraBeforeIsolate = { x: this.x, y: this.y, scale: this.scale };
    }
    this.highlightedDisciplineId = null;
    this.isolatedNodeId = nid;
    this.selectedNodeId = nid;
    document.querySelectorAll('.tree-level-subj.active-focus').forEach((el) => el.classList.remove('active-focus'));

    const localLin = this.computeLocalLineage(nid);
    this.ancestorIds = localLin.ancestors;
    this.descendantIds = localLin.descendants;

    this.render();
    this.fitToScreen();

    const nodeObj = this._nodeMap.get(nid) || (this.graphData && this.graphData.nodes.find((n) => n.id === nid));
    if (nodeObj) {
      this.showInspector(nodeObj);
    }
  }

  async selectNode(nid) {
    this.highlightedDisciplineId = null;
    this.selectedNodeId = nid;
    document.querySelectorAll('.tree-level-subj.active-focus').forEach((el) => el.classList.remove('active-focus'));

    // Cerem strămoșii și descendenții de la server (sau din graful local)
    try {
      const lineage = await API.fetchLineage(this.currentKind, nid);
      this.ancestorIds = new Set(lineage.ancestors || []);
      this.descendantIds = new Set(lineage.descendants || []);
    } catch (e) {
      const localLin = this.computeLocalLineage(nid);
      this.ancestorIds = localLin.ancestors;
      this.descendantIds = localLin.descendants;
    }

    this.applyHighlights();
    this.updateEdges();

    // Deschidem panoul de inspectare cu detaliile nodului
    const nodeObj = this._nodeMap.get(nid) || (this.graphData && this.graphData.nodes.find((n) => n.id === nid));
    if (nodeObj) {
      this.showInspector(nodeObj);
    }
  }

  clearSelection(closePanels = false) {
    const wasIsolated = Boolean(this.isolatedNodeId);
    this.isolatedNodeId = null;
    this.selectedNodeId = null;
    this.highlightedDisciplineId = null;
    this.ancestorIds.clear();
    this.descendantIds.clear();
    document.querySelectorAll('.tree-level-subj.active-focus').forEach((el) => el.classList.remove('active-focus'));

    if (wasIsolated) {
      this.render();
      if (this._savedCameraBeforeIsolate) {
        this.x = this._savedCameraBeforeIsolate.x;
        this.y = this._savedCameraBeforeIsolate.y;
        this.scale = this._savedCameraBeforeIsolate.scale;
        this._savedCameraBeforeIsolate = null;
        this.applyTransform();
        this.renderMinimap();
      } else {
        this.fitToScreen();
      }
    } else {
      this.applyHighlights();
      this.updateEdges();
    }

    if (closePanels) {
      this._closeAllInspectorPanels();
    }
  }

  applyHighlights() {
    this.updateNodePortsVisibility();
    const hasSelection = this.selectedNodeId !== null;
    const hasDiscHighlight = !hasSelection && this.highlightedDisciplineId !== null && (this.currentKind === 'topics' || this.currentKind === 'courses');

    document.querySelectorAll('.tree-node').forEach((el) => {
      const nid = el.id.replace('node-', '');
      el.classList.remove('selected', 'highlight-ancestor', 'highlight-descendant', 'highlight-discipline', 'dimmed');

      if (hasSelection) {
        if (nid === this.selectedNodeId) {
          el.classList.add('selected');
        } else if (this.ancestorIds.has(nid)) {
          el.classList.add('highlight-ancestor');
        } else if (this.descendantIds.has(nid)) {
          el.classList.add('highlight-descendant');
        } else {
          el.classList.add('dimmed');
        }
      } else if (hasDiscHighlight) {
        const nodeObj = this._nodeMap.get(nid);
        if (this.nodeBelongsToDiscipline(nodeObj, this.highlightedDisciplineId)) {
          el.classList.add('highlight-discipline');
        } else {
          el.classList.add('dimmed');
        }
      }
    });
  }

  buildConnectionsSection(node) {
    const allEdges = this.activeView?.edges || this.graphData?.edges || [];
    const inConns = allEdges.filter((e) => e.dst === node.id && (e.is_reduced || e.status === 'accepted'));
    const outConns = allEdges.filter((e) => e.src === node.id && (e.is_reduced || e.status === 'accepted'));

    if (inConns.length === 0 && outConns.length === 0) {
      return '';
    }

    const inRows = inConns.map((e) => {
      const sNode = this._nodeMap.get(e.src);
      const sTitle = sNode ? sNode.title : e.src;
      return `
        <div class="inspector-conn-row">
          <span class="inspector-conn-title" title="${this.escapeHtmlAttr(sTitle)}">${this.escapeHtmlAttr(sTitle)}</span>
          <button class="edge-remove-btn" data-edge-id="${e.id}" title="Elimină conexiunea" type="button">✕</button>
        </div>
      `;
    }).join('');

    const outRows = outConns.map((e) => {
      const dNode = this._nodeMap.get(e.dst);
      const dTitle = dNode ? dNode.title : e.dst;
      return `
        <div class="inspector-conn-row">
          <span class="inspector-conn-title" title="${this.escapeHtmlAttr(dTitle)}">${this.escapeHtmlAttr(dTitle)}</span>
          <button class="edge-remove-btn" data-edge-id="${e.id}" title="Elimină conexiunea" type="button">✕</button>
        </div>
      `;
    }).join('');

    return `
      <div class="inspector-section">
        <div class="inspector-section-title">${(!window.I18N || window.I18N.lang === 'en') ? 'Active Connections' : 'Conexiuni Active'} (${inConns.length + outConns.length})</div>
        ${inConns.length > 0 ? `<div class="inspector-conn-sublabel">${(!window.I18N || window.I18N.lang === 'en') ? 'Prerequisites:' : 'Precondiții:'}</div>${inRows}` : ''}
        ${outConns.length > 0 ? `<div class="inspector-conn-sublabel">${(!window.I18N || window.I18N.lang === 'en') ? 'Leads to:' : 'Conduce la:'}</div>${outRows}` : ''}
      </div>
    `;
  }

  _getCustomTags(node) {
    const raw = (node && node.custom_tags) || {};
    const tags = Array.isArray(raw.tags) ? raw.tags.map((t) => String(t).trim()).filter(Boolean) : [];
    const categories = Array.isArray(raw.categories)
      ? raw.categories
          .filter((c) => c && String(c.title || '').trim())
          .map((c, idx) => ({
            id: String(c.id || '').trim() || `cat_${idx + 1}`,
            title: String(c.title).trim(),
            subtitle: String(c.subtitle || '').trim(),
            tags: Array.isArray(c.tags) ? c.tags.map((t) => String(t).trim()).filter(Boolean) : [],
          }))
      : [];
    return { tags, categories };
  }

  async _saveCustomTags(node, customTags) {
    if (!node) return;
    node.custom_tags = customTags;
    const mapped = this._nodeMap.get(node.id);
    if (mapped && mapped !== node) {
      mapped.custom_tags = customTags;
    }
    this.renderInspectorTags(node);
    try {
      const res = await API.updateNodeTags(node.id, customTags);
      if (res && res.custom_tags) {
        node.custom_tags = res.custom_tags;
        if (mapped && mapped !== node) {
          mapped.custom_tags = res.custom_tags;
        }
        this.renderInspectorTags(node);
      }
    } catch (err) {
      alert(`Eroare la salvarea tagurilor: ${err.message}`);
    }
  }

  getNodeBuiltInTags(node) {
    const targetDiscId = this.currentKind === 'disciplines'
      ? node.id
      : (this.currentKind === 'courses'
        ? (node.discipline_id || '')
        : (node.owner_discipline || (Array.isArray(node.disciplines) && node.disciplines[0] && node.disciplines[0].id) || ''));

    const progLabel = node.program === 'master' ? 'Master' : 'Licență';
    const yearLabel = `An ${node.year || 1}`;
    const semLabel = `Sem ${node.semester || 1}`;

    const tags = [
      { label: progLabel, discId: targetDiscId, level: 'program', program: node.program, year: node.year, semester: node.semester },
      { label: yearLabel, discId: targetDiscId, level: 'year', program: node.program, year: node.year, semester: node.semester },
      { label: semLabel, discId: targetDiscId, level: 'semester', program: node.program, year: node.year, semester: node.semester },
    ];

    if (this.currentKind === 'disciplines') {
      const isEnT = !window.I18N || window.I18N.lang === 'en';
      const cursCnt = Number(node.curs_count || 0);
      const labCnt = Number(node.lab_count || 0);
      const semCnt = Number(node.sem_count || 0);
      const projCnt = Number(node.proj_count || 0);
      const bibCnt = Number(node.bib_count || 0);

      if (cursCnt > 0) tags.push({ label: `${cursCnt} ${isEnT ? (cursCnt === 1 ? 'Lecture' : 'Lectures') : (cursCnt === 1 ? 'Curs' : 'Cursuri')}`, discId: node.id, catKey: 'curs' });
      if (labCnt > 0) tags.push({ label: `${labCnt} ${isEnT ? (labCnt === 1 ? 'Lab' : 'Labs') : (labCnt === 1 ? 'Laborator' : 'Laboratoare')}`, discId: node.id, catKey: 'laborator' });
      if (semCnt > 0) tags.push({ label: `${semCnt} ${isEnT ? (semCnt === 1 ? 'Seminar' : 'Seminars') : (semCnt === 1 ? 'Seminar' : 'Seminare')}`, discId: node.id, catKey: 'seminar' });
      if (projCnt > 0) tags.push({ label: `${projCnt} ${isEnT ? (projCnt === 1 ? 'Project' : 'Projects') : (projCnt === 1 ? 'Proiect' : 'Proiecte')}`, discId: node.id, catKey: 'proiect' });
      if (bibCnt > 0) tags.push({ label: `${bibCnt} ${isEnT ? (bibCnt === 1 ? 'Bibliographic source' : 'Bibliographic sources') : (bibCnt === 1 ? 'Sursă bibliografică' : 'Surse bibliografice')}`, discId: node.id, catKey: 'bibliografie' });
    } else if (this.currentKind === 'courses') {
      if (node.item_label) {
        tags.push({ label: this._translateItemLabel(node.item_label), discId: targetDiscId, itemKey: node.item_key });
      }
      if (node.discipline_title) {
        tags.push({ label: node.discipline_title, discId: targetDiscId });
      }
    } else if (this.currentKind === 'topics') {
      const srcItems = this.getTopicSourceItems(node);
      srcItems.forEach((si) => {
        if (!tags.some((t) => t.label === si.label)) {
          tags.push({ label: si.label, discId: si.discId || targetDiscId, itemKey: si.itemKey });
        }
      });
      if (Array.isArray(node.disciplines)) {
        node.disciplines.forEach((d) => {
          if (d && d.title && !tags.some((t) => t.label === d.title)) {
            tags.push({ label: d.title, discId: d.id });
          }
        });
      }
    }
    return tags;
  }

  renderInspectorTags(node) {
    const tagsEl = this._inspEl('inspector-tags');
    const catsEl = this._inspEl('inspector-tag-categories');
    const tags = this.getNodeBuiltInTags(node);
    const custom = this._getCustomTags(node);

    if (tagsEl) {
      const builtInHtml = tags
        .map((t) => `
          <span class="inspector-tag clickable-tag"
                data-disc-id="${t.discId || ''}"
                data-cat-key="${t.catKey || ''}"
                data-item-key="${t.itemKey || ''}"
                data-level="${t.level || ''}"
                data-program="${t.program || ''}"
                data-year="${t.year || ''}"
                data-semester="${t.semester || ''}"
                title="Deschide în explorator: ${this.escapeHtmlAttr(t.label)}">
            ${this.escapeHtmlAttr(t.label)}
          </span>
        `)
        .join('');

      const manualHtml = custom.tags
        .map((t) => `
          <span class="inspector-tag manual-tag" draggable="true" data-manual-tag="${this.escapeHtmlAttr(t)}" data-cat-id="" title="Trage tagul într-o categorie">
            <span class="inspector-tag-label">${this.escapeHtmlAttr(t)}</span>
            <button type="button" class="inspector-tag-remove-btn" title="Elimină tag" aria-label="Elimină tag">×</button>
          </span>
        `)
        .join('');

      const addPlusBtnHtml = `<button type="button" class="inspector-tag-plus-btn" data-insp="btn-inspector-add-tag" title="Adaugă tag manual" aria-label="Adaugă tag manual">+</button>`;

      tagsEl.innerHTML = builtInHtml + manualHtml + addPlusBtnHtml;
    }

    if (catsEl) {
      if (custom.categories.length === 0) {
        catsEl.innerHTML = '';
        catsEl.style.display = 'none';
      } else {
        catsEl.style.display = 'flex';
        catsEl.innerHTML = custom.categories
          .map((cat) => `
            <div class="inspector-tag-category" data-cat-id="${this.escapeHtmlAttr(cat.id)}">
              <div class="inspector-tag-cat-header">
                <div class="inspector-tag-cat-headings">
                  <div class="inspector-tag-cat-title">${this.escapeHtmlAttr(cat.title)}</div>
                  ${cat.subtitle ? `<div class="inspector-tag-cat-subtitle">${this.escapeHtmlAttr(cat.subtitle)}</div>` : ''}
                </div>
                <div class="inspector-tag-cat-controls">
                  <button type="button" class="inspector-cat-remove-btn" data-cat-id="${this.escapeHtmlAttr(cat.id)}" title="Șterge categoria">×</button>
                </div>
              </div>
              <div class="inspector-tags inspector-cat-tags">
                ${(cat.tags || [])
                  .map((t) => `
                    <span class="inspector-tag manual-tag" draggable="true" data-manual-tag="${this.escapeHtmlAttr(t)}" data-cat-id="${this.escapeHtmlAttr(cat.id)}" title="Trage tagul în altă categorie sau în zona generală">
                      <span class="inspector-tag-label">${this.escapeHtmlAttr(t)}</span>
                      <button type="button" class="inspector-tag-remove-btn" title="Elimină tag" aria-label="Elimină tag">×</button>
                    </span>
                  `)
                  .join('')}
                <button type="button" class="inspector-tag-plus-btn btn-cat-add-tag" data-cat-id="${this.escapeHtmlAttr(cat.id)}" title="Adaugă tag în categoria ${this.escapeHtmlAttr(cat.title)}" aria-label="Adaugă tag">+</button>
              </div>
            </div>
          `)
          .join('');
      }
    }
  }

  openAddTagForm(node, preselectCatId = '') {
    const formsEl = this._inspEl('inspector-tag-forms');
    if (!formsEl) return;

    formsEl.innerHTML = `
      <form class="inspector-tag-form" id="form-add-manual-tag">
        <input type="text" class="form-input inspector-tag-input" placeholder="Nume tag..." maxlength="80" required>
        <button type="submit" class="cmd-btn primary inspector-tag-submit-btn">Adaugă</button>
        <button type="button" class="cmd-btn inspector-tag-cancel-btn">Anulează</button>
      </form>
    `;

    const form = formsEl.querySelector('#form-add-manual-tag');
    const input = formsEl.querySelector('.inspector-tag-input');
    const cancelBtn = formsEl.querySelector('.inspector-tag-cancel-btn');

    if (input) input.focus();
    if (cancelBtn) {
      cancelBtn.addEventListener('click', () => {
        formsEl.innerHTML = '';
      });
    }
    if (form) {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const val = (input ? input.value : '').trim();
        if (!val) return;
        const targetCatId = preselectCatId || '';
        const next = this._getCustomTags(node);
        if (targetCatId) {
          const cat = next.categories.find((c) => c.id === targetCatId);
          if (cat && !cat.tags.some((t) => t.toLowerCase() === val.toLowerCase())) {
            cat.tags.push(val);
          }
        } else if (!next.tags.some((t) => t.toLowerCase() === val.toLowerCase())) {
          next.tags.push(val);
        }
        formsEl.innerHTML = '';
        await this._saveCustomTags(node, next);
      });
    }
  }

  openAddCategoryForm(node) {
    const formsEl = this._inspEl('inspector-tag-forms');
    if (!formsEl) return;

    formsEl.innerHTML = `
      <form class="inspector-tag-form inspector-cat-form" id="form-add-tag-cat">
        <div class="inspector-cat-form-fields">
          <input type="text" class="form-input inspector-cat-title-input" placeholder="Titlu categorie (ex: Tehnologii)" maxlength="80" required>
          <input type="text" class="form-input inspector-cat-subtitle-input" placeholder="Subtitlu categorie (ex: Librării și unelte)" maxlength="140">
        </div>
        <div class="inspector-cat-form-actions">
          <button type="submit" class="cmd-btn primary inspector-tag-submit-btn">Creează</button>
          <button type="button" class="cmd-btn inspector-tag-cancel-btn">Anulează</button>
        </div>
      </form>
    `;

    const form = formsEl.querySelector('#form-add-tag-cat');
    const titleInput = formsEl.querySelector('.inspector-cat-title-input');
    const subtitleInput = formsEl.querySelector('.inspector-cat-subtitle-input');
    const cancelBtn = formsEl.querySelector('.inspector-tag-cancel-btn');

    if (titleInput) titleInput.focus();
    if (cancelBtn) {
      cancelBtn.addEventListener('click', () => {
        formsEl.innerHTML = '';
      });
    }
    if (form) {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const title = (titleInput ? titleInput.value : '').trim();
        const subtitle = (subtitleInput ? subtitleInput.value : '').trim();
        if (!title) return;
        const next = this._getCustomTags(node);
        next.categories.push({
          id: `cat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          title,
          subtitle,
          tags: [],
        });
        formsEl.innerHTML = '';
        await this._saveCustomTags(node, next);
      });
    }
  }

  async removeManualTag(node, tagVal, catId = '') {
    const next = this._getCustomTags(node);
    const low = tagVal.toLowerCase();
    if (catId) {
      const cat = next.categories.find((c) => c.id === catId);
      if (cat) {
        cat.tags = cat.tags.filter((t) => t.toLowerCase() !== low);
      }
    } else {
      next.tags = next.tags.filter((t) => t.toLowerCase() !== low);
    }
    await this._saveCustomTags(node, next);
  }

  async moveManualTag(node, tagVal, fromCatId = '', toCatId = '') {
    if (!node || !tagVal || fromCatId === toCatId) return;
    const next = this._getCustomTags(node);
    const low = tagVal.toLowerCase();

    // Eliminăm din sursă
    if (fromCatId) {
      const srcCat = next.categories.find((c) => c.id === fromCatId);
      if (srcCat) {
        srcCat.tags = srcCat.tags.filter((t) => t.toLowerCase() !== low);
      }
    } else {
      next.tags = next.tags.filter((t) => t.toLowerCase() !== low);
    }

    // Adăugăm în destinație dacă nu există deja
    if (toCatId) {
      const dstCat = next.categories.find((c) => c.id === toCatId);
      if (dstCat && !dstCat.tags.some((t) => t.toLowerCase() === low)) {
        dstCat.tags.push(tagVal);
      }
    } else if (!next.tags.some((t) => t.toLowerCase() === low)) {
      next.tags.push(tagVal);
    }

    await this._saveCustomTags(node, next);
  }

  async removeTagCategory(node, catId) {
    const next = this._getCustomTags(node);
    next.categories = next.categories.filter((c) => c.id !== catId);
    await this._saveCustomTags(node, next);
  }

  setAppCatalog(catalog) {
    this.appCatalog = Array.isArray(catalog) ? catalog : [];
    this.render();
    if (this._inspectorPanels && this._inspectorPanels.size > 0) {
      const prevPanel = this._activeInspectorPanel;
      const prevNode = this._inspectedNode;
      this._inspectorPanels.forEach((p) => {
        if (p && p._inspectedNode) {
          this._activeInspectorPanel = p;
          this._inspectedNode = p._inspectedNode;
          this.renderInspectorApps(p._inspectedNode);
        }
      });
      this._activeInspectorPanel = prevPanel;
      this._inspectedNode = prevNode;
    } else if (this._inspectedNode) {
      this.renderInspectorApps(this._inspectedNode);
    }
  }

  setHardwareCatalog(catalog) {
    this.hardwareCatalog = Array.isArray(catalog) ? catalog : [];
    if (this._inspectorPanels && this._inspectorPanels.size > 0) {
      const prevPanel = this._activeInspectorPanel;
      const prevNode = this._inspectedNode;
      this._inspectorPanels.forEach((p) => {
        if (p && p._inspectedNode) {
          this._activeInspectorPanel = p;
          this._inspectedNode = p._inspectedNode;
          this.renderInspectorHardware(p._inspectedNode);
        }
      });
      this._activeInspectorPanel = prevPanel;
      this._inspectedNode = prevNode;
    } else if (this._inspectedNode) {
      this.renderInspectorHardware(this._inspectedNode);
    }
  }

  refreshCurrency() {
    if (this._inspectedNode) {
      this.renderInspectorHardware(this._inspectedNode);
    }
  }

  refreshLanguage() {
    this.render();
    if (this._inspectedNode) {
      this.renderInspector(this._inspectedNode);
    }
    if (window.reloadExplorerTree) {
      window.reloadExplorerTree();
    }
  }

  _formatHardwarePrice(rawPrice) {
    if (window.I18N) {
      return window.I18N.formatPrice(rawPrice, window._appCurrency || 'EUR');
    }
    const s = String(rawPrice || '').trim();
    if (!s) return '';
    const cleaned = s.replace(/\s*(?:ron|lei|eur|€|usd|\$)\s*$/i, '').trim();
    return cleaned ? `${cleaned} €` : '';
  }

  _getHardwareById(hwId) {
    return (this.hardwareCatalog || []).find((h) => h && h.id === hwId) || null;
  }

  _renderHardwareIconHtml(hw) {
    const ic = String((hw && hw.image) || '').trim();
    const title = String((hw && hw.title) || '').trim();
    if (ic.startsWith('data:image/') || ic.startsWith('http://') || ic.startsWith('https://') || ic.startsWith('/')) {
      return `<img class="app-icon-img" src="${this.escapeHtmlAttr(ic)}" alt="${this.escapeHtmlAttr(title)}">`;
    }
    if (ic) {
      return `<span class="app-icon-emoji">${this.escapeHtmlAttr(ic)}</span>`;
    }
    const ch = title.charAt(0).toUpperCase() || '?';
    return `<span class="app-icon-fallback">${this.escapeHtmlAttr(ch)}</span>`;
  }

  _getCustomHardware(node) {
    const raw = (node && node.custom_hardware) || {};
    const hardware = Array.isArray(raw.hardware) ? raw.hardware.map((h) => String(h).trim()).filter(Boolean) : [];
    const categories = Array.isArray(raw.categories)
      ? raw.categories
          .filter((c) => c && String(c.title || '').trim())
          .map((c, idx) => ({
            id: String(c.id || '').trim() || `hwcat_${idx + 1}`,
            title: String(c.title).trim(),
            subtitle: String(c.subtitle || '').trim(),
            hardware: Array.isArray(c.hardware) ? c.hardware.map((h) => String(h).trim()).filter(Boolean) : [],
          }))
      : [];
    return { hardware, categories };
  }

  openHardwareImagePreview(hw) {
    if (!hw) return;
    const overlay = document.getElementById('hw-image-preview-overlay');
    const titleEl = document.getElementById('hw-preview-title');
    const priceEl = document.getElementById('hw-preview-price');
    const mediaEl = document.getElementById('hw-preview-media');
    const footerEl = document.getElementById('hw-preview-footer');
    const buyBtn = document.getElementById('hw-preview-buy-btn');
    const closeBtn = document.getElementById('hw-preview-close-btn');
    if (!overlay || !mediaEl) return;

    if (!this._hwPreviewBound) {
      this._hwPreviewBound = true;
      if (closeBtn) closeBtn.addEventListener('click', () => overlay.classList.remove('open'));
      overlay.addEventListener('mousedown', (e) => {
        if (e.target === overlay) overlay.classList.remove('open');
      });
      window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && overlay.classList.contains('open')) {
          overlay.classList.remove('open');
        }
      });
    }

    if (titleEl) titleEl.textContent = hw.title || 'Hardware';
    if (priceEl) {
      const p = this._formatHardwarePrice(hw.price);
      priceEl.textContent = p;
      priceEl.style.display = p ? 'inline-flex' : 'none';
    }

    const ic = String(hw.image || '').trim();
    if (ic.startsWith('data:image/') || ic.startsWith('http://') || ic.startsWith('https://') || ic.startsWith('/')) {
      mediaEl.innerHTML = `<img class="hw-preview-large-img" src="${this.escapeHtmlAttr(ic)}" alt="${this.escapeHtmlAttr(hw.title || '')}">`;
    } else if (ic) {
      mediaEl.innerHTML = `<div class="hw-preview-large-emoji">${this.escapeHtmlAttr(ic)}</div>`;
    } else {
      const ch = String(hw.title || '?').trim().charAt(0).toUpperCase() || '?';
      mediaEl.innerHTML = `<div class="hw-preview-large-fallback">${this.escapeHtmlAttr(ch)}</div>`;
    }

    const bUrl = String(hw.buy_url || '').trim();
    if (footerEl && buyBtn) {
      footerEl.style.display = bUrl ? 'flex' : 'none';
      buyBtn.onclick = () => {
        if (bUrl && API.openExternalUrl) API.openExternalUrl(bUrl).catch(() => {});
      };
    }

    overlay.classList.add('open');
  }

  _getAppById(appId) {
    return (this.appCatalog || []).find((a) => a && a.id === appId) || null;
  }

  _renderAppIconHtml(app) {
    const ic = String((app && app.icon) || '').trim();
    const title = String((app && app.title) || '').trim();
    if (ic.startsWith('data:image/') || ic.startsWith('http://') || ic.startsWith('https://') || ic.startsWith('/')) {
      return `<img class="app-icon-img" src="${this.escapeHtmlAttr(ic)}" alt="${this.escapeHtmlAttr(title)}">`;
    }
    if (ic) {
      return `<span class="app-icon-emoji">${this.escapeHtmlAttr(ic)}</span>`;
    }
    const ch = title.charAt(0).toUpperCase() || '?';
    return `<span class="app-icon-fallback">${this.escapeHtmlAttr(ch)}</span>`;
  }

  _getCustomApps(node) {
    const raw = (node && node.custom_apps) || {};
    const apps = Array.isArray(raw.apps) ? raw.apps.map((a) => String(a).trim()).filter(Boolean) : [];
    const categories = Array.isArray(raw.categories)
      ? raw.categories
          .filter((c) => c && String(c.title || '').trim())
          .map((c, idx) => ({
            id: String(c.id || '').trim() || `appcat_${idx + 1}`,
            title: String(c.title).trim(),
            subtitle: String(c.subtitle || '').trim(),
            apps: Array.isArray(c.apps) ? c.apps.map((a) => String(a).trim()).filter(Boolean) : [],
          }))
      : [];
    return { apps, categories };
  }

  renderNodeAppsIconsHtml(node) {
    const custom = this._getCustomApps(node);
    const allIds = [];
    const seen = new Set();
    custom.apps.forEach((aid) => {
      if (!seen.has(aid)) { seen.add(aid); allIds.push(aid); }
    });
    custom.categories.forEach((cat) => {
      (cat.apps || []).forEach((aid) => {
        if (!seen.has(aid)) { seen.add(aid); allIds.push(aid); }
      });
    });
    const resolved = allIds.map((aid) => this._getAppById(aid)).filter(Boolean);
    if (resolved.length === 0) return '';
    return `<div class="node-apps-icons">${resolved
      .map((app) => `<span class="node-app-icon" title="${this.escapeHtmlAttr(app.title)}">${this._renderAppIconHtml(app)}</span>`)
      .join('')}</div>`;
  }

  renderNodeEmojiBtnHtml(node) {
    const emoji = String((node && node.emoji) || '').trim();
    if (emoji) {
      return `<button type="button" class="node-emoji-btn has-emoji" data-disc-id="${this.escapeHtmlAttr(node.id)}" title="Emoji: ${this.escapeHtmlAttr(emoji)} (click pentru eliminare)">${this.escapeHtmlAttr(emoji)}</button>`;
    }
    return `<button type="button" class="node-emoji-btn is-empty" data-disc-id="${this.escapeHtmlAttr(node.id)}" title="Marchează cu stea (⭐)" aria-label="Marchează cu stea"><svg class="node-star-outline" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg></button>`;
  }

  _updateNodeCardEmoji(node) {
    if (!node) return;
    const el = document.getElementById(`node-${node.id}`);
    if (!el) return;
    const oldBtn = el.querySelector('.node-emoji-btn');
    if (oldBtn) {
      oldBtn.outerHTML = this.renderNodeEmojiBtnHtml(node);
      const newBtn = el.querySelector('.node-emoji-btn');
      if (newBtn) {
        newBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const curEmoji = (node.emoji || '').trim();
          this.setDisciplineEmoji(node, curEmoji ? '' : '⭐');
        });
      }
    }
  }

  _getEmojiCatalog() {
    return [
      { e: '⭐', k: 'stea star favorit important', hi: true },
      { e: '❌', k: 'x eroare gresit anulat nu', hi: true },
      { e: '✅', k: 'bifa ok gata complet check done' },
      { e: '🔥', k: 'foc fire popular tare' },
      { e: '💡', k: 'bec idee light bulb' },
      { e: '📌', k: 'pin fixat important' },
      { e: '⚠️', k: 'atentie avertisment warning' },
      { e: '📚', k: 'carti studiu biblio books' },
      { e: '💻', k: 'laptop cod programare computer' },
      { e: '🐍', k: 'python sarpe cod' },
      { e: '🚀', k: 'racheta start rapid rocket' },
      { e: '🎯', k: 'tinta obiectiv target' },
      { e: '🧠', k: 'creier ai inteligenta brain' },
      { e: '🔬', k: 'microscop cercetare laborator' },
      { e: '📊', k: 'grafic date statistici chart' },
      { e: '⚙️', k: 'setari roata sistem gear' },
      { e: '🧩', k: 'puzzle logica' },
      { e: '🏆', k: 'trofeu premiu trophy' },
      { e: '💎', k: 'diamant gem' },
      { e: '✨', k: 'stele stralucire sparkles' },
      { e: '📝', k: 'notite examen scriere note' },
      { e: '⏰', k: 'ceas timp deadline alarm' },
      { e: '🔒', k: 'lacat blocat lock' },
      { e: '🔑', k: 'cheie key' },
      { e: '❤️', k: 'inima favorit heart' },
      { e: '👍', k: 'like bine ok thumbs up' },
      { e: '👎', k: 'dislike rau thumbs down' },
      { e: '🤔', k: 'gandire intrebare thinking' },
      { e: '😎', k: 'cool ochelari' },
      { e: '🎓', k: 'absolvire universitate master licenta' },
      { e: '🛠️', k: 'unelte tool' },
      { e: '📁', k: 'folder dosar' },
      { e: '📈', k: 'crestere grafic trend' },
      { e: '🌐', k: 'web internet retea globe' },
      { e: '🤖', k: 'robot ai bot' },
      { e: '🧪', k: 'eprubeta test lab' },
      { e: '⚡', k: 'fulger rapid energie' },
      { e: '📎', k: 'agrafa atasament' },
      { e: '🔍', k: 'lupa cautare search' },
      { e: '💬', k: 'mesaj comentariu chat' },
    ];
  }

  _getRecentEmojis() {
    try {
      const raw = JSON.parse(localStorage.getItem('academic_tree_recent_emojis') || '[]');
      return Array.isArray(raw) ? raw.filter((x) => typeof x === 'string' && x.trim()) : [];
    } catch (_) {
      return [];
    }
  }

  _pushRecentEmoji(emoji) {
    const clean = String(emoji || '').trim();
    if (!clean) return;
    try {
      const cur = this._getRecentEmojis().filter((x) => x !== clean);
      cur.unshift(clean);
      localStorage.setItem('academic_tree_recent_emojis', JSON.stringify(cur.slice(0, 12)));
    } catch (_) {}
  }

  async setDisciplineEmoji(node, emoji) {
    if (!node) return;
    const clean = String(emoji || '').trim();
    if (clean) {
      this._pushRecentEmoji(clean);
    }
    node.emoji = clean;
    const mapped = this._nodeMap.get(node.id);
    if (mapped && mapped !== node) {
      mapped.emoji = clean;
    }
    this._updateNodeCardEmoji(node);
    const openPanel = this._inspectorPanels && this._inspectorPanels.get(node.id);
    if (openPanel && openPanel._inspectedNode) {
      openPanel._inspectedNode.emoji = clean;
      this._activeInspectorPanel = openPanel;
      this._inspectedNode = openPanel._inspectedNode;
      this.renderInspectorBanner(openPanel._inspectedNode);
      this._renderInspectorTopActions(openPanel._inspectedNode);
      this.renderUserNotesSection(openPanel._inspectedNode);
    }
    try {
      if (this.currentKind === 'disciplines') {
        await API.editDiscipline(node.id, { emoji: clean });
      } else {
        await API.updateNodeEmoji(node.id, clean);
      }
    } catch (err) {
      alert(`Eroare la salvarea emoji-ului: ${err.message}`);
    }
  }

  _inspEl(id, panelEl = null) {
    const root = panelEl || this._activeInspectorPanel || document.getElementById('inspector-panel');
    if (!root) return null;
    return root.querySelector(`[data-insp="${id}"]`) || root.querySelector(`#${id}`) || null;
  }

  _closeInspectorPanel(nodeId) {
    if (!this._inspectorPanels) return;
    const panel = this._inspectorPanels.get(nodeId);
    if (panel) {
      panel.remove();
      this._inspectorPanels.delete(nodeId);
      if (this._activeInspectorPanel === panel) {
        const remaining = Array.from(this._inspectorPanels.values());
        this._activeInspectorPanel = remaining.length ? remaining[remaining.length - 1] : null;
        this._inspectedNode = this._activeInspectorPanel ? this._activeInspectorPanel._inspectedNode : null;
      }
    }
  }

  _closeAllInspectorPanels() {
    if (!this._inspectorPanels) return;
    this._inspectorPanels.forEach((panel) => panel.remove());
    this._inspectorPanels.clear();
    this._activeInspectorPanel = null;
    this._inspectedNode = null;
  }

  _getOrCreateInspectorPanel(nodeId) {
    if (this._inspectorPanels.has(nodeId)) {
      return { panelEl: this._inspectorPanels.get(nodeId), isNew: false };
    }
    const tpl = document.getElementById('inspector-panel');
    if (!tpl) return { panelEl: null, isNew: false };
    const clone = tpl.cloneNode(true);
    clone.removeAttribute('id');
    clone.classList.add('inspector-panel-instance');
    clone.setAttribute('data-node-id', nodeId);
    clone.querySelectorAll('[id]').forEach((el) => {
      const oldId = el.getAttribute('id');
      if (oldId && (oldId.startsWith('inspector-') || oldId.startsWith('btn-inspector-'))) {
        el.setAttribute('data-insp', oldId);
        el.removeAttribute('id');
      }
    });

    try {
      const savedSize = JSON.parse(localStorage.getItem('academic_tree_inspector_size') || 'null');
      if (savedSize && savedSize.w && savedSize.h) {
        clone.style.width = `${Math.max(380, Math.min(window.innerWidth - 24, Number(savedSize.w)))}px`;
        clone.style.height = `${Math.max(260, Math.min(window.innerHeight - 76, Number(savedSize.h)))}px`;
      }
    } catch (_) {}

    const count = this._inspectorPanels.size;
    if (count > 0) {
      const offset = ((count % 6) * 28);
      clone.classList.add('is-dragged');
      const w = parseFloat(clone.style.width) || 870;
      const h = parseFloat(clone.style.height) || Math.round(window.innerHeight * 0.72);
      const left = Math.max(16, Math.min(window.innerWidth - w - 16, Math.round((window.innerWidth - w) / 2 + offset)));
      const top = Math.max(64, Math.min(window.innerHeight - h - 16, Math.round((window.innerHeight - h) / 2 + offset)));
      clone.style.left = `${left}px`;
      clone.style.top = `${top}px`;
    }

    document.body.appendChild(clone);
    this._inspectorPanels.set(nodeId, clone);
    this._bindInspectorPanelEvents(clone);
    return { panelEl: clone, isNew: true };
  }

  _bindInspectorPanelEvents(inspectorPanel) {
    if (!inspectorPanel) return;

    const activatePanel = () => {
      inspectorPanel.style.zIndex = String(++this._topInspectorZ);
      this._activeInspectorPanel = inspectorPanel;
      if (inspectorPanel._inspectedNode) {
        this._inspectedNode = inspectorPanel._inspectedNode;
      }
    };

    const closeBtn = this._inspEl('inspector-close', inspectorPanel);
    if (closeBtn) {
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const nid = inspectorPanel.getAttribute('data-node-id');
        this._closeInspectorPanel(nid);
      });
    }

    let isDraggingInspector = false;
    let inspOffsetX = 0;
    let inspOffsetY = 0;
    let resizingInsp = null;

    inspectorPanel.addEventListener('mousedown', (e) => {
      activatePanel();
      if (e.button !== 0) return;
      if (e.target.closest('[data-insp="inspector-close"], [data-insp="inspector-body"], .panel-title-text, .inspector-card-item, .inspector-tag, .inspector-app-chip, .inspector-hw-chip, .inspector-actions-group, .inspector-color-swatch-wrap, .inspector-open-pdf-btn, .inspector-tag-form, .inspector-tag-action-btn, .inspector-tag-remove-btn, .inspector-app-remove-btn, .inspector-hw-remove-btn, .insp-resize-edge, .insp-resize-corner, .blue-progress-bar, .inspector-node-settings-wrap, .inspector-emoji-picker-wrap, .inspector-banner-picker-wrap, button, input, select, textarea')) return;

      e.preventDefault();
      const rect = inspectorPanel.getBoundingClientRect();
      inspectorPanel.classList.add('is-dragged');
      inspectorPanel.style.left = `${rect.left}px`;
      inspectorPanel.style.top = `${rect.top}px`;

      isDraggingInspector = true;
      inspOffsetX = e.clientX - rect.left;
      inspOffsetY = e.clientY - rect.top;
      inspectorPanel.classList.add('is-dragging');
    });

    inspectorPanel.querySelectorAll('.insp-resize-edge, .insp-resize-corner').forEach((handle) => {
      handle.addEventListener('mousedown', (e) => {
        activatePanel();
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const rect = inspectorPanel.getBoundingClientRect();
        inspectorPanel.classList.add('is-dragged', 'is-resizing-inspector');
        inspectorPanel.style.left = `${rect.left}px`;
        inspectorPanel.style.top = `${rect.top}px`;
        inspectorPanel.style.width = `${rect.width}px`;
        inspectorPanel.style.height = `${rect.height}px`;
        resizingInsp = {
          dir: handle.getAttribute('data-dir') || 'bottom-right',
          startX: e.clientX,
          startY: e.clientY,
          origL: rect.left,
          origT: rect.top,
          origW: rect.width,
          origH: rect.height,
        };
      });
    });

    const onWinMove = (e) => {
      if (!document.body.contains(inspectorPanel)) {
        window.removeEventListener('mousemove', onWinMove);
        window.removeEventListener('mouseup', onWinUp);
        return;
      }
      if (resizingInsp) {
        const dx = e.clientX - resizingInsp.startX;
        const dy = e.clientY - resizingInsp.startY;
        const minW = 380;
        const minH = 260;
        const maxW = Math.max(minW, window.innerWidth - 16);
        const maxH = Math.max(minH, window.innerHeight - 70);
        const d = resizingInsp.dir;

        let newL = resizingInsp.origL;
        let newT = resizingInsp.origT;
        let newW = resizingInsp.origW;
        let newH = resizingInsp.origH;

        if (d.includes('right')) {
          newW = Math.max(minW, Math.min(maxW - newL, resizingInsp.origW + dx));
        }
        if (d.includes('left')) {
          const rightEdge = resizingInsp.origL + resizingInsp.origW;
          newW = Math.max(minW, Math.min(rightEdge - 8, resizingInsp.origW - dx));
          newL = rightEdge - newW;
        }
        if (d.includes('bottom')) {
          newH = Math.max(minH, Math.min(maxH - newT + 62, resizingInsp.origH + dy));
        }
        if (d.includes('top')) {
          const bottomEdge = resizingInsp.origT + resizingInsp.origH;
          newH = Math.max(minH, Math.min(bottomEdge - 62, resizingInsp.origH - dy));
          newT = bottomEdge - newH;
        }

        inspectorPanel.style.left = `${Math.round(newL)}px`;
        inspectorPanel.style.top = `${Math.round(newT)}px`;
        inspectorPanel.style.width = `${Math.round(newW)}px`;
        inspectorPanel.style.height = `${Math.round(newH)}px`;
        return;
      }

      if (!isDraggingInspector) return;
      const rect = inspectorPanel.getBoundingClientRect();
      const minX = 8;
      const minY = 62;
      const maxX = Math.max(minX, window.innerWidth - rect.width - 8);
      const maxY = Math.max(minY, window.innerHeight - rect.height - 8);

      const nx = Math.min(maxX, Math.max(minX, e.clientX - inspOffsetX));
      const ny = Math.min(maxY, Math.max(minY, e.clientY - inspOffsetY));

      inspectorPanel.style.left = `${Math.round(nx)}px`;
      inspectorPanel.style.top = `${Math.round(ny)}px`;
    };

    const onWinUp = () => {
      if (resizingInsp) {
        const rect = inspectorPanel.getBoundingClientRect();
        try {
          localStorage.setItem('academic_tree_inspector_size', JSON.stringify({
            w: Math.round(rect.width),
            h: Math.round(rect.height),
          }));
        } catch (_) {}
        resizingInsp = null;
        inspectorPanel.classList.remove('is-resizing-inspector');
      }
      if (isDraggingInspector) {
        isDraggingInspector = false;
        inspectorPanel.classList.remove('is-dragging');
      }
    };

    window.addEventListener('mousemove', onWinMove);
    window.addEventListener('mouseup', onWinUp);

    inspectorPanel.addEventListener('click', (e) => {
      activatePanel();
      const panelNode = inspectorPanel._inspectedNode;

      const tag = e.target.closest('.clickable-tag');
      if (tag) {
        e.stopPropagation();
        const discId = tag.getAttribute('data-disc-id');
        const catKey = tag.getAttribute('data-cat-key');
        const itemKey = tag.getAttribute('data-item-key');
        const level = tag.getAttribute('data-level');
        const program = tag.getAttribute('data-program');
        const year = tag.getAttribute('data-year');
        const semester = tag.getAttribute('data-semester');
        if (window.openExplorerAt) {
          window.openExplorerAt({ discId, catKey, itemKey, level, program, year, semester });
        }
        return;
      }

      const pdfBtn = e.target.closest('.inspector-open-pdf-btn');
      if (pdfBtn) {
        e.stopPropagation();
        const discId = pdfBtn.getAttribute('data-disc-id');
        if (discId && window.handleDisciplinePdfAction) {
          const hasPdf = pdfBtn.getAttribute('data-has-pdf') === '1';
          window.handleDisciplinePdfAction(discId, hasPdf, e);
        }
        return;
      }

      const addTagBtn = e.target.closest('[data-insp="btn-inspector-add-tag"], .btn-cat-add-tag');
      if (addTagBtn && panelNode) {
        e.stopPropagation();
        const preCatId = addTagBtn.getAttribute('data-cat-id') || '';
        this.openAddTagForm(panelNode, preCatId);
        return;
      }

      const addCatBtn = e.target.closest('[data-insp="btn-inspector-add-cat"]');
      if (addCatBtn && panelNode) {
        e.stopPropagation();
        this.openAddCategoryForm(panelNode);
        return;
      }

      const removeTagBtn = e.target.closest('.inspector-tag-remove-btn');
      if (removeTagBtn && panelNode) {
        e.stopPropagation();
        const tagEl = removeTagBtn.closest('.manual-tag');
        const tagVal = tagEl ? tagEl.getAttribute('data-manual-tag') : '';
        const catId = tagEl ? (tagEl.getAttribute('data-cat-id') || '') : '';
        if (tagVal) {
          this.removeManualTag(panelNode, tagVal, catId);
        }
        return;
      }

      const removeCatBtn = e.target.closest('.inspector-cat-remove-btn');
      if (removeCatBtn && panelNode) {
        e.stopPropagation();
        const catId = removeCatBtn.getAttribute('data-cat-id') || '';
        if (catId) {
          this.removeTagCategory(panelNode, catId);
        }
        return;
      }

      const addAppBtn = e.target.closest('[data-insp="btn-inspector-add-app"], .btn-app-cat-add');
      if (addAppBtn && panelNode) {
        e.stopPropagation();
        const preCatId = addAppBtn.getAttribute('data-app-cat-id') || '';
        this.openAddAppForm(panelNode, preCatId);
        return;
      }

      const addAppCatBtn = e.target.closest('[data-insp="btn-inspector-add-app-cat"]');
      if (addAppCatBtn && panelNode) {
        e.stopPropagation();
        this.openAddAppCategoryForm(panelNode);
        return;
      }

      const removeAppBtn = e.target.closest('.inspector-app-remove-btn');
      if (removeAppBtn && panelNode) {
        e.stopPropagation();
        const chip = removeAppBtn.closest('.inspector-app-chip');
        const appId = chip ? (chip.getAttribute('data-app-id') || '') : '';
        const catId = chip ? (chip.getAttribute('data-app-cat-id') || '') : '';
        if (appId) {
          this.removeNodeApp(panelNode, appId, catId);
        }
        return;
      }

      const removeAppCatBtn = e.target.closest('.inspector-app-cat-remove-btn');
      if (removeAppCatBtn && panelNode) {
        e.stopPropagation();
        const catId = removeAppCatBtn.getAttribute('data-app-cat-id') || '';
        if (catId) {
          this.removeAppCategory(panelNode, catId);
        }
        return;
      }

      const appLinkTitle = e.target.closest('.inspector-app-open-link');
      if (appLinkTitle) {
        e.stopPropagation();
        const dUrl = appLinkTitle.getAttribute('data-download-url') || '';
        if (dUrl && API.openExternalUrl) {
          API.openExternalUrl(dUrl).catch((err) => alert(`Nu s-a putut deschide linkul: ${err.message}`));
        }
        return;
      }

      const addHwBtn = e.target.closest('[data-insp="btn-inspector-add-hw"], .btn-hw-cat-add');
      if (addHwBtn && panelNode) {
        e.stopPropagation();
        const preCatId = addHwBtn.getAttribute('data-hw-cat-id') || '';
        this.openAddHardwareForm(panelNode, preCatId);
        return;
      }

      const addHwCatBtn = e.target.closest('[data-insp="btn-inspector-add-hw-cat"]');
      if (addHwCatBtn && panelNode) {
        e.stopPropagation();
        this.openAddHardwareCategoryForm(panelNode);
        return;
      }

      const removeHwBtn = e.target.closest('.inspector-hw-remove-btn');
      if (removeHwBtn && panelNode) {
        e.stopPropagation();
        const chip = removeHwBtn.closest('.inspector-hw-chip');
        const hwId = chip ? (chip.getAttribute('data-hw-id') || '') : '';
        const catId = chip ? (chip.getAttribute('data-hw-cat-id') || '') : '';
        if (hwId) {
          this.removeNodeHardware(panelNode, hwId, catId);
        }
        return;
      }

      const removeHwCatBtn = e.target.closest('.inspector-hw-cat-remove-btn');
      if (removeHwCatBtn && panelNode) {
        e.stopPropagation();
        const catId = removeHwCatBtn.getAttribute('data-hw-cat-id') || '';
        if (catId) {
          this.removeHardwareCategory(panelNode, catId);
        }
        return;
      }

      const hwIconClick = e.target.closest('.inspector-hw-chip-icon');
      if (hwIconClick) {
        e.stopPropagation();
        const chip = hwIconClick.closest('.inspector-hw-chip');
        const hwId = chip ? (chip.getAttribute('data-hw-id') || '') : '';
        const hwObj = this._getHardwareById(hwId);
        if (hwObj) {
          this.openHardwareImagePreview(hwObj);
        }
        return;
      }

      const hwTitleClick = e.target.closest('.inspector-hw-chip-title');
      if (hwTitleClick) {
        e.stopPropagation();
        const buyUrl = hwTitleClick.getAttribute('data-buy-url') || '';
        if (buyUrl && API.openExternalUrl) {
          API.openExternalUrl(buyUrl).catch((err) => alert(`Nu s-a putut deschide linkul: ${err.message}`));
        } else {
          this.showToast('Acest echipament nu are un link de cumpărare setat în Setări');
        }
        return;
      }

      const inlineEditBtn = e.target.closest('.btn-inline-edit');
      if (inlineEditBtn) {
        e.stopPropagation();
        const actionsGroup = inlineEditBtn.closest('.inspector-actions-group');
        if (!actionsGroup) return;
        const fieldType = actionsGroup.getAttribute('data-field') || 'text';
        if (fieldType === 'notes' && panelNode) {
          this.openUserNotesEditor(panelNode);
          return;
        }
        const parentContainer = actionsGroup.closest('.inspector-section, .inspector-card-item, .panel-title') || actionsGroup.parentElement;
        if (!parentContainer) return;
        if (parentContainer.querySelector('.is-editing-text') || parentContainer.querySelector('.inline-edit-confirm-row')) {
          return;
        }

        const currentText = actionsGroup.getAttribute('data-text') || '';
        const fieldIndex = parseInt(actionsGroup.getAttribute('data-index') || '-1', 10);
        const textEl = parentContainer.querySelector('.panel-title-text, .inspector-card-text, .inspector-body-text') || parentContainer.firstElementChild;
        if (!textEl) return;

        if (textEl.classList.contains('md-rendered')) {
          textEl.textContent = currentText;
        }
        textEl.setAttribute('contenteditable', 'true');
        textEl.classList.add('is-editing-text');
        textEl.focus();

        try {
          const range = document.createRange();
          range.selectNodeContents(textEl);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
        } catch (_) {}

        actionsGroup.style.display = 'none';
        const confirmRow = document.createElement('span');
        confirmRow.className = 'inline-edit-confirm-row';
        confirmRow.innerHTML = `
          <button class="inline-confirm-btn save" type="button" title="Salvează (Ctrl+Enter)">✓ Salvează</button>
          <button class="inline-confirm-btn cancel" type="button" title="Anulează (Esc)">✕ Anulează</button>
        `;
        parentContainer.appendChild(confirmRow);

        const cancelEdit = () => {
          textEl.removeAttribute('contenteditable');
          textEl.classList.remove('is-editing-text');
          if (textEl.classList.contains('md-rendered')) {
            textEl.innerHTML = this.renderMarkdown(currentText);
          } else {
            textEl.textContent = currentText;
          }
          confirmRow.remove();
          actionsGroup.style.display = '';
        };

        const saveEdit = async () => {
          const newText = (textEl.innerText || textEl.textContent || '').trim();
          if (fieldType === 'title' && !newText) {
            alert('Titlul nu poate fi gol.');
            return;
          }
          if (newText === currentText) {
            cancelEdit();
            return;
          }
          const saveBtn = confirmRow.querySelector('.save');
          saveBtn.disabled = true;
          saveBtn.textContent = '...';
          try {
            const prevSel = this.selectedNodeId;
            if (panelNode) this.selectedNodeId = panelNode.id;
            await this.saveInlineField(fieldType, fieldIndex, newText);
            this.selectedNodeId = prevSel;
            textEl.removeAttribute('contenteditable');
            textEl.classList.remove('is-editing-text');
            if (textEl.classList.contains('md-rendered')) {
              textEl.innerHTML = this.renderMarkdown(newText);
            } else {
              textEl.textContent = newText;
            }
            actionsGroup.setAttribute('data-text', newText);
            confirmRow.remove();
            actionsGroup.style.display = '';
            this.showToast('✓ Text salvat!');
          } catch (err) {
            alert('Eroare la salvare: ' + err.message);
            saveBtn.disabled = false;
            saveBtn.textContent = '✓ Salvează';
          }
        };

        confirmRow.querySelector('.cancel').addEventListener('click', (ev) => {
          ev.stopPropagation();
          cancelEdit();
        });
        confirmRow.querySelector('.save').addEventListener('click', (ev) => {
          ev.stopPropagation();
          saveEdit();
        });
        textEl.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' && (ev.ctrlKey || fieldType === 'title' || fieldType === 'competenta' || fieldType === 'obiectiv' || fieldType === 'conditie')) {
            ev.preventDefault();
            saveEdit();
          } else if (ev.key === 'Escape') {
            ev.preventDefault();
            cancelEdit();
          }
        });
        return;
      }

      const geminiBtn = e.target.closest('.btn-gemini-prompt');
      if (geminiBtn) {
        e.stopPropagation();
        const group = geminiBtn.closest('.inspector-actions-group');
        const text = group ? group.getAttribute('data-text') : '';
        if (!text) return;
        if ((e.ctrlKey || e.metaKey) && panelNode) {
          const fieldType = group.getAttribute('data-field') || 'text';
          const fieldIdxRaw = group.getAttribute('data-index') || '-1';
          const fieldIdx = parseInt(fieldIdxRaw, 10);
          geminiBtn.classList.add('is-formatting');
          this.showToast('⏳ Formatare Markdown cu AI (Extractor)...');
          (async () => {
            try {
              const res = await API.formatMarkdownWithAI(text, fieldType);
              const formatted = (res && res.formatted_text) ? res.formatted_text.trim() : '';
              if (!formatted) return;
              if (fieldType === 'notes') {
                await this._saveUserNotes(panelNode, formatted);
              } else if (fieldType === 'activity') {
                const actKind = group.getAttribute('data-kind') || 'curs';
                await API.editDisciplineItem(panelNode.id, fieldIdxRaw, { kind: actKind, text: formatted });
                if (window.reloadExplorerTree) await window.reloadExplorerTree();
                await this.loadKind(this.currentKind, true);
                const fresh = this._nodeMap.get(panelNode.id) || panelNode;
                if (panelNode._expandedActivityKeys) fresh._expandedActivityKeys = panelNode._expandedActivityKeys;
                const pane = group.closest('.inspector-tab-pane');
                this.showInspector(fresh, pane ? pane.getAttribute('data-tab-pane') : null);
              } else if (fieldType === 'bibliography') {
                const curBib = Array.isArray(panelNode.bibliography) ? [...panelNode.bibliography] : [];
                if (fieldIdx >= 0 && fieldIdx < curBib.length) {
                  curBib[fieldIdx] = formatted;
                  await API.updateDisciplineBibliography(panelNode.id, curBib);
                  if (window.reloadExplorerTree) await window.reloadExplorerTree();
                  await this.loadKind(this.currentKind, true);
                  const fresh = this._nodeMap.get(panelNode.id) || panelNode;
                  if (panelNode._expandedActivityKeys) fresh._expandedActivityKeys = panelNode._expandedActivityKeys;
                  this.showInspector(fresh, 'bibliografie');
                }
              } else {
                const prevSel = this.selectedNodeId;
                this.selectedNodeId = panelNode.id;
                await this.saveInlineField(fieldType, Number.isNaN(fieldIdx) ? -1 : fieldIdx, formatted);
                this.selectedNodeId = prevSel;
                const fresh = this._nodeMap.get(panelNode.id) || panelNode;
                const activePane = inspectorPanel.querySelector('.inspector-tab-pane.active');
                this.showInspector(fresh, activePane ? activePane.getAttribute('data-tab-pane') : null);
              }
              this.showToast('✓ Text formatat în Markdown! (Ctrl+Z / Ctrl+Y)');
            } catch (err) {
              alert(`Eroare la formatarea AI: ${err.message}`);
            } finally {
              geminiBtn.classList.remove('is-formatting');
            }
          })();
          return;
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).catch(() => this.fallbackCopyText(text));
        } else {
          this.fallbackCopyText(text);
        }
        geminiBtn.style.transform = 'scale(1.25)';
        setTimeout(() => { geminiBtn.style.transform = ''; }, 300);
        this.showToast('✓ Text copiat! Lipește cu Ctrl+V în chat-ul Gemini');
        if (API.openGeminiPanel) API.openGeminiPanel();
        else if (API.openGeminiPopup) API.openGeminiPopup();
        return;
      }

      const keywordChip = e.target.closest('.keyword-chip');
      if (keywordChip) {
        e.stopPropagation();
        const kw = keywordChip.getAttribute('data-keyword') || '';
        if ((e.ctrlKey || e.metaKey) && panelNode) {
          const curList = Array.isArray(panelNode.keywords) ? [...panelNode.keywords] : [];
          const idxAttr = keywordChip.getAttribute('data-remove-idx');
          let nextList = curList;
          if (idxAttr !== null) {
            const idx = parseInt(idxAttr, 10);
            if (!Number.isNaN(idx) && idx >= 0 && idx < curList.length) {
              nextList.splice(idx, 1);
            }
          } else {
            nextList = curList.filter((x) => x !== kw);
          }
          panelNode.keywords = nextList;
          const mapped = this._nodeMap.get(panelNode.id);
          if (mapped && mapped !== panelNode) mapped.keywords = nextList;
          try {
            if (this.currentKind === 'disciplines') {
              API.editDiscipline(panelNode.id, { keywords: nextList });
            } else if (this.currentKind === 'topics') {
              API.editTopic(panelNode.id, { keywords: nextList });
            }
            this.showInspector(panelNode, 'concepte');
            this.showToast('✓ Concept eliminat!');
          } catch (err) {
            alert(`Eroare la ștergere: ${err.message}`);
          }
          return;
        }
        const discName = keywordChip.getAttribute('data-disc-title') || keywordChip.getAttribute('data-disc-initials') || '';
        const fullQuery = discName ? `${discName}: ${kw}` : kw;
        if (fullQuery) {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(fullQuery).catch(() => this.fallbackCopyText(fullQuery));
          } else {
            this.fallbackCopyText(fullQuery);
          }
          keywordChip.classList.add('chip-active');
          setTimeout(() => keywordChip.classList.remove('chip-active'), 300);
          this.showToast(`✓ Copiat: „${fullQuery}”. Lipește cu Ctrl+V în Gemini`);
          if (API.openGeminiPanel) API.openGeminiPanel();
          else if (API.openGeminiPopup) API.openGeminiPopup();
        }
      }
    });

    inspectorPanel.addEventListener('dragstart', (e) => {
      const hwEl = e.target.closest('.inspector-hw-chip');
      if (hwEl) {
        const hwId = hwEl.getAttribute('data-hw-id') || '';
        const fromCatId = hwEl.getAttribute('data-hw-cat-id') || '';
        if (!hwId) return;
        this._draggedHwData = { hwId, fromCatId };
        hwEl.classList.add('is-dragging-tag');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', hwId);
        }
        return;
      }
      const appEl = e.target.closest('.inspector-app-chip');
      if (appEl) {
        const appId = appEl.getAttribute('data-app-id') || '';
        const fromCatId = appEl.getAttribute('data-app-cat-id') || '';
        if (!appId) return;
        this._draggedAppData = { appId, fromCatId };
        appEl.classList.add('is-dragging-tag');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', appId);
        }
        return;
      }
      const tagEl = e.target.closest('.inspector-tag.manual-tag');
      if (!tagEl) return;
      const tagVal = tagEl.getAttribute('data-manual-tag') || '';
      const fromCatId = tagEl.getAttribute('data-cat-id') || '';
      if (!tagVal) return;
      this._draggedTagData = { tag: tagVal, fromCatId };
      tagEl.classList.add('is-dragging-tag');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', tagVal);
      }
    });

    inspectorPanel.addEventListener('dragend', () => {
      this._draggedTagData = null;
      this._draggedAppData = null;
      this._draggedHwData = null;
      inspectorPanel.querySelectorAll('.is-dragging-tag').forEach((el) => el.classList.remove('is-dragging-tag'));
      inspectorPanel.querySelectorAll('.drag-over-target').forEach((el) => el.classList.remove('drag-over-target'));
    });

    inspectorPanel.addEventListener('dragover', (e) => {
      if (this._draggedHwData) {
        const dropZone = e.target.closest('.inspector-hw-category[data-hw-cat-id], [data-insp="inspector-hardware"]');
        if (!dropZone) return;
        const toCatId = dropZone.getAttribute('data-insp') === 'inspector-hardware' ? '' : (dropZone.getAttribute('data-hw-cat-id') || '');
        if (toCatId === this._draggedHwData.fromCatId) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        inspectorPanel.querySelectorAll('.drag-over-target').forEach((el) => {
          if (el !== dropZone) el.classList.remove('drag-over-target');
        });
        dropZone.classList.add('drag-over-target');
        return;
      }
      if (this._draggedAppData) {
        const dropZone = e.target.closest('.inspector-app-category[data-app-cat-id], [data-insp="inspector-apps"]');
        if (!dropZone) return;
        const toCatId = dropZone.getAttribute('data-insp') === 'inspector-apps' ? '' : (dropZone.getAttribute('data-app-cat-id') || '');
        if (toCatId === this._draggedAppData.fromCatId) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        inspectorPanel.querySelectorAll('.drag-over-target').forEach((el) => {
          if (el !== dropZone) el.classList.remove('drag-over-target');
        });
        dropZone.classList.add('drag-over-target');
        return;
      }
      if (!this._draggedTagData) return;
      const dropZone = e.target.closest('.inspector-tag-category[data-cat-id], [data-insp="inspector-tags"]');
      if (!dropZone) return;
      const toCatId = dropZone.getAttribute('data-insp') === 'inspector-tags' ? '' : (dropZone.getAttribute('data-cat-id') || '');
      if (toCatId === this._draggedTagData.fromCatId) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      inspectorPanel.querySelectorAll('.drag-over-target').forEach((el) => {
        if (el !== dropZone) el.classList.remove('drag-over-target');
      });
      dropZone.classList.add('drag-over-target');
    });

    inspectorPanel.addEventListener('dragleave', (e) => {
      const dropZone = e.target.closest('.inspector-tag-category[data-cat-id], [data-insp="inspector-tags"], .inspector-app-category[data-app-cat-id], [data-insp="inspector-apps"], .inspector-hw-category[data-hw-cat-id], [data-insp="inspector-hardware"]');
      if (!dropZone) return;
      if (!dropZone.contains(e.relatedTarget)) {
        dropZone.classList.remove('drag-over-target');
      }
    });

    inspectorPanel.addEventListener('drop', async (e) => {
      activatePanel();
      const panelNode = inspectorPanel._inspectedNode;
      if (this._draggedHwData && panelNode) {
        const dropZone = e.target.closest('.inspector-hw-category[data-hw-cat-id], [data-insp="inspector-hardware"]');
        if (!dropZone) return;
        e.preventDefault();
        dropZone.classList.remove('drag-over-target');
        const toCatId = dropZone.getAttribute('data-insp') === 'inspector-hardware' ? '' : (dropZone.getAttribute('data-hw-cat-id') || '');
        const { hwId, fromCatId } = this._draggedHwData;
        this._draggedHwData = null;
        inspectorPanel.querySelectorAll('.is-dragging-tag').forEach((el) => el.classList.remove('is-dragging-tag'));
        if (hwId && toCatId !== fromCatId) {
          await this.moveNodeHardware(panelNode, hwId, fromCatId, toCatId);
        }
        return;
      }
      if (this._draggedAppData && panelNode) {
        const dropZone = e.target.closest('.inspector-app-category[data-app-cat-id], [data-insp="inspector-apps"]');
        if (!dropZone) return;
        e.preventDefault();
        dropZone.classList.remove('drag-over-target');
        const toCatId = dropZone.getAttribute('data-insp') === 'inspector-apps' ? '' : (dropZone.getAttribute('data-app-cat-id') || '');
        const { appId, fromCatId } = this._draggedAppData;
        this._draggedAppData = null;
        inspectorPanel.querySelectorAll('.is-dragging-tag').forEach((el) => el.classList.remove('is-dragging-tag'));
        if (appId && toCatId !== fromCatId) {
          await this.moveNodeApp(panelNode, appId, fromCatId, toCatId);
        }
        return;
      }
      if (!this._draggedTagData || !panelNode) return;
      const dropZone = e.target.closest('.inspector-tag-category[data-cat-id], [data-insp="inspector-tags"]');
      if (!dropZone) return;
      e.preventDefault();
      dropZone.classList.remove('drag-over-target');
      const toCatId = dropZone.getAttribute('data-insp') === 'inspector-tags' ? '' : (dropZone.getAttribute('data-cat-id') || '');
      const { tag, fromCatId } = this._draggedTagData;
      this._draggedTagData = null;
      inspectorPanel.querySelectorAll('.is-dragging-tag').forEach((el) => el.classList.remove('is-dragging-tag'));
      if (tag && toCatId !== fromCatId) {
        await this.moveManualTag(panelNode, tag, fromCatId, toCatId);
      }
    });
  }

  _formatFileSize(bytes) {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${Math.round(n / 102.4) / 10} KB`;
    return `${Math.round(n / (1024 * 102.4)) / 10} MB`;
  }

  _getFileTypeInfo(filename) {
    const ext = (String(filename || '').split('.').pop() || '').toLowerCase();
    const docSvg = (stroke = 'currentColor') => `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="${stroke}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line></svg>`;
    if (ext === 'pdf') return { ext: 'PDF', cls: 'ft-pdf', icon: docSvg('#ef4444') };
    if (['doc', 'docx', 'odt', 'rtf'].includes(ext)) return { ext: ext.toUpperCase(), cls: 'ft-doc', icon: docSvg('#3b82f6') };
    if (['xls', 'xlsx', 'csv', 'ods'].includes(ext)) return { ext: ext.toUpperCase(), cls: 'ft-xls', icon: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"></rect><line x1="3" y1="9" x2="21" y2="9"></line><line x1="3" y1="15" x2="21" y2="15"></line><line x1="9" y1="3" x2="9" y2="21"></line></svg>` };
    if (['ppt', 'pptx', 'odp'].includes(ext)) return { ext: ext.toUpperCase(), cls: 'ft-ppt', icon: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#f97316" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"></rect><line x1="8" y1="21" x2="16" y2="21"></line><line x1="12" y1="17" x2="12" y2="21"></line></svg>` };
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'].includes(ext)) return { ext: ext.toUpperCase(), cls: 'ft-img', icon: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#a855f7" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg>` };
    if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return { ext: ext.toUpperCase(), cls: 'ft-zip', icon: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#eab308" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8v13H3V8"></path><path d="M1 3h22v5H1z"></path><path d="M10 12h4"></path></svg>` };
    if (['py', 'js', 'ts', 'c', 'cpp', 'h', 'java', 'cs', 'html', 'css', 'json', 'xml', 'sql', 'sh'].includes(ext)) return { ext: ext.toUpperCase(), cls: 'ft-code', icon: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#06b6d4" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>` };
    if (['mp4', 'mov', 'avi', 'mkv', 'webm', 'mp3', 'wav'].includes(ext)) return { ext: ext.toUpperCase(), cls: 'ft-media', icon: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#ec4899" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>` };
    if (['txt', 'md', 'log'].includes(ext)) return { ext: ext.toUpperCase(), cls: 'ft-txt', icon: docSvg('#94a3b8') };
    return { ext: ext ? ext.toUpperCase() : 'FILE', cls: 'ft-gen', icon: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"></path><polyline points="13 2 13 9 20 9"></polyline></svg>` };
  }

  _getDisciplineActivityInfo(node, itemKey) {
    if (!itemKey) return { label: '', kindClass: '' };
    const isEn = !window.I18N || window.I18N.lang === 'en';
    const keyStr = String(itemKey);
    if (keyStr.startsWith('bibliografie_')) {
      const m = keyStr.match(/_(\d+)$/);
      return { label: `${isEn ? 'Source' : 'Sursă'} ${m ? m[1] : ''}`.trim(), kindClass: 'kind-bib' };
    }
    const kindLabels = isEn
      ? { curs: 'Lecture', seminar: 'Seminar', laborator: 'Lab', tema: 'Homework', proiect: 'Project' }
      : { curs: 'Curs', seminar: 'Seminar', laborator: 'Lab', tema: 'Temă', proiect: 'Proiect' };
    const items = Array.isArray(node.items) ? node.items : [];
    const it = items.find((x) => x.key === keyStr);
    const kind = it ? it.kind : (keyStr.split('_')[0] || '');
    const m = keyStr.match(/_(\d+)$/);
    return {
      label: `${kindLabels[kind] || kind} ${m ? m[1] : ''}`.trim(),
      kindClass: kind ? `kind-${kind}` : '',
    };
  }

  _buildDisciplineActivityOptionsHtml(node, selectedKey) {
    const isEn = !window.I18N || window.I18N.lang === 'en';
    const items = Array.isArray(node.items) ? node.items : [];
    const bibList = Array.isArray(node.bibliography) ? node.bibliography : [];
    const kindLabels = isEn
      ? { curs: 'Lecture', seminar: 'Seminar', laborator: 'Lab', tema: 'Homework', proiect: 'Project' }
      : { curs: 'Curs', seminar: 'Seminar', laborator: 'Lab', tema: 'Temă', proiect: 'Proiect' };
    let opts = `<option value="" ${!selectedKey ? 'selected' : ''}>${isEn ? 'No activity' : 'Fără activitate'}</option>`;
    items.forEach((it) => {
      const m = String(it.key || '').match(/_(\d+)$/);
      const lbl = `${kindLabels[it.kind] || it.kind} ${m ? m[1] : ''}`.trim();
      opts += `<option value="${this.escapeHtmlAttr(it.key)}" ${selectedKey === it.key ? 'selected' : ''}>${this.escapeHtmlAttr(lbl)}</option>`;
    });
    bibList.forEach((b, idx) => {
      const k = `bibliografie_${idx + 1}`;
      const raw = String(b || '').trim();
      const shortB = raw.slice(0, 36);
      const srcWord = isEn ? 'Source' : 'Sursă';
      const lbl = shortB ? `${srcWord} ${idx + 1}: ${shortB}${raw.length > 36 ? '…' : ''}` : `${srcWord} ${idx + 1}`;
      opts += `<option value="${this.escapeHtmlAttr(k)}" ${selectedKey === k ? 'selected' : ''}>${this.escapeHtmlAttr(lbl)}</option>`;
    });
    return opts;
  }

  _getDisciplineActivityLabel(node, itemKey) {
    return this._getDisciplineActivityInfo(node, itemKey).label;
  }

  _collectAllDisciplineFiles(node) {
    const filesMap = (node && node.files && typeof node.files === 'object') ? node.files : {};
    const all = [];
    Object.entries(filesMap).forEach(([k, arr]) => {
      if (!Array.isArray(arr)) return;
      arr.forEach((f) => {
        if (!f || !f.id) return;
        const actInfo = this._getDisciplineActivityInfo(node, k || '');
        all.push({
          ...f,
          _itemKey: k || '',
          _activityLabel: actInfo.label,
          _activityKindClass: actInfo.kindClass,
          _typeInfo: this._getFileTypeInfo(f.name),
        });
      });
    });

    const sortMode = node._filesSortMode || 'custom';
    all.sort((a, b) => {
      if (sortMode === 'name') return (a.name || '').localeCompare(b.name || '');
      if (sortMode === 'date') return (b.added_at || 0) - (a.added_at || 0);
      if (sortMode === 'size') return (b.size || 0) - (a.size || 0);
      if (sortMode === 'type') return (a._typeInfo.ext || '').localeCompare(b._typeInfo.ext || '') || (a.name || '').localeCompare(b.name || '');
      const oa = a.order != null ? a.order : 999999;
      const ob = b.order != null ? b.order : 999999;
      if (oa !== ob) return oa - ob;
      return (a.added_at || 0) - (b.added_at || 0);
    });
    return all;
  }

  _buildFilesTreeHtml(node, { filterItemKey = null, showActivityBadge = true, sortMode = 'custom' } = {}) {
    const allFiles = this._collectAllDisciplineFiles(node);
    const folders = Array.isArray(node.folders) ? node.folders : [];
    const folderIconSvg = `<svg class="inspector-folder-svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`;

    const folderSizeCache = new Map();
    const getFolderTotalSize = (folderId) => {
      if (folderSizeCache.has(folderId)) return folderSizeCache.get(folderId);
      let total = allFiles
        .filter((f) => f.folder_id === folderId)
        .reduce((acc, f) => acc + Number(f.size || 0), 0);
      folders
        .filter((child) => (child.parent_id || '') === folderId && child.id !== folderId)
        .forEach((child) => {
          total += getFolderTotalSize(child.id);
        });
      folderSizeCache.set(folderId, total);
      return total;
    };

    const sortEntries = (entries) => {
      const list = [...entries];
      list.sort((a, b) => {
        if (sortMode === 'name') {
          return (a.data.name || '').localeCompare(b.data.name || '');
        }
        if (sortMode === 'date') {
          return (b.data.added_at || 0) - (a.data.added_at || 0);
        }
        if (sortMode === 'size') {
          const sa = a.kind === 'folder' ? getFolderTotalSize(a.data.id) : Number(a.data.size || 0);
          const sb = b.kind === 'folder' ? getFolderTotalSize(b.data.id) : Number(b.data.size || 0);
          return sb - sa;
        }
        if (sortMode === 'type') {
          const ta = a.kind === 'folder' ? '0_FOLDER' : (a.data._typeInfo?.ext || '');
          const tb = b.kind === 'folder' ? '0_FOLDER' : (b.data._typeInfo?.ext || '');
          return ta.localeCompare(tb) || (a.data.name || '').localeCompare(b.data.name || '');
        }
        const oa = a.data.order != null ? a.data.order : 999999;
        const ob = b.data.order != null ? b.data.order : 999999;
        if (oa !== ob) return oa - ob;
        if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
        return (a.data.added_at || 0) - (b.data.added_at || 0);
      });
      return list;
    };

    const renderFileRow = (f) => {
      const actTagHtml = showActivityBadge
        ? (f._activityLabel
          ? `<span class="inspector-file-act-badge inspector-item-kind-badge ${this.escapeHtmlAttr(f._activityKindClass)}" data-item-key="${this.escapeHtmlAttr(f._itemKey)}" title="Ctrl+Click pentru a modifica activitatea">${this.escapeHtmlAttr(f._activityLabel)}</span>`
          : `<span class="inspector-file-act-badge is-empty" data-item-key="" title="Ctrl+Click pentru a atribui o activitate">+ Activitate</span>`)
        : '';
      return `
        <div class="inspector-file-list-row" draggable="true" data-file-id="${this.escapeHtmlAttr(f.id)}" data-item-key="${this.escapeHtmlAttr(f._itemKey)}" data-folder-id="${this.escapeHtmlAttr(f.folder_id || '')}" data-file-name="${this.escapeHtmlAttr(f.name)}">
          <span class="inspector-file-type-icon ${f._typeInfo.cls}" title="${this.escapeHtmlAttr(f._typeInfo.ext)}">${f._typeInfo.icon}</span>
          <span class="inspector-file-row-name" title="${this.escapeHtmlAttr(f.name)} · Click: deschide · Ctrl+Click: redenumește · Ctrl+D+Click: șterge">${this.escapeHtmlAttr(f.name)}</span>
          <div class="inspector-file-row-meta">
            ${actTagHtml}
            <span class="inspector-file-row-size">${this._formatFileSize(f.size)}</span>
          </div>
        </div>
      `;
    };

    const renderFolderBox = (fld, seen = new Set()) => {
      if (!fld || seen.has(fld.id)) return '';
      const nextSeen = new Set(seen);
      nextSeen.add(fld.id);
      const childFolders = folders.filter((c) => (c.parent_id || '') === fld.id);
      const directFiles = allFiles.filter((f) => f.folder_id === fld.id);
      const sortedChildren = sortEntries([
        ...childFolders.map((c) => ({ kind: 'folder', data: c })),
        ...directFiles.map((f) => ({ kind: 'file', data: f })),
      ]);
      const isEnFld = !window.I18N || window.I18N.lang === 'en';
      const innerHtml = sortedChildren.length === 0
        ? `<div class="inspector-files-empty">${isEnFld ? 'Empty folder' : 'Folder gol'}</div>`
        : sortedChildren.map((entry) => (
          entry.kind === 'folder' ? renderFolderBox(entry.data, nextSeen) : renderFileRow(entry.data)
        )).join('');

      const fldActInfo = fld.item_key ? this._getDisciplineActivityInfo(node, fld.item_key) : { label: '', kindClass: '' };
      const fldActTag = showActivityBadge
        ? (fldActInfo.label
          ? `<span class="inspector-folder-act-badge inspector-item-kind-badge ${this.escapeHtmlAttr(fldActInfo.kindClass)}" data-item-key="${this.escapeHtmlAttr(fld.item_key)}" title="${isEnFld ? 'Ctrl+Click to change activity' : 'Ctrl+Click pentru a modifica activitatea'}">${this.escapeHtmlAttr(fldActInfo.label)}</span>`
          : `<span class="inspector-folder-act-badge is-empty" data-item-key="" title="${isEnFld ? 'Ctrl+Click to assign an activity' : 'Ctrl+Click pentru a atribui o activitate'}">${isEnFld ? '+ Activity' : '+ Activitate'}</span>`)
        : '';
      const folderBytes = getFolderTotalSize(fld.id);
      return `
        <div class="inspector-file-folder-box open" draggable="true" data-folder-id="${this.escapeHtmlAttr(fld.id)}" data-parent-id="${this.escapeHtmlAttr(fld.parent_id || '')}" data-folder-name="${this.escapeHtmlAttr(fld.name)}" data-item-key="${this.escapeHtmlAttr(fld.item_key || '')}">
          <div class="inspector-file-folder-header" title="Click: extinde/restrânge · Ctrl+Click pe titlu: redenumește · Ctrl+D+Click: șterge">
            ${folderIconSvg}
            <span class="inspector-folder-title">${this.escapeHtmlAttr(fld.name)}</span>
            <div class="inspector-folder-actions inspector-hover-actions">
              <button type="button" class="inspector-action-btn inspector-folder-add-sub-btn" title="Creează subfolder">+</button>
            </div>
            <div class="inspector-file-row-meta">
              ${fldActTag}
              <span class="tree-count-badge">${directFiles.length}</span>
              <span class="inspector-file-row-size inspector-folder-size">${this._formatFileSize(folderBytes)}</span>
            </div>
          </div>
          <div class="inspector-file-folder-body inspector-files-list-container" data-folder-id="${this.escapeHtmlAttr(fld.id)}">
            <div class="inspector-files-zone-items">
              ${innerHtml}
            </div>
          </div>
        </div>
      `;
    };

    if (filterItemKey) {
      const matchedFolders = folders.filter((fld) => fld.item_key === filterItemKey);
      const matchedFolderIds = new Set(matchedFolders.map((fld) => fld.id));
      const descendantFolderIds = new Set(matchedFolderIds);
      let added = true;
      while (added) {
        added = false;
        folders.forEach((fld) => {
          if (!descendantFolderIds.has(fld.id) && descendantFolderIds.has(fld.parent_id || '')) {
            descendantFolderIds.add(fld.id);
            added = true;
          }
        });
      }
      const topFolders = matchedFolders.filter((fld) => !matchedFolderIds.has(fld.parent_id || ''));
      const topFiles = allFiles.filter((f) => f._itemKey === filterItemKey && !descendantFolderIds.has(f.folder_id || ''));
      const sortedTop = sortEntries([
        ...topFolders.map((fld) => ({ kind: 'folder', data: fld })),
        ...topFiles.map((f) => ({ kind: 'file', data: f })),
      ]);
      return sortedTop.map((entry) => (
        entry.kind === 'folder' ? renderFolderBox(entry.data) : renderFileRow(entry.data)
      )).join('');
    }

    const folderIdSet = new Set(folders.map((x) => x.id));
    const rootFolders = folders.filter((fld) => !fld.parent_id || !folderIdSet.has(fld.parent_id));
    const rootFiles = allFiles.filter((f) => !f.folder_id || !folderIdSet.has(f.folder_id));
    const sortedRoot = sortEntries([
      ...rootFolders.map((fld) => ({ kind: 'folder', data: fld })),
      ...rootFiles.map((f) => ({ kind: 'file', data: f })),
    ]);
    return sortedRoot.map((entry) => (
      entry.kind === 'folder' ? renderFolderBox(entry.data) : renderFileRow(entry.data)
    )).join('');
  }

  _buildDisciplineFilesTabHtml(node) {
    const allFiles = this._collectAllDisciplineFiles(node);
    const sortMode = node._filesSortMode || 'custom';
    const folderIconSvg = `<svg class="inspector-folder-svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`;
    const uploadOverlayHtml = `
      <div class="inspector-upload-drop-overlay">
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line></svg>
        <span>Încarcă</span>
      </div>
    `;

    const treeHtml = this._buildFilesTreeHtml(node, { filterItemKey: null, showActivityBadge: true, sortMode });

    const isEnFT = !window.I18N || window.I18N.lang === 'en';
    return {
      count: allFiles.length,
      html: `
        <div class="inspector-section inspector-files-tab-root" data-files-tab-root="1">
          <div class="inspector-files-toolbar">
            <div class="inspector-files-toolbar-left">
              <button type="button" class="cmd-btn inspector-files-new-folder-btn" title="${isEnFT ? 'Create new folder' : 'Creează folder nou'}">+ Folder</button>
              <button type="button" class="cmd-btn inspector-files-add-btn" title="${isEnFT ? 'Add file' : 'Adaugă fișier'}">${isEnFT ? '+ File' : '+ Fișier'}</button>
            </div>
            <div class="inspector-files-toolbar-right">
              <button type="button" class="cmd-btn inspector-files-open-root-btn" title="${isEnFT ? 'Open course root folder in Explorer' : 'Deschide în Explorer folderul principal al materiei'}" aria-label="${isEnFT ? 'Open folder' : 'Deschide folder'}">
                ${folderIconSvg}
              </button>
              <select class="form-input inspector-files-sort-select" title="${isEnFT ? 'Sort files' : 'Sortare fișiere'}">
                <option value="custom" ${sortMode === 'custom' ? 'selected' : ''}>Custom</option>
                <option value="name" ${sortMode === 'name' ? 'selected' : ''}>${isEnFT ? 'Name' : 'Nume'}</option>
                <option value="date" ${sortMode === 'date' ? 'selected' : ''}>${isEnFT ? 'Date' : 'Dată'}</option>
                <option value="size" ${sortMode === 'size' ? 'selected' : ''}>${isEnFT ? 'Size' : 'Mărime'}</option>
                <option value="type" ${sortMode === 'type' ? 'selected' : ''}>${isEnFT ? 'Type' : 'Tip'}</option>
              </select>
            </div>
          </div>

          <form class="inspector-new-folder-form" style="display:none;">
            <input type="text" class="form-input inspector-new-folder-input" placeholder="${isEnFT ? 'New folder name...' : 'Nume folder nou...'}" maxlength="80" required>
            <button type="submit" class="cmd-btn">${isEnFT ? 'Create' : 'Creează'}</button>
            <button type="button" class="cmd-btn inspector-new-folder-cancel">${isEnFT ? 'Cancel' : 'Anulează'}</button>
          </form>

          <div class="inspector-files-root-dropzone inspector-files-list-container" data-folder-id="">
            ${uploadOverlayHtml}
            <div class="inspector-files-zone-items">
              ${treeHtml || `<div class="inspector-files-empty">${isEnFT ? 'No files added' : 'Niciun fișier adăugat'}</div>`}
            </div>
          </div>
        </div>
      `,
    };
  }

  _bindFileAndFolderItemEvents(scopeEl, node, refreshFn, { enableDnd = false } = {}) {
    if (!scopeEl) return;
    const buildActOptionsHtml = (selectedKey) => this._buildDisciplineActivityOptionsHtml(node, selectedKey);

    scopeEl.querySelectorAll('.inspector-file-folder-header').forEach((hdr) => {
      hdr.addEventListener('click', async (e) => {
        if (e.target.closest('button, select, input, .inspector-folder-act-badge')) return;
        const box = hdr.closest('.inspector-file-folder-box');
        if (!box) return;
        const fid = box.getAttribute('data-folder-id');
        if ((e.ctrlKey || e.metaKey) && window.isDKeyPressed) {
          e.stopPropagation();
          if (!fid) return;
          try {
            await API.deleteDisciplineFolder(node.id, fid);
            await refreshFn();
            this.showToast('✓ Folder șters!');
          } catch (err) {
            alert(`Eroare la ștergere: ${err.message}`);
          }
          return;
        }
        if (e.target.closest('.inspector-folder-title') && (e.ctrlKey || e.metaKey)) {
          e.stopPropagation();
          const oldName = box.getAttribute('data-folder-name') || '';
          const titleEl = hdr.querySelector('.inspector-folder-title');
          if (!titleEl || titleEl.querySelector('input')) return;
          box.setAttribute('draggable', 'false');
          const inp = document.createElement('input');
          inp.type = 'text';
          inp.className = 'form-input inspector-file-rename-input';
          inp.value = oldName;
          titleEl.textContent = '';
          titleEl.appendChild(inp);
          inp.focus();
          inp.select();
          let done = false;
          const finish = async (save) => {
            if (done) return;
            done = true;
            const nextName = (inp.value || '').trim();
            box.setAttribute('draggable', 'true');
            if (save && nextName && nextName !== oldName) {
              await API.updateDisciplineFolder(node.id, fid, { name: nextName });
              await refreshFn();
              this.showToast('✓ Folder redenumit!');
              return;
            }
            titleEl.textContent = oldName;
          };
          inp.addEventListener('click', (ev) => ev.stopPropagation());
          inp.addEventListener('blur', () => finish(true));
          inp.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
            else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
          });
          return;
        }
        e.stopPropagation();
        box.classList.toggle('open');
      });
    });

    scopeEl.querySelectorAll('.inspector-folder-act-badge').forEach((badge) => {
      badge.addEventListener('click', (e) => {
        if (!(e.ctrlKey || e.metaKey)) return;
        e.stopPropagation();
        const box = badge.closest('.inspector-file-folder-box');
        const fid = box ? box.getAttribute('data-folder-id') : '';
        const curKey = badge.getAttribute('data-item-key') || '';
        const sel = document.createElement('select');
        sel.className = 'form-input inspector-inline-act-select';
        sel.innerHTML = buildActOptionsHtml(curKey);
        badge.replaceWith(sel);
        sel.focus();
        let done = false;
        const finish = async (save) => {
          if (done) return;
          done = true;
          if (save && sel.value !== curKey) {
            await API.updateDisciplineFolder(node.id, fid, { item_key: sel.value || '' });
            await refreshFn();
            this.showToast('✓ Activitate folder actualizată!');
          } else {
            await refreshFn(true);
          }
        };
        sel.addEventListener('click', (ev) => ev.stopPropagation());
        sel.addEventListener('change', () => finish(true));
        sel.addEventListener('blur', () => finish(false));
        sel.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') finish(false); });
      });
    });

    scopeEl.querySelectorAll('.inspector-folder-add-sub-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const box = btn.closest('.inspector-file-folder-box');
        const fid = box ? box.getAttribute('data-folder-id') : '';
        const subName = prompt('Nume subfolder nou:');
        if (!subName || !subName.trim()) return;
        const ik = box ? (box.getAttribute('data-item-key') || '') : '';
        API.addDisciplineFolder(node.id, subName.trim(), fid, ik).then(() => {
          refreshFn();
          this.showToast('✓ Subfolder creat!');
        }).catch((err) => alert(`Eroare: ${err.message}`));
      });
    });

    scopeEl.querySelectorAll('.inspector-file-list-row').forEach((row) => {
      const fid = row.getAttribute('data-file-id');
      const itemKey = row.getAttribute('data-item-key') || '';
      const fileName = row.getAttribute('data-file-name') || '';

      row.addEventListener('click', async (e) => {
        if (e.target.closest('select, input, .inspector-file-act-badge')) return;
        e.stopPropagation();

        // Ctrl + D + Click -> ștergere fișier
        if ((e.ctrlKey || e.metaKey) && window.isDKeyPressed) {
          try {
            await API.deleteDisciplineFile(node.id, fid, itemKey);
            await refreshFn();
            this.showToast('✓ Fișier șters!');
          } catch (err) {
            alert(`Eroare la ștergere: ${err.message}`);
          }
          return;
        }

        // Ctrl + Click pe titlu -> redenumire fișier (selecție fără extensie)
        if ((e.ctrlKey || e.metaKey) && e.target.closest('.inspector-file-row-name')) {
          const nameEl = row.querySelector('.inspector-file-row-name');
          if (!nameEl || nameEl.querySelector('input')) return;
          row.setAttribute('draggable', 'false');
          const inp = document.createElement('input');
          inp.type = 'text';
          inp.className = 'form-input inspector-file-rename-input';
          inp.value = fileName;
          nameEl.textContent = '';
          nameEl.appendChild(inp);
          inp.focus();
          const dotIdx = fileName.lastIndexOf('.');
          if (dotIdx > 0) {
            inp.setSelectionRange(0, dotIdx);
          } else {
            inp.select();
          }
          let done = false;
          const finish = async (save) => {
            if (done) return;
            done = true;
            const nextName = (inp.value || '').trim();
            row.setAttribute('draggable', 'true');
            if (save && nextName && nextName !== fileName) {
              try {
                await API.renameDisciplineFile(node.id, fid, itemKey, nextName);
                await refreshFn();
                this.showToast('✓ Fișier redenumit!');
                return;
              } catch (err) {
                alert(`Eroare: ${err.message}`);
              }
            }
            nameEl.textContent = fileName;
          };
          inp.addEventListener('click', (ev) => ev.stopPropagation());
          inp.addEventListener('blur', () => finish(true));
          inp.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
            else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
          });
          return;
        }

        // Click normal -> deschidere fișier
        try {
          await API.openDisciplineFile(node.id, fid, itemKey);
        } catch (err) {
          alert(`Nu s-a putut deschide fișierul: ${err.message}`);
        }
      });

      const actBadge = row.querySelector('.inspector-file-act-badge');
      if (actBadge) {
        actBadge.addEventListener('click', (e) => {
          if (!(e.ctrlKey || e.metaKey) || window.isDKeyPressed) return;
          e.stopPropagation();
          const sel = document.createElement('select');
          sel.className = 'form-input inspector-inline-act-select';
          sel.innerHTML = buildActOptionsHtml(itemKey);
          actBadge.replaceWith(sel);
          sel.focus();
          let done = false;
          const finish = async (save) => {
            if (done) return;
            done = true;
            if (save && sel.value !== itemKey) {
              try {
                await API.moveDisciplineFile(node.id, fid, itemKey, sel.value || '');
                await refreshFn();
                this.showToast('✓ Activitate actualizată!');
              } catch (err) {
                alert(`Eroare: ${err.message}`);
              }
            } else {
              await refreshFn(true);
            }
          };
          sel.addEventListener('click', (ev) => ev.stopPropagation());
          sel.addEventListener('change', () => finish(true));
          sel.addEventListener('blur', () => finish(false));
          sel.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') finish(false); });
        });
      }
    });

    if (!enableDnd) return;

    const saveCustomEntriesOrder = async () => {
      const orderedRefs = Array.from(scopeEl.querySelectorAll('.inspector-file-folder-box, .inspector-file-list-row')).map((el) => {
        if (el.classList.contains('inspector-file-folder-box')) {
          return { type: 'folder', id: el.getAttribute('data-folder-id') };
        }
        return { type: 'file', id: el.getAttribute('data-file-id'), item_key: el.getAttribute('data-item-key') || '' };
      });
      await API.reorderDisciplineFiles(node.id, orderedRefs);
    };

    const reorderOverTarget = async (targetEl) => {
      const dndState = this._activeFileDnd || {};
      const draggedFileRow = dndState.fileRow || null;
      const draggedFolderBox = dndState.folderBox || null;
      const draggedEl = draggedFileRow || draggedFolderBox;
      if (!draggedEl || draggedEl === targetEl) return;
      if (draggedFolderBox && draggedFolderBox.contains(targetEl)) return;
      const itemsWrap = targetEl.parentElement;
      if (!itemsWrap) return;
      const container = itemsWrap.closest('.inspector-files-list-container');
      const targetFolderId = container ? (container.getAttribute('data-folder-id') || '') : '';
      const targetActivityContainer = itemsWrap.closest('.inspector-activity-files-list[data-activity-key]');
      const targetActivityKey = targetActivityContainer ? (targetActivityContainer.getAttribute('data-activity-key') || '') : null;

      const children = Array.from(itemsWrap.children);
      if (children.indexOf(draggedEl) !== -1 && children.indexOf(draggedEl) < children.indexOf(targetEl)) {
        itemsWrap.insertBefore(draggedEl, targetEl.nextSibling);
      } else {
        itemsWrap.insertBefore(draggedEl, targetEl);
      }
      if (draggedFileRow) {
        const fid = draggedFileRow.getAttribute('data-file-id');
        let ik = draggedFileRow.getAttribute('data-item-key') || '';
        const srcFolderId = draggedFileRow.getAttribute('data-folder-id') || '';
        if (targetActivityKey !== null && targetActivityKey !== ik && !targetFolderId) {
          await API.moveDisciplineFile(node.id, fid, ik, targetActivityKey);
          ik = targetActivityKey;
          draggedFileRow.setAttribute('data-item-key', ik);
        }
        if (srcFolderId !== targetFolderId) {
          await API.setDisciplineFileFolder(node.id, fid, ik, targetFolderId);
        }
      } else if (draggedFolderBox) {
        const srcFldId = draggedFolderBox.getAttribute('data-folder-id');
        const curParentId = draggedFolderBox.getAttribute('data-parent-id') || '';
        const curItemKey = draggedFolderBox.getAttribute('data-item-key') || '';
        const updates = {};
        if (srcFldId && srcFldId !== targetFolderId && curParentId !== targetFolderId) {
          updates.parent_id = targetFolderId;
        }
        if (targetActivityKey !== null && !targetFolderId && curItemKey !== targetActivityKey) {
          updates.item_key = targetActivityKey;
        }
        if (Object.keys(updates).length > 0) {
          await API.updateDisciplineFolder(node.id, srcFldId, updates);
        }
      }
      await saveCustomEntriesOrder();
      await refreshFn();
      this.showToast('✓ Ordine actualizată!');
    };

    scopeEl.querySelectorAll('.inspector-file-folder-box').forEach((box) => {
      box.addEventListener('dragstart', (e) => {
        if (e.target.closest('.inspector-file-list-row')) return;
        e.stopPropagation();
        this._activeFileDnd = { folderBox: box, fileRow: null, nodeId: node.id };
        box.classList.add('is-dragging-card');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', box.getAttribute('data-folder-id') || '');
        }
      });
      box.addEventListener('dragend', () => {
        this._activeFileDnd = null;
        box.classList.remove('is-dragging-card');
        document.querySelectorAll('.is-external-dragging, .drag-over-card, .file-drop-hover').forEach((x) => {
          x.classList.remove('is-external-dragging', 'drag-over-card', 'file-drop-hover');
        });
      });

      const hdr = box.querySelector(':scope > .inspector-file-folder-header');
      if (hdr) {
        hdr.addEventListener('dragover', (e) => {
          const hasExternal = e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
          if (hasExternal) return;
          const dnd = this._activeFileDnd || {};
          const draggedEl = dnd.fileRow || dnd.folderBox;
          if (!draggedEl || draggedEl === box || (dnd.folderBox && dnd.folderBox.contains(box))) return;
          if ((node._filesSortMode || 'custom') !== 'custom') return;
          e.preventDefault();
          e.stopPropagation();
          document.querySelectorAll('.drag-over-card').forEach((x) => x.classList.remove('drag-over-card'));
          box.classList.add('drag-over-card');
        });
        hdr.addEventListener('drop', async (e) => {
          const hasExternal = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0;
          if (hasExternal) return;
          const dnd = this._activeFileDnd || {};
          const draggedEl = dnd.fileRow || dnd.folderBox;
          if (!draggedEl || draggedEl === box || (dnd.folderBox && dnd.folderBox.contains(box))) return;
          if ((node._filesSortMode || 'custom') !== 'custom') return;
          e.preventDefault();
          e.stopPropagation();
          box.classList.remove('drag-over-card');
          await reorderOverTarget(box);
        });
      }
    });

    scopeEl.querySelectorAll('.inspector-file-list-row').forEach((row) => {
      row.addEventListener('dragstart', (e) => {
        if (row.getAttribute('draggable') !== 'true') { e.preventDefault(); return; }
        e.stopPropagation();
        this._activeFileDnd = { fileRow: row, folderBox: null, nodeId: node.id };
        row.classList.add('is-dragging-card');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', row.getAttribute('data-file-id') || '');
        }
      });
      row.addEventListener('dragend', () => {
        this._activeFileDnd = null;
        document.querySelectorAll('.is-dragging-card, .drag-over-card, .file-drop-hover, .is-external-dragging').forEach((x) => {
          x.classList.remove('is-dragging-card', 'drag-over-card', 'file-drop-hover', 'is-external-dragging');
        });
      });
      row.addEventListener('dragover', (e) => {
        const hasExternal = e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
        if (hasExternal) return;
        const dnd = this._activeFileDnd || {};
        const draggedEl = dnd.fileRow || dnd.folderBox;
        if (!draggedEl || draggedEl === row || (dnd.folderBox && dnd.folderBox.contains(row))) return;
        if ((node._filesSortMode || 'custom') !== 'custom') return;
        e.preventDefault();
        e.stopPropagation();
        document.querySelectorAll('.drag-over-card').forEach((x) => x.classList.remove('drag-over-card'));
        row.classList.add('drag-over-card');
      });
      row.addEventListener('drop', async (e) => {
        const hasExternal = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0;
        if (hasExternal) return;
        const dnd = this._activeFileDnd || {};
        const draggedEl = dnd.fileRow || dnd.folderBox;
        if (!draggedEl || draggedEl === row || (dnd.folderBox && dnd.folderBox.contains(row))) return;
        if ((node._filesSortMode || 'custom') !== 'custom') return;
        e.preventDefault();
        e.stopPropagation();
        row.classList.remove('drag-over-card');
        await reorderOverTarget(row);
      });
    });

    scopeEl.querySelectorAll('.inspector-files-list-container').forEach((zone) => {
      const isRootDropzone = zone.classList.contains('inspector-files-root-dropzone');
      zone.addEventListener('dragover', (e) => {
        const hasExternal = e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
        if (hasExternal) {
          if (!isRootDropzone) return;
          e.preventDefault();
          e.stopPropagation();
          scopeEl.querySelectorAll('.file-drop-hover').forEach((el) => el.classList.remove('file-drop-hover'));
          zone.classList.add('is-external-dragging');
          return;
        }
        const dnd = this._activeFileDnd || {};
        if (!dnd.fileRow && !dnd.folderBox) return;
        e.preventDefault();
        e.stopPropagation();
        document.querySelectorAll('.is-external-dragging, .file-drop-hover').forEach((el) => {
          if (el !== zone) el.classList.remove('is-external-dragging', 'file-drop-hover');
        });
        zone.classList.add('file-drop-hover');
      });
      zone.addEventListener('dragleave', (e) => {
        if (!zone.contains(e.relatedTarget)) {
          zone.classList.remove('file-drop-hover', 'is-external-dragging');
        }
      });
      zone.addEventListener('drop', async (e) => {
        zone.classList.remove('file-drop-hover', 'is-external-dragging');
        const targetFolderId = zone.getAttribute('data-folder-id') || '';
        const targetActivityKey = zone.getAttribute('data-activity-key');
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          if (!isRootDropzone) return;
          e.preventDefault();
          e.stopPropagation();
          if (window.uploadFilesToTarget) {
            await window.uploadFilesToTarget(node.id, '', e.dataTransfer.files, '');
          }
          return;
        }
        const dnd = this._activeFileDnd || {};
        const draggedFolderBox = dnd.folderBox || null;
        const draggedFileRow = dnd.fileRow || null;
        if (draggedFolderBox) {
          e.preventDefault();
          e.stopPropagation();
          const srcFldId = draggedFolderBox.getAttribute('data-folder-id');
          const curParentId = draggedFolderBox.getAttribute('data-parent-id') || '';
          const curItemKey = draggedFolderBox.getAttribute('data-item-key') || '';
          const updates = {};
          if (srcFldId && srcFldId !== targetFolderId && curParentId !== targetFolderId && !draggedFolderBox.contains(zone)) {
            updates.parent_id = targetFolderId;
          }
          if (targetActivityKey != null && !targetFolderId && curItemKey !== targetActivityKey) {
            updates.item_key = targetActivityKey;
          }
          if (Object.keys(updates).length > 0) {
            try {
              await API.updateDisciplineFolder(node.id, srcFldId, updates);
              await refreshFn();
              this.showToast('✓ Folder mutat!');
            } catch (err) {
              alert(`Nu s-a putut muta folderul: ${err.message}`);
            }
          }
          return;
        }
        if (draggedFileRow) {
          e.preventDefault();
          e.stopPropagation();
          const fid = draggedFileRow.getAttribute('data-file-id');
          let ik = draggedFileRow.getAttribute('data-item-key') || '';
          const srcFld = draggedFileRow.getAttribute('data-folder-id') || '';
          let changed = false;
          if (targetActivityKey != null && !targetFolderId && ik !== targetActivityKey) {
            await API.moveDisciplineFile(node.id, fid, ik, targetActivityKey);
            ik = targetActivityKey;
            changed = true;
          }
          if (srcFld !== targetFolderId) {
            await API.setDisciplineFileFolder(node.id, fid, ik, targetFolderId);
            changed = true;
          }
          if (changed) {
            await refreshFn();
            this.showToast('✓ Fișier mutat!');
          }
        }
      });
    });
  }

  _bindDisciplineFilesTabEvents(extraPanesEl, node) {
    const root = extraPanesEl.querySelector('.inspector-files-tab-root');
    if (!root) return;

    const refreshFilesTab = async (localOnly = false) => {
      if (localOnly) {
        this.showInspector(node, 'fisiere');
        return;
      }
      if (window.reloadExplorerTree) await window.reloadExplorerTree();
      await this.loadKind(this.currentKind, true);
      const fresh = this._nodeMap.get(node.id) || node;
      fresh._filesSortMode = node._filesSortMode || 'custom';
      this.showInspector(fresh, 'fisiere');
    };

    const openRootBtn = root.querySelector('.inspector-files-open-root-btn');
    if (openRootBtn) {
      openRootBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          await API.openDisciplineRootFolder(node.id);
        } catch (err) {
          alert(`Nu s-a putut deschide folderul: ${err.message}`);
        }
      });
    }

    const sortSel = root.querySelector('.inspector-files-sort-select');
    if (sortSel) {
      sortSel.addEventListener('change', (e) => {
        node._filesSortMode = e.target.value || 'custom';
        this.showInspector(node, 'fisiere');
      });
    }

    const addFileBtn = root.querySelector('.inspector-files-add-btn');
    if (addFileBtn) {
      addFileBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (window.pickAndUploadFiles) window.pickAndUploadFiles(node.id, '', '');
      });
    }

    const newFldBtn = root.querySelector('.inspector-files-new-folder-btn');
    const newFldForm = root.querySelector('.inspector-new-folder-form');
    const newFldCancel = root.querySelector('.inspector-new-folder-cancel');
    let pendingParentFolderId = '';
    if (newFldBtn && newFldForm) {
      newFldBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pendingParentFolderId = '';
        const show = newFldForm.style.display === 'none';
        newFldForm.style.display = show ? 'flex' : 'none';
        if (show) newFldForm.querySelector('.inspector-new-folder-input')?.focus();
      });
    }
    if (newFldCancel && newFldForm) {
      newFldCancel.addEventListener('click', () => { newFldForm.style.display = 'none'; });
    }
    if (newFldForm) {
      newFldForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = (newFldForm.querySelector('.inspector-new-folder-input')?.value || '').trim();
        if (!name) return;
        try {
          await API.addDisciplineFolder(node.id, name, pendingParentFolderId, '');
          await refreshFilesTab();
          this.showToast('✓ Folder creat!');
        } catch (err) {
          alert(`Eroare: ${err.message}`);
        }
      });
    }

    this._bindFileAndFolderItemEvents(root, node, refreshFilesTab, { enableDnd: true });
  }

  _buildTopicFileRefsHtml(refs) {
    if (!Array.isArray(refs) || refs.length === 0) return '';
    const folderIconSvg = `<svg class="inspector-folder-svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`;

    const renderNestedFolder = (fld, discId, allFolders, allFiles, isRootRef = false, discInit = '') => {
      const childFolders = allFolders.filter((c) => (c.parent_id || '') === fld.id);
      const directFiles = allFiles.filter((f) => f.folder_id === fld.id);
      const innerHtml = [
        ...childFolders.map((c) => renderNestedFolder(c, discId, allFolders, allFiles, false, discInit)),
        ...directFiles.map((f) => {
          const tInfo = this._getFileTypeInfo(f.name);
          return `
            <div class="inspector-file-list-row inspector-topic-open-file-row" data-disc-id="${this.escapeHtmlAttr(discId)}" data-file-id="${this.escapeHtmlAttr(f.id)}" data-item-key="${this.escapeHtmlAttr(f.item_key || '')}" title="Click: deschide">
              <span class="inspector-file-type-icon ${tInfo.cls}">${tInfo.icon}</span>
              <span class="inspector-file-row-name">${this.escapeHtmlAttr(f.name)}</span>
              <div class="inspector-file-row-meta">
                <span class="inspector-file-row-size">${this._formatFileSize(f.size)}</span>
              </div>
            </div>
          `;
        }),
      ].join('');
      const calcSize = (fid) => {
        let tot = allFiles.filter((f) => f.folder_id === fid).reduce((s, f) => s + Number(f.size || 0), 0);
        allFolders.filter((c) => (c.parent_id || '') === fid).forEach((c) => { tot += calcSize(c.id); });
        return tot;
      };
      return `
        <div class="inspector-file-folder-box open ${isRootRef ? 'inspector-topic-ref-item' : ''}" data-ref-type="folder" data-disc-id="${this.escapeHtmlAttr(discId)}" data-ref-id="${this.escapeHtmlAttr(fld.id)}">
          <div class="inspector-file-folder-header" title="${isRootRef ? 'Click: extinde/restrânge · Ctrl+D+Click: elimină referința' : 'Click: extinde/restrânge'}">
            ${folderIconSvg}
            <span class="inspector-folder-title">${this.escapeHtmlAttr(fld.name)}</span>
            <div class="inspector-file-row-meta">
              ${isRootRef && discInit ? `<span class="inspector-item-kind-badge">${this.escapeHtmlAttr(discInit)}</span>` : ''}
              <span class="tree-count-badge">${directFiles.length}</span>
              <span class="inspector-file-row-size inspector-folder-size">${this._formatFileSize(calcSize(fld.id))}</span>
            </div>
          </div>
          <div class="inspector-file-folder-body">
            <div class="inspector-files-zone-items">
              ${innerHtml || `<div class="inspector-files-empty">${(!window.I18N || window.I18N.lang === 'en') ? 'Empty folder' : 'Folder gol'}</div>`}
            </div>
          </div>
        </div>
      `;
    };

    return refs.map((r) => {
      if (r.type === 'folder') {
        const allFlds = Array.isArray(r.all_disc_folders) ? r.all_disc_folders : [];
        const allFls = Array.isArray(r.all_disc_files) ? r.all_disc_files : [];
        const fldObj = allFlds.find((x) => x.id === r.id) || { id: r.id, name: r.name };
        return renderNestedFolder(fldObj, r.discipline_id, allFlds, allFls, true, r.discipline_initials || '');
      }
      const tInfo = this._getFileTypeInfo(r.name);
      return `
        <div class="inspector-file-list-row inspector-topic-ref-item inspector-topic-open-file-row" data-ref-type="file" data-disc-id="${this.escapeHtmlAttr(r.discipline_id)}" data-ref-id="${this.escapeHtmlAttr(r.id)}" data-file-id="${this.escapeHtmlAttr(r.id)}" data-item-key="${this.escapeHtmlAttr(r.item_key || '')}" title="${this.escapeHtmlAttr(r.name)} · Click: deschide · Ctrl+D+Click: elimină referința">
          <span class="inspector-file-type-icon ${tInfo.cls}">${tInfo.icon}</span>
          <span class="inspector-file-row-name">${this.escapeHtmlAttr(r.name)}</span>
          <div class="inspector-file-row-meta">
            ${r.discipline_initials ? `<span class="inspector-item-kind-badge">${this.escapeHtmlAttr(r.discipline_initials)}</span>` : ''}
            <span class="inspector-file-row-size">${this._formatFileSize(r.size)}</span>
          </div>
        </div>
      `;
    }).join('');
  }

  _bindTopicFileRefsTabEvents(extraPanesEl, node) {
    const tRoot = extraPanesEl.querySelector('.inspector-topic-files-root');
    if (!tRoot) return;
    const toggleBtn = tRoot.querySelector('.inspector-topic-ref-add-toggle');
    const searchWrap = tRoot.querySelector('.inspector-topic-ref-search-wrap');
    const searchInp = tRoot.querySelector('.inspector-topic-ref-search-input');
    const resultsEl = tRoot.querySelector('.inspector-topic-ref-results');
    const folderIconSvg = `<svg class="inspector-folder-svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`;

    const refreshTopicTab = async () => {
      await this.loadKind(this.currentKind, true);
      const fresh = this._nodeMap.get(node.id) || node;
      this.showInspector(fresh, 'fisiere');
    };

    let cachedIndex = null;
    const renderSearchResults = (q) => {
      if (!resultsEl || !cachedIndex) return;
      const term = (q || '').trim().toLowerCase();
      const filtered = cachedIndex
        .filter((e) => !term || (e.name || '').toLowerCase().includes(term) || (e.discipline_initials || '').toLowerCase().includes(term) || (e.discipline_title || '').toLowerCase().includes(term))
        .slice(0, 25);
      if (filtered.length === 0) {
        resultsEl.innerHTML = '<div class="inspector-files-empty">Niciun rezultat</div>';
        return;
      }
      resultsEl.innerHTML = filtered.map((e, idx) => {
        const iconHtml = e.type === 'folder' ? folderIconSvg : this._getFileTypeInfo(e.name).icon;
        return `
          <div class="inspector-topic-search-result" data-res-idx="${idx}">
            <span class="inspector-file-type-icon">${iconHtml}</span>
            <span class="inspector-file-row-name">${this.escapeHtmlAttr(e.name)}</span>
            <span class="inspector-item-kind-badge">${this.escapeHtmlAttr(e.discipline_initials || '')}</span>
          </div>
        `;
      }).join('');
      resultsEl.querySelectorAll('.inspector-topic-search-result').forEach((row) => {
        row.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          const item = filtered[parseInt(row.getAttribute('data-res-idx'), 10)];
          if (!item) return;
          await API.updateTopicFileRefs(node.id, 'add', item);
          await refreshTopicTab();
          this.showToast('✓ Referință adăugată!');
        });
      });
    };

    if (toggleBtn && searchWrap) {
      toggleBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const show = searchWrap.style.display === 'none';
        searchWrap.style.display = show ? 'flex' : 'none';
        if (show) {
          if (!cachedIndex) {
            try {
              const res = await API.getAllFilesIndex();
              cachedIndex = Array.isArray(res && res.entries) ? res.entries : [];
            } catch (_) {
              cachedIndex = [];
            }
          }
          renderSearchResults(searchInp ? searchInp.value : '');
          if (searchInp) searchInp.focus();
        }
      });
    }
    if (searchInp) {
      searchInp.addEventListener('input', () => renderSearchResults(searchInp.value));
    }

    tRoot.querySelectorAll('.inspector-file-folder-header').forEach((hdr) => {
      hdr.addEventListener('click', async (e) => {
        e.stopPropagation();
        const box = hdr.closest('.inspector-file-folder-box');
        if (!box) return;
        if (box.classList.contains('inspector-topic-ref-item') && (e.ctrlKey || e.metaKey) && window.isDKeyPressed) {
          await API.updateTopicFileRefs(node.id, 'remove', {
            type: 'folder',
            discipline_id: box.getAttribute('data-disc-id') || '',
            id: box.getAttribute('data-ref-id') || '',
          });
          await refreshTopicTab();
          this.showToast('✓ Referință eliminată!');
          return;
        }
        box.classList.toggle('open');
      });
    });

    tRoot.querySelectorAll('.inspector-topic-open-file-row').forEach((row) => {
      row.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (row.classList.contains('inspector-topic-ref-item') && (e.ctrlKey || e.metaKey) && window.isDKeyPressed) {
          await API.updateTopicFileRefs(node.id, 'remove', {
            type: 'file',
            discipline_id: row.getAttribute('data-disc-id') || '',
            id: row.getAttribute('data-ref-id') || '',
          });
          await refreshTopicTab();
          this.showToast('✓ Referință eliminată!');
          return;
        }
        try {
          await API.openDisciplineFile(
            row.getAttribute('data-disc-id') || '',
            row.getAttribute('data-file-id') || '',
            row.getAttribute('data-item-key') || '',
          );
        } catch (err) {
          alert(`Nu s-a putut deschide fișierul: ${err.message}`);
        }
      });
    });
  }

  _renderBlueProgressBarHtml(hours, pct, editable = false, extraClass = '', extraAttrs = '') {
    const isEn = !window.I18N || window.I18N.lang === 'en';
    const hVal = hours != null ? hours : 0;
    const pVal = Math.max(0, Math.min(100, Number(pct || 0)));
    const tip = editable
      ? (isEn ? 'Drag inside the bar to set completion · Double-click hours to edit' : 'Trage în interiorul barei pentru completare · Dublu-click pe ore pentru editare')
      : (isEn ? 'Automatically computed from activities' : 'Calculat automat din activități');
    const unit = isEn ? 'hours' : 'ore';
    return `
      <div class="blue-progress-bar ${editable ? 'is-editable' : 'is-readonly'} ${extraClass}" ${extraAttrs} title="${tip}">
        <div class="blue-progress-fill" style="width:${pVal}%;"></div>
        <div class="blue-progress-content">
          <span class="blue-progress-hours" data-hours="${hVal}">${hVal} ${unit}</span>
          <span class="blue-progress-pct">${pVal}%</span>
        </div>
      </div>
    `;
  }

  _bindBlueProgressBar(barEl, { editable = false, onProgressPreview, onProgressCommit, onHoursCommit } = {}) {
    if (!barEl || !editable) return;
    const fillEl = barEl.querySelector('.blue-progress-fill');
    const pctEl = barEl.querySelector('.blue-progress-pct');
    const hoursEl = barEl.querySelector('.blue-progress-hours');

    const computePct = (clientX) => {
      const rect = barEl.getBoundingClientRect();
      if (!rect.width) return 0;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return Math.round(ratio * 100);
    };

    barEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('.blue-hours-input')) return;
      if (e.detail >= 2 && e.target.closest('.blue-progress-hours')) return;
      e.stopPropagation();
      e.preventDefault();

      const dragCard = barEl.closest('.inspector-disc-item-row');
      if (dragCard) dragCard.setAttribute('draggable', 'false');

      let currentPct = computePct(e.clientX);
      if (fillEl) fillEl.style.width = `${currentPct}%`;
      if (pctEl) pctEl.textContent = `${currentPct}%`;
      if (onProgressPreview) onProgressPreview(currentPct);

      const onMove = (ev) => {
        currentPct = computePct(ev.clientX);
        if (fillEl) fillEl.style.width = `${currentPct}%`;
        if (pctEl) pctEl.textContent = `${currentPct}%`;
        if (onProgressPreview) onProgressPreview(currentPct);
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        if (dragCard) dragCard.setAttribute('draggable', 'true');
        if (onProgressCommit) onProgressCommit(currentPct);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });

    if (hoursEl) {
      hoursEl.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        e.preventDefault();
        if (hoursEl.querySelector('input')) return;
        const curH = parseFloat(hoursEl.getAttribute('data-hours') || '0') || 0;
        const dragCard = barEl.closest('.inspector-disc-item-row');
        if (dragCard) dragCard.setAttribute('draggable', 'false');

        const inp = document.createElement('input');
        inp.type = 'number';
        inp.min = '0';
        inp.step = '0.5';
        inp.value = String(curH);
        inp.className = 'blue-hours-input';
        hoursEl.textContent = '';
        hoursEl.appendChild(inp);
        inp.focus();
        inp.select();

        let done = false;
        const finish = (save) => {
          if (done) return;
          done = true;
          const nextH = save ? Math.max(0, Math.round((parseFloat(inp.value) || 0) * 100) / 100) : curH;
          hoursEl.setAttribute('data-hours', String(nextH));
          const unit = (!window.I18N || window.I18N.lang === 'en') ? 'hours' : 'ore';
          hoursEl.textContent = `${nextH} ${unit}`;
          if (dragCard) dragCard.setAttribute('draggable', 'true');
          if (save && nextH !== curH && onHoursCommit) {
            onHoursCommit(nextH);
          }
        };

        inp.addEventListener('click', (ev) => ev.stopPropagation());
        inp.addEventListener('mousedown', (ev) => ev.stopPropagation());
        inp.addEventListener('blur', () => finish(true));
        inp.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            finish(true);
          } else if (ev.key === 'Escape') {
            ev.preventDefault();
            finish(false);
          }
        });
      });
    }
  }

  _renderInspectorTopActions(node) {
    const pdfActionsEl = this._inspEl('inspector-pdf-actions');
    if (!pdfActionsEl) return;
    if (!node || !node.id) {
      pdfActionsEl.innerHTML = '';
      pdfActionsEl.style.display = 'none';
      return;
    }
    const isEn = !window.I18N || window.I18N.lang === 'en';
    const showPdfBtn = this.currentKind === 'disciplines';
    const hasPdf = Boolean(node.has_pdf);
    const pdfBtnTitle = hasPdf
      ? (isEn ? 'Open PDF syllabus (Ctrl+Click to replace)' : 'Deschide fișa PDF (Ctrl+Click pentru înlocuire)')
      : (isEn ? 'Add course syllabus (PDF)' : 'Adaugă fișa de disciplină (PDF)');
    const pdfBtnHtml = showPdfBtn
      ? `<button type="button" class="inspector-open-pdf-btn ${hasPdf ? '' : 'no-pdf'}" data-disc-id="${this.escapeHtmlAttr(node.id)}" data-has-pdf="${hasPdf ? '1' : '0'}" title="${pdfBtnTitle}" aria-label="${pdfBtnTitle}">
           <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
             <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
             <polyline points="14 2 14 8 20 8"></polyline>
             <line x1="16" y1="13" x2="8" y2="13"></line>
             <line x1="16" y1="17" x2="8" y2="17"></line>
           </svg>
         </button>`
      : '';
    const curEmoji = String((node && node.emoji) || '').trim();
    const triggerContent = curEmoji
      ? `<span class="inspector-emoji-trigger-val">${this.escapeHtmlAttr(curEmoji)}</span>`
      : `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><path d="M8 14s1.5 2 4 2 4-2 4-2"></path><line x1="9" y1="9" x2="9.01" y2="9"></line><line x1="15" y1="9" x2="15.01" y2="9"></line></svg>`;

    const delTitle = this.currentKind === 'disciplines'
      ? (isEn ? 'Delete this course' : 'Șterge această materie')
      : (this.currentKind === 'courses'
          ? (isEn ? 'Delete this activity' : 'Șterge această activitate')
          : (isEn ? 'Delete this topic' : 'Șterge această tematică'));
    const delDiscBtnHtml = `
      <button type="button" class="inspector-delete-disc-btn" title="${delTitle}" aria-label="${delTitle}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="3 6 5 6 21 6"></polyline>
          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
        </svg>
      </button>
    `;

    const nodeSettingsHtml = (this.currentKind === 'courses' || this.currentKind === 'topics')
      ? `<div class="inspector-node-settings-wrap">
           <button type="button" class="inspector-node-settings-btn" title="${isEn ? 'Settings (Course, Year, Semester...)' : 'Setări (Materie, An, Semestru...)'}" aria-label="${isEn ? 'Settings' : 'Setări'}">
             <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
               <circle cx="12" cy="12" r="3"></circle>
               <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
             </svg>
           </button>
           <div class="inspector-node-settings-popover">
             <div class="inspector-ns-field">
               <label class="form-label">${isEn ? 'Course' : 'Materie'}</label>
               <select class="form-input inspector-ns-disc"></select>
             </div>
             ${this.currentKind === 'topics' ? `
             <div class="inspector-ns-field">
               <label class="form-label">${isEn ? 'Lecture / Activity' : 'Curs / Activitate'}</label>
               <select class="form-input inspector-ns-course"></select>
             </div>` : ''}
             <div class="inspector-ns-row">
               <div class="inspector-ns-field">
                 <label class="form-label">Program</label>
                 <select class="form-input inspector-ns-program">
                   <option value="generala" ${node.program === 'generala' ? 'selected' : ''}>${isEn ? 'Middle School' : 'Generală'}</option>
                   <option value="liceu" ${node.program === 'liceu' ? 'selected' : ''}>${isEn ? 'High School' : 'Liceu'}</option>
                   <option value="licenta" ${(node.program || 'licenta') === 'licenta' ? 'selected' : ''}>${isEn ? 'Bachelor' : 'Licență'}</option>
                   <option value="master" ${node.program === 'master' ? 'selected' : ''}>Master</option>
                 </select>
               </div>
               <div class="inspector-ns-field">
                 <label class="form-label">${isEn ? 'Year' : 'An'}</label>
                 <select class="form-input inspector-ns-year"></select>
               </div>
               <div class="inspector-ns-field">
                 <label class="form-label">Sem</label>
                 <select class="form-input inspector-ns-sem">
                   <option value="1" ${Number(node.semester || 1) === 1 ? 'selected' : ''}>Sem 1</option>
                   <option value="2" ${Number(node.semester || 1) === 2 ? 'selected' : ''}>Sem 2</option>
                   <option value="3" ${Number(node.semester || 1) === 3 ? 'selected' : ''}>Sem 3</option>
                   <option value="4" ${Number(node.semester || 1) === 4 ? 'selected' : ''}>Sem 4</option>
                 </select>
               </div>
             </div>
             <div class="inspector-ns-actions">
               <button type="button" class="cmd-btn primary inspector-ns-save">${isEn ? 'Save' : 'Salvează'}</button>
             </div>
           </div>
         </div>`
      : '';

    const topBarHours = this.currentKind === 'disciplines'
      ? Number(node.total_hours || 0)
      : (node.hours != null ? Number(node.hours) : 2);
    const topBarPct = this.currentKind === 'disciplines'
      ? Math.max(0, Math.min(100, Number(node.completion_pct || 0)))
      : Math.max(0, Math.min(100, Number(node.progress || 0)));
    const topBarEditable = this.currentKind === 'courses' || this.currentKind === 'topics';
    const topProgressBarHtml = this._renderBlueProgressBarHtml(topBarHours, topBarPct, topBarEditable, 'inspector-top-progress-bar');

    pdfActionsEl.innerHTML = `
      ${pdfBtnHtml}
      ${nodeSettingsHtml}
      <div class="inspector-emoji-picker-wrap">
        <button type="button" class="inspector-emoji-trigger-btn ${curEmoji ? 'has-emoji' : ''}" title="${isEn ? 'Choose emoji for course' : 'Alege emoji pentru materie'}" aria-label="${isEn ? 'Choose emoji' : 'Alege emoji'}">${triggerContent}</button>
        <div class="inspector-emoji-popover">
          <input type="text" class="form-input inspector-emoji-search" placeholder="${isEn ? 'Search emoji...' : 'Caută emoji...'}" autocomplete="off">
          <div class="inspector-emoji-popover-body"></div>
          ${curEmoji ? `<button type="button" class="inspector-emoji-clear-action">${isEn ? 'Remove emoji' : 'Elimină emoji'}</button>` : ''}
        </div>
      </div>
      <button type="button" class="inspector-open-notes-btn" title="${isEn ? 'Add / edit notes (Markdown)' : 'Adaugă / editează observații (Markdown)'}" aria-label="${isEn ? 'Notes' : 'Observații'}">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 20h9"></path>
          <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
        </svg>
      </button>
      <div class="inspector-banner-picker-wrap">
        <button type="button" class="inspector-banner-btn ${node.banner ? 'has-banner' : ''}" title="${node.banner ? (isEn ? 'Change banner (Ctrl+Click to remove)' : 'Schimbă banner (Ctrl+Click pentru eliminare)') : (isEn ? 'Add representative banner' : 'Adaugă banner reprezentativ')}" aria-label="Banner">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>
            <circle cx="8.5" cy="8.5" r="1.5"></circle>
            <polyline points="21 15 16 10 5 21"></polyline>
          </svg>
        </button>
        <div class="inspector-banner-popover">
          <label class="cmd-btn primary inspector-banner-upload-lbl">
            ${isEn ? 'Upload image' : 'Încarcă imagine'}
            <input type="file" class="inspector-banner-file-input" accept="image/*" style="display: none;">
          </label>
          <div class="inspector-banner-url-row">
            <input type="text" class="form-input inspector-banner-url-input" placeholder="${isEn ? 'Or image URL...' : 'Sau URL imagine...'}" value="${this.escapeHtmlAttr((node.banner || '').startsWith('data:') ? '' : (node.banner || ''))}">
            <button type="button" class="cmd-btn inspector-banner-url-apply">OK</button>
          </div>
        </div>
      </div>
      ${delDiscBtnHtml}
      ${topProgressBarHtml}
    `;
    pdfActionsEl.style.display = 'flex';

    const topBarEl = pdfActionsEl.querySelector('.inspector-top-progress-bar');
    if (topBarEl && topBarEditable) {
      this._bindBlueProgressBar(topBarEl, {
        editable: true,
        onProgressPreview: (p) => {
          node.progress = p;
          const card = document.getElementById(`node-${node.id}`);
          const fill = card && card.querySelector('.node-progress-fill');
          if (fill) fill.style.width = `${p}%`;
        },
        onProgressCommit: async (p) => {
          node.progress = p;
          try {
            if (this.currentKind === 'courses') {
              await API.editCourse(node.id, { progress: p });
            } else {
              await API.editTopic(node.id, { progress: p });
            }
            this.showToast('✓ Progres salvat!');
          } catch (err) {
            alert(`Eroare la salvare: ${err.message}`);
          }
        },
        onHoursCommit: async (h) => {
          node.hours = h;
          const card = document.getElementById(`node-${node.id}`);
          const hb = card && card.querySelector('.node-hours-badge');
          if (hb) hb.textContent = `${h}h`;
          try {
            if (this.currentKind === 'courses') {
              await API.editCourse(node.id, { hours: h });
            } else {
              await API.editTopic(node.id, { hours: h });
            }
            this.showToast('✓ Ore salvate!');
          } catch (err) {
            alert(`Eroare la salvare: ${err.message}`);
          }
        },
      });
    }

    const bannerBtn = pdfActionsEl.querySelector('.inspector-banner-btn');
    const bannerPopover = pdfActionsEl.querySelector('.inspector-banner-popover');
    const bannerFile = pdfActionsEl.querySelector('.inspector-banner-file-input');
    const bannerUrlInput = pdfActionsEl.querySelector('.inspector-banner-url-input');
    const bannerUrlApply = pdfActionsEl.querySelector('.inspector-banner-url-apply');

    if (bannerBtn && bannerPopover) {
      bannerBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if ((e.ctrlKey || e.metaKey) && node.banner) {
          bannerPopover.classList.remove('open');
          this._saveNodeBanner(node, '');
          return;
        }
        const willOpen = !bannerPopover.classList.contains('open');
        document.querySelectorAll('.inspector-banner-popover.open, .inspector-emoji-popover.open, .inspector-node-settings-popover.open').forEach((p) => p.classList.remove('open'));
        if (willOpen) bannerPopover.classList.add('open');
      });
    }
    if (bannerFile) {
      bannerFile.addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (ev) => {
          const dataUrl = String(ev.target.result || '');
          if (!dataUrl) return;
          if (bannerPopover) bannerPopover.classList.remove('open');
          this.openBannerCropper(node, dataUrl);
        };
        reader.readAsDataURL(file);
      });
    }
    if (bannerUrlApply && bannerUrlInput) {
      const applyUrl = () => {
        const val = bannerUrlInput.value.trim();
        if (bannerPopover) bannerPopover.classList.remove('open');
        if (!val) {
          this._saveNodeBanner(node, '');
        } else {
          this.openBannerCropper(node, val);
        }
      };
      bannerUrlApply.addEventListener('click', (e) => { e.stopPropagation(); applyUrl(); });
      bannerUrlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyUrl(); } });
    }

    const notesBtn = pdfActionsEl.querySelector('.inspector-open-notes-btn');
    if (notesBtn) {
      notesBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const tabsBar = this._inspEl('inspector-tabs-bar');
        const generalBtn = tabsBar && tabsBar.querySelector('.inspector-tab-btn[data-tab="general"]');
        if (generalBtn) generalBtn.click();
        this.openUserNotesEditor(node);
      });
    }

    const delDiscBtn = pdfActionsEl.querySelector('.inspector-delete-disc-btn');
    if (delDiscBtn) {
      delDiscBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const label = node.title || node.id;
        const msg = this.currentKind === 'disciplines'
          ? `Ștergi materia „${label}” (împreună cu activitățile și tematicile ei)?`
          : (this.currentKind === 'courses'
            ? `Ștergi activitatea „${label}”?`
            : `Ștergi tematica „${label}”?`);
        if (!confirm(msg)) return;
        try {
          if (this.currentKind === 'disciplines') {
            await API.deleteDiscipline(node.id);
          } else if (this.currentKind === 'courses') {
            await API.deleteManualItem(node.discipline_id, node.item_key);
          } else {
            await API.deleteTopic(node.id);
          }
          this._closeInspectorPanel(node.id);
          if (window.reloadExplorerTree) await window.reloadExplorerTree();
          await this.loadKind(this.currentKind, true);
          this.showToast('✓ Șters cu succes!');
        } catch (err) {
          alert(`Eroare la ștergere: ${err.message}`);
        }
      });
    }

    const nsBtn = pdfActionsEl.querySelector('.inspector-node-settings-btn');
    const nsPop = pdfActionsEl.querySelector('.inspector-node-settings-popover');
    if (nsBtn && nsPop) {
      const discSel = nsPop.querySelector('.inspector-ns-disc');
      const courseSel = nsPop.querySelector('.inspector-ns-course');
      const progSel = nsPop.querySelector('.inspector-ns-program');
      const yearSel = nsPop.querySelector('.inspector-ns-year');
      const semSel = nsPop.querySelector('.inspector-ns-sem');
      const saveBtn = nsPop.querySelector('.inspector-ns-save');

      const syncYears = (selYearVal) => {
        if (!progSel || !yearSel) return;
        const maxY = progSel.value === 'master' ? 2 : 4;
        const curY = Math.min(maxY, Math.max(1, parseInt(selYearVal || yearSel.value || '1', 10)));
        yearSel.innerHTML = Array.from({ length: maxY }, (_, i) => `<option value="${i + 1}">An ${i + 1}</option>`).join('');
        yearSel.value = String(curY);
      };
      syncYears(node.year || 1);
      if (progSel) progSel.addEventListener('change', () => syncYears());

      let cachedDiscs = [];
      const populateCoursesForDisc = (did, selectedRef) => {
        if (!courseSel) return;
        const dObj = cachedDiscs.find((d) => d.id === did);
        const items = (dObj && Array.isArray(dObj.items)) ? dObj.items : [];
        let opts = '<option value="">— Fără curs specificat —</option>';
        const kindLabels = { curs: 'Curs', seminar: 'Seminar', laborator: 'Lab', tema: 'Temă', proiect: 'Proiect' };
        items.forEach((it) => {
          const m = String(it.key || '').match(/_(\d+)$/);
          const lbl = `${kindLabels[it.kind] || it.kind} ${m ? m[1] : ''}: ${(it.text || '').slice(0, 48)}`;
          opts += `<option value="${this.escapeHtmlAttr(it.key)}">${this.escapeHtmlAttr(lbl)}</option>`;
        });
        if (selectedRef && !items.some((it) => it.key === selectedRef)) {
          opts += `<option value="${this.escapeHtmlAttr(selectedRef)}">${this.escapeHtmlAttr(selectedRef)}</option>`;
        }
        courseSel.innerHTML = opts;
        courseSel.value = selectedRef || '';
      };

      nsBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const willOpen = !nsPop.classList.contains('open');
        document.querySelectorAll('.inspector-banner-popover.open, .inspector-emoji-popover.open, .inspector-node-settings-popover.open').forEach((p) => p.classList.remove('open'));
        if (!willOpen) return;
        nsPop.classList.add('open');
        try {
          cachedDiscs = await API.fetchDisciplines();
          const sortedDiscs = [...(cachedDiscs || [])].sort((a, b) => (a.title || '').localeCompare(b.title || ''));
          const curDiscId = this.currentKind === 'courses'
            ? (node.discipline_id || '')
            : (node.owner_discipline || (Array.isArray(node.disciplines) && node.disciplines[0] && node.disciplines[0].id) || '');
          if (discSel) {
            discSel.innerHTML = sortedDiscs.map((d) => `<option value="${this.escapeHtmlAttr(d.id)}">${this.escapeHtmlAttr(d.title)} (${this.escapeHtmlAttr(d.initials || '')})</option>`).join('');
            discSel.value = curDiscId;
            if (courseSel) {
              populateCoursesForDisc(discSel.value, node.course_ref || '');
              discSel.onchange = () => {
                const dObj = cachedDiscs.find((d) => d.id === discSel.value);
                if (dObj) {
                  if (progSel) progSel.value = dObj.program || 'licenta';
                  syncYears(dObj.year || 1);
                  if (semSel) semSel.value = String(dObj.semester || 1);
                }
                populateCoursesForDisc(discSel.value, '');
              };
            }
          }
        } catch (err) {
          console.warn('Eroare încărcare discipline pentru setări:', err);
        }
      });

      if (saveBtn) {
        saveBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const payload = {
            discipline_id: discSel ? discSel.value : undefined,
            program: progSel ? progSel.value : undefined,
            year: yearSel ? parseInt(yearSel.value, 10) : undefined,
            semester: semSel ? parseInt(semSel.value, 10) : undefined,
          };
          if (courseSel) payload.course_ref = courseSel.value;
          try {
            let nextId = node.id;
            if (this.currentKind === 'courses') {
              const res = await API.updateCourseSettings(node.id, payload);
              if (res && res.id) nextId = res.id;
            } else if (this.currentKind === 'topics') {
              await API.updateTopicSettings(node.id, payload);
            }
            nsPop.classList.remove('open');
            if (window.reloadExplorerTree) await window.reloadExplorerTree();
            await this.loadKind(this.currentKind, true);
            const updatedNode = this._nodeMap.get(nextId);
            if (updatedNode) {
              this.selectNode(nextId);
            }
            this.showToast('✓ Setări salvate!');
          } catch (err) {
            alert(`Eroare la salvarea setărilor: ${err.message}`);
          }
        });
      }
    }

    const triggerBtn = pdfActionsEl.querySelector('.inspector-emoji-trigger-btn');
    const popover = pdfActionsEl.querySelector('.inspector-emoji-popover');
    const searchInput = pdfActionsEl.querySelector('.inspector-emoji-search');
    const popBody = pdfActionsEl.querySelector('.inspector-emoji-popover-body');
    const clearAction = pdfActionsEl.querySelector('.inspector-emoji-clear-action');

    const renderPopoverList = (query = '') => {
      if (!popBody) return;
      const q = query.trim().toLowerCase();
      const catalog = this._getEmojiCatalog();
      const recent = this._getRecentEmojis();

      let html = '';
      if (!q && recent.length > 0) {
        html += `
          <div class="emoji-group-label">Recente</div>
          <div class="emoji-grid">
            ${recent.map((e) => `<button type="button" class="emoji-grid-btn ${curEmoji === e ? 'active' : ''}" data-emoji="${this.escapeHtmlAttr(e)}">${this.escapeHtmlAttr(e)}</button>`).join('')}
          </div>
        `;
      }

      const filtered = q
        ? catalog.filter((item) => item.e.includes(q) || item.k.includes(q))
        : catalog;

      if (filtered.length > 0) {
        html += `
          <div class="emoji-group-label">${q ? 'Rezultate' : 'Populare'}</div>
          <div class="emoji-grid">
            ${filtered.map((item) => `<button type="button" class="emoji-grid-btn ${item.hi ? 'highlighted' : ''} ${curEmoji === item.e ? 'active' : ''}" data-emoji="${this.escapeHtmlAttr(item.e)}" title="${this.escapeHtmlAttr(item.k.split(' ')[0])}">${this.escapeHtmlAttr(item.e)}</button>`).join('')}
          </div>
        `;
      } else if (q) {
        html += `
          <div class="emoji-custom-use-row">
            <button type="button" class="cmd-btn emoji-use-custom-btn" data-emoji="${this.escapeHtmlAttr(query.trim())}">Folosește „${this.escapeHtmlAttr(query.trim())}”</button>
          </div>
        `;
      }

      popBody.innerHTML = html;
      popBody.querySelectorAll('.emoji-grid-btn, .emoji-use-custom-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const val = btn.getAttribute('data-emoji') || '';
          popover.classList.remove('open');
          this.setDisciplineEmoji(node, val);
        });
      });
    };

    if (triggerBtn && popover) {
      triggerBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = !popover.classList.contains('open');
        document.querySelectorAll('.inspector-emoji-popover.open').forEach((p) => p.classList.remove('open'));
        if (willOpen) {
          renderPopoverList(searchInput ? searchInput.value : '');
          popover.classList.add('open');
          if (searchInput) {
            searchInput.value = '';
            renderPopoverList('');
            setTimeout(() => searchInput.focus(), 20);
          }
        }
      });
    }

    if (searchInput) {
      searchInput.addEventListener('input', () => renderPopoverList(searchInput.value));
      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          popover.classList.remove('open');
        } else if (e.key === 'Enter') {
          e.preventDefault();
          const firstBtn = popBody && popBody.querySelector('.emoji-grid-btn, .emoji-use-custom-btn');
          if (firstBtn) firstBtn.click();
        }
      });
    }

    if (clearAction) {
      clearAction.addEventListener('click', (e) => {
        e.stopPropagation();
        popover.classList.remove('open');
        this.setDisciplineEmoji(node, '');
      });
    }
  }

  _updateNodeCardApps(node) {
    if (!node) return;
    const el = document.getElementById(`node-${node.id}`);
    if (!el) return;
    const existing = el.querySelector('.node-apps-icons');
    if (existing) existing.remove();
    const html = this.renderNodeAppsIconsHtml(node);
    const header = el.querySelector('.node-header');
    if (html && header) {
      header.insertAdjacentHTML('afterend', html);
    }
  }

  async _saveCustomApps(node, customApps) {
    if (!node) return;
    node.custom_apps = customApps;
    const mapped = this._nodeMap.get(node.id);
    if (mapped && mapped !== node) {
      mapped.custom_apps = customApps;
    }
    this.renderInspectorApps(node);
    this._updateNodeCardApps(node);
    try {
      const res = await API.updateNodeApps(node.id, customApps);
      if (res && res.custom_apps) {
        node.custom_apps = res.custom_apps;
        if (mapped && mapped !== node) {
          mapped.custom_apps = res.custom_apps;
        }
        this.renderInspectorApps(node);
        this._updateNodeCardApps(node);
      }
    } catch (err) {
      alert(`Eroare la salvarea programelor: ${err.message}`);
    }
  }

  renderInspectorApps(node) {
    const appsEl = this._inspEl('inspector-apps');
    const catsEl = this._inspEl('inspector-app-categories');
    const custom = this._getCustomApps(node);

    const renderChip = (aid, catId = '') => {
      const app = this._getAppById(aid);
      if (!app) return '';
      const dUrl = String(app.download_url || '').trim();
      const titleHtml = dUrl
        ? `<span class="inspector-tag-label inspector-app-open-link" data-download-url="${this.escapeHtmlAttr(dUrl)}" title="Click pentru download: ${this.escapeHtmlAttr(dUrl)}">${this.escapeHtmlAttr(app.title)}</span>`
        : `<span class="inspector-tag-label">${this.escapeHtmlAttr(app.title)}</span>`;
      return `
        <span class="inspector-tag inspector-app-chip" draggable="true" data-app-id="${this.escapeHtmlAttr(app.id)}" data-app-cat-id="${this.escapeHtmlAttr(catId)}" title="${this.escapeHtmlAttr(app.title)}${dUrl ? ' · Click pe titlu pentru download' : ''} (trage pentru mutare)">
          <span class="inspector-app-chip-icon">${this._renderAppIconHtml(app)}</span>
          ${titleHtml}
          <button type="button" class="inspector-app-remove-btn" title="Elimină program" aria-label="Elimină program">×</button>
        </span>
      `;
    };

    if (appsEl) {
      const chipsHtml = custom.apps.map((aid) => renderChip(aid, '')).join('');
      const plusHtml = `<button type="button" class="inspector-tag-plus-btn" data-insp="btn-inspector-add-app" title="Adaugă program / aplicație" aria-label="Adaugă program">+</button>`;
      appsEl.innerHTML = chipsHtml + plusHtml;
    }

    if (catsEl) {
      if (custom.categories.length === 0) {
        catsEl.innerHTML = '';
        catsEl.style.display = 'none';
      } else {
        catsEl.style.display = 'flex';
        catsEl.innerHTML = custom.categories
          .map((cat) => `
            <div class="inspector-tag-category inspector-app-category" data-app-cat-id="${this.escapeHtmlAttr(cat.id)}">
              <div class="inspector-tag-cat-header">
                <div class="inspector-tag-cat-headings">
                  <div class="inspector-tag-cat-title">${this.escapeHtmlAttr(cat.title)}</div>
                  ${cat.subtitle ? `<div class="inspector-tag-cat-subtitle">${this.escapeHtmlAttr(cat.subtitle)}</div>` : ''}
                </div>
                <div class="inspector-tag-cat-controls">
                  <button type="button" class="inspector-app-cat-remove-btn" data-app-cat-id="${this.escapeHtmlAttr(cat.id)}" title="Șterge categoria">×</button>
                </div>
              </div>
              <div class="inspector-tags inspector-cat-tags">
                ${(cat.apps || []).map((aid) => renderChip(aid, cat.id)).join('')}
                <button type="button" class="inspector-tag-plus-btn btn-app-cat-add" data-app-cat-id="${this.escapeHtmlAttr(cat.id)}" title="Adaugă program în categoria ${this.escapeHtmlAttr(cat.title)}" aria-label="Adaugă program">+</button>
              </div>
            </div>
          `)
          .join('');
      }
    }
  }

  openAddAppForm(node, preselectCatId = '') {
    const formsEl = this._inspEl('inspector-app-forms');
    if (!formsEl) return;

    const catalog = this.appCatalog || [];
    if (catalog.length === 0) {
      formsEl.innerHTML = `
        <div class="inspector-tag-form inspector-app-empty-form">
          <span style="font-size: 12px; color: var(--text-muted, #94a3b8); flex: 1;">Nu ai adăugat software în Setări &rarr; Software.</span>
          <button type="button" class="cmd-btn primary inspector-open-apps-settings-btn">Deschide Setări</button>
          <button type="button" class="cmd-btn inspector-tag-cancel-btn">Închide</button>
        </div>
      `;
      const openBtn = formsEl.querySelector('.inspector-open-apps-settings-btn');
      if (openBtn) {
        openBtn.addEventListener('click', () => {
          formsEl.innerHTML = '';
          if (typeof SettingsModal !== 'undefined' && SettingsModal.open) {
            SettingsModal.open('apps');
          }
        });
      }
      const cancelBtn = formsEl.querySelector('.inspector-tag-cancel-btn');
      if (cancelBtn) cancelBtn.addEventListener('click', () => { formsEl.innerHTML = ''; });
      return;
    }

    const custom = this._getCustomApps(node);
    const existingInTarget = new Set(
      preselectCatId
        ? ((custom.categories.find((c) => c.id === preselectCatId) || {}).apps || [])
        : custom.apps
    );

    formsEl.innerHTML = `
      <div class="inspector-tag-form inspector-app-picker-form">
        <div class="inspector-app-picker-grid">
          ${catalog
            .map((app) => {
              const already = existingInTarget.has(app.id);
              return `
                <button type="button" class="inspector-app-picker-btn ${already ? 'already-added' : ''}" data-app-id="${this.escapeHtmlAttr(app.id)}" ${already ? 'disabled' : ''}>
                  <span class="inspector-app-chip-icon">${this._renderAppIconHtml(app)}</span>
                  <span>${this.escapeHtmlAttr(app.title)}</span>
                </button>
              `;
            })
            .join('')}
        </div>
        <div class="inspector-cat-form-actions">
          <button type="button" class="cmd-btn inspector-tag-cancel-btn">Închide</button>
        </div>
      </div>
    `;

    formsEl.querySelectorAll('.inspector-app-picker-btn:not([disabled])').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const appId = btn.getAttribute('data-app-id');
        if (!appId) return;
        const next = this._getCustomApps(node);
        if (preselectCatId) {
          const cat = next.categories.find((c) => c.id === preselectCatId);
          if (cat && !cat.apps.includes(appId)) {
            cat.apps.push(appId);
          }
        } else if (!next.apps.includes(appId)) {
          next.apps.push(appId);
        }
        formsEl.innerHTML = '';
        await this._saveCustomApps(node, next);
      });
    });

    const cancelBtn = formsEl.querySelector('.inspector-tag-cancel-btn');
    if (cancelBtn) cancelBtn.addEventListener('click', () => { formsEl.innerHTML = ''; });
  }

  openAddAppCategoryForm(node) {
    const formsEl = this._inspEl('inspector-app-forms');
    if (!formsEl) return;

    formsEl.innerHTML = `
      <form class="inspector-tag-form inspector-cat-form" id="form-add-app-cat">
        <div class="inspector-cat-form-fields">
          <input type="text" class="form-input inspector-cat-title-input" placeholder="Titlu categorie (ex: Medii IDE)" maxlength="80" required>
          <input type="text" class="form-input inspector-cat-subtitle-input" placeholder="Subtitlu categorie (ex: Folosite la laborator)" maxlength="140">
        </div>
        <div class="inspector-cat-form-actions">
          <button type="submit" class="cmd-btn primary inspector-tag-submit-btn">Creează</button>
          <button type="button" class="cmd-btn inspector-tag-cancel-btn">Anulează</button>
        </div>
      </form>
    `;

    const form = formsEl.querySelector('#form-add-app-cat');
    const titleInput = formsEl.querySelector('.inspector-cat-title-input');
    const subtitleInput = formsEl.querySelector('.inspector-cat-subtitle-input');
    const cancelBtn = formsEl.querySelector('.inspector-tag-cancel-btn');

    if (titleInput) titleInput.focus();
    if (cancelBtn) cancelBtn.addEventListener('click', () => { formsEl.innerHTML = ''; });
    if (form) {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const title = (titleInput ? titleInput.value : '').trim();
        const subtitle = (subtitleInput ? subtitleInput.value : '').trim();
        if (!title) return;
        const next = this._getCustomApps(node);
        next.categories.push({
          id: `appcat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          title,
          subtitle,
          apps: [],
        });
        formsEl.innerHTML = '';
        await this._saveCustomApps(node, next);
      });
    }
  }

  async removeNodeApp(node, appId, catId = '') {
    const next = this._getCustomApps(node);
    if (catId) {
      const cat = next.categories.find((c) => c.id === catId);
      if (cat) cat.apps = cat.apps.filter((a) => a !== appId);
    } else {
      next.apps = next.apps.filter((a) => a !== appId);
    }
    await this._saveCustomApps(node, next);
  }

  async removeAppCategory(node, catId) {
    const next = this._getCustomApps(node);
    next.categories = next.categories.filter((c) => c.id !== catId);
    await this._saveCustomApps(node, next);
  }

  async moveNodeApp(node, appId, fromCatId = '', toCatId = '') {
    if (!node || !appId || fromCatId === toCatId) return;
    const next = this._getCustomApps(node);
    if (fromCatId) {
      const srcCat = next.categories.find((c) => c.id === fromCatId);
      if (srcCat) srcCat.apps = srcCat.apps.filter((a) => a !== appId);
    } else {
      next.apps = next.apps.filter((a) => a !== appId);
    }
    if (toCatId) {
      const dstCat = next.categories.find((c) => c.id === toCatId);
      if (dstCat && !dstCat.apps.includes(appId)) dstCat.apps.push(appId);
    } else if (!next.apps.includes(appId)) {
      next.apps.push(appId);
    }
    await this._saveCustomApps(node, next);
  }

  async _saveCustomHardware(node, customHw) {
    if (!node) return;
    node.custom_hardware = customHw;
    const mapped = this._nodeMap.get(node.id);
    if (mapped && mapped !== node) {
      mapped.custom_hardware = customHw;
    }
    this.renderInspectorHardware(node);
    try {
      const res = await API.updateNodeHardware(node.id, customHw);
      if (res && res.custom_hardware) {
        node.custom_hardware = res.custom_hardware;
        if (mapped && mapped !== node) {
          mapped.custom_hardware = res.custom_hardware;
        }
        this.renderInspectorHardware(node);
      }
    } catch (err) {
      alert(`Eroare la salvarea echipamentelor hardware: ${err.message}`);
    }
  }

  renderInspectorHardware(node) {
    const hwEl = this._inspEl('inspector-hardware');
    const catsEl = this._inspEl('inspector-hardware-categories');
    const custom = this._getCustomHardware(node);

    const renderChip = (hid, catId = '') => {
      const hw = this._getHardwareById(hid);
      if (!hw) return '';
      const priceStr = this._formatHardwarePrice(hw.price);
      const bUrl = String(hw.buy_url || '').trim();
      return `
        <span class="inspector-tag inspector-hw-chip" draggable="true" data-hw-id="${this.escapeHtmlAttr(hw.id)}" data-hw-cat-id="${this.escapeHtmlAttr(catId)}" title="Trage pentru mutare">
          <span class="inspector-hw-chip-icon" title="Click pentru preview imagine">${this._renderHardwareIconHtml(hw)}</span>
          <span class="inspector-tag-label inspector-hw-chip-title ${bUrl ? 'has-buy-link' : ''}" data-buy-url="${this.escapeHtmlAttr(bUrl)}" title="${bUrl ? `Click pentru cumpărare: ${this.escapeHtmlAttr(bUrl)}` : this.escapeHtmlAttr(hw.title)}">${this.escapeHtmlAttr(hw.title)}</span>
          ${priceStr ? `<span class="inspector-hw-chip-price">${this.escapeHtmlAttr(priceStr)}</span>` : ''}
          <button type="button" class="inspector-hw-remove-btn" title="Elimină hardware" aria-label="Elimină hardware">×</button>
        </span>
      `;
    };

    if (hwEl) {
      const chipsHtml = custom.hardware.map((hid) => renderChip(hid, '')).join('');
      const plusHtml = `<button type="button" class="inspector-tag-plus-btn" data-insp="btn-inspector-add-hw" title="Adaugă echipament hardware" aria-label="Adaugă hardware">+</button>`;
      hwEl.innerHTML = chipsHtml + plusHtml;
    }

    if (catsEl) {
      if (custom.categories.length === 0) {
        catsEl.innerHTML = '';
        catsEl.style.display = 'none';
      } else {
        catsEl.style.display = 'flex';
        catsEl.innerHTML = custom.categories
          .map((cat) => `
            <div class="inspector-tag-category inspector-hw-category" data-hw-cat-id="${this.escapeHtmlAttr(cat.id)}">
              <div class="inspector-tag-cat-header">
                <div class="inspector-tag-cat-headings">
                  <div class="inspector-tag-cat-title">${this.escapeHtmlAttr(cat.title)}</div>
                  ${cat.subtitle ? `<div class="inspector-tag-cat-subtitle">${this.escapeHtmlAttr(cat.subtitle)}</div>` : ''}
                </div>
                <div class="inspector-tag-cat-controls">
                  <button type="button" class="inspector-hw-cat-remove-btn" data-hw-cat-id="${this.escapeHtmlAttr(cat.id)}" title="Șterge categoria">×</button>
                </div>
              </div>
              <div class="inspector-tags inspector-cat-tags">
                ${(cat.hardware || []).map((hid) => renderChip(hid, cat.id)).join('')}
                <button type="button" class="inspector-tag-plus-btn btn-hw-cat-add" data-hw-cat-id="${this.escapeHtmlAttr(cat.id)}" title="Adaugă hardware în categoria ${this.escapeHtmlAttr(cat.title)}" aria-label="Adaugă hardware">+</button>
              </div>
            </div>
          `)
          .join('');
      }
    }
  }

  openAddHardwareForm(node, preselectCatId = '') {
    const formsEl = this._inspEl('inspector-hardware-forms');
    if (!formsEl) return;

    const catalog = this.hardwareCatalog || [];
    if (catalog.length === 0) {
      formsEl.innerHTML = `
        <div class="inspector-tag-form inspector-app-empty-form">
          <span style="font-size: 12px; color: var(--text-muted, #94a3b8); flex: 1;">Nu ai adăugat echipamente în Setări &rarr; Hardware.</span>
          <button type="button" class="cmd-btn primary inspector-open-hw-settings-btn">Deschide Setări</button>
          <button type="button" class="cmd-btn inspector-tag-cancel-btn">Închide</button>
        </div>
      `;
      const openBtn = formsEl.querySelector('.inspector-open-hw-settings-btn');
      if (openBtn) {
        openBtn.addEventListener('click', () => {
          formsEl.innerHTML = '';
          if (typeof SettingsModal !== 'undefined' && SettingsModal.open) {
            SettingsModal.open('hardware');
          }
        });
      }
      const cancelBtn = formsEl.querySelector('.inspector-tag-cancel-btn');
      if (cancelBtn) cancelBtn.addEventListener('click', () => { formsEl.innerHTML = ''; });
      return;
    }

    const custom = this._getCustomHardware(node);
    const existingInTarget = new Set(
      preselectCatId
        ? ((custom.categories.find((c) => c.id === preselectCatId) || {}).hardware || [])
        : custom.hardware
    );

    formsEl.innerHTML = `
      <div class="inspector-tag-form inspector-app-picker-form">
        <div class="inspector-app-picker-grid">
          ${catalog
            .map((hw) => {
              const already = existingInTarget.has(hw.id);
              const priceStr = this._formatHardwarePrice(hw.price);
              return `
                <button type="button" class="inspector-app-picker-btn ${already ? 'already-added' : ''}" data-hw-id="${this.escapeHtmlAttr(hw.id)}" ${already ? 'disabled' : ''}>
                  <span class="inspector-app-chip-icon">${this._renderHardwareIconHtml(hw)}</span>
                  <span>${this.escapeHtmlAttr(hw.title)}</span>
                  ${priceStr ? `<span class="inspector-hw-picker-price">${this.escapeHtmlAttr(priceStr)}</span>` : ''}
                </button>
              `;
            })
            .join('')}
        </div>
        <div class="inspector-cat-form-actions">
          <button type="button" class="cmd-btn inspector-tag-cancel-btn">Închide</button>
        </div>
      </div>
    `;

    formsEl.querySelectorAll('.inspector-app-picker-btn:not([disabled])').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const hwId = btn.getAttribute('data-hw-id');
        if (!hwId) return;
        const next = this._getCustomHardware(node);
        if (preselectCatId) {
          const cat = next.categories.find((c) => c.id === preselectCatId);
          if (cat && !cat.hardware.includes(hwId)) {
            cat.hardware.push(hwId);
          }
        } else if (!next.hardware.includes(hwId)) {
          next.hardware.push(hwId);
        }
        formsEl.innerHTML = '';
        await this._saveCustomHardware(node, next);
      });
    });

    const cancelBtn = formsEl.querySelector('.inspector-tag-cancel-btn');
    if (cancelBtn) cancelBtn.addEventListener('click', () => { formsEl.innerHTML = ''; });
  }

  openAddHardwareCategoryForm(node) {
    const formsEl = this._inspEl('inspector-hardware-forms');
    if (!formsEl) return;

    formsEl.innerHTML = `
      <form class="inspector-tag-form inspector-cat-form" id="form-add-hw-cat">
        <div class="inspector-cat-form-fields">
          <input type="text" class="form-input inspector-cat-title-input" placeholder="Titlu categorie (ex: Plăci de dezvoltare)" maxlength="80" required>
          <input type="text" class="form-input inspector-cat-subtitle-input" placeholder="Subtitlu categorie (ex: Necesare la proiect)" maxlength="140">
        </div>
        <div class="inspector-cat-form-actions">
          <button type="submit" class="cmd-btn primary inspector-tag-submit-btn">Creează</button>
          <button type="button" class="cmd-btn inspector-tag-cancel-btn">Anulează</button>
        </div>
      </form>
    `;

    const form = formsEl.querySelector('#form-add-hw-cat');
    const titleInput = formsEl.querySelector('.inspector-cat-title-input');
    const subtitleInput = formsEl.querySelector('.inspector-cat-subtitle-input');
    const cancelBtn = formsEl.querySelector('.inspector-tag-cancel-btn');

    if (titleInput) titleInput.focus();
    if (cancelBtn) cancelBtn.addEventListener('click', () => { formsEl.innerHTML = ''; });
    if (form) {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const title = (titleInput ? titleInput.value : '').trim();
        const subtitle = (subtitleInput ? subtitleInput.value : '').trim();
        if (!title) return;
        const next = this._getCustomHardware(node);
        next.categories.push({
          id: `hwcat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          title,
          subtitle,
          hardware: [],
        });
        formsEl.innerHTML = '';
        await this._saveCustomHardware(node, next);
      });
    }
  }

  async removeNodeHardware(node, hwId, catId = '') {
    const next = this._getCustomHardware(node);
    if (catId) {
      const cat = next.categories.find((c) => c.id === catId);
      if (cat) cat.hardware = cat.hardware.filter((h) => h !== hwId);
    } else {
      next.hardware = next.hardware.filter((h) => h !== hwId);
    }
    await this._saveCustomHardware(node, next);
  }

  async removeHardwareCategory(node, catId) {
    const next = this._getCustomHardware(node);
    next.categories = next.categories.filter((c) => c.id !== catId);
    await this._saveCustomHardware(node, next);
  }

  async moveNodeHardware(node, hwId, fromCatId = '', toCatId = '') {
    if (!node || !hwId || fromCatId === toCatId) return;
    const next = this._getCustomHardware(node);
    if (fromCatId) {
      const srcCat = next.categories.find((c) => c.id === fromCatId);
      if (srcCat) srcCat.hardware = srcCat.hardware.filter((h) => h !== hwId);
    } else {
      next.hardware = next.hardware.filter((h) => h !== hwId);
    }
    if (toCatId) {
      const dstCat = next.categories.find((c) => c.id === toCatId);
      if (dstCat && !dstCat.hardware.includes(hwId)) dstCat.hardware.push(hwId);
    } else if (!next.hardware.includes(hwId)) {
      next.hardware.push(hwId);
    }
    await this._saveCustomHardware(node, next);
  }

  renderMarkdown(rawText) {
    const src = String(rawText || '').replace(/\r\n/g, '\n');
    if (!src.trim()) return '';

    const esc = (s) => this.escapeHtmlAttr(s);

    const codeBlocks = [];
    const text = src.replace(/```([\w-]*)\n([\s\S]*?)```/g, (_, _lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push(`<pre class="md-code-block"><code>${esc(code.replace(/\n$/, ''))}</code></pre>`);
      return `\u0000CODEBLOCK${idx}\u0000`;
    });

    const formatInline = (line) => {
      const inlineCodes = [];
      let s = esc(line).replace(/`([^`]+)`/g, (_, c) => {
        const idx = inlineCodes.length;
        inlineCodes.push(`<code class="md-inline-code">${c}</code>`);
        return `\u0000ICODE${idx}\u0000`;
      });
      const mdLinks = [];
      const pushLink = (html) => {
        const idx = mdLinks.length;
        mdLinks.push(html);
        return `\u0000MDLINK${idx}\u0000`;
      };
      s = s.replace(/\[([^\]]+)\]\((?:file|db|fisier):([^)]+)\)/gi, (_, lbl, ref) => {
        const cleanRef = ref.trim();
        return pushLink(`<a class="md-link md-db-file-link" href="#" data-db-file-ref="${cleanRef}" title="Deschide fișier din baza de date: ${cleanRef}">${lbl}</a>`);
      });
      s = s.replace(/\[\[(?:file|db|fisier):([^\]]+)\]\]/gi, (_, ref) => {
        const cleanRef = ref.trim();
        return pushLink(`<a class="md-link md-db-file-link" href="#" data-db-file-ref="${cleanRef}" title="Deschide fișier din baza de date: ${cleanRef}">${cleanRef}</a>`);
      });
      s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, lbl, url) => {
        return pushLink(`<a class="md-link md-external-link" href="${url}" data-external-url="${url}" title="${url}">${lbl}</a>`);
      });
      s = s.replace(/(https?:\/\/[^\s<]+)/g, (url) => {
        return pushLink(`<a class="md-link md-external-link" href="${url}" data-external-url="${url}" title="${url}">${url}</a>`);
      });
      s = s.replace(/\[\[([^\]]+)\]\]/g, '<span class="md-wikilink">$1</span>');
      s = s.replace(/==([^=]+)==/g, '<mark class="md-highlight">$1</mark>');
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
      s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
      s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
      s = s.replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>');
      s = s.replace(/\u0000MDLINK(\d+)\u0000/g, (_, i) => mdLinks[Number(i)] || '');
      s = s.replace(/\u0000ICODE(\d+)\u0000/g, (_, i) => inlineCodes[Number(i)] || '');
      return s;
    };

    const lines = text.split('\n');
    const out = [];
    let listType = null;
    let taskCounter = 0;

    const closeList = () => {
      if (listType) {
        out.push(listType === 'ol' ? '</ol>' : '</ul>');
        listType = null;
      }
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const cbMatch = line.match(/^\u0000CODEBLOCK(\d+)\u0000$/);
      if (cbMatch) {
        closeList();
        out.push(codeBlocks[Number(cbMatch[1])] || '');
        continue;
      }
      if (!line.trim()) {
        closeList();
        continue;
      }
      if (/^\s*([-*_]){3,}\s*$/.test(line)) {
        closeList();
        out.push('<hr class="md-hr">');
        continue;
      }
      const hMatch = line.match(/^(#{1,6})\s+(.+)$/);
      if (hMatch) {
        closeList();
        const lvl = hMatch[1].length;
        const tagLvl = Math.min(6, lvl + 1);
        out.push(`<h${tagLvl} class="md-heading md-h${lvl}">${formatInline(hMatch[2])}</h${tagLvl}>`);
        continue;
      }
      const bqMatch = line.match(/^>\s?(.*)$/);
      if (bqMatch) {
        closeList();
        out.push(`<blockquote class="md-blockquote">${formatInline(bqMatch[1])}</blockquote>`);
        continue;
      }
      const taskMatch = line.match(/^\s*(?:[-*+]\s+)?\[([ xX])\]\s+(.+)$/);
      if (taskMatch) {
        if (listType !== 'ul-task') {
          closeList();
          listType = 'ul-task';
          out.push('<ul class="md-list md-task-list">');
        }
        const checked = taskMatch[1].toLowerCase() === 'x';
        const idx = taskCounter++;
        out.push(`<li class="md-task-item ${checked ? 'is-checked' : ''}"><input type="checkbox" class="md-checkbox" data-task-idx="${idx}" ${checked ? 'checked' : ''}><span class="md-task-text">${formatInline(taskMatch[2])}</span></li>`);
        continue;
      }
      const ulMatch = line.match(/^\s*[-*+]\s+(.+)$/);
      if (ulMatch) {
        if (listType !== 'ul') {
          closeList();
          listType = 'ul';
          out.push('<ul class="md-list">');
        }
        out.push(`<li>${formatInline(ulMatch[1])}</li>`);
        continue;
      }
      const olMatch = line.match(/^\s*\d+\.\s+(.+)$/);
      if (olMatch) {
        if (listType !== 'ol') {
          closeList();
          listType = 'ol';
          out.push('<ol class="md-list">');
        }
        out.push(`<li>${formatInline(olMatch[1])}</li>`);
        continue;
      }
      closeList();
      out.push(`<p class="md-p">${formatInline(line)}</p>`);
    }
    closeList();

    return out.join('').replace(/\u0000CODEBLOCK(\d+)\u0000/g, (_, idx) => codeBlocks[Number(idx)] || '');
  }

  async _saveUserNotes(node, notesText) {
    if (!node) return;
    const clean = String(notesText || '').trim();
    node.user_notes = clean;
    const mapped = this._nodeMap.get(node.id);
    if (mapped && mapped !== node) {
      mapped.user_notes = clean;
    }
    this.renderUserNotesSection(node);
    try {
      const res = await API.updateNodeNotes(node.id, clean);
      if (res && typeof res.user_notes === 'string') {
        node.user_notes = res.user_notes;
        if (mapped && mapped !== node) {
          mapped.user_notes = res.user_notes;
        }
        this.renderUserNotesSection(node);
      }
    } catch (err) {
      alert(`Eroare la salvarea observațiilor: ${err.message}`);
    }
  }

  renderUserNotesSection(node) {
    const secEl = this._inspEl('inspector-user-notes-section');
    if (!secEl) return;
    const notes = String((node && node.user_notes) || '').trim();
    if (!notes) {
      secEl.innerHTML = '';
      secEl.style.display = 'none';
      return;
    }
    secEl.style.display = 'flex';
    secEl.innerHTML = `
      <div class="inspector-section">
        <div class="inspector-section-header-row">
          <div class="inspector-section-title">Observații</div>
          ${this.renderActionsHtml(notes, 'notes')}
        </div>
        <div class="inspector-body-block inspector-user-notes-body">
          <div class="inspector-body-text md-rendered">${this.renderMarkdown(notes)}</div>
        </div>
      </div>
    `;

    // Bifare interactivă a checkbox-urilor direct din Observații
    secEl.querySelectorAll('.md-checkbox').forEach((cb) => {
      cb.addEventListener('change', (e) => {
        e.stopPropagation();
        const targetIdx = parseInt(cb.getAttribute('data-task-idx') || '-1', 10);
        if (targetIdx < 0) return;
        let curIdx = 0;
        const updated = notes.replace(/^(\s*(?:[-*+]\s+)?\[)([ xX])(\]\s+.+)$/gm, (m, pre, state, post) => {
          if (curIdx++ === targetIdx) {
            return `${pre}${cb.checked ? 'x' : ' '}${post}`;
          }
          return m;
        });
        this._saveUserNotes(node, updated);
      });
    });
  }

  openUserNotesEditor(node) {
    const secEl = this._inspEl('inspector-user-notes-section');
    if (!secEl || !node) return;
    const curNotes = String(node.user_notes || '').trim();
    secEl.style.display = 'flex';
    secEl.innerHTML = `
      <div class="inspector-section">
        <div class="inspector-section-header-row">
          <div class="inspector-section-title">Observații</div>
        </div>
        <form class="inspector-notes-form" id="form-user-notes">
          <textarea class="form-input inspector-notes-textarea" rows="5" placeholder="Scrie observații în format Markdown...">${this.escapeHtmlAttr(curNotes)}</textarea>
          <div class="inspector-cat-form-actions">
            ${curNotes ? '<button type="button" class="cmd-btn danger-btn inspector-notes-delete-btn" style="margin-right:auto;">Șterge</button>' : ''}
            <button type="submit" class="cmd-btn primary inspector-tag-submit-btn">Salvează</button>
            <button type="button" class="cmd-btn inspector-notes-cancel-btn">Anulează</button>
          </div>
        </form>
      </div>
    `;
    const form = secEl.querySelector('#form-user-notes');
    const ta = secEl.querySelector('.inspector-notes-textarea');
    const cancelBtn = secEl.querySelector('.inspector-notes-cancel-btn');
    const deleteBtn = secEl.querySelector('.inspector-notes-delete-btn');
    if (ta) {
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }
    if (cancelBtn) {
      cancelBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.renderUserNotesSection(node);
      });
    }
    if (deleteBtn) {
      deleteBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await this._saveUserNotes(node, '');
      });
    }
    if (form) {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        await this._saveUserNotes(node, ta ? ta.value : '');
      });
    }
  }

  openBannerCropper(node, imgSrc) {
    if (!node || !imgSrc) return;
    const img = new Image();
    if (/^https?:\/\//i.test(imgSrc)) {
      img.crossOrigin = 'anonymous';
    }
    img.onerror = () => {
      // Dacă un URL extern blochează CORS pentru canvas, salvăm direct URL-ul
      this._saveNodeBanner(node, imgSrc);
    };
    img.onload = () => {
      const natW = img.naturalWidth || img.width || 580;
      const natH = img.naturalHeight || img.height || 130;

      // Proporția implicită: 464 x 104, redimensionabilă pe verticală
      const frameW = 464;
      let frameH = 104;
      let minScale = Math.max(frameW / natW, frameH / natH);

      let zoom = 1.0;
      let scale = minScale * zoom;
      let offsetX = (frameW - natW * scale) / 2;
      let offsetY = (frameH - natH * scale) / 2;

      const clampOffsets = () => {
        const dispW = natW * scale;
        const dispH = natH * scale;
        offsetX = Math.min(0, Math.max(frameW - dispW, offsetX));
        offsetY = Math.min(0, Math.max(frameH - dispH, offsetY));
      };

      let modal = document.getElementById('banner-crop-modal');
      if (modal) modal.remove();

      modal = document.createElement('div');
      modal.id = 'banner-crop-modal';
      modal.className = 'modal-overlay open';
      modal.innerHTML = `
        <div class="modal-window banner-crop-window">
          <div class="modal-header">
            <div class="panel-title">Selectează porțiunea pentru banner</div>
            <button type="button" class="panel-close-btn banner-crop-close">✕</button>
          </div>
          <div class="modal-body banner-crop-body">
            <div class="banner-crop-stage">
              <div class="banner-crop-frame" style="width:${frameW}px; height:${frameH}px;">
                <img class="banner-crop-img" src="${this.escapeHtmlAttr(imgSrc)}" alt="Crop preview" draggable="false">
                <div class="banner-crop-mask"></div>
                <div class="banner-crop-resize-b" title="Trage în jos/sus pentru a mări sau micșora înălțimea bannerului"></div>
              </div>
            </div>
            <div class="banner-crop-controls">
              <span class="banner-crop-zoom-lbl">Zoom</span>
              <input type="range" class="banner-crop-zoom-slider" min="1" max="3.5" step="0.01" value="1">
              <span class="banner-crop-hint">Trage imaginea · Trage marginea de jos pentru înălțime</span>
            </div>
          </div>
          <div class="modal-footer">
            <button type="button" class="cmd-btn banner-crop-cancel">Anulează</button>
            <button type="button" class="cmd-btn primary banner-crop-apply">Aplică banner</button>
          </div>
        </div>
      `;
      document.body.appendChild(modal);

      const stageEl = modal.querySelector('.banner-crop-stage');
      const frameEl = modal.querySelector('.banner-crop-frame');
      const resizeHandleB = modal.querySelector('.banner-crop-resize-b');
      const cropImgEl = modal.querySelector('.banner-crop-img');
      const sliderEl = modal.querySelector('.banner-crop-zoom-slider');

      const updateTransform = () => {
        clampOffsets();
        const dispW = natW * scale;
        const dispH = natH * scale;
        cropImgEl.style.width = `${dispW}px`;
        cropImgEl.style.height = `${dispH}px`;
        cropImgEl.style.transform = `translate3d(${offsetX}px, ${offsetY}px, 0)`;
      };
      updateTransform();

      const setZoom = (newZoom) => {
        const clamped = Math.max(1.0, Math.min(3.5, newZoom));
        const prevScale = scale;
        zoom = clamped;
        scale = minScale * zoom;
        const cx = (frameW / 2 - offsetX) / prevScale;
        const cy = (frameH / 2 - offsetY) / prevScale;
        offsetX = frameW / 2 - cx * scale;
        offsetY = frameH / 2 - cy * scale;
        if (sliderEl) sliderEl.value = String(zoom);
        updateTransform();
      };

      if (sliderEl) {
        sliderEl.addEventListener('input', () => setZoom(parseFloat(sliderEl.value || '1')));
      }

      let isDraggingCrop = false;
      let isResizingFrame = false;
      let dragStartX = 0;
      let dragStartY = 0;
      let origOffX = 0;
      let origOffY = 0;
      let origFrameH = frameH;

      const onMove = (ev) => {
        if (isResizingFrame) {
          frameH = Math.max(90, Math.min(340, Math.round(origFrameH + (ev.clientY - dragStartY))));
          if (frameEl) frameEl.style.height = `${frameH}px`;
          minScale = Math.max(frameW / natW, frameH / natH);
          scale = minScale * zoom;
          updateTransform();
          return;
        }
        if (!isDraggingCrop) return;
        offsetX = origOffX + (ev.clientX - dragStartX);
        offsetY = origOffY + (ev.clientY - dragStartY);
        updateTransform();
      };
      const onUp = () => {
        isDraggingCrop = false;
        isResizingFrame = false;
        stageEl.classList.remove('is-dragging');
      };

      if (resizeHandleB) {
        resizeHandleB.addEventListener('mousedown', (ev) => {
          if (ev.button !== 0) return;
          ev.preventDefault();
          ev.stopPropagation();
          isResizingFrame = true;
          dragStartY = ev.clientY;
          origFrameH = frameH;
        });
      }

      stageEl.addEventListener('mousedown', (ev) => {
        if (ev.button !== 0 || ev.target.closest('.banner-crop-resize-b')) return;
        ev.preventDefault();
        isDraggingCrop = true;
        dragStartX = ev.clientX;
        dragStartY = ev.clientY;
        origOffX = offsetX;
        origOffY = offsetY;
        stageEl.classList.add('is-dragging');
      });
      stageEl.addEventListener('wheel', (ev) => {
        ev.preventDefault();
        const delta = ev.deltaY < 0 ? 0.12 : -0.12;
        setZoom(zoom + delta);
      }, { passive: false });

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);

      const closeModal = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        modal.remove();
      };

      modal.querySelector('.banner-crop-close').addEventListener('click', closeModal);
      modal.querySelector('.banner-crop-cancel').addEventListener('click', closeModal);
      modal.querySelector('.banner-crop-apply').addEventListener('click', () => {
        try {
          const outW = 870;
          const outH = Math.max(120, Math.round(outW * frameH / frameW));
          const sx = Math.max(0, -offsetX / scale);
          const sy = Math.max(0, -offsetY / scale);
          const sw = Math.min(natW - sx, frameW / scale);
          const sh = Math.min(natH - sy, frameH / scale);
          const canvas = document.createElement('canvas');
          canvas.width = outW;
          canvas.height = outH;
          canvas.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, outW, outH);
          const cropped = canvas.toDataURL('image/jpeg', 0.88);
          closeModal();
          this._saveNodeBanner(node, cropped);
        } catch (_) {
          closeModal();
          this._saveNodeBanner(node, imgSrc);
        }
      });
    };
    img.src = imgSrc;
  }

  async _saveNodeBanner(node, bannerUrl) {
    if (!node) return;
    const clean = String(bannerUrl || '').trim();
    node.banner = clean;
    const mapped = this._nodeMap.get(node.id);
    if (mapped && mapped !== node) {
      mapped.banner = clean;
    }
    this.renderInspectorBanner(node);
    this._renderInspectorTopActions(node);
    try {
      const res = await API.updateNodeBanner(node.id, clean);
      if (res && typeof res.banner === 'string') {
        node.banner = res.banner;
        if (mapped && mapped !== node) mapped.banner = res.banner;
        this.renderInspectorBanner(node);
      }
    } catch (err) {
      alert(`Eroare la salvarea bannerului: ${err.message}`);
    }
  }

  renderInspectorBanner(node) {
    const wrap = this._inspEl('inspector-banner-wrap');
    if (!wrap) return;
    const panelEl = wrap.closest('.inspector-panel-instance');
    const banner = String((node && node.banner) || '').trim();
    if (panelEl) panelEl.classList.toggle('has-banner', Boolean(banner));
    if (!banner) {
      wrap.innerHTML = '';
      wrap.style.display = 'none';
      return;
    }
    wrap.style.display = 'block';
    wrap.innerHTML = `<img class="inspector-banner-img" src="${this.escapeHtmlAttr(banner)}" alt="Banner">`;
  }

  async performUndo() {
    try {
      const res = await API.undoHistory();
      if (res && res.status === 'ok') {
        await this.loadKind(this.currentKind, true);
        if (window.reloadExplorerTree) window.reloadExplorerTree();
        if (this._inspectedNode) {
          const updated = this._nodeMap.get(this._inspectedNode.id);
          if (updated) {
            this.showInspector(updated);
          } else {
            this.clearSelection();
          }
        }
        this.showToast('↶ Anulat (Undo)');
      } else {
        this.showToast('Nimic de anulat');
      }
    } catch (err) {
      console.warn('Undo error:', err);
    }
  }

  async performRedo() {
    try {
      const res = await API.redoHistory();
      if (res && res.status === 'ok') {
        await this.loadKind(this.currentKind, true);
        if (window.reloadExplorerTree) window.reloadExplorerTree();
        if (this._inspectedNode) {
          const updated = this._nodeMap.get(this._inspectedNode.id);
          if (updated) {
            this.showInspector(updated);
          } else {
            this.clearSelection();
          }
        }
        this.showToast('↷ Refăcut (Redo)');
      } else {
        this.showToast('Nimic de refăcut');
      }
    } catch (err) {
      console.warn('Redo error:', err);
    }
  }

  _getNodeTabPrefs(_nodeId) {
    if (this._tabPrefsByKind && this._tabPrefsByKind[this.currentKind]) {
      return this._tabPrefsByKind[this.currentKind];
    }
    try {
      const raw = localStorage.getItem(`academic_tree_tabs_kind_${this.currentKind}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          order: Array.isArray(parsed.order) ? parsed.order : [],
          hidden: Array.isArray(parsed.hidden) ? parsed.hidden : [],
        };
      }
    } catch (_) {}
    return { order: [], hidden: [] };
  }

  _saveNodeTabPrefs(_nodeId, prefs) {
    const clean = prefs || { order: [], hidden: [] };
    if (!this._tabPrefsByKind) this._tabPrefsByKind = {};
    this._tabPrefsByKind[this.currentKind] = clean;
    try {
      localStorage.setItem(`academic_tree_tabs_kind_${this.currentKind}`, JSON.stringify(clean));
    } catch (_) {}
    if (API && API.saveTabPrefs) {
      API.saveTabPrefs(this.currentKind, clean).catch(() => {});
    }
  }

  _buildActivityLinksHtml(node, itemKey, tabId) {
    const linksMap = (node && node.links && typeof node.links === 'object') ? node.links : {};
    const list = Array.isArray(linksMap[itemKey]) ? [...linksMap[itemKey]] : [];
    list.sort((a, b) => (a.order ?? 999999) - (b.order ?? 999999));
    if (list.length === 0) return '';
    const linkSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>`;
    const getHost = (u) => {
      try { return new URL(u).hostname.replace(/^www\./, ''); } catch (_) { return ''; }
    };
    const rowsHtml = list.map((lnk) => {
      const host = getHost(lnk.url);
      const disp = lnk.title || lnk.url || '';
      return `
        <div class="inspector-link-list-row" draggable="true" data-link-id="${this.escapeHtmlAttr(lnk.id)}" data-item-key="${this.escapeHtmlAttr(itemKey)}" data-link-url="${this.escapeHtmlAttr(lnk.url)}" data-link-title="${this.escapeHtmlAttr(disp)}">
          <span class="inspector-file-type-icon">${linkSvg}</span>
          <span class="inspector-link-row-title" title="${this.escapeHtmlAttr(lnk.url)} · Click: deschide în browser · Ctrl+Click: redenumește · Ctrl+D+Click: șterge">${this.escapeHtmlAttr(disp)}</span>
          <div class="inspector-file-row-meta">
            ${host ? `<span class="inspector-link-row-host">${this.escapeHtmlAttr(host)}</span>` : ''}
          </div>
        </div>
      `;
    }).join('');
    return `<div class="inspector-activity-files-divider"></div><div class="inspector-activity-links-list" data-tab-id="${this.escapeHtmlAttr(tabId)}" data-item-key="${this.escapeHtmlAttr(itemKey)}">${rowsHtml}</div>`;
  }

  _bindActivityLinksEvents(extraPanesEl, node) {
    if (!extraPanesEl) return;
    const refreshTab = async (tabId) => {
      if (window.reloadExplorerTree) await window.reloadExplorerTree();
      await this.loadKind(this.currentKind, true);
      const fresh = this._nodeMap.get(node.id) || node;
      this.showInspector(fresh, tabId);
    };

    extraPanesEl.querySelectorAll('.inspector-activity-add-link-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const col = btn.closest('.inspector-di-main-col');
        const form = col && col.querySelector('.inspector-link-add-form');
        if (form) {
          const show = form.style.display === 'none';
          form.style.display = show ? 'flex' : 'none';
          if (show) form.querySelector('.inspector-link-url-input')?.focus();
        }
      });
    });

    extraPanesEl.querySelectorAll('.inspector-link-add-cancel').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const form = btn.closest('.inspector-link-add-form');
        if (form) form.style.display = 'none';
      });
    });

    const isTopicMode = this.currentKind === 'topics';

    extraPanesEl.querySelectorAll('.inspector-link-add-form').forEach((form) => {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const ik = form.getAttribute('data-item-key') || '';
        const tabId = form.getAttribute('data-tab-id') || 'cursuri';
        const url = (form.querySelector('.inspector-link-url-input')?.value || '').trim();
        const title = (form.querySelector('.inspector-link-title-input')?.value || '').trim();
        if (!url) return;
        try {
          if (isTopicMode) {
            await API.addTopicLink(node.id, url, title);
          } else {
            await API.addDisciplineLink(node.id, ik, url, title);
          }
          await refreshTab(tabId);
          this.showToast('✓ Link atașat!');
        } catch (err) {
          alert(`Eroare: ${err.message}`);
        }
      });
    });

    let draggedLinkRow = null;
    extraPanesEl.querySelectorAll('.inspector-link-list-row').forEach((row) => {
      const lid = row.getAttribute('data-link-id');
      const ik = row.getAttribute('data-item-key') || '';
      const url = row.getAttribute('data-link-url') || '';
      const curTitle = row.getAttribute('data-link-title') || '';
      const listEl = row.closest('.inspector-activity-links-list');
      const tabId = (listEl && listEl.getAttribute('data-tab-id')) || 'cursuri';

      row.addEventListener('click', async (e) => {
        if (e.target.closest('input')) return;
        e.stopPropagation();
        if ((e.ctrlKey || e.metaKey) && window.isDKeyPressed) {
          try {
            if (isTopicMode) {
              await API.deleteTopicLink(node.id, lid);
            } else {
              await API.deleteDisciplineLink(node.id, lid, ik);
            }
            await refreshTab(tabId);
            this.showToast('✓ Link șters!');
          } catch (err) {
            alert(`Eroare: ${err.message}`);
          }
          return;
        }
        if ((e.ctrlKey || e.metaKey) && e.target.closest('.inspector-link-row-title')) {
          const titleEl = row.querySelector('.inspector-link-row-title');
          if (!titleEl || titleEl.querySelector('input')) return;
          row.setAttribute('draggable', 'false');
          const inp = document.createElement('input');
          inp.type = 'text';
          inp.className = 'form-input inspector-file-rename-input';
          inp.value = curTitle;
          titleEl.textContent = '';
          titleEl.appendChild(inp);
          inp.focus();
          inp.select();
          let done = false;
          const finish = async (save) => {
            if (done) return;
            done = true;
            const nextTitle = (inp.value || '').trim();
            row.setAttribute('draggable', 'true');
            if (save && nextTitle && nextTitle !== curTitle) {
              if (isTopicMode) {
                await API.renameTopicLink(node.id, lid, nextTitle);
              } else {
                await API.renameDisciplineLink(node.id, lid, ik, nextTitle);
              }
              await refreshTab(tabId);
              this.showToast('✓ Link redenumit!');
              return;
            }
            titleEl.textContent = curTitle;
          };
          inp.addEventListener('click', (ev) => ev.stopPropagation());
          inp.addEventListener('blur', () => finish(true));
          inp.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
            else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
          });
          return;
        }
        if (url) {
          try {
            await API.openExternalUrl(url);
          } catch (err) {
            alert(`Nu s-a putut deschide linkul: ${err.message}`);
          }
        }
      });

      row.addEventListener('dragstart', (e) => {
        if (row.getAttribute('draggable') !== 'true') { e.preventDefault(); return; }
        e.stopPropagation();
        draggedLinkRow = row;
        row.classList.add('is-dragging-card');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', lid || '');
        }
      });
      row.addEventListener('dragend', () => {
        draggedLinkRow = null;
        extraPanesEl.querySelectorAll('.is-dragging-card, .drag-over-card').forEach((x) => {
          x.classList.remove('is-dragging-card', 'drag-over-card');
        });
      });
      row.addEventListener('dragover', (e) => {
        if (!draggedLinkRow || draggedLinkRow === row) return;
        e.preventDefault();
        e.stopPropagation();
        extraPanesEl.querySelectorAll('.drag-over-card').forEach((x) => x.classList.remove('drag-over-card'));
        row.classList.add('drag-over-card');
      });
      row.addEventListener('drop', async (e) => {
        if (!draggedLinkRow || draggedLinkRow === row) return;
        e.preventDefault();
        e.stopPropagation();
        row.classList.remove('drag-over-card');
        const targetList = row.closest('.inspector-activity-links-list');
        if (!targetList) return;
        const targetKey = targetList.getAttribute('data-item-key') || '';
        const srcKey = draggedLinkRow.getAttribute('data-item-key') || '';
        const srcId = draggedLinkRow.getAttribute('data-link-id');
        if (!isTopicMode && srcKey !== targetKey) {
          await API.moveDisciplineLink(node.id, srcId, srcKey, targetKey);
        } else {
          const children = Array.from(targetList.children);
          if (children.indexOf(draggedLinkRow) < children.indexOf(row)) {
            targetList.insertBefore(draggedLinkRow, row.nextSibling);
          } else {
            targetList.insertBefore(draggedLinkRow, row);
          }
          const orderedIds = Array.from(targetList.querySelectorAll('.inspector-link-list-row')).map((r) => r.getAttribute('data-link-id'));
          if (isTopicMode) {
            await API.reorderTopicLinks(node.id, orderedIds);
          } else {
            await API.reorderDisciplineLinks(node.id, targetKey, orderedIds);
          }
        }
        await refreshTab(tabId);
        this.showToast('✓ Linkuri actualizate!');
      });
    });
  }

  showInspector(node, preserveTabId = null) {
    const { panelEl: panel } = this._getOrCreateInspectorPanel(node.id);
    if (!panel) return;
    this._activeInspectorPanel = panel;
    panel._inspectedNode = node;
    this._inspectedNode = node;
    panel.style.zIndex = String(++this._topInspectorZ);

    const titleEl = this._inspEl('inspector-title', panel);
    const bodyEl = this._inspEl('inspector-body', panel);

    const targetDiscId = this.currentKind === 'disciplines'
      ? node.id
      : (this.currentKind === 'courses'
        ? (node.discipline_id || '')
        : (node.owner_discipline || (Array.isArray(node.disciplines) && node.disciplines[0] && node.disciplines[0].id) || ''));

    const titleText = node.title || '';
    const rawColor = node.color || '#2563eb';
    panel.style.setProperty('--node-color', rawColor);
    const hexColor = this.colorToHex(rawColor);
    const colorSwatchHtml = targetDiscId
      ? `<label class="inspector-color-swatch-wrap" title="Schimbă culoarea chenarului">
           <span class="inspector-color-swatch" style="background-color: ${this.escapeHtmlAttr(rawColor)};"></span>
           <input type="color" class="inspector-color-input" value="${hexColor}">
         </label>`
      : '';

    const initialsBadgeHtml = (targetDiscId && (node.initials || this.currentKind === 'disciplines'))
      ? `<span class="node-initials-badge inspector-title-initials-badge" data-disc-id="${this.escapeHtmlAttr(targetDiscId)}" style="color: ${this.escapeHtmlAttr(rawColor)}; border-color: ${this.escapeHtmlAttr(rawColor)};" title="Click pentru a edita inițialele materiei">${this.escapeHtmlAttr(node.initials || 'MAT')}</span>`
      : '';

    titleEl.innerHTML = `
      ${colorSwatchHtml}
      <span class="panel-title-text">${titleText}</span>
      ${initialsBadgeHtml}
      ${this.renderActionsHtml(titleText, 'title')}
    `;

    const initBadgeEl = titleEl.querySelector('.inspector-title-initials-badge');
    if (initBadgeEl && targetDiscId) {
      initBadgeEl.addEventListener('click', (e) => {
        e.stopPropagation();
        if (initBadgeEl.querySelector('input')) return;
        const oldInit = node.initials || initBadgeEl.textContent.trim();
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.className = 'form-input inspector-initials-edit-input';
        inp.value = oldInit;
        inp.maxLength = 12;
        initBadgeEl.textContent = '';
        initBadgeEl.appendChild(inp);
        inp.focus();
        inp.select();
        let done = false;
        const finish = async (save) => {
          if (done) return;
          done = true;
          const nextInit = (inp.value || '').trim().toUpperCase();
          if (save && nextInit && nextInit !== oldInit) {
            try {
              await API.editDiscipline(targetDiscId, { initials: nextInit });
              if (window.reloadExplorerTree) await window.reloadExplorerTree();
              await this.loadKind(this.currentKind, true);
              const fresh = this._nodeMap.get(node.id) || node;
              const activePane = panel.querySelector('.inspector-tab-pane.active');
              this.showInspector(fresh, activePane ? activePane.getAttribute('data-tab-pane') : null);
              this.showToast('✓ Inițiale actualizate!');
              return;
            } catch (err) {
              alert(`Eroare: ${err.message}`);
            }
          }
          initBadgeEl.textContent = oldInit;
        };
        inp.addEventListener('click', (ev) => ev.stopPropagation());
        inp.addEventListener('blur', () => finish(true));
        inp.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
          else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
        });
      });
    }

    const colorInput = titleEl.querySelector('.inspector-color-input');
    const colorSwatch = titleEl.querySelector('.inspector-color-swatch');
    if (colorInput && colorSwatch && targetDiscId) {
      colorInput.addEventListener('input', (e) => {
        const picked = e.target.value;
        colorSwatch.style.backgroundColor = picked;
        this.applyDisciplineColorLocally(targetDiscId, picked);
      });
      colorInput.addEventListener('change', async (e) => {
        const picked = e.target.value;
        colorSwatch.style.backgroundColor = picked;
        this.applyDisciplineColorLocally(targetDiscId, picked);
        try {
          await API.editDiscipline(targetDiscId, { color: picked });
          this.showToast('✓ Culoare chenar salvată!');
        } catch (err) {
          alert(`Eroare la salvarea culorii: ${err.message}`);
        }
      });
    }

    this.renderInspectorBanner(node);
    this._renderInspectorTopActions(node);
    this.renderUserNotesSection(node);

    const formsEl = this._inspEl('inspector-tag-forms', panel);
    if (formsEl) formsEl.innerHTML = '';
    this.renderInspectorTags(node);

    const appsSectionEl = this._inspEl('inspector-apps-section', panel);
    const appFormsEl = this._inspEl('inspector-app-forms', panel);
    if (appFormsEl) appFormsEl.innerHTML = '';
    if (appsSectionEl) {
      appsSectionEl.style.display = 'flex';
      this.renderInspectorApps(node);
    }

    const hwSectionEl = this._inspEl('inspector-hardware-section', panel);
    const hwFormsEl = this._inspEl('inspector-hardware-forms', panel);
    if (hwFormsEl) hwFormsEl.innerHTML = '';
    if (hwSectionEl) {
      hwSectionEl.style.display = 'flex';
      this.renderInspectorHardware(node);
    }

    const descEl = this._inspEl('inspector-general-desc', panel);
    const tabsBarEl = this._inspEl('inspector-tabs-bar', panel);
    const extraPanesEl = this._inspEl('inspector-extra-panes', panel);
    const generalPaneEl = this._inspEl('inspector-tab-general', panel);

    let descHtml = '';
    const extraTabs = [];
    const buildLinkInlineForm = (itemKey, tabId) => `
      <form class="inspector-link-add-form" data-item-key="${this.escapeHtmlAttr(itemKey)}" data-tab-id="${this.escapeHtmlAttr(tabId)}" style="display:none;">
        <input type="text" class="form-input inspector-link-url-input" placeholder="https://..." required>
        <input type="text" class="form-input inspector-link-title-input" placeholder="Titlu (opțional)">
        <button type="submit" class="cmd-btn primary">Adaugă</button>
        <button type="button" class="cmd-btn inspector-link-add-cancel">Anulează</button>
      </form>
    `;

    const isEnInsp = !window.I18N || window.I18N.lang === 'en';
    if (this.currentKind === 'disciplines') {
      const discDesc = (node.summary || '').trim();
      if (discDesc) {
        descHtml = `
          <div class="inspector-section">
            <div class="inspector-section-header-row">
              <div class="inspector-section-title">${isEnInsp ? 'Course Description' : 'Descriere materie'}</div>
              ${this.renderActionsHtml(discDesc, 'summary')}
            </div>
            <div class="inspector-body-block">
              <div class="inspector-body-text md-rendered">${this.renderMarkdown(discDesc)}</div>
            </div>
          </div>
        `;
      }

      const compList = Array.isArray(node.competente_list) ? node.competente_list : [];
      const obList = Array.isArray(node.obiective_list) ? node.obiective_list : [];
      const condList = Array.isArray(node.conditii_hw_sw) ? node.conditii_hw_sw : [];

      extraTabs.push({
        id: 'competente',
        label: `${isEnInsp ? 'Competencies' : 'Competențe'} (${compList.length})`,
        html: `
          <div class="inspector-section">
            <div class="inspector-section-header-row">
              <div class="inspector-section-title">${isEnInsp ? 'Competencies' : 'Competențe'}</div>
              <button type="button" class="inspector-inline-add-btn" data-add-type="competente_list" title="${isEnInsp ? 'Add competency' : 'Adaugă competență'}">+</button>
            </div>
            <form class="inspector-inline-add-form" data-add-type="competente_list" style="display:none;">
              <input type="text" class="form-input inspector-inline-add-input" placeholder="${isEnInsp ? 'Add competency...' : 'Adaugă competență...'}" required>
              <button type="submit" class="cmd-btn primary">${isEnInsp ? 'Add' : 'Adaugă'}</button>
              <button type="button" class="cmd-btn inspector-inline-add-cancel">${isEnInsp ? 'Cancel' : 'Anulează'}</button>
            </form>
            <div class="inspector-cards-list">
              ${compList.map((c, i) => `
                <div class="inspector-card-item">
                  <span class="inspector-card-text md-rendered">${this.renderMarkdown(c)}</span>
                  <div class="inspector-card-inline-actions">
                    ${this.renderActionsHtml(c, 'competenta', i)}
                    <button type="button" class="inspector-item-remove-btn" data-remove-field="competente_list" data-remove-idx="${i}" title="${isEnInsp ? 'Remove competency' : 'Elimină competență'}">✕</button>
                  </div>
                </div>
              `).join('')}
            </div>
          </div>
        `,
      });

      extraTabs.push({
        id: 'obiective',
        label: `${isEnInsp ? 'Objectives' : 'Obiective'} (${obList.length})`,
        html: `
          <div class="inspector-section">
            <div class="inspector-section-header-row">
              <div class="inspector-section-title">${isEnInsp ? 'Specific Objectives' : 'Obiective specifice'}</div>
              <button type="button" class="inspector-inline-add-btn" data-add-type="obiective_list" title="${isEnInsp ? 'Add objective' : 'Adaugă obiectiv'}">+</button>
            </div>
            <form class="inspector-inline-add-form" data-add-type="obiective_list" style="display:none;">
              <input type="text" class="form-input inspector-inline-add-input" placeholder="${isEnInsp ? 'Add specific objective...' : 'Adaugă obiectiv specific...'}" required>
              <button type="submit" class="cmd-btn primary">${isEnInsp ? 'Add' : 'Adaugă'}</button>
              <button type="button" class="cmd-btn inspector-inline-add-cancel">${isEnInsp ? 'Cancel' : 'Anulează'}</button>
            </form>
            <div class="inspector-cards-list">
              ${obList.map((o, i) => `
                <div class="inspector-card-item">
                  <span class="inspector-card-text md-rendered">${this.renderMarkdown(o)}</span>
                  <div class="inspector-card-inline-actions">
                    ${this.renderActionsHtml(o, 'obiectiv', i)}
                    <button type="button" class="inspector-item-remove-btn" data-remove-field="obiective_list" data-remove-idx="${i}" title="${isEnInsp ? 'Remove objective' : 'Elimină obiectiv'}">✕</button>
                  </div>
                </div>
              `).join('')}
            </div>
          </div>
        `,
      });

      extraTabs.push({
        id: 'conditii',
        label: `${isEnInsp ? 'Conditions' : 'Condiții'} (${condList.length})`,
        html: `
          <div class="inspector-section">
            <div class="inspector-section-header-row">
              <div class="inspector-section-title">${isEnInsp ? 'Required Conditions (Software & Hardware)' : 'Condiții necesare (Software &amp; Hardware)'}</div>
              <button type="button" class="inspector-inline-add-btn" data-add-type="conditii_hw_sw" title="${isEnInsp ? 'Add condition' : 'Adaugă condiție'}">+</button>
            </div>
            <form class="inspector-inline-add-form" data-add-type="conditii_hw_sw" style="display:none;">
              <input type="text" class="form-input inspector-inline-add-input" placeholder="${isEnInsp ? 'E.g.: Python 3.11, GPU 8GB...' : 'Ex: Python 3.11, GPU 8GB...'}" required>
              <button type="submit" class="cmd-btn primary">${isEnInsp ? 'Add' : 'Adaugă'}</button>
              <button type="button" class="cmd-btn inspector-inline-add-cancel">${isEnInsp ? 'Cancel' : 'Anulează'}</button>
            </form>
            <div class="inspector-cards-list inspector-cards-inline">
              ${condList.map((hw, i) => `
                <div class="inspector-card-item inspector-hw-chip">
                  <span class="inspector-card-text md-rendered">${this.renderMarkdown(hw)}</span>
                  <div class="inspector-card-inline-actions">
                    ${this.renderActionsHtml(hw, 'conditie', i)}
                    <button type="button" class="inspector-item-remove-btn" data-remove-field="conditii_hw_sw" data-remove-idx="${i}" title="${isEnInsp ? 'Remove condition' : 'Elimină condiție'}">✕</button>
                  </div>
                </div>
              `).join('')}
            </div>
          </div>
        `,
      });

      const kwList = Array.isArray(node.keywords) ? node.keywords : [];
      extraTabs.push({
        id: 'concepte',
        label: `${isEnInsp ? 'Concepts' : 'Concepte'} (${kwList.length})`,
        html: `
          <div class="inspector-section">
            <div class="inspector-section-header-row">
              <div class="inspector-section-title">${isEnInsp ? 'Keywords & Key Concepts' : 'Cuvinte cheie &amp; Concepte esențiale'}</div>
              <button type="button" class="inspector-inline-add-btn" data-add-type="keywords" title="${isEnInsp ? 'Add concept' : 'Adaugă concept'}">+</button>
            </div>
            <form class="inspector-inline-add-form" data-add-type="keywords" style="display:none;">
              <input type="text" class="form-input inspector-inline-add-input" placeholder="${isEnInsp ? 'Add concept / keyword...' : 'Adaugă concept / cuvânt cheie...'}" required>
              <button type="submit" class="cmd-btn primary">${isEnInsp ? 'Add' : 'Adaugă'}</button>
              <button type="button" class="cmd-btn inspector-inline-add-cancel">${isEnInsp ? 'Cancel' : 'Anulează'}</button>
            </form>
            <div class="inspector-keywords-wrap">
              ${kwList.map((kw, i) => `
                <span class="keyword-chip-wrap">
                  <button class="keyword-chip" type="button" data-keyword="${this.escapeHtmlAttr(kw)}" data-remove-idx="${i}" data-disc-title="${this.escapeHtmlAttr(node.title || '')}" title="${isEnInsp ? 'Click: copy and open Gemini · Ctrl+Click: remove concept' : 'Click: copiază și deschide Gemini · Ctrl+Click: elimină concept'}">
                    <svg class="chip-sparkle-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/>
                    </svg>
                    <span>${this.escapeHtmlAttr(kw)}</span>
                  </button>
                </span>
              `).join('')}
            </div>
          </div>
        `,
      });

      const discItems = Array.isArray(node.items) ? node.items : [];
      const bibList = Array.isArray(node.bibliography) ? node.bibliography : [];
      const kindBadges = isEnInsp
        ? { curs: 'Lecture', seminar: 'Seminar', laborator: 'Lab', tema: 'Homework', proiect: 'Project' }
        : { curs: 'Curs', seminar: 'Seminar', laborator: 'Lab', tema: 'Temă', proiect: 'Proiect' };

      const geminiSvg = `
        <svg class="action-icon icon-gemini" width="18" height="18" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M12 2C12 7.52 7.52 12 2 12C7.52 12 12 16.48 12 22C12 16.48 16.48 12 22 12C16.48 12 12 7.52 12 2Z" fill="#7c8cff"/>
          <path d="M19 16C19 17.65 17.65 19 16 19C17.65 19 19 20.35 19 22C19 20.35 20.35 19 22 19C20.35 19 19 17.65 19 16Z" fill="#c084fc" opacity="0.85"/>
        </svg>
      `;
      const pencilSvg = `
        <svg class="action-icon icon-pencil" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 20h9"></path>
          <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
        </svg>
      `;
      const linkBtnSvg = `
        <svg class="action-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path>
          <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path>
        </svg>
      `;

      const activityGroups = isEnInsp
        ? [
            { id: 'cursuri', label: 'Lectures', sectionTitle: 'Lectures', kinds: ['curs'], defaultKind: 'curs' },
            { id: 'seminare', label: 'Seminars', sectionTitle: 'Seminars', kinds: ['seminar'], defaultKind: 'seminar' },
            { id: 'laboratoare', label: 'Labs', sectionTitle: 'Labs', kinds: ['laborator'], defaultKind: 'laborator' },
            { id: 'proiecte', label: 'Projects & Homework', sectionTitle: 'Projects & Homework', kinds: ['proiect', 'tema'], defaultKind: 'proiect' },
          ]
        : [
            { id: 'cursuri', label: 'Cursuri', sectionTitle: 'Cursuri', kinds: ['curs'], defaultKind: 'curs' },
            { id: 'seminare', label: 'Seminare', sectionTitle: 'Seminare', kinds: ['seminar'], defaultKind: 'seminar' },
            { id: 'laboratoare', label: 'Laboratoare', sectionTitle: 'Laboratoare', kinds: ['laborator'], defaultKind: 'laborator' },
            { id: 'proiecte', label: 'Proiecte & Teme', sectionTitle: 'Proiecte & Teme', kinds: ['proiect', 'tema'], defaultKind: 'proiect' },
          ];

      activityGroups.forEach((grp) => {
        const grpItems = discItems.filter((it) => grp.kinds.includes(it.kind));
        extraTabs.push({
          id: grp.id,
          label: `${grp.label} (${grpItems.length})`,
          html: `
            <div class="inspector-section" data-tab-id="${grp.id}">
              <div class="inspector-section-header-row">
                <div class="inspector-section-title">${grp.sectionTitle} (${grpItems.length})</div>
                <button type="button" class="inspector-disc-item-add-toggle" data-target-tab="${grp.id}" title="${isEnInsp ? 'Add' : 'Adaugă'}">+</button>
              </div>
              <form class="inspector-disc-item-add-form" data-target-tab="${grp.id}" data-default-kind="${grp.defaultKind}" style="display:none;">
                <div class="inspector-disc-item-add-row">
                  ${grp.kinds.length > 1 ? `
                  <select class="form-input inspector-di-kind">
                    <option value="proiect">Proiect</option>
                    <option value="tema">Temă</option>
                  </select>` : `<input type="hidden" class="inspector-di-kind" value="${grp.defaultKind}">`}
                  <input type="text" class="form-input inspector-di-title" placeholder="Titlu..." required>
                </div>
                <textarea class="form-input inspector-di-desc" rows="2" placeholder="Conținut sau detalii opționale..."></textarea>
                <div class="inspector-disc-item-add-btns">
                  <button type="submit" class="cmd-btn primary">Adaugă</button>
                  <button type="button" class="cmd-btn inspector-di-cancel">Anulează</button>
                </div>
              </form>
              <div class="inspector-cards-list inspector-dnd-list" data-dnd-type="activity" data-tab-id="${grp.id}">
                ${grpItems.map((it, idx) => {
                  const itHours = it.hours != null ? it.hours : 2;
                  const itProg = Math.max(0, Math.min(100, Number(it.progress || 0)));
                  const itFilesTreeHtml = this._buildFilesTreeHtml(node, {
                    filterItemKey: it.key,
                    showActivityBadge: false,
                    sortMode: 'custom',
                  });
                  const itFilesHtml = itFilesTreeHtml
                    ? `<div class="inspector-activity-files-divider"></div><div class="inspector-activity-files-list inspector-files-list-container" data-tab-id="${grp.id}" data-activity-key="${this.escapeHtmlAttr(it.key)}">${itFilesTreeHtml}</div>`
                    : `<div class="inspector-activity-files-list inspector-files-list-container inspector-activity-files-empty-drop" data-tab-id="${grp.id}" data-activity-key="${this.escapeHtmlAttr(it.key)}"></div>`;
                  const itLinksHtml = this._buildActivityLinksHtml(node, it.key, grp.id);
                  const isExp = node._expandedActivityKeys && node._expandedActivityKeys.has(it.key);
                  return `
                  <div class="inspector-card-item inspector-disc-item-row ${isExp ? 'is-expanded' : ''}" draggable="true" data-tab-id="${grp.id}" data-item-key="${this.escapeHtmlAttr(it.key)}" data-item-kind="${this.escapeHtmlAttr(it.kind)}" data-item-text="${this.escapeHtmlAttr(it.text)}">
                    <span class="inspector-item-kind-badge kind-${this.escapeHtmlAttr(it.kind)}">${this.escapeHtmlAttr(kindBadges[it.kind] || it.kind)} ${idx + 1}</span>
                    <div class="inspector-di-main-col">
                      <div class="inspector-di-top-row">
                        <span class="inspector-card-text md-rendered">${this.renderMarkdown(it.text)}</span>
                        <div class="inspector-card-inline-actions inspector-hover-actions inspector-activity-hover-stack">
                          <div class="inspector-activity-hover-btns">
                            <span class="inspector-actions-group" data-field="activity" data-index="${this.escapeHtmlAttr(it.key)}" data-kind="${this.escapeHtmlAttr(it.kind)}" data-text="${this.escapeHtmlAttr(it.text)}">
                              <button type="button" class="inspector-action-btn inspector-activity-add-file-btn" data-item-key="${this.escapeHtmlAttr(it.key)}" data-target-tab="${grp.id}" title="${isEnInsp ? 'Click: add file · Ctrl+Click: add folder' : 'Click: adaugă fișier · Ctrl+Click: adaugă folder'}">+</button>
                              <button type="button" class="inspector-action-btn inspector-activity-add-link-btn" data-item-key="${this.escapeHtmlAttr(it.key)}" data-target-tab="${grp.id}" title="${isEnInsp ? 'Attach web link' : 'Atașează link web'}">${linkBtnSvg}</button>
                              <button type="button" class="inspector-action-btn inspector-disc-item-edit-btn" title="${isEnInsp ? 'Edit' : 'Editează'}">${pencilSvg}</button>
                              <button type="button" class="inspector-action-btn btn-gemini-prompt" title="${isEnInsp ? 'Copy to clipboard and open Gemini' : 'Copiază în clipboard și deschide Gemini'}">${geminiSvg}</button>
                            </span>
                            <button type="button" class="inspector-disc-item-remove-btn" title="${isEnInsp ? 'Remove' : 'Elimină'}">✕</button>
                          </div>
                          ${this._renderBlueProgressBarHtml(itHours, itProg, true, 'inspector-activity-blue-bar', `data-item-key="${this.escapeHtmlAttr(it.key)}"`)}
                        </div>
                      </div>
                      ${buildLinkInlineForm(it.key, grp.id)}
                      ${itFilesHtml}
                      ${itLinksHtml}
                    </div>
                  </div>
                `;
                }).join('')}
              </div>
            </div>
          `,
        });
      });

      extraTabs.push({
        id: 'bibliografie',
        label: `${isEnInsp ? 'Bibliography' : 'Bibliografie'} (${bibList.length})`,
        html: `
          <div class="inspector-section" data-tab-id="bibliografie">
            <div class="inspector-section-header-row">
              <div class="inspector-section-title">${isEnInsp ? 'Bibliographic Sources' : 'Surse bibliografice'} (${bibList.length})</div>
              <button type="button" class="inspector-bib-add-toggle" title="${isEnInsp ? 'Add bibliographic source' : 'Adaugă sursă bibliografică'}">+</button>
            </div>
            <form class="inspector-bib-add-form" style="display:none;">
              <textarea class="form-input inspector-bib-input" rows="2" placeholder="${isEnInsp ? 'Add bibliographic reference...' : 'Adaugă referință bibliografică...'}" required></textarea>
              <div class="inspector-disc-item-add-btns">
                <button type="submit" class="cmd-btn primary">${isEnInsp ? 'Add' : 'Adaugă'}</button>
                <button type="button" class="cmd-btn inspector-bib-cancel">${isEnInsp ? 'Cancel' : 'Anulează'}</button>
              </div>
            </form>
            <div class="inspector-cards-list inspector-dnd-list" data-dnd-type="bibliography" data-tab-id="bibliografie">
              ${bibList.map((b, idx) => {
                const bibKey = `bibliografie_${idx + 1}`;
                const bibFilesTreeHtml = this._buildFilesTreeHtml(node, {
                  filterItemKey: bibKey,
                  showActivityBadge: false,
                  sortMode: 'custom',
                });
                const bibFilesHtml = bibFilesTreeHtml
                  ? `<div class="inspector-activity-files-divider"></div><div class="inspector-activity-files-list inspector-files-list-container" data-tab-id="bibliografie" data-activity-key="${bibKey}">${bibFilesTreeHtml}</div>`
                  : `<div class="inspector-activity-files-list inspector-files-list-container inspector-activity-files-empty-drop" data-tab-id="bibliografie" data-activity-key="${bibKey}"></div>`;
                const bibLinksHtml = this._buildActivityLinksHtml(node, bibKey, 'bibliografie');
                const isBibExp = node._expandedActivityKeys && node._expandedActivityKeys.has(bibKey);
                return `
                <div class="inspector-card-item inspector-bib-row ${isBibExp ? 'is-expanded' : ''}" draggable="true" data-bib-idx="${idx}" data-item-key="${bibKey}" data-bib-text="${this.escapeHtmlAttr(b)}">
                  <span class="inspector-item-kind-badge kind-bib">${isEnInsp ? 'Source' : 'Sursă'} ${idx + 1}</span>
                  <div class="inspector-di-main-col">
                    <div class="inspector-di-top-row">
                      <span class="inspector-card-text md-rendered">${this.renderMarkdown(b)}</span>
                      <div class="inspector-card-inline-actions inspector-hover-actions">
                        <span class="inspector-actions-group" data-field="bibliography" data-index="${idx}" data-text="${this.escapeHtmlAttr(b)}">
                          <button type="button" class="inspector-action-btn inspector-activity-add-file-btn" data-item-key="${bibKey}" data-target-tab="bibliografie" title="${isEnInsp ? 'Click: add file · Ctrl+Click: add folder' : 'Click: adaugă fișier · Ctrl+Click: adaugă folder'}">+</button>
                          <button type="button" class="inspector-action-btn inspector-activity-add-link-btn" data-item-key="${bibKey}" data-target-tab="bibliografie" title="${isEnInsp ? 'Attach web link' : 'Atașează link web'}">${linkBtnSvg}</button>
                          <button type="button" class="inspector-action-btn inspector-bib-edit-btn" title="${isEnInsp ? 'Edit' : 'Editează'}">${pencilSvg}</button>
                          <button type="button" class="inspector-action-btn btn-gemini-prompt" title="${isEnInsp ? 'Copy to clipboard and open Gemini' : 'Copiază în clipboard și deschide Gemini'}">${geminiSvg}</button>
                        </span>
                        <button type="button" class="inspector-bib-remove-btn" title="${isEnInsp ? 'Remove' : 'Elimină'}">✕</button>
                      </div>
                    </div>
                    ${buildLinkInlineForm(bibKey, 'bibliografie')}
                    ${bibFilesHtml}
                    ${bibLinksHtml}
                  </div>
                </div>
              `;
              }).join('')}
            </div>
          </div>
        `,
      });

      const filesTabInfo = this._buildDisciplineFilesTabHtml(node);
      extraTabs.push({
        id: 'fisiere',
        label: `${isEnInsp ? 'Files' : 'Fișiere'} (${filesTabInfo.count})`,
        html: filesTabInfo.html,
      });

      const connSec = this.buildConnectionsSection(node);
      if (connSec) {
        extraTabs.push({ id: 'conexiuni', label: isEnInsp ? 'Connections' : 'Conexiuni', html: connSec });
      }
    } else if (this.currentKind === 'courses') {
      const subList = Array.isArray(node.subpoints) ? node.subpoints : [];
      const fullDesc = (node.full_text || node.title || '').trim();
      if (fullDesc) {
        descHtml = `
          <div class="inspector-section">
            <div class="inspector-section-header-row">
              <div class="inspector-section-title">${isEnInsp ? 'Content' : 'Conținut'} ${this.escapeHtmlAttr(node.item_label || (isEnInsp ? 'activity' : 'activitate'))}</div>
              ${this.renderActionsHtml(fullDesc, 'summary')}
            </div>
            <div class="inspector-body-block">
              <div class="inspector-body-text md-rendered">${this.renderMarkdown(fullDesc)}</div>
            </div>
          </div>
        `;
      }
      extraTabs.push({
        id: 'subpuncte',
        label: `${isEnInsp ? 'Subpoints' : 'Subpuncte'} (${subList.length})`,
        html: `
          <div class="inspector-section">
            <div class="inspector-section-header-row">
              <div class="inspector-section-title">${isEnInsp ? 'Subpoints' : 'Subpuncte'} (${subList.length})</div>
              <button type="button" class="inspector-inline-add-btn" data-add-type="subpoints" title="${isEnInsp ? 'Add subpoint' : 'Adaugă subpunct'}">+</button>
            </div>
            <form class="inspector-inline-add-form" data-add-type="subpoints" style="display:none;">
              <input type="text" class="form-input inspector-inline-add-input" placeholder="${isEnInsp ? 'Add subpoint...' : 'Adaugă subpunct...'}" required>
              <button type="submit" class="cmd-btn primary">${isEnInsp ? 'Add' : 'Adaugă'}</button>
              <button type="button" class="cmd-btn inspector-inline-add-cancel">${isEnInsp ? 'Cancel' : 'Anulează'}</button>
            </form>
            <div class="inspector-cards-list">
              ${subList.map((sp, i) => `
                <div class="inspector-card-item">
                  <span class="inspector-card-text md-rendered">${this.renderMarkdown(sp)}</span>
                  <div class="inspector-card-inline-actions">
                    ${this.renderActionsHtml(sp, 'subpoint', i)}
                    <button type="button" class="inspector-item-remove-btn" data-remove-field="subpoints" data-remove-idx="${i}" title="${isEnInsp ? 'Remove subpoint' : 'Elimină subpunct'}">✕</button>
                  </div>
                </div>
              `).join('')}
            </div>
          </div>
        `,
      });
      const courseNodeAsDisc = {
        ...node,
        id: node.discipline_id || '',
        files: node.files || {},
        folders: node.folders || [],
      };
      const courseFilesTreeHtml = this._buildFilesTreeHtml(courseNodeAsDisc, {
        filterItemKey: node.item_key,
        showActivityBadge: false,
        sortMode: 'custom',
      });
      const courseFilesCount = (courseFilesTreeHtml.match(/class="inspector-file-list-row"/g) || []).length;
      extraTabs.push({
        id: 'fisiere',
        label: `${isEnInsp ? 'Files' : 'Fișiere'} (${courseFilesCount})`,
        html: `
          <div class="inspector-section inspector-course-files-root" data-disc-id="${this.escapeHtmlAttr(node.discipline_id || '')}" data-item-key="${this.escapeHtmlAttr(node.item_key || '')}">
            <div class="inspector-files-toolbar">
              <div class="inspector-files-toolbar-left">
                <button type="button" class="cmd-btn inspector-course-new-folder-btn" title="${isEnInsp ? 'Create folder for this activity' : 'Creează folder pentru această activitate'}">+ Folder</button>
                <button type="button" class="cmd-btn inspector-course-add-file-btn" title="${isEnInsp ? 'Click: add file · Ctrl+Click: add folder' : 'Click: adaugă fișier · Ctrl+Click: adaugă folder'}">${isEnInsp ? '+ File' : '+ Fișier'}</button>
              </div>
            </div>
            <div class="inspector-files-root-dropzone inspector-files-list-container inspector-course-files-dropzone">
              <div class="inspector-upload-drop-overlay">
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line></svg>
                <span>${isEnInsp ? 'Upload' : 'Încarcă'}</span>
              </div>
              <div class="inspector-files-zone-items inspector-activity-files-list" data-tab-id="fisiere">
                ${courseFilesTreeHtml || '<div class="inspector-files-empty">Niciun fișier asociat acestei activități</div>'}
              </div>
            </div>
          </div>
        `,
      });

      const connSec = this.buildConnectionsSection(node);
      if (connSec) {
        extraTabs.push({ id: 'conexiuni', label: 'Conexiuni', html: connSec });
      }
    } else {
      const desc = (node.summary || node.competente || node.preconditii || '').trim();
      const kwList = Array.isArray(node.keywords) ? node.keywords : [];

      if (desc) {
        descHtml = `
          <div class="inspector-section">
            <div class="inspector-section-header-row">
              <div class="inspector-section-title">Descriere tematică</div>
              ${this.renderActionsHtml(desc, 'summary')}
            </div>
            <div class="inspector-body-block">
              <div class="inspector-body-text md-rendered">${this.renderMarkdown(desc)}</div>
            </div>
          </div>
        `;
      }

      const cleanTitleLow = (node.title || '').replace(/\([^)]*\)/g, '').replace(/[^\w\s]/g, '').trim().toLowerCase();
      const validKwList = kwList.filter((kw) => {
        if (!kw) return false;
        if (kw.toUpperCase() === kw && kw.length <= 6) return true;
        const cLow = kw.replace(/[^\w\s]/g, '').trim().toLowerCase();
        if (!cLow || cLow === cleanTitleLow) return false;
        if (cLow.length > 8 && cleanTitleLow.includes(cLow) && cLow.length >= 0.7 * cleanTitleLow.length) return false;
        return true;
      });

      const discTitle = node.owner_discipline_title || (Array.isArray(node.disciplines) && node.disciplines[0] && node.disciplines[0].title) || '';
      extraTabs.push({
        id: 'concepte',
        label: `${isEnInsp ? 'Concepts' : 'Concepte'} (${validKwList.length})`,
        html: `
          <div class="inspector-section">
            <div class="inspector-section-header-row">
              <div class="inspector-section-title">Cuvinte cheie &amp; Concepte esențiale</div>
              <button type="button" class="inspector-inline-add-btn" data-add-type="keywords" title="Adaugă concept">+</button>
            </div>
            <form class="inspector-inline-add-form" data-add-type="keywords" style="display:none;">
              <input type="text" class="form-input inspector-inline-add-input" placeholder="Adaugă concept / cuvânt cheie..." required>
              <button type="submit" class="cmd-btn primary">Adaugă</button>
              <button type="button" class="cmd-btn inspector-inline-add-cancel">Anulează</button>
            </form>
            <div class="inspector-keywords-wrap">
              ${validKwList.map((kw) => `
                <span class="keyword-chip-wrap">
                  <button class="keyword-chip" type="button" data-keyword="${this.escapeHtmlAttr(kw)}" data-disc-title="${this.escapeHtmlAttr(discTitle)}" title="Click: copiază și deschide Gemini · Ctrl+Click: elimină concept">
                    <svg class="chip-sparkle-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/>
                    </svg>
                    <span>${this.escapeHtmlAttr(kw)}</span>
                  </button>
                </span>
              `).join('')}
            </div>
          </div>
        `,
      });

      const topicRefs = Array.isArray(node.file_refs) ? node.file_refs : [];
      const topicRefsHtml = this._buildTopicFileRefsHtml(topicRefs);
      extraTabs.push({
        id: 'fisiere',
        label: `${isEnInsp ? 'Files' : 'Fișiere'} (${topicRefs.length})`,
        html: `
          <div class="inspector-section inspector-topic-files-root" data-topic-id="${this.escapeHtmlAttr(node.id)}">
            <div class="inspector-section-header-row">
              <div class="inspector-section-title">${isEnInsp ? 'Referenced Files &amp; Folders' : 'Fișiere &amp; Foldere referențiate'} (${topicRefs.length})</div>
              <button type="button" class="inspector-inline-add-btn inspector-topic-ref-add-toggle" title="${isEnInsp ? 'Search and add file or folder from courses' : 'Caută și adaugă fișier sau folder din materii'}">+</button>
            </div>
            <div class="inspector-topic-ref-search-wrap" style="display:none;">
              <input type="text" class="form-input inspector-topic-ref-search-input" placeholder="${isEnInsp ? 'Search files or folders from courses...' : 'Caută fișiere sau foldere din materii...'}">
              <div class="inspector-topic-ref-results"></div>
            </div>
            <div class="inspector-topic-refs-list">
              ${topicRefsHtml || `<div class="inspector-files-empty">${isEnInsp ? 'No files or folders referenced' : 'Niciun fișier sau folder referențiat'}</div>`}
            </div>
          </div>
        `,
      });

      const topicLinks = Array.isArray(node.links) ? node.links : [];
      const topicLinksListHtml = this._buildActivityLinksHtml({ links: { _topic: topicLinks } }, '_topic', 'linkuri');
      extraTabs.push({
        id: 'linkuri',
        label: `${isEnInsp ? 'Links' : 'Linkuri'} (${topicLinks.length})`,
        html: `
          <div class="inspector-section inspector-topic-links-root inspector-di-main-col" data-topic-id="${this.escapeHtmlAttr(node.id)}">
            <div class="inspector-section-header-row">
              <div class="inspector-section-title">${isEnInsp ? 'Web links' : 'Linkuri web'} (${topicLinks.length})</div>
              <button type="button" class="inspector-inline-add-btn inspector-activity-add-link-btn" data-item-key="_topic" data-target-tab="linkuri" title="${isEnInsp ? 'Attach web link' : 'Atașează link web'}">+</button>
            </div>
            ${buildLinkInlineForm('_topic', 'linkuri')}
            ${topicLinksListHtml || `<div class="inspector-files-empty">${isEnInsp ? 'No links attached' : 'Niciun link atașat'}</div>`}
          </div>
        `,
      });

      const connSec = this.buildConnectionsSection(node);
      if (connSec) {
        extraTabs.push({ id: 'conexiuni', label: isEnInsp ? 'Connections' : 'Conexiuni', html: connSec });
      }
    }

    if (descEl) {
      descEl.innerHTML = descHtml;
      descEl.style.display = descHtml ? 'block' : 'none';
      const filesSec = descEl.querySelector('.inspector-files-section');
      if (filesSec && window.attachFileDropTarget) {
        window.attachFileDropTarget(filesSec, node.id, '');
      }
      descEl.querySelectorAll('.inspector-file-add-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (window.pickAndUploadFiles) window.pickAndUploadFiles(node.id, '');
        });
      });
    }

    if (extraPanesEl) {
      extraPanesEl.innerHTML = extraTabs
        .map((t) => `<div class="inspector-tab-pane" data-tab-pane="${t.id}"><div class="inspector-structured">${t.html}</div></div>`)
        .join('');
      extraPanesEl.querySelectorAll('.edge-remove-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const edgeId = btn.getAttribute('data-edge-id');
          if (confirm('Sigur doriți să eliminați această conexiune?')) {
            this.handleRemoveConnection(edgeId);
          }
        });
      });

      const persistFieldList = async (field, newList, tabToKeep) => {
        node[field] = newList;
        const mapped = this._nodeMap.get(node.id);
        if (mapped && mapped !== node) mapped[field] = newList;
        try {
          if (this.currentKind === 'disciplines') {
            await API.editDiscipline(node.id, { [field]: newList });
          } else if (this.currentKind === 'courses') {
            await API.editCourse(node.id, { [field]: newList });
          } else if (this.currentKind === 'topics') {
            await API.editTopic(node.id, { [field]: newList });
          }
          this.showInspector(node, tabToKeep);
          this.showToast('✓ Salvat!');
        } catch (err) {
          alert(`Eroare la salvare: ${err.message}`);
        }
      };

      extraPanesEl.querySelectorAll('.inspector-inline-add-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const sec = btn.closest('.inspector-section');
          const form = sec && sec.querySelector('.inspector-inline-add-form');
          if (form) {
            const show = form.style.display === 'none';
            form.style.display = show ? 'flex' : 'none';
            if (show) {
              const inp = form.querySelector('.inspector-inline-add-input');
              if (inp) inp.focus();
            }
          }
        });
      });

      extraPanesEl.querySelectorAll('.inspector-inline-add-cancel').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const form = btn.closest('.inspector-inline-add-form');
          if (form) {
            form.style.display = 'none';
            const inp = form.querySelector('.inspector-inline-add-input');
            if (inp) inp.value = '';
          }
        });
      });

      extraPanesEl.querySelectorAll('.inspector-inline-add-form').forEach((form) => {
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          e.stopPropagation();
          const field = form.getAttribute('data-add-type');
          const inp = form.querySelector('.inspector-inline-add-input');
          const val = (inp ? inp.value : '').trim();
          if (!field || !val) return;
          const pane = form.closest('.inspector-tab-pane');
          const tabToKeep = pane ? pane.getAttribute('data-tab-pane') : null;
          const curList = Array.isArray(node[field]) ? [...node[field]] : [];
          curList.push(val);
          await persistFieldList(field, curList, tabToKeep);
        });
      });

      extraPanesEl.querySelectorAll('.inspector-item-remove-btn, .keyword-remove-btn').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const field = btn.getAttribute('data-remove-field');
          const idxAttr = btn.getAttribute('data-remove-idx');
          const valAttr = btn.getAttribute('data-remove-value');
          if (!field) return;
          const pane = btn.closest('.inspector-tab-pane');
          const tabToKeep = pane ? pane.getAttribute('data-tab-pane') : null;
          const curList = Array.isArray(node[field]) ? [...node[field]] : [];
          if (idxAttr !== null) {
            const idx = parseInt(idxAttr, 10);
            if (!Number.isNaN(idx) && idx >= 0 && idx < curList.length) {
              curList.splice(idx, 1);
            }
          } else if (valAttr !== null) {
            const idx = curList.indexOf(valAttr);
            if (idx !== -1) curList.splice(idx, 1);
          }
          await persistFieldList(field, curList, tabToKeep);
        });
      });

      // Ore (dublu-click) & Bară albastră interactivă (drag) pe fiecare activitate a materiei
      const syncDisciplineSummaryUI = () => {
        const items = Array.isArray(node.items) ? node.items : [];
        let totH = 0;
        let wProg = 0;
        let sProg = 0;
        items.forEach((it) => {
          const h = it.hours != null ? Number(it.hours) : 2;
          const p = Math.max(0, Math.min(100, Number(it.progress || 0)));
          totH += h;
          wProg += h * p;
          sProg += p;
        });
        const pct = totH > 0 ? Math.round(wProg / totH) : (items.length ? Math.round(sProg / items.length) : 0);
        node.total_hours = Math.round(totH * 100) / 100;
        node.completion_pct = Math.max(0, Math.min(100, pct));

        const topActionsEl = this._inspEl('inspector-pdf-actions', panel);
        const topBar = topActionsEl && topActionsEl.querySelector('.inspector-top-progress-bar');
        if (topBar) {
          const hEl = topBar.querySelector('.blue-progress-hours');
          const pEl = topBar.querySelector('.blue-progress-pct');
          const fillEl = topBar.querySelector('.blue-progress-fill');
          if (hEl) {
            hEl.setAttribute('data-hours', String(node.total_hours));
            hEl.textContent = `${node.total_hours} ore`;
          }
          if (pEl) pEl.textContent = `${node.completion_pct}%`;
          if (fillEl) fillEl.style.width = `${node.completion_pct}%`;
        }
        const card = document.getElementById(`node-${node.id}`);
        if (card) {
          const hb = card.querySelector('.node-hours-badge');
          if (hb) hb.textContent = `${node.total_hours}h`;
          const fill = card.querySelector('.node-progress-fill');
          if (fill) fill.style.width = `${node.completion_pct}%`;
        }
      };

      extraPanesEl.querySelectorAll('.inspector-activity-blue-bar').forEach((barEl) => {
        const key = barEl.getAttribute('data-item-key');
        this._bindBlueProgressBar(barEl, {
          editable: true,
          onProgressPreview: (p) => {
            const itObj = (node.items || []).find((x) => x.key === key);
            if (itObj) itObj.progress = p;
            syncDisciplineSummaryUI();
          },
          onProgressCommit: async (p) => {
            const itObj = (node.items || []).find((x) => x.key === key);
            if (itObj) itObj.progress = p;
            syncDisciplineSummaryUI();
            try {
              await API.editDisciplineItem(node.id, key, { progress: p });
              this.showToast('✓ Progres salvat!');
            } catch (err) {
              alert(`Eroare la salvare: ${err.message}`);
            }
          },
          onHoursCommit: async (val) => {
            const itObj = (node.items || []).find((x) => x.key === key);
            if (itObj) itObj.hours = val;
            syncDisciplineSummaryUI();
            try {
              await API.editDisciplineItem(node.id, key, { hours: val });
              this.showToast('✓ Ore salvate!');
            } catch (err) {
              alert(`Eroare la salvare: ${err.message}`);
            }
          },
        });
      });

      extraPanesEl.querySelectorAll('.inspector-activity-add-file-btn').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const k = btn.getAttribute('data-item-key') || '';
          const tabId = btn.getAttribute('data-target-tab') || 'cursuri';
          if (e.ctrlKey || e.metaKey) {
            const fname = prompt('Nume folder nou:');
            if (!fname || !fname.trim()) return;
            try {
              await API.addDisciplineFolder(node.id, fname.trim(), '', k);
              if (window.reloadExplorerTree) await window.reloadExplorerTree();
              await this.loadKind(this.currentKind, true);
              const fresh = this._nodeMap.get(node.id) || node;
              this.showInspector(fresh, tabId);
              this.showToast('✓ Folder creat!');
            } catch (err) {
              alert(`Eroare: ${err.message}`);
            }
            return;
          }
          if (window.pickAndUploadFiles) window.pickAndUploadFiles(node.id, k);
        });
      });

      extraPanesEl.querySelectorAll('.inspector-disc-item-row, .inspector-bib-row').forEach((row) => {
        const k = row.getAttribute('data-item-key') || '';
        row.addEventListener('click', (e) => {
          if (e.target.closest('button, a, input, select, textarea, .inspector-file-list-row, .inspector-file-folder-header, .inspector-link-list-row, .blue-progress-bar, .inspector-di-edit-box')) return;
          e.stopPropagation();
          if (!node._expandedActivityKeys) node._expandedActivityKeys = new Set();
          const willExpand = !row.classList.contains('is-expanded');
          row.classList.toggle('is-expanded', willExpand);
          if (k) {
            if (willExpand) node._expandedActivityKeys.add(k);
            else node._expandedActivityKeys.delete(k);
          }
        });
      });

      extraPanesEl.querySelectorAll('.inspector-disc-item-row, .inspector-bib-row').forEach((row) => {
        const k = row.getAttribute('data-item-key') || '';
        if (k && window.attachFileDropTarget) {
          window.attachFileDropTarget(row, node.id, k);
        }
      });

      if (this.currentKind === 'courses') {
        const cRoot = extraPanesEl.querySelector('.inspector-course-files-root');
        if (cRoot) {
          const did = cRoot.getAttribute('data-disc-id') || '';
          const ik = cRoot.getAttribute('data-item-key') || '';
          const refreshCourseTab = async () => {
            if (window.reloadExplorerTree) await window.reloadExplorerTree();
            await this.loadKind(this.currentKind, true);
            const fresh = this._nodeMap.get(node.id) || node;
            this.showInspector(fresh, 'fisiere');
          };
          const cAddFileBtn = cRoot.querySelector('.inspector-course-add-file-btn');
          if (cAddFileBtn) {
            cAddFileBtn.addEventListener('click', async (e) => {
              e.stopPropagation();
              if (e.ctrlKey || e.metaKey) {
                const fname = prompt('Nume folder nou:');
                if (!fname || !fname.trim()) return;
                await API.addDisciplineFolder(did, fname.trim(), '', ik);
                await refreshCourseTab();
                this.showToast('✓ Folder creat!');
                return;
              }
              if (window.pickAndUploadFiles) window.pickAndUploadFiles(did, ik, '');
            });
          }
          const cNewFldBtn = cRoot.querySelector('.inspector-course-new-folder-btn');
          if (cNewFldBtn) {
            cNewFldBtn.addEventListener('click', async (e) => {
              e.stopPropagation();
              const fname = prompt('Nume folder nou:');
              if (!fname || !fname.trim()) return;
              await API.addDisciplineFolder(did, fname.trim(), '', ik);
              await refreshCourseTab();
              this.showToast('✓ Folder creat!');
            });
          }
          const cDropZone = cRoot.querySelector('.inspector-course-files-dropzone');
          if (cDropZone && window.attachFileDropTarget) {
            window.attachFileDropTarget(cDropZone, did, ik);
          }
          const cListEl = cRoot.querySelector('.inspector-activity-files-list');
          if (cListEl) {
            this._bindFileAndFolderItemEvents(cListEl, { ...node, id: did }, refreshCourseTab, { enableDnd: true });
          }
        }
      } else if (this.currentKind === 'topics') {
        this._bindTopicFileRefsTabEvents(extraPanesEl, node);
        this._bindActivityLinksEvents(extraPanesEl, node);
      } else {
        extraPanesEl.querySelectorAll('.inspector-activity-files-list').forEach((actFilesEl) => {
          const tabId = actFilesEl.getAttribute('data-tab-id') || 'cursuri';
          const refreshActFiles = async () => {
            if (window.reloadExplorerTree) await window.reloadExplorerTree();
            await this.loadKind(this.currentKind, true);
            const fresh = this._nodeMap.get(node.id) || node;
            if (node._expandedActivityKeys) fresh._expandedActivityKeys = node._expandedActivityKeys;
            this.showInspector(fresh, tabId);
          };
          this._bindFileAndFolderItemEvents(actFilesEl, node, refreshActFiles, { enableDnd: true });
        });
        this._bindActivityLinksEvents(extraPanesEl, node);
      }

      // Taburi Cursuri / Seminare / Laboratoare / Proiecte & Teme
      extraPanesEl.querySelectorAll('.inspector-disc-item-add-toggle').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const sec = btn.closest('.inspector-section');
          const form = sec && sec.querySelector('.inspector-disc-item-add-form');
          if (form) {
            const show = form.style.display === 'none';
            form.style.display = show ? 'flex' : 'none';
            if (show) {
              const inp = form.querySelector('.inspector-di-title');
              if (inp) inp.focus();
            }
          }
        });
      });
      extraPanesEl.querySelectorAll('.inspector-di-cancel').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const form = btn.closest('.inspector-disc-item-add-form');
          if (form) form.style.display = 'none';
        });
      });
      extraPanesEl.querySelectorAll('.inspector-disc-item-add-form').forEach((form) => {
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          e.stopPropagation();
          const tabId = form.getAttribute('data-target-tab') || 'cursuri';
          const kind = form.querySelector('.inspector-di-kind')?.value || form.getAttribute('data-default-kind') || 'curs';
          const title = (form.querySelector('.inspector-di-title')?.value || '').trim();
          const description = form.querySelector('.inspector-di-desc')?.value || '';
          if (!title) return;
          try {
            const res = await API.addManualItem({ discipline_id: node.id, kind, title, description });
            if (res && res.item) {
              node.items = Array.isArray(node.items) ? [...node.items, res.item] : [res.item];
            }
            if (window.reloadExplorerTree) await window.reloadExplorerTree();
            await this.loadKind(this.currentKind, true);
            const fresh = this._nodeMap.get(node.id) || node;
            if (node._expandedActivityKeys) fresh._expandedActivityKeys = node._expandedActivityKeys;
            this.showInspector(fresh, tabId);
            this.showToast('✓ Activitate adăugată!');
          } catch (err) {
            alert(`Eroare la adăugarea activității: ${err.message}`);
          }
        });
      });

      extraPanesEl.querySelectorAll('.inspector-disc-item-remove-btn').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const row = btn.closest('.inspector-disc-item-row');
          const key = row ? row.getAttribute('data-item-key') : '';
          const tabId = (row && row.getAttribute('data-tab-id')) || 'cursuri';
          if (!key || !confirm('Sigur doriți să eliminați această activitate?')) return;
          try {
            await API.deleteManualItem(node.id, key);
            node.items = (Array.isArray(node.items) ? node.items : []).filter((it) => it.key !== key);
            if (window.reloadExplorerTree) await window.reloadExplorerTree();
            await this.loadKind(this.currentKind, true);
            const fresh = this._nodeMap.get(node.id) || node;
            if (node._expandedActivityKeys) fresh._expandedActivityKeys = node._expandedActivityKeys;
            this.showInspector(fresh, tabId);
            this.showToast('✓ Activitate eliminată!');
          } catch (err) {
            alert(`Eroare la eliminare: ${err.message}`);
          }
        });
      });

      extraPanesEl.querySelectorAll('.inspector-disc-item-edit-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const row = btn.closest('.inspector-disc-item-row');
          if (!row || row.querySelector('.inspector-di-edit-box')) return;
          const tabId = row.getAttribute('data-tab-id') || 'cursuri';
          const key = row.getAttribute('data-item-key') || '';
          const curKind = row.getAttribute('data-item-kind') || 'curs';
          const curText = row.getAttribute('data-item-text') || '';
          row.setAttribute('draggable', 'false');
          row.innerHTML = `
            <div class="inspector-di-edit-box">
              <textarea class="form-input inspector-di-edit-text" rows="3"></textarea>
              <div class="inspector-disc-item-add-btns">
                <button type="button" class="cmd-btn primary inspector-di-edit-save">Salvează</button>
                <button type="button" class="cmd-btn inspector-di-edit-cancel">Anulează</button>
              </div>
            </div>
          `;
          const ta = row.querySelector('.inspector-di-edit-text');
          if (ta) {
            ta.value = curText;
            ta.focus();
          }
          row.querySelector('.inspector-di-edit-cancel').addEventListener('click', (ev) => {
            ev.stopPropagation();
            this.showInspector(node, tabId);
          });
          row.querySelector('.inspector-di-edit-save').addEventListener('click', async (ev) => {
            ev.stopPropagation();
            const newText = (row.querySelector('.inspector-di-edit-text')?.value || '').trim();
            if (!newText) return;
            try {
              await API.editDisciplineItem(node.id, key, { kind: curKind, text: newText });
              if (window.reloadExplorerTree) await window.reloadExplorerTree();
              await this.loadKind(this.currentKind, true);
              const fresh = this._nodeMap.get(node.id) || node;
              this.showInspector(fresh, tabId);
              this.showToast('✓ Activitate salvată!');
            } catch (err) {
              alert(`Eroare la salvare: ${err.message}`);
            }
          });
        });
      });

      // Tab Bibliografie
      const bibToggle = extraPanesEl.querySelector('.inspector-bib-add-toggle');
      const bibForm = extraPanesEl.querySelector('.inspector-bib-add-form');
      const bibCancel = extraPanesEl.querySelector('.inspector-bib-cancel');
      if (bibToggle && bibForm) {
        bibToggle.addEventListener('click', (e) => {
          e.stopPropagation();
          const show = bibForm.style.display === 'none';
          bibForm.style.display = show ? 'flex' : 'none';
          if (show) {
            const inp = bibForm.querySelector('.inspector-bib-input');
            if (inp) inp.focus();
          }
        });
      }
      if (bibCancel && bibForm) {
        bibCancel.addEventListener('click', (e) => {
          e.stopPropagation();
          bibForm.style.display = 'none';
        });
      }
      if (bibForm) {
        bibForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          e.stopPropagation();
          const val = (bibForm.querySelector('.inspector-bib-input')?.value || '').trim();
          if (!val) return;
          const nextBib = [...(Array.isArray(node.bibliography) ? node.bibliography : []), val];
          try {
            await API.updateDisciplineBibliography(node.id, nextBib);
            if (window.reloadExplorerTree) await window.reloadExplorerTree();
            await this.loadKind(this.currentKind, true);
            const fresh = this._nodeMap.get(node.id) || node;
            this.showInspector(fresh, 'bibliografie');
            this.showToast('✓ Sursă bibliografică adăugată!');
          } catch (err) {
            alert(`Eroare la salvare: ${err.message}`);
          }
        });
      }

      extraPanesEl.querySelectorAll('.inspector-bib-remove-btn').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const row = btn.closest('.inspector-bib-row');
          const idx = parseInt(row ? row.getAttribute('data-bib-idx') : '-1', 10);
          if (Number.isNaN(idx) || idx < 0 || !confirm('Sigur doriți să eliminați această sursă bibliografică?')) return;
          const curBib = Array.isArray(node.bibliography) ? [...node.bibliography] : [];
          curBib.splice(idx, 1);
          try {
            await API.updateDisciplineBibliography(node.id, curBib);
            if (window.reloadExplorerTree) await window.reloadExplorerTree();
            await this.loadKind(this.currentKind, true);
            const fresh = this._nodeMap.get(node.id) || node;
            this.showInspector(fresh, 'bibliografie');
            this.showToast('✓ Sursă eliminată!');
          } catch (err) {
            alert(`Eroare la eliminare: ${err.message}`);
          }
        });
      });

      extraPanesEl.querySelectorAll('.inspector-bib-edit-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const row = btn.closest('.inspector-bib-row');
          if (!row || row.querySelector('.inspector-di-edit-box')) return;
          const idx = parseInt(row.getAttribute('data-bib-idx') || '-1', 10);
          const curText = row.getAttribute('data-bib-text') || '';
          row.setAttribute('draggable', 'false');
          row.innerHTML = `
            <div class="inspector-di-edit-box">
              <textarea class="form-input inspector-di-edit-text" rows="2"></textarea>
              <div class="inspector-disc-item-add-btns">
                <button type="button" class="cmd-btn primary inspector-di-edit-save">Salvează</button>
                <button type="button" class="cmd-btn inspector-di-edit-cancel">Anulează</button>
              </div>
            </div>
          `;
          const ta = row.querySelector('.inspector-di-edit-text');
          if (ta) {
            ta.value = curText;
            ta.focus();
          }
          row.querySelector('.inspector-di-edit-cancel').addEventListener('click', (ev) => {
            ev.stopPropagation();
            this.showInspector(node, 'bibliografie');
          });
          row.querySelector('.inspector-di-edit-save').addEventListener('click', async (ev) => {
            ev.stopPropagation();
            const newText = (row.querySelector('.inspector-di-edit-text')?.value || '').trim();
            if (!newText || idx < 0) return;
            const curBib = Array.isArray(node.bibliography) ? [...node.bibliography] : [];
            curBib[idx] = newText;
            try {
              await API.updateDisciplineBibliography(node.id, curBib);
              if (window.reloadExplorerTree) await window.reloadExplorerTree();
              await this.loadKind(this.currentKind, true);
              const fresh = this._nodeMap.get(node.id) || node;
              this.showInspector(fresh, 'bibliografie');
              this.showToast('✓ Sursă salvată!');
            } catch (err) {
              alert(`Eroare la salvare: ${err.message}`);
            }
          });
        });
      });

      // Drag and drop reordonare pentru activități și bibliografie
      extraPanesEl.querySelectorAll('.inspector-dnd-list').forEach((listEl) => {
        let dragSrcRow = null;
        const dndType = listEl.getAttribute('data-dnd-type');
        const tabId = listEl.getAttribute('data-tab-id') || 'cursuri';

        listEl.querySelectorAll('.inspector-card-item[draggable="true"]').forEach((row) => {
          row.addEventListener('dragstart', (e) => {
            if (row.getAttribute('draggable') !== 'true') {
              e.preventDefault();
              return;
            }
            dragSrcRow = row;
            row.classList.add('is-dragging-card');
            if (e.dataTransfer) {
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', row.getAttribute('data-item-key') || row.getAttribute('data-bib-idx') || '');
            }
          });
          row.addEventListener('dragend', () => {
            row.classList.remove('is-dragging-card');
            listEl.querySelectorAll('.drag-over-card').forEach((x) => x.classList.remove('drag-over-card'));
            dragSrcRow = null;
          });
          row.addEventListener('dragover', (e) => {
            if (!dragSrcRow || dragSrcRow === row) return;
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
            listEl.querySelectorAll('.drag-over-card').forEach((x) => x.classList.remove('drag-over-card'));
            row.classList.add('drag-over-card');
          });
          row.addEventListener('dragleave', () => {
            row.classList.remove('drag-over-card');
          });
          row.addEventListener('drop', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            row.classList.remove('drag-over-card');
            if (!dragSrcRow || dragSrcRow === row) return;

            const rows = Array.from(listEl.children);
            const srcIdx = rows.indexOf(dragSrcRow);
            const dstIdx = rows.indexOf(row);
            if (srcIdx === -1 || dstIdx === -1) return;
            if (srcIdx < dstIdx) {
              listEl.insertBefore(dragSrcRow, row.nextSibling);
            } else {
              listEl.insertBefore(dragSrcRow, row);
            }

            try {
              if (dndType === 'activity') {
                const orderedKeys = Array.from(listEl.querySelectorAll('.inspector-disc-item-row'))
                  .map((r) => r.getAttribute('data-item-key'))
                  .filter(Boolean);
                await API.reorderDisciplineItems(node.id, orderedKeys);
              } else if (dndType === 'bibliography') {
                const newRows = Array.from(listEl.querySelectorAll('.inspector-bib-row'));
                const newBib = [];
                const oldToNew = {};
                newRows.forEach((r, newI) => {
                  const oldI = parseInt(r.getAttribute('data-bib-idx') || '-1', 10);
                  const txt = r.getAttribute('data-bib-text') || '';
                  newBib.push(txt);
                  if (oldI >= 0) oldToNew[oldI] = newI;
                });
                await API.updateDisciplineBibliography(node.id, newBib, oldToNew);
              }
              if (window.reloadExplorerTree) await window.reloadExplorerTree();
              await this.loadKind(this.currentKind, true);
              const fresh = this._nodeMap.get(node.id) || node;
              this.showInspector(fresh, tabId);
              this.showToast('✓ Ordine actualizată!');
            } catch (err) {
              alert(`Eroare la reordonare: ${err.message}`);
            }
          });
        });
      });
    }

    if (this.currentKind === 'disciplines') {
      this._bindDisciplineFilesTabEvents(extraPanesEl, node);
    }

    const rawTabs = [{ id: 'general', label: 'General' }, ...extraTabs];
    const tabPrefs = this._getNodeTabPrefs(node.id);
    const orderIdx = (id) => {
      const i = tabPrefs.order.indexOf(id);
      return i === -1 ? 9999 : i;
    };
    const orderedTabs = [...rawTabs].sort((a, b) => orderIdx(a.id) - orderIdx(b.id));
    const hiddenSet = new Set(tabPrefs.hidden);
    const visibleTabs = orderedTabs.filter((t) => !hiddenSet.has(t.id));
    const hiddenTabs = orderedTabs.filter((t) => hiddenSet.has(t.id));

    let activeTabId = preserveTabId && visibleTabs.some((t) => t.id === preserveTabId)
      ? preserveTabId
      : (visibleTabs[0] ? visibleTabs[0].id : '');

    if (generalPaneEl) generalPaneEl.classList.toggle('active', activeTabId === 'general');
    if (extraPanesEl) {
      extraPanesEl.querySelectorAll('.inspector-tab-pane').forEach((pane) => {
        pane.classList.toggle('active', pane.getAttribute('data-tab-pane') === activeTabId);
      });
    }

    if (tabsBarEl) {
      const isEnTab = !window.I18N || window.I18N.lang === 'en';
      const tabTip = isEnTab
        ? 'Click: open · Drag: reorder · Ctrl+Click: hide tab'
        : 'Click: deschide · Trage: reordonează · Ctrl+Click: ascunde tab';
      const btnsHtml = visibleTabs
        .map((t) => `<button type="button" class="inspector-tab-btn ${t.id === activeTabId ? 'active' : ''}" draggable="true" data-tab="${t.id}" title="${tabTip}">${this.escapeHtmlAttr(t.label)}</button>`)
        .join('');
      const addTabHtml = hiddenTabs.length > 0
        ? `<div class="inspector-tab-add-wrap">
             <button type="button" class="inspector-tab-add-btn" title="${isEnTab ? 'Restore hidden tabs' : 'Readaugă taburi ascunse'}">+</button>
             <div class="inspector-tab-add-menu">
               ${hiddenTabs.map((t) => `<button type="button" class="inspector-tab-restore-item" data-restore-tab="${t.id}">${this.escapeHtmlAttr(t.label)}</button>`).join('')}
             </div>
           </div>`
        : '';
      tabsBarEl.innerHTML = btnsHtml + addTabHtml;

      let draggedTabBtn = null;
      tabsBarEl.querySelectorAll('.inspector-tab-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const tid = btn.getAttribute('data-tab');
          if (e.ctrlKey || e.metaKey) {
            const nextPrefs = this._getNodeTabPrefs(node.id);
            if (!nextPrefs.hidden.includes(tid)) nextPrefs.hidden.push(tid);
            this._saveNodeTabPrefs(node.id, nextPrefs);
            const fallback = visibleTabs.find((t) => t.id !== tid);
            this.showInspector(node, activeTabId === tid ? (fallback ? fallback.id : '') : activeTabId);
            return;
          }
          activeTabId = tid;
          tabsBarEl.querySelectorAll('.inspector-tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
          if (bodyEl) {
            bodyEl.querySelectorAll('.inspector-tab-pane').forEach((pane) => {
              pane.classList.toggle('active', pane.getAttribute('data-tab-pane') === tid);
            });
            bodyEl.scrollTop = 0;
          }
        });

        btn.addEventListener('dragstart', (e) => {
          e.stopPropagation();
          draggedTabBtn = btn;
          btn.classList.add('is-dragging-tab');
          if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', btn.getAttribute('data-tab') || '');
          }
        });
        btn.addEventListener('dragend', () => {
          draggedTabBtn = null;
          tabsBarEl.querySelectorAll('.inspector-tab-btn').forEach((b) => b.classList.remove('is-dragging-tab', 'drag-over-tab'));
        });
        btn.addEventListener('dragover', (e) => {
          if (!draggedTabBtn || draggedTabBtn === btn) return;
          e.preventDefault();
          tabsBarEl.querySelectorAll('.drag-over-tab').forEach((b) => b.classList.remove('drag-over-tab'));
          btn.classList.add('drag-over-tab');
        });
        btn.addEventListener('drop', (e) => {
          if (!draggedTabBtn || draggedTabBtn === btn) return;
          e.preventDefault();
          e.stopPropagation();
          btn.classList.remove('drag-over-tab');
          const allBtns = Array.from(tabsBarEl.querySelectorAll('.inspector-tab-btn'));
          if (allBtns.indexOf(draggedTabBtn) < allBtns.indexOf(btn)) {
            tabsBarEl.insertBefore(draggedTabBtn, btn.nextSibling);
          } else {
            tabsBarEl.insertBefore(draggedTabBtn, btn);
          }
          const newVisibleOrder = Array.from(tabsBarEl.querySelectorAll('.inspector-tab-btn')).map((b) => b.getAttribute('data-tab'));
          const nextPrefs = this._getNodeTabPrefs(node.id);
          const curSet = new Set([...newVisibleOrder, ...hiddenTabs.map((t) => t.id)]);
          const preservedAbsent = (nextPrefs.order || []).filter((id) => !curSet.has(id));
          nextPrefs.order = [...newVisibleOrder, ...hiddenTabs.map((t) => t.id), ...preservedAbsent];
          this._saveNodeTabPrefs(node.id, nextPrefs);
        });
      });

      const addTabBtn = tabsBarEl.querySelector('.inspector-tab-add-btn');
      const addTabMenu = tabsBarEl.querySelector('.inspector-tab-add-menu');
      if (addTabBtn && addTabMenu) {
        addTabBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          addTabMenu.classList.toggle('open');
        });
        addTabMenu.querySelectorAll('.inspector-tab-restore-item').forEach((itemBtn) => {
          itemBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const rTab = itemBtn.getAttribute('data-restore-tab');
            const nextPrefs = this._getNodeTabPrefs(node.id);
            nextPrefs.hidden = nextPrefs.hidden.filter((x) => x !== rTab);
            this._saveNodeTabPrefs(node.id, nextPrefs);
            this.showInspector(node, rTab);
          });
        });
      }
    }

    if (bodyEl) bodyEl.style.display = 'block';
    panel.classList.add('open');
  }

  async addMapNote() {
    const vpW = this.viewport ? this.viewport.clientWidth : 1000;
    const vpH = this.viewport ? this.viewport.clientHeight : 700;
    const cx = Math.round((vpW / 2 - this.x) / this.scale - 120);
    const cy = Math.round((vpH / 2 - this.y) / this.scale - 110);
    const note = {
      id: `note_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      kind: this.currentKind,
      x: cx,
      y: cy,
      w: 240,
      h: 220,
      text: '',
      color: '#fde68a',
    };
    this.mapNotes = Array.isArray(this.mapNotes) ? this.mapNotes : [];
    this.mapNotes.push(note);
    this.renderMapNotes(note.id);
    await this._saveMapNote(note);
  }

  async _saveMapNote(note) {
    if (!note) return;
    if (this.activeCanvas) {
      this.activeCanvas.notes = [...(this.mapNotes || [])];
      await this.saveActiveCanvas();
      return;
    }
    try {
      const res = await API.saveMapNote({ ...note, kind: this.currentKind });
      if (res && res.note) {
        const idx = (this.mapNotes || []).findIndex((n) => n.id === note.id);
        if (idx >= 0) this.mapNotes[idx] = res.note;
      }
    } catch (err) {
      console.warn('Eroare la salvarea notiței:', err);
    }
  }

  async _deleteMapNote(noteId) {
    this.mapNotes = (this.mapNotes || []).filter((n) => n.id !== noteId);
    this.renderMapNotes();
    if (this.activeCanvas) {
      this.activeCanvas.notes = [...this.mapNotes];
      await this.saveActiveCanvas();
      return;
    }
    try {
      await API.deleteMapNote(this.currentKind, noteId);
    } catch (err) {
      console.warn('Eroare la ștergerea notiței:', err);
    }
  }

  renderMapNotes(autoEditId = null) {
    const layer = document.getElementById('map-notes-layer');
    if (!layer) return;
    layer.innerHTML = '';

    const noteColors = [
      { c: '#fde68a', label: 'Galben' },
      { c: '#fed7aa', label: 'Piersică' },
      { c: '#fbcfe8', label: 'Roz' },
      { c: '#bfdbfe', label: 'Albastru' },
      { c: '#bbf7d0', label: 'Verde' },
    ];

    (this.mapNotes || []).forEach((note) => {
      const el = document.createElement('div');
      el.className = 'map-note';
      el.id = `map-note-${note.id}`;
      el.style.transform = `translate3d(${note.x}px, ${note.y}px, 0)`;
      el.style.width = `${note.w || 240}px`;
      el.style.height = `${note.h || 220}px`;
      el.style.backgroundColor = note.color || '#fde68a';

      const isEnNote = !window.I18N || window.I18N.lang === 'en';
      const isEditing = autoEditId === note.id;
      const bodyHtml = isEditing
        ? `<textarea class="map-note-textarea" placeholder="${isEnNote ? 'Write Markdown note...' : 'Scrie notiță Markdown...'}">${this.escapeHtmlAttr(note.text || '')}</textarea>`
        : `<div class="map-note-content md-rendered">${(note.text || '').trim() ? this.renderMarkdown(note.text) : `<span class="map-note-placeholder">${isEnNote ? 'Double-click to write...' : 'Dublu-click pentru a scrie...'}</span>`}</div>`;

      el.innerHTML = `
        <div class="map-note-tape"></div>
        <div class="map-note-header" title="${isEnNote ? 'Drag to move note' : 'Trage pentru a muta notița'}">
          <div class="map-note-header-spacer"></div>
          <div class="map-note-controls">
            <button type="button" class="map-note-btn map-note-edit-btn" title="${isEditing ? 'Salvează și previzualizează' : 'Editează Markdown'}">
              ${isEditing
                ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>'
                : '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>'
              }
            </button>
            <div class="map-note-menu-wrap">
              <button type="button" class="map-note-btn map-note-menu-btn" title="Opțiuni notiță">⋮</button>
              <div class="map-note-menu">
                <div class="map-note-colors-row">
                  ${noteColors.map((nc) => `<button type="button" class="map-note-color-dot ${note.color === nc.c ? 'active' : ''}" data-color="${nc.c}" style="background:${nc.c};" title="${nc.label}"></button>`).join('')}
                </div>
                <button type="button" class="map-note-delete-action">${isEnNote ? 'Delete note' : 'Șterge notița'}</button>
              </div>
            </div>
          </div>
        </div>
        <div class="map-note-body">${bodyHtml}</div>
        <div class="map-note-resize-b" title="Redimensionează înălțimea"></div>
        <div class="map-note-resize-br" title="Redimensionează"></div>
      `;

      // Drag notiță din header
      const headerEl = el.querySelector('.map-note-header');
      if (headerEl) {
        headerEl.addEventListener('mousedown', (e) => {
          if (e.button !== 0 || e.target.closest('button, .map-note-menu')) return;
          e.stopPropagation();
          e.preventDefault();
          this._draggingMapNote = {
            note,
            el,
            startMouseX: e.clientX,
            startMouseY: e.clientY,
            origX: note.x,
            origY: note.y,
          };
          el.classList.add('is-moving');
        });
      }

      // Redimensionare (colț dreapta-jos & margine jos)
      const resBr = el.querySelector('.map-note-resize-br');
      const resB = el.querySelector('.map-note-resize-b');
      [
        { handle: resBr, mode: 'br' },
        { handle: resB, mode: 'b' },
      ].forEach(({ handle, mode }) => {
        if (!handle) return;
        handle.addEventListener('mousedown', (e) => {
          if (e.button !== 0) return;
          e.stopPropagation();
          e.preventDefault();
          this._resizingMapNote = {
            note,
            el,
            mode,
            startMouseX: e.clientX,
            startMouseY: e.clientY,
            origW: note.w || 240,
            origH: note.h || 220,
          };
          el.classList.add('is-resizing');
        });
      });

      // Comutare Edit / Preview
      const editBtn = el.querySelector('.map-note-edit-btn');
      if (editBtn) {
        editBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const ta = el.querySelector('.map-note-textarea');
          if (ta) {
            note.text = ta.value;
            this.renderMapNotes();
            await this._saveMapNote(note);
          } else {
            this.renderMapNotes(note.id);
          }
        });
      }

      // Meniu ⋮ (culoare & ștergere)
      const menuBtn = el.querySelector('.map-note-menu-btn');
      const menuEl = el.querySelector('.map-note-menu');
      if (menuBtn && menuEl) {
        menuBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const willOpen = !menuEl.classList.contains('open');
          document.querySelectorAll('.map-note-menu.open').forEach((m) => m.classList.remove('open'));
          if (willOpen) menuEl.classList.add('open');
        });
      }

      el.querySelectorAll('.map-note-color-dot').forEach((dot) => {
        dot.addEventListener('click', async (e) => {
          e.stopPropagation();
          const col = dot.getAttribute('data-color');
          if (col) {
            note.color = col;
            el.style.backgroundColor = col;
            if (menuEl) menuEl.classList.remove('open');
            await this._saveMapNote(note);
          }
        });
      });

      const delBtn = el.querySelector('.map-note-delete-action');
      if (delBtn) {
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this._deleteMapNote(note.id);
        });
      }

      // Editare / checkbox-uri în body
      const bodyEl = el.querySelector('.map-note-body');
      if (isEditing) {
        const ta = el.querySelector('.map-note-textarea');
        if (ta) {
          setTimeout(() => {
            ta.focus();
            ta.setSelectionRange(ta.value.length, ta.value.length);
          }, 10);
          ta.addEventListener('mousedown', (e) => e.stopPropagation());
          ta.addEventListener('keydown', async (e) => {
            if (typeof SettingsModal !== 'undefined' ? SettingsModal.matchesShortcut(e, 'save_note') : (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
              e.preventDefault();
              note.text = ta.value;
              this.renderMapNotes();
              await this._saveMapNote(note);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              this.renderMapNotes();
            }
          });
          ta.addEventListener('blur', async () => {
            if (ta.value !== note.text) {
              note.text = ta.value;
              await this._saveMapNote(note);
            }
          });
        }
      } else if (bodyEl) {
        bodyEl.addEventListener('dblclick', (e) => {
          if (e.target.closest('.md-checkbox')) return;
          e.stopPropagation();
          this.renderMapNotes(note.id);
        });
        bodyEl.querySelectorAll('.md-checkbox').forEach((cb) => {
          cb.addEventListener('mousedown', (e) => e.stopPropagation());
          cb.addEventListener('change', async (e) => {
            e.stopPropagation();
            const targetIdx = parseInt(cb.getAttribute('data-task-idx') || '-1', 10);
            if (targetIdx < 0) return;
            let curIdx = 0;
            note.text = (note.text || '').replace(/^(\s*(?:[-*+]\s+)?\[)([ xX])(\]\s+.+)$/gm, (m, pre, _st, post) => {
              if (curIdx++ === targetIdx) {
                return `${pre}${cb.checked ? 'x' : ' '}${post}`;
              }
              return m;
            });
            this.renderMapNotes();
            await this._saveMapNote(note);
          });
        });
      }

      layer.appendChild(el);
    });
  }

  toggleDrawGroupMode(forceVal = null) {
    this.isDrawingGroupMode = forceVal !== null ? Boolean(forceVal) : !this.isDrawingGroupMode;
    document.body.classList.toggle('is-drawing-group', this.isDrawingGroupMode);
    const btn = document.getElementById('btn-add-map-group');
    if (btn) btn.classList.toggle('active', this.isDrawingGroupMode);
    if (this.isDrawingGroupMode) {
      this.showToast('Trage pe hartă pentru a desena un chenar de grupare (Esc pentru anulare)');
    }
  }

  async _saveMapGroup(group) {
    if (!group) return;
    if (this.activeCanvas) {
      this.activeCanvas.groups = [...(this.mapGroups || [])];
      await this.saveActiveCanvas();
      return;
    }
    try {
      const res = await API.saveMapGroup({ ...group, kind: this.currentKind });
      if (res && res.group) {
        const idx = (this.mapGroups || []).findIndex((g) => g.id === group.id);
        if (idx >= 0) this.mapGroups[idx] = res.group;
      }
    } catch (err) {
      console.warn('Eroare la salvarea grupului:', err);
    }
  }

  async _deleteMapGroup(groupId) {
    this.mapGroups = (this.mapGroups || []).filter((g) => g.id !== groupId);
    this.renderMapGroups();
    if (this.activeCanvas) {
      this.activeCanvas.groups = [...this.mapGroups];
      await this.saveActiveCanvas();
      return;
    }
    try {
      await API.deleteMapGroup(this.currentKind, groupId);
    } catch (err) {
      console.warn('Eroare la ștergerea grupului:', err);
    }
  }

  _hexToRgba(hex, alpha) {
    const clean = String(hex || '#3b82f6').replace('#', '');
    if (clean.length !== 6) return `rgba(59, 130, 246, ${alpha})`;
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  renderMapGroups(autoEditId = null) {
    const layer = document.getElementById('map-groups-layer');
    if (!layer) return;
    layer.innerHTML = '';

    const groupColors = [
      { c: '#3b82f6', label: 'Albastru' },
      { c: '#8b5cf6', label: 'Mov' },
      { c: '#10b981', label: 'Verde' },
      { c: '#f59e0b', label: 'Portocaliu' },
      { c: '#f43f5e', label: 'Roșu' },
      { c: '#64748b', label: 'Gri' },
    ];

    (this.mapGroups || []).forEach((group) => {
      const el = document.createElement('div');
      el.className = 'map-group';
      el.id = `map-group-${group.id}`;
      el.style.transform = `translate3d(${group.x}px, ${group.y}px, 0)`;
      el.style.width = `${group.w || 420}px`;
      el.style.height = `${group.h || 280}px`;
      const col = group.color || '#3b82f6';
      el.style.borderColor = this._hexToRgba(col, 0.72);
      el.style.backgroundColor = this._hexToRgba(col, 0.08);
      el.style.setProperty('--group-color', col);

      const isEnGrp = !window.I18N || window.I18N.lang === 'en';
      const defGrpTitle = isEnGrp ? 'New group' : 'Grup nou';
      const isEditing = autoEditId === group.id;
      const titleHtml = isEditing
        ? `<input type="text" class="map-group-title-input" value="${this.escapeHtmlAttr(group.title || defGrpTitle)}" maxlength="80" placeholder="${isEnGrp ? 'Group title...' : 'Titlu grup...'}">`
        : `<span class="map-group-title" title="${isEnGrp ? 'Double-click to rename' : 'Dublu-click pentru redenumire'}">${this.escapeHtmlAttr(group.title || defGrpTitle)}</span>`;

      el.innerHTML = `
        <div class="map-group-header" title="${isEnGrp ? 'Drag to move frame' : 'Trage pentru a muta chenarul'}">
          ${titleHtml}
          <div class="map-group-controls">
            <button type="button" class="map-group-btn map-group-edit-btn" title="Redenumește">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>
            </button>
            <div class="map-group-menu-wrap">
              <button type="button" class="map-group-btn map-group-menu-btn" title="Opțiuni grup">⋮</button>
              <div class="map-group-menu">
                <div class="map-note-colors-row">
                  ${groupColors.map((gc) => `<button type="button" class="map-note-color-dot ${col === gc.c ? 'active' : ''}" data-color="${gc.c}" style="background:${gc.c};" title="${gc.label}"></button>`).join('')}
                </div>
                <button type="button" class="map-note-delete-action map-group-delete-action">${isEnGrp ? 'Delete group' : 'Șterge grupul'}</button>
              </div>
            </div>
          </div>
        </div>
        <div class="map-group-resize-r" title="Redimensionează lățimea"></div>
        <div class="map-group-resize-b" title="Redimensionează înălțimea"></div>
        <div class="map-group-resize-br" title="Redimensionează"></div>
      `;

      const headerEl = el.querySelector('.map-group-header');
      if (headerEl) {
        headerEl.addEventListener('mousedown', (e) => {
          if (e.button !== 0 || e.target.closest('button, input, .map-group-menu')) return;
          e.stopPropagation();
          e.preventDefault();
          this._draggingMapGroup = {
            group,
            el,
            startMouseX: e.clientX,
            startMouseY: e.clientY,
            origX: group.x,
            origY: group.y,
          };
          el.classList.add('is-moving');
        });
      }

      [
        { sel: '.map-group-resize-br', mode: 'br' },
        { sel: '.map-group-resize-b', mode: 'b' },
        { sel: '.map-group-resize-r', mode: 'r' },
      ].forEach(({ sel, mode }) => {
        const hEl = el.querySelector(sel);
        if (!hEl) return;
        hEl.addEventListener('mousedown', (e) => {
          if (e.button !== 0) return;
          e.stopPropagation();
          e.preventDefault();
          this._resizingMapGroup = {
            group,
            el,
            mode,
            startMouseX: e.clientX,
            startMouseY: e.clientY,
            origW: group.w || 420,
            origH: group.h || 280,
          };
          el.classList.add('is-resizing');
        });
      });

      const editBtn = el.querySelector('.map-group-edit-btn');
      if (editBtn) {
        editBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.renderMapGroups(group.id);
        });
      }

      const titleSpan = el.querySelector('.map-group-title');
      if (titleSpan) {
        titleSpan.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          this.renderMapGroups(group.id);
        });
      }

      const titleInput = el.querySelector('.map-group-title-input');
      if (titleInput) {
        setTimeout(() => {
          titleInput.focus();
          titleInput.select();
        }, 10);
        titleInput.addEventListener('mousedown', (e) => e.stopPropagation());
        const commitTitle = async () => {
          const val = titleInput.value.trim() || defGrpTitle;
          group.title = val;
          this.renderMapGroups();
          await this._saveMapGroup(group);
        };
        titleInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commitTitle();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            this.renderMapGroups();
          }
        });
        titleInput.addEventListener('blur', commitTitle);
      }

      const menuBtn = el.querySelector('.map-group-menu-btn');
      const menuEl = el.querySelector('.map-group-menu');
      if (menuBtn && menuEl) {
        menuBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const willOpen = !menuEl.classList.contains('open');
          document.querySelectorAll('.map-group-menu.open').forEach((m) => m.classList.remove('open'));
          if (willOpen) menuEl.classList.add('open');
        });
      }

      el.querySelectorAll('.map-note-color-dot').forEach((dot) => {
        dot.addEventListener('click', async (e) => {
          e.stopPropagation();
          const nc = dot.getAttribute('data-color');
          if (nc) {
            group.color = nc;
            el.style.borderColor = this._hexToRgba(nc, 0.72);
            el.style.backgroundColor = this._hexToRgba(nc, 0.08);
            el.style.setProperty('--group-color', nc);
            if (menuEl) menuEl.classList.remove('open');
            await this._saveMapGroup(group);
          }
        });
      });

      const delBtn = el.querySelector('.map-group-delete-action');
      if (delBtn) {
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this._deleteMapGroup(group.id);
        });
      }

      layer.appendChild(el);
    });
  }

  onMouseDown(e) {
    // Dacă utilizatorul a făcut click stânga pe o muchie cu Ctrl apăsat, șterge imediat și oprește pan-ul
    const edgeHit = e.target.closest && e.target.closest('.edge-group, .edge-path, .edge-hit-area');
    if (edgeHit) {
      if (e.button === 0 && (e.ctrlKey || e.metaKey)) {
        e.stopPropagation();
        e.preventDefault();
        const eid = edgeHit.getAttribute('data-edge-id') || (edgeHit.id ? edgeHit.id.replace('edge-', '') : null);
        if (eid) this.handleRemoveConnection(eid);
        return;
      }
    }

    // Nu declanșa pan pe fundal dacă evenimentul a început pe un meniu, panou flotant sau element interactiv
    if (e.target.closest('#topbar, #sidebar, #agent-bar, #agent-drawer, #inspector-panel, #zoom-controls, #tree-toggle-container, .modal-overlay, .chat-prompt-box, button, input, select, textarea, .node-card, .map-note, .map-group-header, .map-group-resize-br, .map-group-resize-b, .map-group-resize-r, .map-group-menu, a')) {
      return;
    }

    // Trasare chenar transparent de grupare pe hartă
    if (this.isDrawingGroupMode && e.button === 0) {
      e.preventDefault();
      e.stopPropagation();
      const rect = this.viewport.getBoundingClientRect();
      const wx = Math.round((e.clientX - rect.left - this.x) / this.scale);
      const wy = Math.round((e.clientY - rect.top - this.y) / this.scale);
      const layer = document.getElementById('map-groups-layer');
      let previewEl = null;
      if (layer) {
        previewEl = document.createElement('div');
        previewEl.className = 'map-group map-group-preview';
        previewEl.style.transform = `translate3d(${wx}px, ${wy}px, 0)`;
        previewEl.style.width = '0px';
        previewEl.style.height = '0px';
        layer.appendChild(previewEl);
      }
      this._drawingGroupRect = { startX: wx, startY: wy, x: wx, y: wy, w: 0, h: 0, previewEl };
      return;
    }
    if (e.button === 2 || e.button === 1) {
      // Click dreapta sau middle mouse: păstrează selecția tematicii/materiei și conexiunile sale și permite pan pe hartă
      e.preventDefault();
      this.isPanning = true;
      this.panStartX = e.clientX - this.x;
      this.panStartY = e.clientY - this.y;
      this.viewport.classList.add('panning');
      document.body.classList.add('is-panning');
    } else if (e.button === 0) {
      // Click stânga în gol: revine la normal (elimină izolarea/selecția) și permite pan pe fundal
      this.clearSelection();
      this.isPanning = true;
      this.panStartX = e.clientX - this.x;
      this.panStartY = e.clientY - this.y;
      this.viewport.classList.add('panning');
      document.body.classList.add('is-panning');
    }
  }

  onMouseMove(e) {
    // 0. Trasare chenar transparent de grupare
    if (this._drawingGroupRect) {
      const dr = this._drawingGroupRect;
      const rect = this.viewport.getBoundingClientRect();
      const curX = Math.round((e.clientX - rect.left - this.x) / this.scale);
      const curY = Math.round((e.clientY - rect.top - this.y) / this.scale);
      dr.x = Math.min(dr.startX, curX);
      dr.y = Math.min(dr.startY, curY);
      dr.w = Math.abs(curX - dr.startX);
      dr.h = Math.abs(curY - dr.startY);
      if (dr.previewEl) {
        dr.previewEl.style.transform = `translate3d(${dr.x}px, ${dr.y}px, 0)`;
        dr.previewEl.style.width = `${dr.w}px`;
        dr.previewEl.style.height = `${dr.h}px`;
      }
      return;
    }

    // 0a-g. Mutare / redimensionare chenar de grupare
    if (this._draggingMapGroup) {
      const d = this._draggingMapGroup;
      const dx = (e.clientX - d.startMouseX) / this.scale;
      const dy = (e.clientY - d.startMouseY) / this.scale;
      d.group.x = Math.round(d.origX + dx);
      d.group.y = Math.round(d.origY + dy);
      d.el.style.transform = `translate3d(${d.group.x}px, ${d.group.y}px, 0)`;
      return;
    }
    if (this._resizingMapGroup) {
      const r = this._resizingMapGroup;
      const dx = (e.clientX - r.startMouseX) / this.scale;
      const dy = (e.clientY - r.startMouseY) / this.scale;
      if (r.mode === 'br' || r.mode === 'r') {
        r.group.w = Math.max(140, Math.round(r.origW + dx));
        r.el.style.width = `${r.group.w}px`;
      }
      if (r.mode === 'br' || r.mode === 'b') {
        r.group.h = Math.max(100, Math.round(r.origH + dy));
        r.el.style.height = `${r.group.h}px`;
      }
      return;
    }

    // 0a. Mutare notiță sticky pe hartă
    if (this._draggingMapNote) {
      const d = this._draggingMapNote;
      const dx = (e.clientX - d.startMouseX) / this.scale;
      const dy = (e.clientY - d.startMouseY) / this.scale;
      d.note.x = Math.round(d.origX + dx);
      d.note.y = Math.round(d.origY + dy);
      d.el.style.transform = `translate3d(${d.note.x}px, ${d.note.y}px, 0)`;
      return;
    }

    // 0b. Redimensionare notiță sticky pe hartă
    if (this._resizingMapNote) {
      const r = this._resizingMapNote;
      const dx = (e.clientX - r.startMouseX) / this.scale;
      const dy = (e.clientY - r.startMouseY) / this.scale;
      if (r.mode === 'br') {
        r.note.w = Math.max(160, Math.round(r.origW + dx));
        r.el.style.width = `${r.note.w}px`;
      }
      r.note.h = Math.max(130, Math.round(r.origH + dy));
      r.el.style.height = `${r.note.h}px`;
      return;
    }

    // 1. Tragere manuală a unui nod pe hartă
    if (this.isDraggingNode && this.dragNodeEl && this.activeView) {
      const dx = (e.clientX - this.dragStartMouseX) / this.scale;
      const dy = (e.clientY - this.dragStartMouseY) / this.scale;
      if (Math.hypot(dx, dy) > 3) {
        this._hasDraggedNode = true;
      }
      let curX = Math.round(this.dragNodeOrigX + dx);
      let curY = Math.round(this.dragNodeOrigY + dy);
      if (this.snapToGrid) {
        [curX, curY] = this._snapToHalfCardGrid(curX, curY);
      }
      if (this.activeView.layout && this.activeView.layout.positions) {
        this.activeView.layout.positions[this.draggedNodeId] = [curX, curY];
      }
      this.dragNodeEl.style.transform = `translate3d(${curX}px, ${curY}px, 0)`;
      this.updateEdges();
      return;
    }

    // 2. Tragere linie de conectare între buline
    if (this.isConnecting && this.activeView) {
      const fromPos = this.activeView.layout.positions[this.connectFromId];
      if (fromPos) {
        const nodeW = this.activeView.layout.node_w || 240;
        const nodeH = this.activeView.layout.node_h || 88;
        const x1 = fromPos[0] + nodeW / 2;
        const y1 = this.connectPortType === 'bottom' ? fromPos[1] + nodeH : fromPos[1];
        const rect = this.viewport.getBoundingClientRect();
        const x2 = (e.clientX - rect.left - this.x) / this.scale;
        const y2 = (e.clientY - rect.top - this.y) / this.scale;
        const midY = (y1 + y2) / 2;
        const d = `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
        const tempEdge = document.getElementById('temp-connecting-edge');
        if (tempEdge) tempEdge.setAttribute('d', d);
      }
      return;
    }

    // 3. Pan pe fundalul hărții
    if (this.isPanning) {
      this.x = e.clientX - this.panStartX;
      this.y = e.clientY - this.panStartY;
      this.applyTransform();
      this.renderMinimap();
    }
  }

  onMouseUp(e) {
    if (this._drawingGroupRect) {
      const dr = this._drawingGroupRect;
      this._drawingGroupRect = null;
      if (dr.previewEl) dr.previewEl.remove();
      this.toggleDrawGroupMode(false);
      const w = dr.w >= 60 ? dr.w : 420;
      const h = dr.h >= 40 ? dr.h : 280;
      const group = {
        id: `group_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        kind: this.currentKind,
        x: dr.x,
        y: dr.y,
        w,
        h,
        title: (!window.I18N || window.I18N.lang === 'en') ? 'New group' : 'Grup nou',
        color: '#3b82f6',
      };
      this.mapGroups = Array.isArray(this.mapGroups) ? this.mapGroups : [];
      this.mapGroups.push(group);
      this.renderMapGroups(group.id);
      this._saveMapGroup(group);
      return;
    }

    if (this._draggingMapGroup) {
      const d = this._draggingMapGroup;
      this._draggingMapGroup = null;
      d.el.classList.remove('is-moving');
      this._saveMapGroup(d.group);
    }

    if (this._resizingMapGroup) {
      const r = this._resizingMapGroup;
      this._resizingMapGroup = null;
      r.el.classList.remove('is-resizing');
      this._saveMapGroup(r.group);
    }

    if (this._draggingMapNote) {
      const d = this._draggingMapNote;
      this._draggingMapNote = null;
      d.el.classList.remove('is-moving');
      this._saveMapNote(d.note);
    }

    if (this._resizingMapNote) {
      const r = this._resizingMapNote;
      this._resizingMapNote = null;
      r.el.classList.remove('is-resizing');
      this._saveMapNote(r.note);
    }

    // Finalizare tragere nod manual
    if (this.isDraggingNode) {
      if (this.draggedNodeId && this.activeView?.layout?.positions?.[this.draggedNodeId]) {
        const finalPos = this.activeView.layout.positions[this.draggedNodeId];
        this.manualPositions.set(this.draggedNodeId, [finalPos[0], finalPos[1]]);
        if (this.activeCanvas) {
          this.activeCanvas.positions[this.draggedNodeId] = [finalPos[0], finalPos[1]];
          this.saveActiveCanvas();
        }
      }
      this.isDraggingNode = false;
      this.draggedNodeId = null;
      this.dragNodeEl = null;
      document.body.classList.remove('is-dragging-node');
    }

    // Finalizare tragere conexiune
    if (this.isConnecting) {
      const isDashed = Boolean(this.connectDashed || (e && (e.ctrlKey || e.metaKey)));
      this.isConnecting = false;
      this.connectDashed = false;
      this._justFinishedConnecting = true;
      setTimeout(() => { this._justFinishedConnecting = false; }, 120);
      document.body.classList.remove('is-connecting-edge');
      const tempEdge = document.getElementById('temp-connecting-edge');
      if (tempEdge) tempEdge.remove();

      if (e) {
        const targetEl = document.elementFromPoint(e.clientX, e.clientY)?.closest('.tree-node');
        if (targetEl) {
          const targetId = targetEl.id.replace('node-', '');
          if (targetId && targetId !== this.connectFromId) {
            const src = this.connectPortType === 'bottom' ? this.connectFromId : targetId;
            const dst = this.connectPortType === 'bottom' ? targetId : this.connectFromId;
            this.handleAddConnection(src, dst, isDashed);
          }
        }
      }
      this.connectFromId = null;
      this.connectPortType = null;
    }

    if (this.isPanning) {
      this.isPanning = false;
      this.viewport.classList.remove('panning');
      document.body.classList.remove('is-panning');
    }
  }

  onWheel(e) {
    e.preventDefault();
    const zoomFactor = 1.12;
    const oldScale = this.scale;
    const newScale = e.deltaY < 0 ? oldScale * zoomFactor : oldScale / zoomFactor;
    const clampedScale = Math.max(this.minScale, Math.min(this.maxScale, newScale));

    if (clampedScale === oldScale) return;

    // Zoom centrat pe cursor
    const rect = this.viewport.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;

    this.x = mouseX - (mouseX - this.x) * (clampedScale / oldScale);
    this.y = mouseY - (mouseY - this.y) * (clampedScale / oldScale);
    this.scale = clampedScale;

    this.applyTransform();
    this.renderMinimap();
  }

  applyTransform() {
    this.world.style.transform = `translate3d(${this.x}px, ${this.y}px, 0) scale(${this.scale})`;
  }

  fitToScreen() {
    const view = this.activeView || this.graphData;
    if (!view || !view.layout || !view.layout.bounds) return;
    const bounds = view.layout.bounds;
    const width = bounds[2] - bounds[0] || 1000;
    const height = bounds[3] - bounds[1] || 800;

    const vpW = this.viewport.clientWidth;
    const vpH = this.viewport.clientHeight;

    const scaleX = (vpW - 120) / width;
    const scaleY = (vpH - 120) / height;
    this.scale = Math.max(0.2, Math.min(1.0, Math.min(scaleX, scaleY)));

    this.x = (vpW - width * this.scale) / 2 - bounds[0] * this.scale;
    this.y = 80;

    this.applyTransform();
    this.renderMinimap();
  }

  zoomBy(factor) {
    const vpW = this.viewport.clientWidth / 2;
    const vpH = this.viewport.clientHeight / 2;
    const oldScale = this.scale;
    const newScale = Math.max(this.minScale, Math.min(this.maxScale, this.scale * factor));
    this.x = vpW - (vpW - this.x) * (newScale / oldScale);
    this.y = vpH - (vpH - this.y) * (newScale / oldScale);
    this.scale = newScale;
    this.applyTransform();
    this.renderMinimap();
  }

  resetZoom() {
    this.scale = 1.0;
    this.applyTransform();
    this.renderMinimap();
  }

  // ── Minimap ──────────────────────────────────────────────────────────────
  renderMinimap() {
    const canvas = document.getElementById('minimap-canvas');
    const vpBox = document.getElementById('minimap-viewport-box');
    const view = this.activeView || this.graphData;
    if (!canvas || !view) return;

    const ctx = canvas.getContext('2d');
    canvas.width = canvas.clientWidth;
    canvas.height = canvas.clientHeight;

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const bounds = view.layout.bounds || [0, 0, 3000, 2000];
    const mapW = bounds[2] - bounds[0] + 200;
    const mapH = bounds[3] - bounds[1] + 200;

    const scale = Math.min(canvas.width / mapW, canvas.height / mapH);

    // Desenăm nodurile ca mici dreptunghiuri pe canvas
    const positions = view.layout.positions || {};
    (view.nodes || []).forEach((n) => {
      const p = positions[n.id];
      if (p) {
        ctx.fillStyle = n.color || '#c5a059';
        ctx.fillRect((p[0] - bounds[0]) * scale, (p[1] - bounds[1]) * scale, 6, 3);
      }
    });

    // Chenar de vedere curent
    if (vpBox) {
      const vpW = this.viewport.clientWidth;
      const vpH = this.viewport.clientHeight;

      const boxX = (-this.x / this.scale - bounds[0]) * scale;
      const boxY = (-this.y / this.scale - bounds[1]) * scale;
      const boxW = (vpW / this.scale) * scale;
      const boxH = (vpH / this.scale) * scale;

      vpBox.style.left = `${Math.max(0, boxX)}px`;
      vpBox.style.top = `${Math.max(0, boxY)}px`;
      vpBox.style.width = `${Math.min(canvas.width, boxW)}px`;
      vpBox.style.height = `${Math.min(canvas.height, boxH)}px`;
    }
  }

  search(term) {
    const q = (term || '').trim().toLowerCase();
    if (!q) {
      this.clearSelection();
      return;
    }

    const view = this.activeView || this.graphData;
    if (!view || !view.nodes) return;

    const matches = view.nodes.filter(
      (n) => n.title.toLowerCase().includes(q) || (n.initials && n.initials.toLowerCase().includes(q))
    );

    if (matches.length > 0) {
      this.selectNode(matches[0].id);
      // Centrăm camera pe primul rezultat
      const p = view.layout.positions[matches[0].id];
      if (p) {
        this.x = this.viewport.clientWidth / 2 - (p[0] + 120) * this.scale;
        this.y = this.viewport.clientHeight / 2 - (p[1] + 44) * this.scale;
        this.applyTransform();
        this.renderMinimap();
      }
    }
  }

  updateNodePortsVisibility() {
    if (!this.activeView) return;
    const { edges } = this.activeView;
    const inDegree = new Map();
    const outDegree = new Map();
    (edges || []).forEach((e) => {
      if (e.status !== 'rejected') {
        inDegree.set(e.dst, (inDegree.get(e.dst) || 0) + 1);
        outDegree.set(e.src, (outDegree.get(e.src) || 0) + 1);
      }
    });

    document.querySelectorAll('.tree-node').forEach((el) => {
      const nid = el.id.replace('node-', '');
      const hasIn = (inDegree.get(nid) || 0) > 0;
      const hasOut = (outDegree.get(nid) || 0) > 0;
      const isFocused = this.selectedNodeId === nid;
      el.classList.toggle('show-port-top', isFocused || !hasIn);
      el.classList.toggle('show-port-bottom', isFocused || !hasOut);
    });
  }

  startConnecting(fromNodeId, portType, e) {
    this.isConnecting = true;
    this.connectFromId = fromNodeId;
    this.connectPortType = portType;
    this.connectDashed = Boolean(e && (e.ctrlKey || e.metaKey));
    document.body.classList.add('is-connecting-edge');

    let tempEdge = document.getElementById('temp-connecting-edge');
    if (!tempEdge) {
      tempEdge = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      tempEdge.setAttribute('id', 'temp-connecting-edge');
      tempEdge.setAttribute('class', this.connectDashed ? 'temp-connecting-edge dashed-temp' : 'temp-connecting-edge');
      this.svg.appendChild(tempEdge);
    }
  }

  _snapToHalfCardGrid(wx, wy) {
    const nw = (this.activeView && this.activeView.layout && this.activeView.layout.node_w) || (this.currentKind === 'topics' ? 250 : 240);
    const nh = (this.activeView && this.activeView.layout && this.activeView.layout.node_h) || (this.currentKind === 'topics' ? 96 : 92);
    const stepX = (nw + 36) / 2;
    const stepY = (nh + 36) / 2;
    const off = 36;
    return [
      Math.round(off + Math.round((wx - off) / stepX) * stepX),
      Math.round(off + Math.round((wy - off) / stepY) * stepY),
    ];
  }

  _snapshotCurrentPositions() {
    const curPos = (this.activeView && this.activeView.layout && this.activeView.layout.positions)
      || (this.graphData && this.graphData.layout && this.graphData.layout.positions)
      || {};
    for (const [nid, pos] of Object.entries(curPos)) {
      if (Array.isArray(pos)) {
        this.manualPositions.set(nid, [pos[0], pos[1]]);
      }
    }
  }

  async handleAddConnection(src, dst, dashed = false) {
    if (this.activeCanvas) {
      const eid = `ce_${src}__${dst}`;
      this.activeCanvas.edges = Array.isArray(this.activeCanvas.edges) ? this.activeCanvas.edges : [];
      if (!this.activeCanvas.edges.some((e) => e.src === src && e.dst === dst)) {
        this.activeCanvas.edges.push({ id: eid, src, dst, dashed: Boolean(dashed), status: 'accepted', is_reduced: true });
        await this.saveActiveCanvas();
        this.render();
        this.showToast('✓ Conexiune adăugată în canvas!');
      }
      return;
    }
    try {
      this._snapshotCurrentPositions();
      const res = await API.addEdge(this.currentKind, src, dst, dashed);
      if (res && res.status === 'ok') {
        await this.loadKind(this.currentKind, true);
        this.applyHighlights();
        this.updateEdges();
        this.showToast('✓ Conexiune adăugată!');
      }
    } catch (err) {
      alert(`Conexiune nepermisă: ${err.message || 'Ciclurile nu sunt permise în graf'}`);
    }
  }

  async handleRemoveConnection(edgeId) {
    if (this.activeCanvas) {
      this.activeCanvas.edges = (this.activeCanvas.edges || []).filter((e) => e.id !== edgeId);
      await this.saveActiveCanvas();
      this.render();
      this.showToast('✓ Conexiune eliminată din canvas!');
      return;
    }
    try {
      this._snapshotCurrentPositions();
      const res = await API.removeEdge(this.currentKind, edgeId);
      if (res && res.status === 'ok') {
        this.showToast('✓ Conexiune eliminată!');
        await this.loadKind(this.currentKind, true);
        if (this.selectedNodeId) {
          this.selectNode(this.selectedNodeId);
        } else {
          this.applyHighlights();
          this.updateEdges();
        }
      }
    } catch (err) {
      alert(`Eroare la eliminarea conexiunii: ${err.message}`);
    }
  }

  loadGraph(kind, preserveCamera = false) {
    return this.loadKind(kind, preserveCamera);
  }

  async saveInlineField(fieldType, fieldIndex, newText) {
    if (!this.selectedNodeId) return;
    const nid = this.selectedNodeId;
    const node = this._nodeMap.get(nid);
    if (!node) return;

    if (this.currentKind === 'topics') {
      if (fieldType === 'title') {
        await API.editTopic(nid, { title: newText, summary: node.summary || '' });
        node.title = newText;
        const nodeEl = document.getElementById(`node-${nid}`);
        if (nodeEl) {
          const tEl = nodeEl.querySelector('.node-title');
          if (tEl) tEl.textContent = newText;
        }
      } else if (fieldType === 'summary') {
        await API.editTopic(nid, { title: node.title, summary: newText });
        node.summary = newText;
      }
    } else if (this.currentKind === 'disciplines') {
      if (fieldType === 'title') {
        await API.editDiscipline(nid, { title: newText });
        node.title = newText;
        const nodeEl = document.getElementById(`node-${nid}`);
        if (nodeEl) {
          const tEl = nodeEl.querySelector('.node-title');
          if (tEl) tEl.textContent = newText;
        }
        if (window.reloadExplorerTree) {
          window.reloadExplorerTree();
        }
      } else if (fieldType === 'summary') {
        await API.editDiscipline(nid, { summary: newText });
        node.summary = newText;
        node.custom_summary = newText;
      } else if (fieldType === 'competenta') {
        node.competente_list = Array.isArray(node.competente_list) ? [...node.competente_list] : [];
        if (fieldIndex >= 0 && fieldIndex < node.competente_list.length) {
          node.competente_list[fieldIndex] = newText;
        }
        await API.editDiscipline(nid, { competente_list: node.competente_list });
      } else if (fieldType === 'obiectiv') {
        node.obiective_list = Array.isArray(node.obiective_list) ? [...node.obiective_list] : [];
        if (fieldIndex >= 0 && fieldIndex < node.obiective_list.length) {
          node.obiective_list[fieldIndex] = newText;
        }
        await API.editDiscipline(nid, { obiective_list: node.obiective_list });
      } else if (fieldType === 'conditie') {
        node.conditii_hw_sw = Array.isArray(node.conditii_hw_sw) ? [...node.conditii_hw_sw] : [];
        if (fieldIndex >= 0 && fieldIndex < node.conditii_hw_sw.length) {
          node.conditii_hw_sw[fieldIndex] = newText;
        }
        await API.editDiscipline(nid, { conditii_hw_sw: node.conditii_hw_sw });
      }
    } else if (this.currentKind === 'courses') {
      if (fieldType === 'title') {
        await API.editCourse(nid, { title: newText });
        node.title = newText;
        const nodeEl = document.getElementById(`node-${nid}`);
        if (nodeEl) {
          const tEl = nodeEl.querySelector('.node-title');
          if (tEl) tEl.textContent = newText;
        }
      } else if (fieldType === 'summary') {
        await API.editCourse(nid, { full_text: newText });
        node.full_text = newText;
      } else if (fieldType === 'subpoint') {
        node.subpoints = Array.isArray(node.subpoints) ? [...node.subpoints] : [];
        if (fieldIndex >= 0 && fieldIndex < node.subpoints.length) {
          node.subpoints[fieldIndex] = newText;
        }
        await API.editCourse(nid, { subpoints: node.subpoints });
      }
    }
  }

  // ── Diagramă Gantt pentru Canvas-ul Curent ───────────────────────────────
  _defaultGanttPrefs() {
    const today = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const todayStr = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
    return {
      workingDays: [1, 2, 3, 4, 5],
      holidays: [],
      hoursPerDay: 4,
      startHour: '09:00',
      startDate: todayStr,
      dayWidth: 64,
    };
  }

  _normalizeGanttPrefs(parsed, base = null) {
    const defaults = base || this._defaultGanttPrefs();
    if (!parsed || typeof parsed !== 'object') return { ...defaults };
    return {
      workingDays: Array.isArray(parsed.workingDays) ? parsed.workingDays.map(Number).filter((x) => x >= 0 && x <= 6) : defaults.workingDays,
      holidays: Array.isArray(parsed.holidays) ? [...new Set(parsed.holidays.map(String))].sort() : defaults.holidays,
      hoursPerDay: Number(parsed.hoursPerDay) >= 0.5 && Number(parsed.hoursPerDay) <= 24 ? Number(parsed.hoursPerDay) : defaults.hoursPerDay,
      startHour: typeof parsed.startHour === 'string' && /^\d{2}:\d{2}$/.test(parsed.startHour) ? parsed.startHour : defaults.startHour,
      startDate: typeof parsed.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.startDate) ? parsed.startDate : defaults.startDate,
      dayWidth: Number(parsed.dayWidth) >= 2 && Number(parsed.dayWidth) <= 480 ? Number(parsed.dayWidth) : defaults.dayWidth,
    };
  }

  _applyRemoteGanttPrefs(srvGantt) {
    if (!srvGantt || typeof srvGantt !== 'object' || Object.keys(srvGantt).length === 0) return;
    this._ganttPrefs = this._normalizeGanttPrefs(srvGantt, this._ganttPrefs || this._defaultGanttPrefs());
    this._ganttPrefsLoadedFromServer = true;
    const startParts = (this._ganttPrefs.startDate || '').split('-').map(Number);
    if (startParts.length === 3 && startParts[0] && startParts[1]) {
      this._ganttCalMonth = new Date(startParts[0], startParts[1] - 1, 1);
    }
    try {
      localStorage.setItem('academic_tree_gantt_prefs', JSON.stringify(this._ganttPrefs));
    } catch (_) {}
  }

  _loadGanttPrefs() {
    const defaults = this._defaultGanttPrefs();
    try {
      const raw = localStorage.getItem('academic_tree_gantt_prefs');
      if (!raw) return defaults;
      return this._normalizeGanttPrefs(JSON.parse(raw), defaults);
    } catch (_) {
      return defaults;
    }
  }

  _flushGanttPrefsToServer() {
    if (this._ganttSaveTimer) {
      clearTimeout(this._ganttSaveTimer);
      this._ganttSaveTimer = null;
    }
    if (this._ganttPrefs && API.saveGanttPrefs) {
      API.saveGanttPrefs(this._ganttPrefs).catch(() => {});
    }
  }

  _saveGanttPrefs(prefs, immediate = true) {
    try {
      localStorage.setItem('academic_tree_gantt_prefs', JSON.stringify(prefs));
    } catch (_) {}
    if (!API.saveGanttPrefs) return;
    if (this._ganttSaveTimer) {
      clearTimeout(this._ganttSaveTimer);
      this._ganttSaveTimer = null;
    }
    if (immediate) {
      API.saveGanttPrefs(prefs).catch(() => {});
    } else {
      this._ganttSaveTimer = setTimeout(() => {
        this._ganttSaveTimer = null;
        API.saveGanttPrefs(this._ganttPrefs).catch(() => {});
      }, 150);
    }
  }

  _initGanttUI() {
    this._ganttPrefs = this._loadGanttPrefs();
    const startParts = (this._ganttPrefs.startDate || '').split('-').map(Number);
    const baseDate = startParts.length === 3 ? new Date(startParts[0], startParts[1] - 1, 1) : new Date();
    this._ganttCalMonth = new Date(baseDate.getFullYear(), baseDate.getMonth(), 1);

    const btnOpen = document.getElementById('btn-open-gantt');
    const overlay = document.getElementById('gantt-modal-overlay');
    const btnClose = document.getElementById('gantt-close-btn');
    const hoursInp = document.getElementById('gantt-hours-per-day');
    const startHourInp = document.getElementById('gantt-start-hour');
    const startDateInp = document.getElementById('gantt-start-date');
    const prevBtn = document.getElementById('gantt-cal-prev');
    const nextBtn = document.getElementById('gantt-cal-next');
    const clearHolBtn = document.getElementById('gantt-clear-holidays');
    const zoomOutBtn = document.getElementById('gantt-zoom-out');
    const zoomInBtn = document.getElementById('gantt-zoom-in');
    const zoomSlider = document.getElementById('gantt-zoom-slider');
    const zoomFitBtn = document.getElementById('gantt-zoom-fit');
    const chartContainer = document.getElementById('gantt-chart-container');

    if (btnOpen && overlay) {
      btnOpen.addEventListener('click', async () => {
        if (!this._ganttPrefsLoadedFromServer && API.getGanttPrefs) {
          try {
            const res = await API.getGanttPrefs();
            if (res && res.gantt_prefs && Object.keys(res.gantt_prefs).length > 0) {
              this._applyRemoteGanttPrefs(res.gantt_prefs);
            }
          } catch (_) {}
        }
        this._syncGanttInputsFromPrefs();
        overlay.classList.add('open');
        this._renderGanttCalendar();
        this._renderGanttChart();
      });
    }
    if (btnClose && overlay) {
      btnClose.addEventListener('click', () => {
        this._flushGanttPrefsToServer();
        overlay.classList.remove('open');
      });
    }
    if (overlay) {
      overlay.addEventListener('mousedown', (e) => {
        if (e.target === overlay) {
          this._flushGanttPrefsToServer();
          overlay.classList.remove('open');
        }
      });
    }
    window.addEventListener('beforeunload', () => {
      if (this._ganttSaveTimer) this._flushGanttPrefsToServer();
    });

    document.querySelectorAll('#gantt-weekdays-row .gantt-weekday-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dow = parseInt(btn.getAttribute('data-dow'), 10);
        const set = new Set(this._ganttPrefs.workingDays);
        if (set.has(dow)) set.delete(dow);
        else set.add(dow);
        this._ganttPrefs.workingDays = Array.from(set);
        btn.classList.toggle('active', set.has(dow));
        this._saveGanttPrefs(this._ganttPrefs);
        this._renderGanttCalendar();
        this._renderGanttChart();
      });
    });

    if (hoursInp) {
      hoursInp.addEventListener('input', () => {
        const v = parseFloat(hoursInp.value);
        if (!Number.isNaN(v) && v >= 0.5 && v <= 24) {
          this._ganttPrefs.hoursPerDay = v;
          this._saveGanttPrefs(this._ganttPrefs);
          this._renderGanttChart();
        }
      });
    }
    if (startHourInp) {
      startHourInp.addEventListener('change', () => {
        if (startHourInp.value) {
          this._ganttPrefs.startHour = startHourInp.value;
          this._saveGanttPrefs(this._ganttPrefs);
          this._renderGanttChart();
        }
      });
    }
    if (startDateInp) {
      startDateInp.addEventListener('change', () => {
        if (startDateInp.value) {
          this._ganttPrefs.startDate = startDateInp.value;
          const [y, m] = startDateInp.value.split('-').map(Number);
          if (y && m) this._ganttCalMonth = new Date(y, m - 1, 1);
          this._saveGanttPrefs(this._ganttPrefs);
          this._renderGanttCalendar();
          this._renderGanttChart();
        }
      });
    }
    if (prevBtn) {
      prevBtn.addEventListener('click', () => {
        this._ganttCalMonth = new Date(this._ganttCalMonth.getFullYear(), this._ganttCalMonth.getMonth() - 1, 1);
        this._renderGanttCalendar();
      });
    }
    if (nextBtn) {
      nextBtn.addEventListener('click', () => {
        this._ganttCalMonth = new Date(this._ganttCalMonth.getFullYear(), this._ganttCalMonth.getMonth() + 1, 1);
        this._renderGanttCalendar();
      });
    }
    if (clearHolBtn) {
      clearHolBtn.addEventListener('click', () => {
        this._ganttPrefs.holidays = [];
        this._saveGanttPrefs(this._ganttPrefs);
        this._renderGanttCalendar();
        this._renderGanttChart();
      });
    }

    if (zoomOutBtn) {
      zoomOutBtn.addEventListener('click', () => {
        this._setGanttDayWidth((this._ganttPrefs.dayWidth || 64) / 1.28);
      });
    }
    if (zoomInBtn) {
      zoomInBtn.addEventListener('click', () => {
        this._setGanttDayWidth((this._ganttPrefs.dayWidth || 64) * 1.28);
      });
    }
    if (zoomSlider) {
      zoomSlider.addEventListener('input', () => {
        this._setGanttDayWidth(this._ganttSliderToDayW(Number(zoomSlider.value)));
      });
    }
    if (zoomFitBtn) {
      zoomFitBtn.addEventListener('click', () => {
        this._fitGanttHorizontal();
      });
    }
    if (chartContainer) {
      chartContainer.addEventListener('wheel', (e) => {
        const onHeader = Boolean(e.target.closest && e.target.closest('.gantt-days-header'));
        const onLabelCol = Boolean(e.target.closest && e.target.closest('.gantt-label-col'));
        const noVertScroll = chartContainer.scrollHeight <= chartContainer.clientHeight + 4;
        if (e.ctrlKey || e.metaKey || onHeader || (!e.shiftKey && !onLabelCol && noVertScroll)) {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            e.preventDefault();
            const curW = this._ganttPrefs.dayWidth || 64;
            const factor = e.deltaY < 0 ? 1.16 : 1 / 1.16;
            const minStep = curW < 24 ? 0.25 : 2;
            const nextW = e.deltaY < 0 ? Math.max(curW + minStep, curW * factor) : Math.min(curW - minStep, curW * factor);
            this._setGanttDayWidth(nextW, e.clientX);
          }
        }
      }, { passive: false });
    }
  }

  _ganttSliderToDayW(sliderVal) {
    const t = Math.max(0, Math.min(1000, Number(sliderVal) || 0)) / 1000;
    return 2 * Math.pow(240, t);
  }

  _ganttDayWToSlider(dayW) {
    const clamped = Math.max(2, Math.min(480, Number(dayW) || 64));
    return Math.round((1000 * Math.log(clamped / 2)) / Math.log(240));
  }

  _setGanttDayWidth(rawWidth, anchorClientX = null) {
    const container = document.getElementById('gantt-chart-container');
    const oldW = this._ganttPrefs.dayWidth || 64;
    const clamped = Math.max(2, Math.min(480, Number(rawWidth) || 64));
    const newW = clamped < 24 ? Math.round(clamped * 4) / 4 : Math.round(clamped);
    if (Math.abs(newW - oldW) < 1e-4) return;

    let anchorDayCoord = null;
    let cursorOffsetInTrack = 0;
    if (container) {
      const labelW = 300;
      const rect = container.getBoundingClientRect();
      cursorOffsetInTrack = anchorClientX !== null
        ? Math.max(0, anchorClientX - rect.left - labelW)
        : Math.max(0, (container.clientWidth - labelW) / 2);
      anchorDayCoord = (container.scrollLeft + cursorOffsetInTrack) / oldW;
    }

    this._ganttPrefs.dayWidth = newW;
    this._saveGanttPrefs(this._ganttPrefs, false);
    this._syncGanttZoomControls();
    this._renderGanttChart();

    if (container && anchorDayCoord !== null) {
      container.scrollLeft = Math.max(0, Math.round(anchorDayCoord * newW - cursorOffsetInTrack));
    }
  }

  _fitGanttHorizontal() {
    const container = document.getElementById('gantt-chart-container');
    const sched = this._lastGanttSchedule || this._computeGanttSchedule();
    if (!container || !sched || !sched.days || sched.days.length === 0) return;
    const availW = Math.max(160, container.clientWidth - 304);
    const rawTarget = Math.max(2, Math.min(480, availW / sched.days.length));
    const targetW = rawTarget < 24 ? Math.floor(rawTarget * 4) / 4 : Math.floor(rawTarget);
    this._ganttPrefs.dayWidth = Math.max(2, targetW);
    this._saveGanttPrefs(this._ganttPrefs);
    this._syncGanttZoomControls();
    this._renderGanttChart();
    container.scrollLeft = 0;
  }

  _syncGanttZoomControls() {
    const w = this._ganttPrefs.dayWidth || 64;
    const slider = document.getElementById('gantt-zoom-slider');
    const label = document.getElementById('gantt-zoom-label');
    if (slider) slider.value = this._ganttDayWToSlider(w);
    if (label) label.textContent = `${Math.max(3, Math.round((w / 64) * 100))}%`;
  }

  _syncGanttInputsFromPrefs() {
    const p = this._ganttPrefs;
    const wdSet = new Set(p.workingDays);
    document.querySelectorAll('#gantt-weekdays-row .gantt-weekday-btn').forEach((btn) => {
      const dow = parseInt(btn.getAttribute('data-dow'), 10);
      btn.classList.toggle('active', wdSet.has(dow));
    });
    const hoursInp = document.getElementById('gantt-hours-per-day');
    const startHourInp = document.getElementById('gantt-start-hour');
    const startDateInp = document.getElementById('gantt-start-date');
    if (hoursInp) hoursInp.value = p.hoursPerDay;
    if (startHourInp) startHourInp.value = p.startHour;
    if (startDateInp) startDateInp.value = p.startDate;
    this._syncGanttZoomControls();
  }

  _formatDateKey(d) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  _parseDateKey(str) {
    const [y, m, d] = String(str || '').split('-').map(Number);
    if (!y || !m || !d) return new Date();
    return new Date(y, m - 1, d);
  }

  _formatClockMinutes(totalMin) {
    const mRound = Math.round(totalMin);
    const hh = Math.floor(mRound / 60) % 24;
    const mm = mRound % 60;
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  }

  _renderGanttCalendar() {
    const monthLabel = document.getElementById('gantt-cal-month-label');
    const daysGrid = document.getElementById('gantt-cal-days');
    const chipsBox = document.getElementById('gantt-holidays-chips');
    if (!daysGrid || !monthLabel) return;

    const yr = this._ganttCalMonth.getFullYear();
    const mo = this._ganttCalMonth.getMonth();
    monthLabel.textContent = new Date(yr, mo, 1).toLocaleDateString('ro-RO', { month: 'long', year: 'numeric' });

    const firstDow = (new Date(yr, mo, 1).getDay() + 6) % 7; // 0 = Lu .. 6 = Du
    const daysInMonth = new Date(yr, mo + 1, 0).getDate();
    const wdSet = new Set(this._ganttPrefs.workingDays);
    const holSet = new Set(this._ganttPrefs.holidays);
    const todayKey = this._formatDateKey(new Date());

    let html = '';
    for (let i = 0; i < firstDow; i++) {
      html += '<span class="gantt-cal-day is-empty"></span>';
    }
    for (let day = 1; day <= daysInMonth; day++) {
      const dObj = new Date(yr, mo, day);
      const dKey = this._formatDateKey(dObj);
      const isWork = wdSet.has(dObj.getDay());
      const isHol = holSet.has(dKey);
      const isToday = dKey === todayKey;
      const cls = [
        'gantt-cal-day',
        !isWork ? 'is-nonwork' : '',
        isHol ? 'is-holiday' : '',
        isToday ? 'is-today' : '',
      ].filter(Boolean).join(' ');
      html += `<button type="button" class="${cls}" data-date="${dKey}" title="Click pentru a marca/demarca zi liberă">${day}</button>`;
    }
    daysGrid.innerHTML = html;

    daysGrid.querySelectorAll('.gantt-cal-day[data-date]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dk = btn.getAttribute('data-date');
        const set = new Set(this._ganttPrefs.holidays);
        if (set.has(dk)) set.delete(dk);
        else set.add(dk);
        this._ganttPrefs.holidays = Array.from(set).sort();
        this._saveGanttPrefs(this._ganttPrefs);
        this._renderGanttCalendar();
        this._renderGanttChart();
      });
    });

    if (chipsBox) {
      const sortedHols = [...this._ganttPrefs.holidays].sort();
      chipsBox.innerHTML = sortedHols.map((dk) => {
        const d = this._parseDateKey(dk);
        const lbl = d.toLocaleDateString('ro-RO', { day: '2-digit', month: '2-digit' });
        return `<span class="gantt-holiday-chip" data-del-hol="${dk}" title="Elimină ${dk}">${lbl} ✕</span>`;
      }).join('');
      chipsBox.querySelectorAll('[data-del-hol]').forEach((chip) => {
        chip.addEventListener('click', () => {
          const dk = chip.getAttribute('data-del-hol');
          this._ganttPrefs.holidays = this._ganttPrefs.holidays.filter((x) => x !== dk);
          this._saveGanttPrefs(this._ganttPrefs);
          this._renderGanttCalendar();
          this._renderGanttChart();
        });
      });
    }
  }

  _interleaveDisciplineItems(items) {
    if (!Array.isArray(items) || items.length <= 1) return Array.isArray(items) ? [...items] : [];
    const courses = items.filter((it) => it.kind === 'curs');
    const seminars = items.filter((it) => it.kind === 'seminar');
    const labs = items.filter((it) => it.kind === 'laborator');
    const teme = items.filter((it) => it.kind === 'tema');
    const projects = items.filter((it) => it.kind === 'proiect');
    const others = items.filter((it) => !['curs', 'seminar', 'laborator', 'tema', 'proiect'].includes(it.kind));

    let anchors = [];
    let groups = [];
    if (courses.length > 0) {
      anchors = courses;
      groups = [seminars, labs, teme, projects, others];
    } else if (seminars.length > 0) {
      anchors = seminars;
      groups = [labs, teme, projects, others];
    } else if (labs.length > 0) {
      anchors = labs;
      groups = [teme, projects, others];
    } else if (teme.length > 0) {
      anchors = teme;
      groups = [projects, others];
    } else if (projects.length > 0) {
      anchors = projects;
      groups = [others];
    } else {
      return [...items];
    }

    const nAnch = anchors.length;
    const afterBuckets = Array.from({ length: nAnch + 1 }, () => []);
    groups.forEach((grp) => {
      const k = grp.length;
      if (k === 0) return;
      grp.forEach((item, idx) => {
        const j = idx + 1;
        const pos = Math.max(1, Math.min(nAnch, Math.floor((j * nAnch) / k + 0.5)));
        afterBuckets[pos].push(item);
      });
    });

    const ordered = [];
    anchors.forEach((anch, idx) => {
      ordered.push(anch);
      ordered.push(...afterBuckets[idx + 1]);
    });
    return ordered;
  }

  _computeGanttSchedule() {
    const view = this.activeView || this.computeActiveView();
    const nodes = (view && Array.isArray(view.nodes)) ? view.nodes : [];
    const edges = (view && Array.isArray(view.edges)) ? view.edges.filter((e) => e.status !== 'rejected') : [];
    const positions = (view && view.layout && view.layout.positions) || {};
    const prefs = this._ganttPrefs;
    const wdSet = new Set(prefs.workingDays);
    const holSet = new Set(prefs.holidays);
    const hoursPerDay = Math.max(0.5, Number(prefs.hoursPerDay) || 4);
    const [sh, sm] = String(prefs.startHour || '09:00').split(':').map(Number);
    const dayStartMin = (Number.isFinite(sh) ? sh : 9) * 60 + (Number.isFinite(sm) ? sm : 0);
    const startDateObj = this._parseDateKey(prefs.startDate);

    if (nodes.length === 0 || wdSet.size === 0) {
      return { rows: [], days: [], totalWorkingDays: 0, totalCalendarDays: 0, totalRemainingHours: 0, totalHours: 0, noWorkingDays: wdSet.size === 0 };
    }

    const kindLabels = { curs: 'Curs', seminar: 'Seminar', laborator: 'Lab', tema: 'Temă', proiect: 'Proiect' };
    const nodeMap = new Map();
    const infoMap = new Map();

    nodes.forEach((node) => {
      nodeMap.set(node.id, node);
      const pos = positions[node.id] || [0, 0];
      let totalHours = 0;
      let pct = 0;
      const activities = [];

      if (this.currentKind === 'disciplines') {
        totalHours = Number(node.total_hours || 0);
        pct = Math.max(0, Math.min(100, Number(node.completion_pct || 0)));
        if (totalHours <= 0 && Array.isArray(node.items) && node.items.length > 0) {
          totalHours = node.items.reduce((s, it) => s + Number(it.hours || 2), 0);
        }
        if (totalHours <= 0) totalHours = 2;
        const remTotal = Math.max(0, +(totalHours * (1 - pct / 100)).toFixed(2));
        if (remTotal > 0.001) {
          if (Array.isArray(node.items) && node.items.length > 0) {
            let orderedItems = [];
            if (Array.isArray(node.scheduled_item_keys) && node.scheduled_item_keys.length > 0) {
              const byKey = new Map(node.items.map((it) => [it.key, it]));
              const seen = new Set();
              node.scheduled_item_keys.forEach((k) => {
                if (byKey.has(k) && !seen.has(k)) {
                  orderedItems.push(byKey.get(k));
                  seen.add(k);
                }
              });
              this._interleaveDisciplineItems(node.items).forEach((it) => {
                if (!seen.has(it.key)) orderedItems.push(it);
              });
            } else {
              orderedItems = this._interleaveDisciplineItems(node.items);
            }

            const kindCounters = {};
            orderedItems.forEach((it) => {
              const kType = it.kind || 'activitate';
              kindCounters[kType] = (kindCounters[kType] || 0) + 1;
              const ih = Number(it.hours || 2);
              const ip = Math.max(0, Math.min(100, Number(it.progress || 0)));
              const irem = +(ih * (1 - ip / 100)).toFixed(2);
              if (irem > 0.001) {
                const kLbl = kindLabels[it.kind] || it.kind || 'Activitate';
                const mNum = String(it.key || '').match(/_(\d+)$/);
                activities.push({
                  label: `${kLbl} ${mNum ? mNum[1] : kindCounters[kType]}`,
                  kind: it.kind || '',
                  hours: irem,
                });
              }
            });
          }
          if (activities.length === 0) {
            activities.push({ label: node.initials || node.title, kind: '', hours: remTotal });
          }
        }
      } else {
        totalHours = Number(node.hours ?? 2);
        if (totalHours <= 0) totalHours = 2;
        pct = Math.max(0, Math.min(100, Number(node.progress ?? 0)));
        const remTotal = Math.max(0, +(totalHours * (1 - pct / 100)).toFixed(2));
        if (remTotal > 0.001) {
          activities.push({ label: node.item_label || node.title, kind: node.item_kind || '', hours: remTotal });
        }
      }

      const remHours = +(activities.reduce((s, a) => s + a.hours, 0)).toFixed(2);
      infoMap.set(node.id, {
        node,
        id: node.id,
        title: node.title || node.id,
        initials: node.initials || '',
        color: node.color || '#3b82f6',
        posX: Number(pos[0] || 0),
        posY: Number(pos[1] || 0),
        learningRank: Number(node.learning_rank ?? 999999),
        totalHours: +totalHours.toFixed(2),
        completionPct: pct,
        remainingHours: remHours,
        activities,
        actIdx: 0,
        segments: [],
        startInfo: null,
        endInfo: null,
      });
    });

    const sortByMap = (aId, bId) => {
      const a = infoMap.get(aId);
      const b = infoMap.get(bId);
      if (Math.abs(a.posY - b.posY) > 16) return a.posY - b.posY;
      if (Math.abs(a.posX - b.posX) > 10) return a.posX - b.posX;
      return a.learningRank - b.learningRank;
    };

    const inDeg = new Map();
    const succ = new Map();
    nodes.forEach((n) => {
      inDeg.set(n.id, 0);
      succ.set(n.id, []);
    });
    edges.forEach((e) => {
      if (inDeg.has(e.src) && inDeg.has(e.dst) && e.src !== e.dst) {
        succ.get(e.src).push(e.dst);
        inDeg.set(e.dst, inDeg.get(e.dst) + 1);
      }
    });

    const isWorkingDayOffset = (offset) => {
      const d = new Date(startDateObj.getFullYear(), startDateObj.getMonth(), startDateObj.getDate() + offset);
      const key = this._formatDateKey(d);
      return wdSet.has(d.getDay()) && !holSet.has(key);
    };

    const findNextWorkingDay = (offset) => {
      let cur = offset;
      for (let guard = 0; guard < 3650; guard++) {
        if (isWorkingDayOffset(cur)) return cur;
        cur++;
      }
      return offset;
    };

    const completedSet = new Set();
    const scheduledOrder = [];
    let readyQueue = [];

    const unlockZeroHourNodes = () => {
      let changed = true;
      while (changed) {
        changed = false;
        nodes.forEach((n) => {
          if (!completedSet.has(n.id) && inDeg.get(n.id) === 0 && infoMap.get(n.id).remainingHours <= 0.001) {
            completedSet.add(n.id);
            scheduledOrder.push(n.id);
            succ.get(n.id).forEach((sid) => inDeg.set(sid, Math.max(0, inDeg.get(sid) - 1)));
            changed = true;
          }
        });
      }
    };

    unlockZeroHourNodes();
    nodes.forEach((n) => {
      if (!completedSet.has(n.id) && inDeg.get(n.id) === 0) {
        readyQueue.push(n.id);
      }
    });
    readyQueue.sort(sortByMap);

    let curDayOffset = findNextWorkingDay(0);
    let curHourInDay = 0;
    let rrIdx = 0;
    let maxUsedDayOffset = -1;
    const usedWorkingDays = new Set();

    while (completedSet.size < nodes.length) {
      if (readyQueue.length === 0) {
        const remainingIds = nodes.map((n) => n.id).filter((id) => !completedSet.has(id));
        if (remainingIds.length === 0) break;
        remainingIds.sort((a, b) => (inDeg.get(a) - inDeg.get(b)) || sortByMap(a, b));
        readyQueue.push(remainingIds[0]);
      }

      if (rrIdx >= readyQueue.length) rrIdx = 0;
      const curId = readyQueue[rrIdx];
      const info = infoMap.get(curId);

      if (info.actIdx >= info.activities.length) {
        readyQueue.splice(rrIdx, 1);
        completedSet.add(curId);
        scheduledOrder.push(curId);
        succ.get(curId).forEach((sid) => {
          inDeg.set(sid, Math.max(0, inDeg.get(sid) - 1));
          if (!completedSet.has(sid) && inDeg.get(sid) === 0 && !readyQueue.includes(sid)) {
            if (infoMap.get(sid).remainingHours <= 0.001) {
              completedSet.add(sid);
              scheduledOrder.push(sid);
            } else {
              readyQueue.push(sid);
            }
          }
        });
        unlockZeroHourNodes();
        readyQueue.sort(sortByMap);
        continue;
      }

      const act = info.activities[info.actIdx];
      info.actIdx++;
      let remAct = act.hours;

      while (remAct > 1e-5) {
        curDayOffset = findNextWorkingDay(curDayOffset);
        const avail = hoursPerDay - curHourInDay;
        if (avail <= 1e-5) {
          curDayOffset = findNextWorkingDay(curDayOffset + 1);
          curHourInDay = 0;
          continue;
        }
        const take = Math.min(remAct, avail);
        const dObj = new Date(startDateObj.getFullYear(), startDateObj.getMonth(), startDateObj.getDate() + curDayOffset);
        const dKey = this._formatDateKey(dObj);
        const sMin = dayStartMin + curHourInDay * 60;
        const eMin = dayStartMin + (curHourInDay + take) * 60;

        if (!info.startInfo) {
          info.startInfo = { dayOffset: curDayOffset, dateObj: dObj, dateKey: dKey, clock: this._formatClockMinutes(sMin) };
        }
        info.endInfo = { dayOffset: curDayOffset, dateObj: dObj, dateKey: dKey, clock: this._formatClockMinutes(eMin) };
        info.segments.push({
          dayOffset: curDayOffset,
          dateKey: dKey,
          startFrac: curHourInDay / hoursPerDay,
          widthFrac: take / hoursPerDay,
          startClock: this._formatClockMinutes(sMin),
          endClock: this._formatClockMinutes(eMin),
          hours: +take.toFixed(2),
          activityLabel: act.label,
          activityKind: act.kind || '',
        });

        usedWorkingDays.add(curDayOffset);
        if (curDayOffset > maxUsedDayOffset) maxUsedDayOffset = curDayOffset;

        curHourInDay += take;
        remAct -= take;
        if (curHourInDay >= hoursPerDay - 1e-5) {
          curDayOffset = findNextWorkingDay(curDayOffset + 1);
          curHourInDay = 0;
        }
      }

      if (info.actIdx >= info.activities.length) {
        readyQueue.splice(rrIdx, 1);
        completedSet.add(curId);
        scheduledOrder.push(curId);
        succ.get(curId).forEach((sid) => {
          inDeg.set(sid, Math.max(0, inDeg.get(sid) - 1));
          if (!completedSet.has(sid) && inDeg.get(sid) === 0 && !readyQueue.includes(sid)) {
            if (infoMap.get(sid).remainingHours <= 0.001) {
              completedSet.add(sid);
              scheduledOrder.push(sid);
            } else {
              readyQueue.push(sid);
            }
          }
        });
        unlockZeroHourNodes();
        readyQueue.sort(sortByMap);
      } else {
        rrIdx = (rrIdx + 1) % readyQueue.length;
      }
    }

    const totalDaysSpan = maxUsedDayOffset >= 0 ? maxUsedDayOffset + 1 : 0;
    const days = [];
    for (let i = 0; i < totalDaysSpan; i++) {
      const d = new Date(startDateObj.getFullYear(), startDateObj.getMonth(), startDateObj.getDate() + i);
      const dk = this._formatDateKey(d);
      days.push({
        dayOffset: i,
        dateObj: d,
        dateKey: dk,
        dowLabel: d.toLocaleDateString('ro-RO', { weekday: 'short' }).replace('.', ''),
        dateLabel: d.toLocaleDateString('ro-RO', { day: '2-digit', month: '2-digit' }),
        isWork: wdSet.has(d.getDay()),
        isHoliday: holSet.has(dk),
      });
    }

    const rows = scheduledOrder.map((id) => infoMap.get(id));
    const totalRemainingHours = +rows.reduce((s, r) => s + r.remainingHours, 0).toFixed(2);
    const totalHours = +rows.reduce((s, r) => s + r.totalHours, 0).toFixed(2);
    const lastRowEnd = rows.reduce((latest, r) => {
      if (!r.endInfo) return latest;
      if (!latest || r.endInfo.dayOffset > latest.dayOffset) return r.endInfo;
      return latest;
    }, null);

    return {
      rows,
      days,
      totalWorkingDays: usedWorkingDays.size,
      totalCalendarDays: totalDaysSpan,
      totalRemainingHours,
      totalHours,
      endInfo: lastRowEnd,
      noWorkingDays: false,
    };
  }

  _renderGanttChart() {
    const container = document.getElementById('gantt-chart-container');
    const statsEl = document.getElementById('gantt-summary-stats');
    const badgeEl = document.getElementById('gantt-canvas-badge');
    if (!container) return;

    const isEnG = !window.I18N || window.I18N.lang === 'en';
    const kindLabels = isEnG
      ? { disciplines: 'Courses', courses: 'Activities', topics: 'Topics' }
      : { disciplines: 'Discipline', courses: 'Cursuri', topics: 'Tematici' };
    if (badgeEl) {
      badgeEl.textContent = this.activeCanvas
        ? `${this.activeCanvas.name} (${kindLabels[this.activeCanvas.kind] || this.activeCanvas.kind})`
        : `Global (${kindLabels[this.currentKind] || this.currentKind})`;
    }

    const sched = this._computeGanttSchedule();
    this._lastGanttSchedule = sched;

    if (statsEl) {
      if (sched.noWorkingDays) {
        statsEl.innerHTML = `<span class="gantt-stat-pill">${isEnG ? 'Select at least one working day' : 'Selectează cel puțin o zi lucrătoare'}</span>`;
      } else {
        const endStr = sched.endInfo
          ? `${sched.endInfo.dateObj.toLocaleDateString(isEnG ? 'en-US' : 'ro-RO', { day: '2-digit', month: '2-digit', year: 'numeric' })} ${sched.endInfo.clock}`
          : (isEnG ? 'Completed' : 'Finalizat');
        statsEl.innerHTML = isEnG
          ? `
            <span class="gantt-stat-pill">Est. days: <strong>${sched.totalWorkingDays} working</strong> (${sched.totalCalendarDays} calendar)</span>
            <span class="gantt-stat-pill">Completion: <strong>${endStr}</strong></span>
            <span class="gantt-stat-pill">Remaining hours: <strong>${sched.totalRemainingHours}h</strong> / ${sched.totalHours}h</span>
          `
          : `
            <span class="gantt-stat-pill">Zile estimate: <strong>${sched.totalWorkingDays} lucrătoare</strong> (${sched.totalCalendarDays} calendaristice)</span>
            <span class="gantt-stat-pill">Finalizare: <strong>${endStr}</strong></span>
            <span class="gantt-stat-pill">Ore rămase: <strong>${sched.totalRemainingHours}h</strong> / ${sched.totalHours}h</span>
          `;
      }
    }

    if (sched.noWorkingDays) {
      container.innerHTML = `<div class="gantt-empty-state">${isEnG ? 'Select at least one working day of the week to compute the Gantt chart.' : 'Selectează cel puțin o zi lucrătoare din săptămână pentru a calcula diagrama Gantt.'}</div>`;
      return;
    }
    if (sched.rows.length === 0) {
      container.innerHTML = '<div class="gantt-empty-state">Canvas-ul curent nu conține materii/elemente. Adaugă chenare din panoul lateral pentru a genera diagrama Gantt.</div>';
      return;
    }

    const dayW = Math.max(2, Math.min(480, Number(this._ganttPrefs.dayWidth) || 64));
    const availTrackW = Math.max(300, (container.clientWidth || 900) - 302);
    const minVisibleDays = Math.ceil(availTrackW / dayW);
    const displayDays = [...sched.days];
    if (displayDays.length > 0 && displayDays.length < minVisibleDays) {
      const firstDate = displayDays[0].dateObj;
      const wdSet = new Set(this._ganttPrefs.workingDays);
      const holSet = new Set(this._ganttPrefs.holidays);
      for (let i = displayDays.length; i < minVisibleDays; i++) {
        const d = new Date(firstDate.getFullYear(), firstDate.getMonth(), firstDate.getDate() + i);
        const dk = this._formatDateKey(d);
        displayDays.push({
          dayOffset: i,
          dateObj: d,
          dateKey: dk,
          dowLabel: d.toLocaleDateString('ro-RO', { weekday: 'short' }).replace('.', ''),
          dateLabel: d.toLocaleDateString('ro-RO', { day: '2-digit', month: '2-digit' }),
          isWork: wdSet.has(d.getDay()),
          isHoliday: holSet.has(dk),
        });
      }
    }

    const totalTrackW = Math.max(Math.round(dayW), Math.round(displayDays.length * dayW));
    const hoursPerDay = Math.max(0.5, Number(this._ganttPrefs.hoursPerDay) || 4);
    const [sh, sm] = String(this._ganttPrefs.startHour || '09:00').split(':').map(Number);
    const dayStartMin = (Number.isFinite(sh) ? sh : 9) * 60 + (Number.isFinite(sm) ? sm : 0);

    const RO_MONTHS = ['IAN', 'FEB', 'MAR', 'APR', 'MAI', 'IUN', 'IUL', 'AUG', 'SEP', 'OCT', 'NOI', 'DEC'];
    const groupMode = dayW < 8.5 ? 'month' : (dayW < 26 ? 'quarter' : 'day');

    let headerDaysHtml = '';
    let bgColsHtml = '';

    if (groupMode === 'day') {
      const subCount = dayW >= 300 ? 4 : (dayW >= 150 ? 2 : 0);
      let subHoursHtml = '';
      if (subCount > 0) {
        const ticks = [];
        for (let s = 0; s < subCount; s++) {
          const mOff = dayStartMin + (s / subCount) * hoursPerDay * 60;
          ticks.push(`<span>${this._formatClockMinutes(mOff)}</span>`);
        }
        subHoursHtml = `<div class="gantt-day-subhours">${ticks.join('')}</div>`;
      }

      headerDaysHtml = displayDays.map((d) => {
        const cls = ['gantt-day-cell', !d.isWork ? 'is-nonwork' : '', d.isHoliday ? 'is-holiday' : ''].filter(Boolean).join(' ');
        if (dayW < 42) {
          return `<div class="${cls}" title="${d.dowLabel} ${d.dateKey}"><span class="gd-dow">${d.dowLabel.slice(0, 2)}</span><span class="gd-date">${d.dateObj.getDate()}</span></div>`;
        }
        return `<div class="${cls}" title="${d.dateKey}"><span class="gd-dow">${d.dowLabel}</span><span class="gd-date">${d.dateLabel}</span>${d.isWork && !d.isHoliday ? subHoursHtml : ''}</div>`;
      }).join('');

      const subWStyle = subCount > 0 ? ` style="--gantt-sub-w:${100 / subCount}%;"` : '';
      bgColsHtml = displayDays.map((d) => {
        const hasSub = subCount > 0 && d.isWork && !d.isHoliday;
        const cls = ['gantt-track-bg-col', !d.isWork ? 'is-nonwork' : '', d.isHoliday ? 'is-holiday' : '', hasSub ? 'has-subgrid' : ''].filter(Boolean).join(' ');
        return `<div class="${cls}"${hasSub ? subWStyle : ''}></div>`;
      }).join('');
    } else {
      const buckets = [];
      displayDays.forEach((d, idx) => {
        const yr = d.dateObj.getFullYear();
        const mo = d.dateObj.getMonth();
        const moName = RO_MONTHS[mo];
        const dom = d.dateObj.getDate();
        const q = dom <= 7 ? 1 : (dom <= 15 ? 2 : (dom <= 23 ? 3 : 4));
        const key = groupMode === 'quarter' ? `${yr}-${mo}-Q${q}` : `${yr}-${mo}`;
        const label = groupMode === 'quarter' ? `Q${q} ${moName}` : moName;
        const shortLabel = groupMode === 'quarter' ? `Q${q}` : moName;
        const prev = buckets.length > 0 ? buckets[buckets.length - 1] : null;
        if (prev && prev.key === key) {
          prev.endIdx = idx;
          prev.endDateKey = d.dateKey;
        } else {
          buckets.push({
            key,
            label,
            shortLabel,
            startIdx: idx,
            endIdx: idx,
            startDateKey: d.dateKey,
            endDateKey: d.dateKey,
          });
        }
      });

      headerDaysHtml = buckets.map((b) => {
        const cStart = Math.round(b.startIdx * dayW);
        const cEnd = Math.round((b.endIdx + 1) * dayW);
        const colW = Math.max(1, cEnd - cStart);
        const txt = colW >= 46 ? b.label : (colW >= 22 ? b.shortLabel : '');
        const tip = `${b.label} (${b.startDateKey} → ${b.endDateKey})`;
        return `<div class="gantt-day-cell is-grouped" style="width:${colW}px;min-width:${colW}px;" title="${tip}"><span class="gd-group-label">${txt}</span></div>`;
      }).join('');

      bgColsHtml = buckets.map((b) => {
        const cStart = Math.round(b.startIdx * dayW);
        const cEnd = Math.round((b.endIdx + 1) * dayW);
        const colW = Math.max(1, cEnd - cStart);
        return `<div class="gantt-track-bg-col is-grouped" style="width:${colW}px;min-width:${colW}px;"></div>`;
      }).join('');
    }

    const fmtShort = (info) => {
      if (!info) return '';
      return `${info.dateObj.toLocaleDateString('ro-RO', { day: '2-digit', month: '2-digit' })} ${info.clock}`;
    };

    const isAllOffBetween = (endDayOff, startDayOff) => {
      if (startDayOff <= endDayOff + 1) return startDayOff === endDayOff + 1;
      for (let dIdx = endDayOff + 1; dIdx < startDayOff; dIdx++) {
        const dayEntry = displayDays[dIdx];
        if (dayEntry && dayEntry.isWork && !dayEntry.isHoliday) return false;
      }
      return true;
    };

    const buildVisualSegments = (segments) => {
      if (!Array.isArray(segments) || segments.length === 0) return [];
      const merged = [];
      segments.forEach((seg) => {
        const sPos = seg.dayOffset + seg.startFrac;
        const ePos = sPos + seg.widthFrac;
        const segPx = seg.widthFrac * dayW;
        const prev = merged.length > 0 ? merged[merged.length - 1] : null;
        const isContiguous = prev && Math.abs(sPos - prev.endPos) < 1e-3;
        const isOffBridge = prev && dayW < 9.5 && prev.endFrac >= 0.999 && seg.startFrac <= 0.001 && isAllOffBetween(prev.endDayOffset, seg.dayOffset);
        const sameAct = prev && prev.lastActivity === seg.activityLabel;
        const shouldMerge = (isContiguous && (sameAct || segPx < 36 || prev.lastSegPx < 36)) || isOffBridge;

        if (shouldMerge) {
          prev.endPos = ePos;
          prev.endDayOffset = seg.dayOffset;
          prev.endFrac = seg.startFrac + seg.widthFrac;
          prev.endDateKey = seg.dateKey;
          prev.endClock = seg.endClock;
          prev.hours = +(prev.hours + seg.hours).toFixed(2);
          prev.lastSegPx = segPx;
          if (seg.activityKind) prev.kinds.add(seg.activityKind);
          if (seg.activityLabel !== prev.lastActivity) {
            prev.activities.push(seg.activityLabel);
            prev.lastActivity = seg.activityLabel;
          }
        } else {
          const kindsSet = new Set();
          if (seg.activityKind) kindsSet.add(seg.activityKind);
          merged.push({
            startPos: sPos,
            endPos: ePos,
            endDayOffset: seg.dayOffset,
            endFrac: seg.startFrac + seg.widthFrac,
            startDateKey: seg.dateKey,
            endDateKey: seg.dateKey,
            startClock: seg.startClock,
            endClock: seg.endClock,
            hours: seg.hours,
            activities: [seg.activityLabel],
            kinds: kindsSet,
            lastActivity: seg.activityLabel,
            lastSegPx: segPx,
          });
        }
      });
      return merged;
    };

    const rowsHtml = sched.rows.map((r) => {
      const intervalStr = r.startInfo && r.endInfo
        ? `${fmtShort(r.startInfo)} → ${fmtShort(r.endInfo)}`
        : 'Finalizat';
      const vSegments = buildVisualSegments(r.segments);
      const barsHtml = r.remainingHours <= 0.001
        ? '<span class="gantt-completed-pill">Finalizat (100%)</span>'
        : vSegments.map((vs) => {
            const leftPx = Math.round(vs.startPos * dayW);
            const rightPx = Math.max(leftPx + 2, Math.round(vs.endPos * dayW));
            const rawW = rightPx - leftPx;
            const gap = rawW >= 7 ? 1 : 0;
            const widthPx = Math.max(2, rawW - gap);
            const actCount = vs.activities.length;
            const labelText = actCount === 1
              ? (widthPx >= 68 ? `${vs.activities[0]} (${vs.hours}h)` : vs.activities[0])
              : (widthPx >= 120
                  ? `${vs.activities[0]} → ${vs.activities[actCount - 1]} (${vs.hours}h)`
                  : `${vs.hours}h (${actCount} act.)`);
            const dateRangeTip = vs.startDateKey === vs.endDateKey
              ? `${vs.startDateKey}: ${vs.startClock} → ${vs.endClock}`
              : `${vs.startDateKey} ${vs.startClock} → ${vs.endDateKey} ${vs.endClock}`;
            const actsTip = actCount <= 5
              ? vs.activities.join(', ')
              : `${vs.activities.slice(0, 3).join(', ')} … ${vs.activities[actCount - 1]} (${actCount} activități)`;
            const tip = `${this.escapeHtmlAttr(r.title)}\n${this.escapeHtmlAttr(actsTip)}\n${dateRangeTip} (${vs.hours}h)`;
            const narrowCls = widthPx < 10 ? ' is-narrow' : '';
            const singleKind = (vs.kinds && vs.kinds.size === 1) ? Array.from(vs.kinds)[0] : '';
            const kindCls = singleKind ? ` gantt-act-${singleKind}` : '';
            const innerLabel = widthPx >= 34 ? `<span class="gantt-bar-label">${this.escapeHtmlAttr(labelText)}</span>` : '';
            return `<div class="gantt-bar-segment${narrowCls}${kindCls}" style="left:${leftPx}px;width:${widthPx}px;background:${this.escapeHtmlAttr(r.color)};" title="${tip}">${innerLabel}</div>`;
          }).join('');

      return `
        <div class="gantt-row">
          <div class="gantt-label-col">
            <div class="gantt-row-title-line">
              <span class="gantt-color-dot" style="background:${this.escapeHtmlAttr(r.color)};"></span>
              <span class="gantt-row-title" title="${this.escapeHtmlAttr(r.title)}">${this.escapeHtmlAttr(r.title)}</span>
            </div>
            <div class="gantt-row-meta">
              <span>${r.remainingHours}h / ${r.totalHours}h (${r.completionPct}%)</span>
              <span class="gantt-row-interval">${intervalStr}</span>
            </div>
          </div>
          <div class="gantt-track" style="width:${totalTrackW}px;">
            <div class="gantt-track-bg">${bgColsHtml}</div>
            ${barsHtml}
          </div>
        </div>
      `;
    }).join('');

    container.innerHTML = `
      <div class="gantt-grid" style="--gantt-day-w:${dayW}px;">
        <div class="gantt-grid-header">
          <div class="gantt-label-col">${isEnG ? 'Course / Study Interval' : 'Materie / Interval Studiu'}</div>
          <div class="gantt-days-header">${headerDaysHtml}</div>
        </div>
        ${rowsHtml}
      </div>
    `;
  }

}
