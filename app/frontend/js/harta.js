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

    this.currentKind = 'disciplines'; // 'disciplines' | 'topics'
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

    this.initEvents();
  }

  initEvents() {
    // Pan & Drag (Click stânga în gol resetează selecția; Click dreapta păstrează selecția și permite drag & drop pe hartă)
    this.viewport.addEventListener('mousedown', (e) => this.onMouseDown(e));
    this.viewport.addEventListener('contextmenu', (e) => e.preventDefault());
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

    // Click delegation pe panoul de inspectare pentru copiere text, prompt Gemini și navigare etichete
    const inspectorPanel = document.getElementById('inspector-panel');
    if (inspectorPanel) {
      inspectorPanel.addEventListener('click', (e) => {
        // 1. Apăsare pe etichetă pentru deschidere explorator la acea locație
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

        // 2. Buton Editare Inline direct pe textul existent (fără chenar, aceeași mărime și font, identic încadrat)
        const inlineEditBtn = e.target.closest('.btn-inline-edit');
        if (inlineEditBtn) {
          e.stopPropagation();
          const actionsGroup = inlineEditBtn.closest('.inspector-actions-group');
          if (!actionsGroup) return;
          const parentContainer = actionsGroup.parentElement;
          if (!parentContainer) return;

          // Dacă deja e în curs de editare pe acest container, ieșim
          if (parentContainer.querySelector('.is-editing-text') || parentContainer.querySelector('.inline-edit-confirm-row')) {
            return;
          }

          const currentText = actionsGroup.getAttribute('data-text') || '';
          const fieldType = actionsGroup.getAttribute('data-field') || 'text';
          const fieldIndex = parseInt(actionsGroup.getAttribute('data-index') || '-1', 10);

          const textEl = parentContainer.querySelector('.panel-title-text, .inspector-card-text, .inspector-body-text') || parentContainer.firstElementChild;
          if (!textEl) return;

          // Activăm contenteditable direct pe textul afișat (fără schimbare de font, fără chenar)
          textEl.setAttribute('contenteditable', 'true');
          textEl.classList.add('is-editing-text');
          textEl.focus();

          // Selectăm conținutul pentru tastare rapidă
          try {
            const range = document.createRange();
            range.selectNodeContents(textEl);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
          } catch (_) {}

          // Ascundem butoanele normale și afișăm bara discretă cu Salvează / Anulează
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
            textEl.textContent = currentText;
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
              await this.saveInlineField(fieldType, fieldIndex, newText);
              textEl.removeAttribute('contenteditable');
              textEl.classList.remove('is-editing-text');
              textEl.textContent = newText;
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

        // 3. Buton Gemini: copiază textul în clipboard și deschide mini browserul popup Gemini
        const geminiBtn = e.target.closest('.btn-gemini-prompt');
        if (geminiBtn) {
          e.stopPropagation();
          const group = geminiBtn.closest('.inspector-actions-group');
          const text = group ? group.getAttribute('data-text') : '';
          if (text) {
            // Copiem textul în clipboard pentru lipire imediată (Ctrl+V)
            if (navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(text).catch(() => this.fallbackCopyText(text));
            } else {
              this.fallbackCopyText(text);
            }

            // Animație subtilă pe iconiță
            geminiBtn.style.transform = 'scale(1.25)';
            setTimeout(() => {
              geminiBtn.style.transform = '';
            }, 300);

            // Notificare toast vizuală
            this.showToast('✓ Text copiat! Lipește cu Ctrl+V în chat-ul Gemini');

            // Deschidem meniul intern dedicat Gemini (fără fereastră separată în taskbar)
            if (API.openGeminiPanel) {
              API.openGeminiPanel();
            } else if (API.openGeminiPopup) {
              API.openGeminiPopup();
            } else {
              window.open('https://gemini.google.com/app', 'GeminiMiniBrowser', 'width=1040,height=780,menubar=no,toolbar=no,location=no,status=no');
            }
          }
          return;
        }

        // 3. Etichetă cuvânt cheie (dedus din materie): copiază "<Nume Materie>: <Cuvânt>" și deschide Gemini
        const keywordChip = e.target.closest('.keyword-chip');
        if (keywordChip) {
          e.stopPropagation();
          const kw = keywordChip.getAttribute('data-keyword') || '';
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

            if (API.openGeminiPanel) {
              API.openGeminiPanel();
            } else if (API.openGeminiPopup) {
              API.openGeminiPopup();
            } else {
              window.open('https://gemini.google.com/app', 'GeminiMiniBrowser', 'width=1040,height=780,menubar=no,toolbar=no,location=no,status=no');
            }
          }
          return;
        }
      });
    }

    // Resize window
    window.addEventListener('resize', () => {
      this.updateEdges();
      this.renderMinimap();
    });
  }

  async loadKind(kind, preserveCamera = false) {
    const isDifferentKind = this.currentKind !== kind;
    const isInitialLoad = !this.graphData;
    this.currentKind = kind;

    if (isDifferentKind) {
      this.manualPositions.clear();
      this.selectedNodeId = null;
      this.isolatedNodeId = null;
      this._savedCameraBeforeIsolate = null;
      this.highlightedDisciplineId = null;
      this.ancestorIds.clear();
      this.descendantIds.clear();
      const inspector = document.getElementById('inspector-panel');
      if (inspector) inspector.classList.remove('open');
      document.querySelectorAll('.tree-level-subj.active-focus').forEach((el) => el.classList.remove('active-focus'));
    }

    try {
      this.graphData = await API.fetchGraph(kind);
      this._nodeMap.clear();
      if (this.graphData && Array.isArray(this.graphData.nodes)) {
        this.graphData.nodes.forEach((n) => this._nodeMap.set(n.id, n));
      }
      this.render();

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
    // Poziționarea manuală a tematicilor este temporară; la actualizarea disciplinelor vizibile dispare
    this.manualPositions.clear();
    if (this.highlightedDisciplineId && this.disabledDisciplines.has(this.highlightedDisciplineId)) {
      this.highlightedDisciplineId = null;
    }
    if (this.currentKind === 'topics' && this.graphData) {
      if (this.isolatedNodeId) {
        const isoNode = this._nodeMap.get(this.isolatedNodeId);
        if (!isoNode || !this.isTopicNodeVisible(isoNode)) {
          this.isolatedNodeId = null;
          this._savedCameraBeforeIsolate = null;
        }
      }
      if (this.selectedNodeId) {
        const selNode = this._nodeMap.get(this.selectedNodeId);
        if (!selNode || !this.isTopicNodeVisible(selNode)) {
          this.clearSelection();
        }
      }
      this.render();
      this.fitToScreen();
    }
  }

  isTopicNodeVisible(node) {
    if (!node) return false;
    if (this.currentKind !== 'topics') return true;
    // Implicit toate disciplinele sunt deselectate până la inițializarea filtrului din explorator
    if (!this._disciplineFilterReady) return false;
    if (this.disabledDisciplines.size === 0) return true;
    return !this.disabledDisciplines.has(node.owner_discipline);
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

    const hasDisabledDiscs = this.currentKind === 'topics' && (!this._disciplineFilterReady || this.disabledDisciplines.size > 0);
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
    const nodeW = baseLayout.node_w || 250;
    const nodeH = baseLayout.node_h || 96;

    let isoTreeIds = null;
    if (hasIsolatedTree) {
      const isoLin = this.computeLocalLineage(this.isolatedNodeId);
      isoTreeIds = new Set([this.isolatedNodeId, ...isoLin.ancestors, ...isoLin.descendants]);
    }

    const visibleNodes = allNodes.filter((n) => {
      if (!this.isTopicNodeVisible(n)) return false;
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

    if (hasDisabledDiscs) {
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

    const visibleEdges = [];
    directEdgeMap.forEach((e) => {
      const children = visSucc.get(e.src) || [];
      const redundant = children.some((w) => w !== e.dst && visReach.get(w) && visReach.get(w).has(e.dst));
      visibleEdges.push({
        ...e,
        is_reduced: !redundant,
      });
    });

    // Calculăm un layout ierarhic mai eficient și mai compact pentru tematicile vizibile
    const compactLayout = this.computeCompactLayout(visibleNodes, visibleEdges, nodeW, nodeH);

    return {
      nodes: visibleNodes,
      edges: visibleEdges,
      layout: compactLayout,
      stubsMap,
    };
  }

  computeCompactLayout(nodes, edges, nodeW = 250, nodeH = 96) {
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

    for (let it = 0; it < 6; it++) {
      const down = it % 2 === 0;
      const startL = down ? 1 : maxLayer - 1;
      const endL = down ? maxLayer + 1 : -1;
      const stepL = down ? 1 : -1;
      for (let L = startL; L !== endL; L += stepL) {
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

    // Spațiere mai compactă și ierarhizare pe verticală cu pas de o jumătate de chenar (0.5 * nodeH)
    const gapX = 24;
    const stepX = nodeW + gapX;
    const staggerStepY = Math.round(nodeH * 0.5);
    const maxPerRow = Math.max(4, Math.min(7, Math.ceil(Math.sqrt(nodes.length * 1.3))));

    const positions = {};
    let prevLastY = null;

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

    // Plasare ierarhizată pe verticală (pas 0.5 * nodeH) și pentru nodurile fără legături vizibile
    if (orphanIds.length > 0) {
      const cols = Math.max(1, Math.min(5, orphanIds.length));
      const ox = mainCoords.length > 0
        ? Math.max(...mainCoords.map((p) => p[0])) + nodeW + gapX * 2
        : 0;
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
      el.className = 'tree-node';
      el.id = `node-${node.id}`;
      el.style.width = `${nodeW}px`;
      el.style.height = `${nodeH}px`;
      el.style.transform = `translate3d(${pos[0]}px, ${pos[1]}px, 0)`;
      el.style.setProperty('--node-color', node.color || '#2563eb');
      el.style.borderColor = node.color || '#2563eb';

      const initials = node.initials || '';
      let badgesHtml = '<span></span>';
      if (this.currentKind === 'disciplines') {
        const progLabel = node.program === 'master' ? 'Master' : 'Licență';
        const yearLabel = `An ${node.year || 1}`;
        const semLabel = `Sem ${node.semester || 1}`;
        badgesHtml = `
          <div class="node-tags">
            <span class="node-badge clickable-tag" data-disc-id="${node.id}" data-level="program" title="Deschide în explorator">${progLabel}</span>
            <span class="node-badge clickable-tag" data-disc-id="${node.id}" data-level="year" title="Deschide în explorator">${yearLabel}</span>
            <span class="node-badge clickable-tag" data-disc-id="${node.id}" data-level="semester" title="Deschide în explorator">${semLabel}</span>
          </div>
        `;
      } else if (this.currentKind === 'topics') {
        const srcItems = this.getTopicSourceItems(node);
        if (srcItems.length > 0) {
          const visibleItems = srcItems.slice(0, 2);
          const extraCount = srcItems.length - visibleItems.length;
          badgesHtml = `
            <div class="node-tags">
              ${visibleItems.map((si) => `<span class="node-badge clickable-tag" data-disc-id="${si.discId || node.owner_discipline || ''}" data-item-key="${si.itemKey || ''}" title="Deschide în explorator: ${si.label}">${si.label}</span>`).join('')}
              ${extraCount > 0 ? `<span class="node-badge clickable-tag" data-disc-id="${node.owner_discipline || ''}" title="Deschide în explorator">+${extraCount}</span>` : ''}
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

      const initialsDiscId = this.currentKind === 'disciplines' ? node.id : (node.owner_discipline || (node.disciplines?.[0]?.id) || '');

      // Vizibilitate buline: afișate dacă nodul nu e conectat SAU dacă nodul este selectat (în focus)
      const hasIn = (inDegree.get(node.id) || 0) > 0;
      const hasOut = (outDegree.get(node.id) || 0) > 0;
      const isFocused = this.selectedNodeId === node.id;
      if (isFocused || !hasIn) el.classList.add('show-port-top');
      if (isFocused || !hasOut) el.classList.add('show-port-bottom');

      el.innerHTML = `
        <div class="node-port port-top" data-port="top" title="Conexiune intrare (precondiție)"></div>
        ${topStubsHtml}
        <div class="node-header">
          <div class="node-title" title="${this.escapeHtmlAttr(node.title || '')}">${node.title}</div>
        </div>
        <div class="node-meta">
          ${badgesHtml}
          <span class="node-initials-badge clickable-tag" data-disc-id="${initialsDiscId}" title="Deschide materia în explorator">${initials}</span>
        </div>
        ${bottomStubsHtml}
        <div class="node-port port-bottom" data-port="bottom" title="Trage o conexiune de aici"></div>
      `;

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
        if (e.target.closest('.clickable-tag, .node-edit-btn, .node-port')) {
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

      let cls = `edge-path ${edge.status || 'accepted'}`;
      if (this.selectedNodeId) {
        if (this.ancestorIds.has(edge.src) && (this.ancestorIds.has(edge.dst) || edge.dst === this.selectedNodeId)) {
          cls += ' highlight-ancestor';
        } else if (this.descendantIds.has(edge.dst) && (this.descendantIds.has(edge.src) || edge.src === this.selectedNodeId)) {
          cls += ' highlight-descendant';
        } else {
          cls += ' dimmed';
        }
      } else if (this.highlightedDisciplineId && this.currentKind === 'topics') {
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

  formatSourceItem(raw) {
    const s = String(raw || '').trim();
    const m = s.match(/^(curs|laborator|seminar|proiect|bibliografie)[_\s-]*(\d+)$/i);
    if (!m) return s;
    const kindMap = {
      curs: 'Curs',
      laborator: 'Laborator',
      seminar: 'Seminar',
      proiect: 'Proiect',
      bibliografie: 'Bibliografie',
    };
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

  renderActionsHtml(text, fieldType = 'text', fieldIndex = -1) {
    const safeText = this.escapeHtmlAttr(text);
    return `
      <span class="inspector-actions-group" data-text="${safeText}" data-field="${fieldType}" data-index="${fieldIndex}">
        <button class="inspector-action-btn btn-inline-edit" type="button" title="Editează acest text">
          <svg class="action-icon icon-pencil" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 20h9"></path>
            <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
          </svg>
        </button>
        <button class="inspector-action-btn btn-gemini-prompt" type="button" title="Copiază în clipboard și deschide Gemini">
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

  clearSelection() {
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

    const panel = document.getElementById('inspector-panel');
    if (panel) panel.classList.remove('open');
  }

  applyHighlights() {
    this.updateNodePortsVisibility();
    const hasSelection = this.selectedNodeId !== null;
    const hasDiscHighlight = !hasSelection && this.highlightedDisciplineId !== null && this.currentKind === 'topics';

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
        <div class="inspector-section-title">Conexiuni Active (${inConns.length + outConns.length})</div>
        ${inConns.length > 0 ? `<div class="inspector-conn-sublabel">Precondiții:</div>${inRows}` : ''}
        ${outConns.length > 0 ? `<div class="inspector-conn-sublabel">Conduce la:</div>${outRows}` : ''}
      </div>
    `;
  }

  showInspector(node) {
    const panel = document.getElementById('inspector-panel');
    const titleEl = document.getElementById('inspector-title');
    const tagsEl = document.getElementById('inspector-tags');
    const bodyEl = document.getElementById('inspector-body');

    const titleText = node.title || '';
    titleEl.innerHTML = `
      <span class="panel-title-text">${titleText}</span>
      ${this.renderActionsHtml(titleText, 'title')}
    `;

    const targetDiscId = this.currentKind === 'disciplines'
      ? node.id
      : (node.owner_discipline || (Array.isArray(node.disciplines) && node.disciplines[0] && node.disciplines[0].id) || '');

    const progLabel = node.program === 'master' ? 'Master' : 'Licență';
    const yearLabel = `An ${node.year || 1}`;
    const semLabel = `Sem ${node.semester || 1}`;

    const tags = [
      { label: progLabel, discId: targetDiscId, level: 'program', program: node.program, year: node.year, semester: node.semester },
      { label: yearLabel, discId: targetDiscId, level: 'year', program: node.program, year: node.year, semester: node.semester },
      { label: semLabel, discId: targetDiscId, level: 'semester', program: node.program, year: node.year, semester: node.semester },
    ];

    if (this.currentKind === 'disciplines') {
      const cursCnt = Number(node.curs_count || 0);
      const labCnt = Number(node.lab_count || 0);
      const semCnt = Number(node.sem_count || 0);
      const projCnt = Number(node.proj_count || 0);
      const bibCnt = Number(node.bib_count || 0);

      if (cursCnt > 0) tags.push({ label: `${cursCnt} ${cursCnt === 1 ? 'Curs' : 'Cursuri'}`, discId: node.id, catKey: 'curs' });
      if (labCnt > 0) tags.push({ label: `${labCnt} ${labCnt === 1 ? 'Laborator' : 'Laboratoare'}`, discId: node.id, catKey: 'laborator' });
      if (semCnt > 0) tags.push({ label: `${semCnt} ${semCnt === 1 ? 'Seminar' : 'Seminare'}`, discId: node.id, catKey: 'seminar' });
      if (projCnt > 0) tags.push({ label: `${projCnt} ${projCnt === 1 ? 'Proiect' : 'Proiecte'}`, discId: node.id, catKey: 'proiect' });
      if (bibCnt > 0) tags.push({ label: `${bibCnt} ${bibCnt === 1 ? 'Sursă bibliografică' : 'Surse bibliografice'}`, discId: node.id, catKey: 'bibliografie' });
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

    if (tagsEl) {
      tagsEl.innerHTML = tags
        .map((t) => `
          <span class="inspector-tag clickable-tag"
                data-disc-id="${t.discId || ''}"
                data-cat-key="${t.catKey || ''}"
                data-item-key="${t.itemKey || ''}"
                data-level="${t.level || ''}"
                data-program="${t.program || ''}"
                data-year="${t.year || ''}"
                data-semester="${t.semester || ''}"
                title="Deschide în explorator: ${t.label}">
            ${t.label}
          </span>
        `)
        .join('');
    }

    const sections = [];

    if (this.currentKind === 'disciplines') {
      const compList = Array.isArray(node.competente_list) ? node.competente_list : [];
      const obList = Array.isArray(node.obiective_list) ? node.obiective_list : [];
      const condList = Array.isArray(node.conditii_hw_sw) ? node.conditii_hw_sw : [];

      if (compList.length > 0) {
        sections.push(`
          <div class="inspector-section">
            <div class="inspector-section-title">Competențe</div>
            <div class="inspector-cards-list">
              ${compList.map((c, i) => `
                <div class="inspector-card-item">
                  <span class="inspector-card-text">${c}</span>
                  ${this.renderActionsHtml(c, 'competenta', i)}
                </div>
              `).join('')}
            </div>
          </div>
        `);
      }

      if (obList.length > 0) {
        sections.push(`
          <div class="inspector-section">
            <div class="inspector-section-title">Obiective specifice</div>
            <div class="inspector-cards-list">
              ${obList.map((o, i) => `
                <div class="inspector-card-item">
                  <span class="inspector-card-text">${o}</span>
                  ${this.renderActionsHtml(o, 'obiectiv', i)}
                </div>
              `).join('')}
            </div>
          </div>
        `);
      }

      if (condList.length > 0) {
        sections.push(`
          <div class="inspector-section">
            <div class="inspector-section-title">Condiții necesare (Software &amp; Hardware)</div>
            <div class="inspector-cards-list inspector-cards-inline">
              ${condList.map((hw, i) => `
                <div class="inspector-card-item inspector-hw-chip">
                  <span class="inspector-card-text">${hw}</span>
                  ${this.renderActionsHtml(hw, 'conditie', i)}
                </div>
              `).join('')}
            </div>
          </div>
        `);
      }

      const kwList = Array.isArray(node.keywords) ? node.keywords : [];
      if (kwList.length > 0) {
        sections.push(`
          <div class="inspector-section">
            <div class="inspector-section-title">Cuvinte cheie &amp; Concepte esențiale</div>
            <div class="inspector-keywords-wrap">
              ${kwList.map((kw) => `
                <button class="keyword-chip" type="button" data-keyword="${this.escapeHtmlAttr(kw)}" data-disc-title="${this.escapeHtmlAttr(node.title || '')}">
                  <svg class="chip-sparkle-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/>
                  </svg>
                  <span>${this.escapeHtmlAttr(kw)}</span>
                </button>
              `).join('')}
            </div>
          </div>
        `);
      }

      const connSec = this.buildConnectionsSection(node);
      if (connSec) {
        sections.push(connSec);
      }
    } else {
      const desc = (node.summary || node.competente || node.preconditii || '').trim();
      const kwList = Array.isArray(node.keywords) ? node.keywords : [];

      if (desc) {
        sections.push(`
          <div class="inspector-section">
            <div class="inspector-section-title">Descriere tematică</div>
            <div class="inspector-body-block">
              <div class="inspector-body-text">${desc}</div>
              ${this.renderActionsHtml(desc, 'summary')}
            </div>
          </div>
        `);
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

      if (validKwList.length > 0) {
        const discTitle = node.owner_discipline_title || (Array.isArray(node.disciplines) && node.disciplines[0] && node.disciplines[0].title) || '';
        sections.push(`
          <div class="inspector-section">
            <div class="inspector-section-title">Cuvinte cheie &amp; Concepte esențiale</div>
            <div class="inspector-keywords-wrap">
              ${validKwList.map((kw) => `
                <button class="keyword-chip" type="button" data-keyword="${this.escapeHtmlAttr(kw)}" data-disc-title="${this.escapeHtmlAttr(discTitle)}">
                  <svg class="chip-sparkle-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/>
                  </svg>
                  <span>${this.escapeHtmlAttr(kw)}</span>
                </button>
              `).join('')}
            </div>
          </div>
        `);
      }

      const connSec = this.buildConnectionsSection(node);
      if (connSec) {
        sections.push(connSec);
      }
    }

    if (sections.length > 0) {
      bodyEl.innerHTML = `<div class="inspector-structured">${sections.join('')}</div>`;
      bodyEl.style.display = 'block';
      bodyEl.querySelectorAll('.edge-remove-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const edgeId = btn.getAttribute('data-edge-id');
          if (confirm('Sigur doriți să eliminați această conexiune?')) {
            this.handleRemoveConnection(edgeId);
          }
        });
      });
    } else {
      bodyEl.innerHTML = '';
      bodyEl.style.display = 'none';
    }

    panel.classList.add('open');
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
    if (e.target.closest('#topbar, #sidebar, #agent-bar, #agent-drawer, #inspector-panel, #zoom-controls, #tree-toggle-container, .modal-overlay, .chat-prompt-box, button, input, select, textarea, .node-card, a')) {
      return;
    }
    if (e.button === 2) {
      // Click dreapta: păstrează selecția tematicii/materiei și conexiunile sale și permite drag & drop (panning) pe hartă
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
    // 1. Tragere manuală a unui nod pe hartă
    if (this.isDraggingNode && this.dragNodeEl && this.activeView) {
      const dx = (e.clientX - this.dragStartMouseX) / this.scale;
      const dy = (e.clientY - this.dragStartMouseY) / this.scale;
      if (Math.hypot(dx, dy) > 3) {
        this._hasDraggedNode = true;
      }
      const curX = Math.round(this.dragNodeOrigX + dx);
      const curY = Math.round(this.dragNodeOrigY + dy);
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
    // Finalizare tragere nod manual
    if (this.isDraggingNode) {
      if (this.draggedNodeId && this.activeView?.layout?.positions?.[this.draggedNodeId]) {
        const finalPos = this.activeView.layout.positions[this.draggedNodeId];
        this.manualPositions.set(this.draggedNodeId, [finalPos[0], finalPos[1]]);
      }
      this.isDraggingNode = false;
      this.draggedNodeId = null;
      this.dragNodeEl = null;
      document.body.classList.remove('is-dragging-node');
    }

    // Finalizare tragere conexiune
    if (this.isConnecting) {
      this.isConnecting = false;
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
            this.handleAddConnection(src, dst);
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
    document.body.classList.add('is-connecting-edge');

    let tempEdge = document.getElementById('temp-connecting-edge');
    if (!tempEdge) {
      tempEdge = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      tempEdge.setAttribute('id', 'temp-connecting-edge');
      tempEdge.setAttribute('class', 'temp-connecting-edge');
      this.svg.appendChild(tempEdge);
    }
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

  async handleAddConnection(src, dst) {
    try {
      this._snapshotCurrentPositions();
      const res = await API.addEdge(this.currentKind, src, dst);
      if (res && res.status === 'ok') {
        await this.loadKind(this.currentKind, true);
        this.selectNode(dst);
      }
    } catch (err) {
      alert(`Conexiune nepermisă: ${err.message || 'Ciclurile nu sunt permise în graf'}`);
    }
  }

  async handleRemoveConnection(edgeId) {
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
    }
  }

}
