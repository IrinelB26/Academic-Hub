/**
 * app.js - Punctul de intrare JavaScript în frontend:
 * Inițializează harta, panourile, conexiunea WebSocket și evenimentele globale.
 */

document.addEventListener('DOMContentLoaded', () => {
  window._isDKeyDown = false;
  window.addEventListener('keydown', (e) => {
    if (e.key && e.key.toLowerCase() === 'd') window._isDKeyDown = true;
  });
  window.addEventListener('keyup', (e) => {
    if (e.key && e.key.toLowerCase() === 'd') window._isDKeyDown = false;
  });
  window.addEventListener('blur', () => { window._isDKeyDown = false; });

  // 0. Prevenim orice deplasare accidentală pe verticală a ferestrei mari a aplicației
  window.addEventListener('scroll', () => {
    if (window.scrollX !== 0 || window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
  }, { passive: false });

  // 1. Inițializare WebSocket
  WS.init();

  // 2. Inițializare Hartă
  const viewport = document.getElementById('map-viewport');
  const world = document.getElementById('map-world');
  const svg = document.getElementById('edges-svg');
  const nodesContainer = document.getElementById('nodes-container');

  window.treeMap = new TreeMap(viewport, world, svg, nodesContainer);

  // 3. Inițializare Panouri
  AgentsPanel.init();
  SettingsModal.init();

  // 4. Toggle între Discipline, Cursuri și Tematici (Slider în dreapta jos)
  const btnDisc = document.getElementById('toggle-disciplines');
  const btnCourses = document.getElementById('toggle-courses');
  const btnTopics = document.getElementById('toggle-topics');
  const toggleContainer = document.getElementById('tree-toggle-container');

  const switchKind = (kind) => {
    const validKind = (kind === 'topics' || kind === 'courses') ? kind : 'disciplines';
    btnDisc.classList.toggle('active', validKind === 'disciplines');
    if (btnCourses) btnCourses.classList.toggle('active', validKind === 'courses');
    btnTopics.classList.toggle('active', validKind === 'topics');
    if (toggleContainer) toggleContainer.setAttribute('data-active', validKind);

    localStorage.setItem('academic_tree_current_kind', validKind);
    window.treeMap.loadKind(validKind);
  };

  btnDisc.addEventListener('click', () => switchKind('disciplines'));
  if (btnCourses) btnCourses.addEventListener('click', () => switchKind('courses'));
  btnTopics.addEventListener('click', () => switchKind('topics'));

  // 5. Căutare în arbore
  let searchTimeout = null;
  const searchInput = document.getElementById('search-input');
  searchInput.addEventListener('input', (e) => {
    clearTimeout(searchTimeout);
    searchTimeout = setTimeout(() => {
      window.treeMap.search(e.target.value);
    }, 200);
  });

  // 6. Controale de Zoom & Notițe pe hartă
  document.getElementById('btn-zoom-in').addEventListener('click', () => window.treeMap.zoomBy(1.2));
  document.getElementById('btn-zoom-out').addEventListener('click', () => window.treeMap.zoomBy(0.8));
  document.getElementById('btn-zoom-reset').addEventListener('click', () => window.treeMap.resetZoom());
  document.getElementById('btn-zoom-fit').addEventListener('click', () => window.treeMap.fitToScreen());

  const btnAddMapNote = document.getElementById('btn-add-map-note');
  if (btnAddMapNote) {
    btnAddMapNote.addEventListener('click', () => {
      if (window.treeMap && typeof window.treeMap.addMapNote === 'function') {
        window.treeMap.addMapNote();
      }
    });
  }

  const btnAddMapGroup = document.getElementById('btn-add-map-group');
  if (btnAddMapGroup) {
    btnAddMapGroup.addEventListener('click', () => {
      if (window.treeMap && typeof window.treeMap.toggleDrawGroupMode === 'function') {
        window.treeMap.toggleDrawGroupMode();
      }
    });
  }

  // 7. Meniurile chenarelor (multiple simultan, drag & resize) sunt gestionate în TreeMap (harta.js)

  // 7b. Sidebar Explorator (Stânga) & Deschidere Folder PDF
  const btnToggleSidebar = document.getElementById('btn-toggle-sidebar');
  const explorerSidebar = document.getElementById('explorer-sidebar');
  if (btnToggleSidebar && explorerSidebar) {
    btnToggleSidebar.addEventListener('click', () => {
      const isOpen = explorerSidebar.classList.toggle('open');
      document.body.classList.toggle('sidebar-open', isOpen);
      btnToggleSidebar.classList.toggle('active', isOpen);
      setTimeout(adjustBottomBarOverlap, 300);
    });
  }

  // 7c. Prevenire suprapunere între bara de agenți (#agent-bar) și toggle-ul din dreapta jos (#tree-toggle-container)
  const adjustBottomBarOverlap = () => {
    const agentBar = document.getElementById('agent-bar');
    const toggleBox = document.getElementById('tree-toggle-container');
    const zoomBox = document.getElementById('zoom-controls');
    if (!agentBar || !toggleBox) return;

    agentBar.style.left = '';
    agentBar.style.transform = '';
    agentBar.style.bottom = '';

    const barRect = agentBar.getBoundingClientRect();
    const toggleRect = toggleBox.getBoundingClientRect();
    const sidebarOpen = document.body.classList.contains('sidebar-open');
    const zoomRight = zoomBox ? zoomBox.getBoundingClientRect().right : 60;
    const minLeft = (sidebarOpen ? Math.max(zoomRight, 376) : zoomRight) + 14;
    const maxRight = toggleRect.left - 14;

    if (barRect.right > maxRight || barRect.left < minLeft) {
      if (barRect.width <= maxRight - minLeft) {
        const shiftedLeft = Math.max(minLeft, maxRight - barRect.width);
        agentBar.style.left = `${Math.round(shiftedLeft)}px`;
        agentBar.style.transform = 'none';
      } else {
        // Fereastră foarte îngustă: ridicăm bara de agenți deasupra toggle-ului
        const liftedBottom = Math.round(window.innerHeight - toggleRect.top + 12);
        agentBar.style.bottom = `${liftedBottom}px`;
        agentBar.style.left = '50%';
        agentBar.style.transform = 'translateX(-50%)';
      }
    }
  };

  window.addEventListener('resize', adjustBottomBarOverlap);
  const agentBarEl = document.getElementById('agent-bar');
  if (agentBarEl && typeof MutationObserver !== 'undefined') {
    const obs = new MutationObserver(() => requestAnimationFrame(adjustBottomBarOverlap));
    obs.observe(agentBarEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
  }
  requestAnimationFrame(adjustBottomBarOverlap);

  const btnOpenPdfFolder = document.getElementById('btn-open-pdf-folder');
  if (btnOpenPdfFolder) {
    btnOpenPdfFolder.addEventListener('click', async () => {
      try {
        await API.openPdfFolder();
      } catch (err) {
        alert(`Nu s-a putut deschide folderul PDF: ${err.message}`);
      }
    });
  }

  const disabledDisciplines = new Set();
  const allDisciplineIds = new Set();

  // Urmărire tastă D pentru ștergere fișiere cu Ctrl + D + Click
  window.isDKeyPressed = false;
  window.addEventListener('keydown', (e) => {
    if (e.key && e.key.toLowerCase() === 'd') window.isDKeyPressed = true;
  });
  window.addEventListener('keyup', (e) => {
    if (e.key && e.key.toLowerCase() === 'd') window.isDKeyPressed = false;
  });
  window.addEventListener('blur', () => { window.isDKeyPressed = false; });

  window._draggedExplorerFile = null;

  const refreshAllViewsAfterFileChange = async (did) => {
    await loadExplorerSidebar();
    if (window.treeMap) {
      await window.treeMap.loadKind(window.treeMap.currentKind, true);
      const p = window.treeMap._inspectorPanels && window.treeMap._inspectorPanels.get(did);
      if (p && p._inspectedNode) {
        const fresh = window.treeMap._nodeMap.get(did);
        const activeTabBtn = p.querySelector('.inspector-tab-btn.active');
        const activeTab = activeTabBtn ? activeTabBtn.getAttribute('data-tab') : null;
        if (fresh) window.treeMap.showInspector(fresh, activeTab);
      }
    }
  };

  window.uploadFilesToTarget = async (did, itemKey, fileList, folderId = '') => {
    const files = Array.from(fileList || []);
    if (!did || files.length === 0) return;
    for (const file of files) {
      await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = async (ev) => {
          try {
            await API.uploadDisciplineFile(did, itemKey || '', file.name, String(ev.target.result || ''), file.type || '', folderId || '');
          } catch (err) {
            alert(`Eroare la încărcarea „${file.name}”: ${err.message}`);
          }
          resolve();
        };
        reader.onerror = () => resolve();
        reader.readAsDataURL(file);
      });
    }
    await refreshAllViewsAfterFileChange(did);
    if (window.treeMap) window.treeMap.showToast(`✓ ${files.length === 1 ? 'Fișier adăugat' : `${files.length} fișiere adăugate`}!`);
  };

  window.pickAndUploadFiles = (did, itemKey = '', folderId = '') => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.multiple = true;
    inp.style.display = 'none';
    document.body.appendChild(inp);
    inp.addEventListener('change', async () => {
      const files = inp.files;
      inp.remove();
      if (files && files.length > 0) {
        await window.uploadFilesToTarget(did, itemKey, files, folderId);
      }
    });
    inp.click();
  };

  const formatFileSize = (bytes) => {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${Math.round(n / 102.4) / 10} KB`;
    return `${Math.round(n / (1024 * 102.4)) / 10} MB`;
  };

  window.createTreeFileRow = (did, itemKey, fObj) => {
    const row = document.createElement('div');
    row.className = 'tree-file-item';
    row.setAttribute('draggable', 'true');
    row.setAttribute('data-file-id', fObj.id);
    row.setAttribute('data-disc-id', did);
    row.setAttribute('data-item-key', itemKey || '');
    row.title = `${fObj.name} (${formatFileSize(fObj.size)}) · Click pentru deschidere · Trage pentru mutare · Ctrl+D+Click pentru ștergere`;
    row.innerHTML = `
      <svg class="tree-file-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"></path>
        <polyline points="13 2 13 9 20 9"></polyline>
      </svg>
      <span class="tree-file-name">${fObj.name || 'fișier'}</span>
      <span class="tree-file-size">${formatFileSize(fObj.size)}</span>
    `;
    row.addEventListener('dragstart', (e) => {
      e.stopPropagation();
      window._draggedExplorerFile = { did, fileId: fObj.id, fromKey: itemKey || '' };
      row.classList.add('is-dragging-file');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', fObj.id);
      }
    });
    row.addEventListener('dragend', () => {
      window._draggedExplorerFile = null;
      row.classList.remove('is-dragging-file');
      document.querySelectorAll('.file-drop-hover').forEach((el) => el.classList.remove('file-drop-hover'));
    });
    row.addEventListener('click', async (e) => {
      e.stopPropagation();
      if ((e.ctrlKey || e.metaKey) && window.isDKeyPressed) {
        try {
          await API.deleteDisciplineFile(did, fObj.id, itemKey || '');
          await refreshAllViewsAfterFileChange(did);
          if (window.treeMap) window.treeMap.showToast('✓ Fișier șters!');
        } catch (err) {
          alert(`Eroare la ștergere: ${err.message}`);
        }
        return;
      }
      try {
        await API.openDisciplineFile(did, fObj.id, itemKey || '');
      } catch (err) {
        alert(`Nu s-a putut deschide fișierul: ${err.message}`);
      }
    });
    return row;
  };

  window.attachFileDropTarget = (el, targetDid, targetItemKey = '') => {
    if (!el) return;
    el.addEventListener('dragover', (e) => {
      const hasExternal = e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
      const internal = window._draggedExplorerFile;
      const canInternal = internal && internal.did === targetDid && internal.fromKey !== (targetItemKey || '');
      if (!hasExternal && !canInternal) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = hasExternal ? 'copy' : 'move';
      el.classList.add('file-drop-hover');
    });
    el.addEventListener('dragleave', (e) => {
      if (!el.contains(e.relatedTarget)) {
        el.classList.remove('file-drop-hover');
      }
    });
    el.addEventListener('drop', async (e) => {
      const hasFiles = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0;
      const internal = window._draggedExplorerFile;
      if (!hasFiles && !(internal && internal.did === targetDid)) return;
      e.preventDefault();
      e.stopPropagation();
      el.classList.remove('file-drop-hover');
      if (hasFiles) {
        await window.uploadFilesToTarget(targetDid, targetItemKey || '', e.dataTransfer.files);
      } else if (internal && internal.fromKey !== (targetItemKey || '')) {
        window._draggedExplorerFile = null;
        try {
          await API.moveDisciplineFile(targetDid, internal.fileId, internal.fromKey, targetItemKey || '');
          await refreshAllViewsAfterFileChange(targetDid);
          if (window.treeMap) window.treeMap.showToast('✓ Fișier mutat!');
        } catch (err) {
          alert(`Eroare la mutarea fișierului: ${err.message}`);
        }
      }
    });
  };
  const generatedDisciplines = new Set();
  let selectionSyncTimer = null;

  window.getSelectedDisciplineIds = () => {
    return Array.from(allDisciplineIds).filter((did) => !disabledDisciplines.has(did));
  };

  const persistSelectionToBackend = () => {
    clearTimeout(selectionSyncTimer);
    selectionSyncTimer = setTimeout(() => {
      if (API.updateDisciplineSelection) {
        API.updateDisciplineSelection(window.getSelectedDisciplineIds()).catch((err) => {
          console.warn('Nu s-a putut salva selecția materiilor:', err);
        });
      }
    }, 120);
  };

  window.updateExplorerGeneratedState = (withTopicsIds) => {
    if (!Array.isArray(withTopicsIds)) return;
    generatedDisciplines.clear();
    withTopicsIds.forEach((did) => generatedDisciplines.add(did));

    const treeEl = document.getElementById('explorer-tree');
    if (!treeEl) return;
    treeEl.querySelectorAll('.tree-level-subj[data-disc-id]').forEach((rowEl) => {
      const did = rowEl.getAttribute('data-disc-id');
      const hasTopics = generatedDisciplines.has(did);
      rowEl.classList.toggle('no-topics', !hasTopics);
    });
  };

  const loadExplorerSidebar = async () => {
    window.reloadExplorerTree = loadExplorerSidebar;
    const treeEl = document.getElementById('explorer-tree');
    if (!treeEl) return;
    try {
      const disciplines = await API.fetchDisciplines();
      let studyStructure = { added_periods: [], removed_periods: [] };
      try {
        const s = await API.fetchSettings();
        if (s && s.study_structure) studyStructure = s.study_structure;
      } catch (_) {}
      const addedPeriods = Array.isArray(studyStructure.added_periods) ? studyStructure.added_periods : [];

      if ((!Array.isArray(disciplines) || disciplines.length === 0) && addedPeriods.length === 0) {
        allDisciplineIds.clear();
        disabledDisciplines.clear();
        generatedDisciplines.clear();
        const isEnTree = !window.I18N || window.I18N.lang === 'en';
        treeEl.innerHTML = `<div class="explorer-empty">${isEnTree ? 'No syllabi extracted yet. Add PDFs to the "PDFs" folder and click "Extract Text".' : 'Nicio fișă extrasă momentan. Adăugați PDF-urile în folderul „Fișe PDF” și apăsați „Extrage Text”.'}</div>`;
        return;
      }

      // Sincronizăm selecția și starea de generare cu serverul (materiile nou extrase din PDF pornesc debifate și ușor transparente)
      allDisciplineIds.clear();
      disabledDisciplines.clear();
      generatedDisciplines.clear();
      disciplines.forEach((d) => {
        if (d && d.id) {
          allDisciplineIds.add(d.id);
          if (d.has_topics) {
            generatedDisciplines.add(d.id);
          }
          if (!d.selected) {
            disabledDisciplines.add(d.id);
          }
        }
      });

      const isEnTree = !window.I18N || window.I18N.lang === 'en';
      const getProgLabel = (p) => {
        if (p === 'master') return 'Master';
        if (p === 'liceu') return isEnTree ? 'High School' : 'Liceu';
        if (p === 'generala') return isEnTree ? 'Middle School' : 'Generală';
        return isEnTree ? 'Bachelor' : 'Licență';
      };

      const yearMap = new Map();
      const sorted = [...(disciplines || [])].sort((a, b) => (a.sem_index || 0) - (b.sem_index || 0) || (a.title || '').localeCompare(b.title || ''));

      const ensurePeriodInMap = (progRaw, yrRaw, semRaw) => {
        const prog = String(progRaw || 'licenta').toLowerCase();
        const yr = parseInt(yrRaw || 1, 10);
        const semNum = parseInt(semRaw || 1, 10);
        const progName = getProgLabel(prog);
        const yearKey = `${prog}_${yr}`;
        const yearPrefix = (prog === 'generala' || prog === 'liceu')
          ? (isEnTree ? 'Grade' : 'Clasa')
          : (isEnTree ? 'Year' : 'Anul');
        const yearLabel = `${progName} · ${yearPrefix} ${yr}`;
        if (!yearMap.has(yearKey)) {
          yearMap.set(yearKey, { key: yearKey, program: prog, year: yr, label: yearLabel, semesters: new Map() });
        }
        const semMap = yearMap.get(yearKey).semesters;
        const semKey = `sem_${semNum}`;
        if (!semMap.has(semKey)) {
          semMap.set(semKey, {
            key: semKey,
            semester: semNum,
            label: `${isEnTree ? 'Semester' : 'Semestrul'} ${semNum}`,
            subjects: [],
          });
        }
        return semMap.get(semKey);
      };

      addedPeriods.forEach((p) => {
        if (p && p.program && p.year) {
          ensurePeriodInMap(p.program, p.year, p.semester || 1);
        }
      });

      sorted.forEach((d) => {
        const semEntry = ensurePeriodInMap(d.program || 'licenta', d.year || 1, d.semester || 1);
        semEntry.subjects.push(d);
      });

      const kindDefinitions = isEnTree
        ? [
            { key: 'curs', label: 'Lectures' },
            { key: 'laborator', label: 'Labs' },
            { key: 'seminar', label: 'Seminars' },
            { key: 'tema', label: 'Homework' },
            { key: 'proiect', label: 'Project' },
          ]
        : [
            { key: 'curs', label: 'Cursuri' },
            { key: 'laborator', label: 'Laboratoare' },
            { key: 'seminar', label: 'Seminare' },
            { key: 'tema', label: 'Teme' },
            { key: 'proiect', label: 'Proiect' },
          ];

      treeEl.innerHTML = '';

      const makeChevron = () => `
        <svg class="tree-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="9 18 15 12 9 6"></polyline>
        </svg>
      `;

      const syncCheckboxHierarchy = (shouldPersist = false) => {
        treeEl.querySelectorAll('.tree-level-subj[data-disc-id]').forEach((subjRow) => {
          const did = subjRow.getAttribute('data-disc-id');
          subjRow.classList.toggle('is-checked', Boolean(did && !disabledDisciplines.has(did)));
        });

        treeEl.querySelectorAll('.tree-year-node').forEach((yearNodeEl) => {
          const yearCheck = yearNodeEl.querySelector(':scope > .tree-level-year > .tree-check');
          const semNodes = yearNodeEl.querySelectorAll(':scope > .tree-children > .tree-sem-node');

          semNodes.forEach((semNodeEl) => {
            const semCheck = semNodeEl.querySelector(':scope > .tree-level-sem > .tree-check');
            const subjChecks = Array.from(semNodeEl.querySelectorAll('.tree-level-subj > .tree-check'));
            if (semCheck && subjChecks.length > 0) {
              const checkedCount = subjChecks.filter((c) => c.checked).length;
              semCheck.checked = checkedCount > 0;
              semCheck.indeterminate = checkedCount > 0 && checkedCount < subjChecks.length;
            }
          });

          const allYearSubjChecks = Array.from(yearNodeEl.querySelectorAll('.tree-level-subj > .tree-check'));
          if (yearCheck && allYearSubjChecks.length > 0) {
            const checkedCount = allYearSubjChecks.filter((c) => c.checked).length;
            yearCheck.checked = checkedCount > 0;
            yearCheck.indeterminate = checkedCount > 0 && checkedCount < allYearSubjChecks.length;
          }
        });

        if (window.treeMap) {
          window.treeMap.setDisabledDisciplines(disabledDisciplines);
        }
        if (shouldPersist) {
          persistSelectionToBackend();
        }
      };

      yearMap.forEach((yearObj) => {
        const yearNode = document.createElement('div');
        yearNode.className = 'tree-folder tree-year-node';
        yearNode.setAttribute('data-year-key', yearObj.key);

        const yearHeader = document.createElement('div');
        yearHeader.className = 'tree-row tree-level-year';
        yearHeader.setAttribute('draggable', 'true');
        const yearToggleTip = isEnTree ? `Show / hide all courses in ${yearObj.label}` : `Afișează / ascunde toate materiile din ${yearObj.label}`;
        yearHeader.innerHTML = `
          ${makeChevron()}
          <input type="checkbox" class="tree-check" title="${yearToggleTip}">
          <span class="tree-row-label">${yearObj.label}</span>
        `;
        const yearCheck = yearHeader.querySelector('.tree-check');
        yearCheck.addEventListener('click', (e) => e.stopPropagation());
        yearCheck.addEventListener('change', () => {
          const isChecked = yearCheck.checked;
          yearNode.querySelectorAll('.tree-level-subj > .tree-check').forEach((sc) => {
            sc.checked = isChecked;
            const did = sc.getAttribute('data-disc-id');
            if (did) {
              if (isChecked) disabledDisciplines.delete(did);
              else disabledDisciplines.add(did);
            }
          });
          syncCheckboxHierarchy(true);
        });
        yearHeader.addEventListener('click', async (e) => {
          if (e.ctrlKey && window._isDKeyDown) {
            e.preventDefault();
            e.stopPropagation();
            const msg = isEnTree
              ? `Remove "${yearObj.label}"?`
              : `Elimini „${yearObj.label}”?`;
            if (!confirm(msg)) return;
            try {
              const subIds = Array.from(yearObj.semesters.values()).flatMap((s) => s.subjects.map((x) => x.id));
              for (const sid of subIds) {
                await API.deleteDiscipline(sid);
              }
              await API.removeStudyPeriod(yearObj.program, yearObj.year, null);
              await loadExplorerSidebar();
              if (window.treeMap) await window.treeMap.loadKind(window.treeMap.currentKind, true);
            } catch (err) {
              alert(err.message);
            }
            return;
          }
          yearNode.classList.toggle('open');
        });
        yearHeader.addEventListener('dragstart', (e) => {
          e.stopPropagation();
          window._draggedSidebarItem = { type: 'year', yearKey: yearObj.key, nodeEl: yearNode };
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', yearObj.key);
        });
        yearHeader.addEventListener('dragover', (e) => {
          const d = window._draggedSidebarItem;
          if (!d || d.type !== 'year' || d.yearKey === yearObj.key) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
        });
        yearHeader.addEventListener('drop', (e) => {
          const d = window._draggedSidebarItem;
          if (!d || d.type !== 'year' || d.yearKey === yearObj.key) return;
          e.preventDefault();
          e.stopPropagation();
          treeEl.insertBefore(d.nodeEl, yearNode);
          window._draggedSidebarItem = null;
        });

        const yearChildren = document.createElement('div');
        yearChildren.className = 'tree-children';

        yearObj.semesters.forEach((semObj) => {
          const semNode = document.createElement('div');
          semNode.className = 'tree-folder tree-sem-node';
          semNode.setAttribute('data-sem-key', semObj.key);

          const semHeader = document.createElement('div');
          semHeader.className = 'tree-row tree-level-sem';
          semHeader.setAttribute('draggable', 'true');
          const semToggleTip = isEnTree ? `Show / hide courses in ${semObj.label}` : `Afișează / ascunde materiile din ${semObj.label}`;
          semHeader.innerHTML = `
            ${makeChevron()}
            <input type="checkbox" class="tree-check" title="${semToggleTip}">
            <span class="tree-row-label">${semObj.label}</span>
            <span class="tree-count-badge">${semObj.subjects.length}</span>
          `;
          const semCheck = semHeader.querySelector('.tree-check');
          semCheck.addEventListener('click', (e) => e.stopPropagation());
          semCheck.addEventListener('change', () => {
            const isChecked = semCheck.checked;
            semNode.querySelectorAll('.tree-level-subj > .tree-check').forEach((sc) => {
              sc.checked = isChecked;
              const did = sc.getAttribute('data-disc-id');
              if (did) {
                if (isChecked) disabledDisciplines.delete(did);
                else disabledDisciplines.add(did);
              }
            });
            syncCheckboxHierarchy(true);
          });
          semHeader.addEventListener('click', async (e) => {
            if (e.ctrlKey && window._isDKeyDown) {
              e.preventDefault();
              e.stopPropagation();
              const msg = isEnTree
                ? `Remove "${yearObj.label} · ${semObj.label}"?`
                : `Elimini „${yearObj.label} · ${semObj.label}”?`;
              if (!confirm(msg)) return;
              try {
                for (const subj of semObj.subjects) {
                  await API.deleteDiscipline(subj.id);
                }
                await API.removeStudyPeriod(yearObj.program, yearObj.year, semObj.semester);
                await loadExplorerSidebar();
                if (window.treeMap) await window.treeMap.loadKind(window.treeMap.currentKind, true);
              } catch (err) {
                alert(err.message);
              }
              return;
            }
            semNode.classList.toggle('open');
          });
          semHeader.addEventListener('dragstart', (e) => {
            e.stopPropagation();
            window._draggedSidebarItem = { type: 'sem', yearKey: yearObj.key, semKey: semObj.key, nodeEl: semNode };
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', `${yearObj.key}/${semObj.key}`);
          });
          semHeader.addEventListener('dragover', (e) => {
            const d = window._draggedSidebarItem;
            if (!d) return;
            if ((d.type === 'sem' && d.yearKey === yearObj.key && d.semKey !== semObj.key) || d.type === 'subj') {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
            }
          });
          semHeader.addEventListener('drop', (e) => {
            const d = window._draggedSidebarItem;
            if (!d) return;
            e.preventDefault();
            e.stopPropagation();
            if (d.type === 'sem' && d.yearKey === yearObj.key && d.semKey !== semObj.key) {
              yearChildren.insertBefore(d.nodeEl, semNode);
            } else if (d.type === 'subj') {
              semChildren.appendChild(d.nodeEl);
            }
            window._draggedSidebarItem = null;
          });

          const semChildren = document.createElement('div');
          semChildren.className = 'tree-children';

          semObj.subjects.forEach((subj) => {
            const subjNode = document.createElement('div');
            subjNode.className = 'tree-folder';
            subjNode.setAttribute('data-disc-folder', subj.id);

            const isSubjChecked = !disabledDisciplines.has(subj.id);
            const hasGeneratedTopics = Boolean(subj.has_topics);
            const subjHeader = document.createElement('div');
            subjHeader.className = `tree-row tree-level-subj${hasGeneratedTopics ? '' : ' no-topics'}${isSubjChecked ? ' is-checked' : ''}`;
            subjHeader.setAttribute('data-disc-id', subj.id);
            const checkTooltip = hasGeneratedTopics
              ? (isEnTree ? `Show / hide topics for ${subj.title}` : `Afișează / ascunde tematicile materiei ${subj.title}`)
              : (isEnTree ? `Select course ${subj.title} for topic generation` : `Selectează materia ${subj.title} pentru generarea tematicilor`);
            const rowTooltip = hasGeneratedTopics
              ? (isEnTree ? `${subj.title} (${subj.topics_count || 0} generated topics)` : `${subj.title} (${subj.topics_count || 0} tematici generate)`)
              : (isEnTree ? `${subj.title} (extracted from PDF — topics not generated yet)` : `${subj.title} (extrasă din PDF — tematici negenerate încă)`);
            const hasPdf = Boolean(subj.has_pdf);
            const pdfTitle = hasPdf
              ? (isEnTree ? 'Open PDF syllabus (Ctrl+Click to replace)' : 'Deschide fișa PDF (Ctrl+Click pentru înlocuire)')
              : (isEnTree ? 'Add course syllabus (PDF)' : 'Adaugă fișa de disciplină (PDF)');
            subjHeader.innerHTML = `
              ${makeChevron()}
              <input type="checkbox" class="tree-check" data-disc-id="${subj.id}" ${isSubjChecked ? 'checked' : ''} title="${checkTooltip}">
              <span class="tree-subj-badge" style="border-color:${subj.color || '#3b82f6'}; color:${subj.color || '#3b82f6'};">${subj.initials || ''}</span>
              <span class="tree-row-label" title="${rowTooltip}">${subj.title}</span>
              <button type="button" class="tree-open-pdf-btn ${hasPdf ? '' : 'no-pdf'}" data-disc-id="${subj.id}" title="${pdfTitle}">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                  <polyline points="14 2 14 8 20 8"></polyline>
                  <line x1="16" y1="13" x2="8" y2="13"></line>
                  <line x1="16" y1="17" x2="8" y2="17"></line>
                </svg>
              </button>
            `;
            const openPdfBtn = subjHeader.querySelector('.tree-open-pdf-btn');
            if (openPdfBtn) {
              openPdfBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (window.handleDisciplinePdfAction) {
                  window.handleDisciplinePdfAction(subj.id, hasPdf, e);
                }
              });
            }
            const subjCheck = subjHeader.querySelector('.tree-check');
            subjCheck.addEventListener('click', (e) => e.stopPropagation());
            subjCheck.addEventListener('change', () => {
              if (subjCheck.checked) {
                disabledDisciplines.delete(subj.id);
              } else {
                disabledDisciplines.add(subj.id);
              }
              syncCheckboxHierarchy(true);
            });

            subjHeader.setAttribute('draggable', 'true');
            subjHeader.addEventListener('dragstart', (e) => {
              if (e.target.closest('input, button')) { e.preventDefault(); return; }
              e.stopPropagation();
              window._draggedSidebarNode = { type: 'discipline', discId: subj.id };
              window._draggedSidebarItem = { type: 'subj', discId: subj.id, nodeEl: subjNode };
              if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = 'copyMove';
                e.dataTransfer.setData('text/plain', subj.id);
              }
            });
            subjHeader.addEventListener('dragover', (e) => {
              const d = window._draggedSidebarItem;
              if (!d || d.type !== 'subj' || d.discId === subj.id) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
            });
            subjHeader.addEventListener('drop', (e) => {
              const d = window._draggedSidebarItem;
              if (!d || d.type !== 'subj' || d.discId === subj.id) return;
              e.preventDefault();
              e.stopPropagation();
              semChildren.insertBefore(d.nodeEl, subjNode);
              window._draggedSidebarItem = null;
            });
            subjHeader.addEventListener('dragend', () => {
              window._draggedSidebarNode = null;
              window._draggedSidebarItem = null;
            });

            subjHeader.addEventListener('click', async (e) => {
              if (e.ctrlKey && window._isDKeyDown) {
                e.preventDefault();
                e.stopPropagation();
                const msg = isEnTree
                  ? `Delete course "${subj.title}" (along with its activities and topics)?`
                  : `Ștergi materia „${subj.title}” (împreună cu activitățile și tematicile ei)?`;
                if (!confirm(msg)) return;
                try {
                  await API.deleteDiscipline(subj.id);
                  if (window.treeMap && window.treeMap.selectedId === subj.id) {
                    window.treeMap.clearSelection();
                  }
                  await loadExplorerSidebar();
                  if (window.treeMap) {
                    await window.treeMap.loadKind(window.treeMap.currentKind, true);
                    window.treeMap.showToast(isEnTree ? '✓ Course deleted!' : '✓ Materie ștearsă!');
                  }
                } catch (err) {
                  alert(err.message);
                }
                return;
              }
              subjNode.classList.toggle('open');
              if (window.treeMap) {
                treeEl.querySelectorAll('.tree-level-subj.active-focus').forEach((el) => el.classList.remove('active-focus'));
                subjHeader.classList.add('active-focus');

                if (window.treeMap.currentKind === 'topics' || window.treeMap.currentKind === 'courses') {
                  // Dacă toggle-ul este pe Tematici sau Cursuri, evidențiem nodurile materiei fără a comuta pe Discipline
                  window.treeMap.highlightDisciplineTopics(subj.id);
                } else {
                  window.treeMap.focusNode(subj.id);
                }
              }
            });

            const subjChildren = document.createElement('div');
            subjChildren.className = 'tree-children';

            const renderSidebarMd = (txt) => {
              if (window.treeMap && typeof window.treeMap.renderMarkdown === 'function') {
                return window.treeMap.renderMarkdown(txt);
              }
              return String(txt || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            };

            const items = Array.isArray(subj.items) ? subj.items : [];
            kindDefinitions.forEach((kd) => {
              const catItems = items.filter((it) => it.kind === kd.key);
              if (catItems.length === 0) return;

              const catNode = document.createElement('div');
              catNode.className = 'tree-folder';
              catNode.setAttribute('data-disc-id', subj.id);
              catNode.setAttribute('data-cat-key', kd.key);

              const catHeader = document.createElement('div');
              catHeader.className = 'tree-row tree-level-cat';
              catHeader.innerHTML = `${makeChevron()}<span class="tree-row-label">${kd.label}</span><span class="tree-count-badge">${catItems.length}</span>`;
              catHeader.addEventListener('click', () => catNode.classList.toggle('open'));

              const catChildren = document.createElement('div');
              catChildren.className = 'tree-children';

              catItems.forEach((it, idx) => {
                const itemKey = (it.key || `${kd.key}_${idx + 1}`).toLowerCase();
                const sepIdx = it.text.indexOf(' \u2014 ');
                const mainTitle = sepIdx !== -1 ? it.text.slice(0, sepIdx).trim() : it.text;
                const subRaw = sepIdx !== -1 ? it.text.slice(sepIdx + 3).trim() : '';
                const subPoints = subRaw
                  ? subRaw.split(/;\s*(?=\d{1,2}(?:\.\d+)+\.\s)/).map((s) => s.trim()).filter(Boolean)
                  : [];

                if (subPoints.length > 0) {
                  const itemNode = document.createElement('div');
                  itemNode.className = 'tree-folder';
                  itemNode.setAttribute('data-disc-id', subj.id);
                  itemNode.setAttribute('data-item-key', itemKey);

                  const itemHeader = document.createElement('div');
                  itemHeader.className = 'tree-row tree-level-item';
                  itemHeader.setAttribute('draggable', 'true');
                  itemHeader.innerHTML = `${makeChevron()}<span class="tree-row-label tree-wrap-label md-rendered">${idx + 1}. ${renderSidebarMd(mainTitle)}</span>`;
                  itemHeader.addEventListener('click', () => itemNode.classList.toggle('open'));
                  itemHeader.addEventListener('dragstart', (e) => {
                    e.stopPropagation();
                    window._draggedSidebarNode = { type: 'item', discId: subj.id, itemKey };
                    if (e.dataTransfer) {
                      e.dataTransfer.effectAllowed = 'copy';
                      e.dataTransfer.setData('text/plain', `${subj.id}::${itemKey}`);
                    }
                  });
                  itemHeader.addEventListener('dragend', () => { window._draggedSidebarNode = null; });

                  const itemChildren = document.createElement('div');
                  itemChildren.className = 'tree-children';

                  subPoints.forEach((sp) => {
                    const subLeaf = document.createElement('div');
                    subLeaf.className = 'tree-leaf-item tree-subleaf-item md-rendered';
                    subLeaf.innerHTML = renderSidebarMd(sp);
                    itemChildren.appendChild(subLeaf);
                  });

                  window.attachFileDropTarget(itemNode, subj.id, itemKey);
                  itemNode.appendChild(itemHeader);
                  itemNode.appendChild(itemChildren);
                  catChildren.appendChild(itemNode);
                  return;
                }

                const leaf = document.createElement('div');
                leaf.className = 'tree-leaf-item';
                leaf.setAttribute('draggable', 'true');
                leaf.setAttribute('data-disc-id', subj.id);
                leaf.setAttribute('data-item-key', itemKey);
                leaf.addEventListener('dragstart', (e) => {
                  e.stopPropagation();
                  window._draggedSidebarNode = { type: 'item', discId: subj.id, itemKey };
                  if (e.dataTransfer) {
                    e.dataTransfer.effectAllowed = 'copy';
                    e.dataTransfer.setData('text/plain', `${subj.id}::${itemKey}`);
                  }
                });
                leaf.addEventListener('dragend', () => { window._draggedSidebarNode = null; });
                const leafText = document.createElement('span');
                leafText.className = 'tree-leaf-label md-rendered';
                leafText.innerHTML = `${idx + 1}. ${renderSidebarMd(it.text)}`;
                window.attachFileDropTarget(leaf, subj.id, itemKey);
                leaf.appendChild(leafText);
                catChildren.appendChild(leaf);
              });

              catNode.appendChild(catHeader);
              catNode.appendChild(catChildren);
              subjChildren.appendChild(catNode);
            });

            // Surse bibliografice
            const bibList = Array.isArray(subj.bibliography) ? subj.bibliography : [];
            if (bibList.length > 0) {
              const bibNode = document.createElement('div');
              bibNode.className = 'tree-folder';
              bibNode.setAttribute('data-disc-id', subj.id);
              bibNode.setAttribute('data-cat-key', 'bibliografie');

              const bibHeader = document.createElement('div');
              bibHeader.className = 'tree-row tree-level-cat';
              bibHeader.innerHTML = `${makeChevron()}<span class="tree-row-label">${isEnTree ? 'Bibliography' : 'Bibliografie'}</span><span class="tree-count-badge">${bibList.length}</span>`;
              bibHeader.addEventListener('click', () => bibNode.classList.toggle('open'));

              const bibChildren = document.createElement('div');
              bibChildren.className = 'tree-children';

              bibList.forEach((entry, idx) => {
                const leaf = document.createElement('div');
                leaf.className = 'tree-leaf-item md-rendered';
                leaf.setAttribute('data-disc-id', subj.id);
                leaf.setAttribute('data-item-key', `bibliografie_${idx + 1}`);
                leaf.innerHTML = `${idx + 1}. ${renderSidebarMd(entry)}`;
                bibChildren.appendChild(leaf);
              });

              bibNode.appendChild(bibHeader);
              bibNode.appendChild(bibChildren);
              subjChildren.appendChild(bibNode);
            }

            subjNode.appendChild(subjHeader);
            subjNode.appendChild(subjChildren);
            semChildren.appendChild(subjNode);
          });

          semNode.appendChild(semHeader);
          semNode.appendChild(semChildren);
          yearChildren.appendChild(semNode);
        });

        yearNode.appendChild(yearHeader);
        yearNode.appendChild(yearChildren);
        treeEl.appendChild(yearNode);
      });

      syncCheckboxHierarchy();
    } catch (e) {
      console.warn('Eroare la încărcarea exploratorului:', e);
      treeEl.innerHTML = `<div class="explorer-empty">Eroare la încărcarea materiilor: ${e && e.message ? e.message : e}</div>`;
      if (window.treeMap && !window.treeMap._disciplineFilterReady) {
        window.treeMap.setDisabledDisciplines(new Set());
      }
    }
  };

  // Navigare și focalizare în explorator la apăsarea unei etichete de tematică/disciplină
  window.openExplorerAt = function({ discId, catKey, itemKey, level, program, year, semester }) {
    const explorerSidebar = document.getElementById('explorer-sidebar');
    const btnToggleSidebar = document.getElementById('btn-toggle-sidebar');
    const treeEl = document.getElementById('explorer-tree');
    if (!explorerSidebar || !treeEl) return;

    // 1. Deschidem sidebar-ul dacă este închis
    if (!explorerSidebar.classList.contains('open')) {
      explorerSidebar.classList.add('open');
      document.body.classList.add('sidebar-open');
      if (btnToggleSidebar) btnToggleSidebar.classList.add('active');
    }

    // 2. Găsim elementul țintă în arbore
    let targetEl = null;

    if (discId && itemKey) {
      const normKey = String(itemKey).toLowerCase().trim();
      targetEl = treeEl.querySelector(`[data-disc-id="${discId}"][data-item-key="${normKey}"]`);
      if (!targetEl) {
        // Potrivire flexibilă (ex. "curs_1" -> primul curs din Cursuri)
        const parts = normKey.split(/[-_ ]+/);
        if (parts.length >= 2) {
          const cat = parts[0];
          const num = parseInt(parts[1], 10);
          const catFolder = treeEl.querySelector(`.tree-folder[data-disc-id="${discId}"][data-cat-key="${cat}"]`);
          if (catFolder && !isNaN(num)) {
            const childrenCont = catFolder.querySelector(':scope > .tree-children') || catFolder.querySelector('.tree-children');
            if (childrenCont) {
              const directItems = Array.from(childrenCont.children).filter((el) => el.classList.contains('tree-folder') || el.classList.contains('tree-leaf-item'));
              if (directItems.length > 0) {
                const targetIdx = Math.min(Math.max(0, num - 1), directItems.length - 1);
                targetEl = directItems[targetIdx];
              }
            }
          }
        }
      }
    }

    if (!targetEl && discId && catKey) {
      const normCat = String(catKey).toLowerCase().trim();
      targetEl = treeEl.querySelector(`.tree-folder[data-disc-id="${discId}"][data-cat-key="${normCat}"]`);
    }

    // Navigare directă la Nivel de An sau Semestru
    if (!targetEl && (level === 'year' || level === 'semester' || level === 'program')) {
      let yearNode = null;
      if (program && year) {
        const yearKey = `${String(program).toLowerCase()}_${year}`;
        yearNode = treeEl.querySelector(`.tree-year-node[data-year-key="${yearKey}"]`);
      }
      if (!yearNode && discId) {
        const subjFolder = treeEl.querySelector(`.tree-folder[data-disc-folder="${discId}"]`);
        if (subjFolder) yearNode = subjFolder.closest('.tree-year-node');
      }

      if (yearNode) {
        if (level === 'semester' && semester) {
          const semKey = `sem_${semester}`;
          targetEl = yearNode.querySelector(`.tree-sem-node[data-sem-key="${semKey}"]`);
        }
        if (!targetEl) {
          targetEl = yearNode.querySelector('.tree-level-year') || yearNode;
        }
      }
    }

    if (!targetEl && discId) {
      const subjFolder = treeEl.querySelector(`.tree-folder[data-disc-folder="${discId}"]`);
      if (subjFolder) {
        if (level === 'year' || level === 'program') {
          targetEl = subjFolder.closest('.tree-year-node');
        } else if (level === 'semester') {
          targetEl = subjFolder.closest('.tree-sem-node');
        } else {
          targetEl = subjFolder.querySelector('.tree-level-subj') || subjFolder;
        }
      }
    }

    if (!targetEl) return;

    // 3. Deschidem recursiv toți părinții .tree-folder ca să fie vizibil elementul
    let curr = targetEl;
    while (curr && curr !== treeEl) {
      if (curr.classList.contains('tree-folder')) {
        curr.classList.add('open');
      }
      curr = curr.parentElement;
    }

    if (targetEl.classList.contains('tree-folder')) {
      targetEl.classList.add('open');
    }

    // 4. Scroll fin strict în interiorul containerului arborelui, fără a shifta fereastra aplicației
    setTimeout(() => {
      try {
        if (treeEl && targetEl) {
          const containerRect = treeEl.getBoundingClientRect();
          const targetRect = targetEl.getBoundingClientRect();
          const relTop = targetRect.top - containerRect.top + treeEl.scrollTop;
          const targetScrollTop = Math.max(0, relTop - (containerRect.height / 2) + (targetRect.height / 2));
          treeEl.scrollTo({
            top: targetScrollTop,
            behavior: 'smooth'
          });
        }
      } catch (err) {
        console.warn('Eroare scroll container explorator:', err);
      }
      // Resetăm preventiv orice scroll pe fereastră
      window.scrollTo(0, 0);
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;

      targetEl.classList.add('explorer-locate-flash');
      setTimeout(() => {
        targetEl.classList.remove('explorer-locate-flash');
      }, 2400);
    }, 120);
  };

  loadExplorerSidebar();

  window.handleDisciplinePdfAction = async (did, hasPdf, evt) => {
    const wantsReplace = !hasPdf || Boolean(evt && (evt.ctrlKey || evt.metaKey));
    if (!wantsReplace) {
      try {
        await API.openDisciplinePdf(did);
        return;
      } catch (err) {
        if (!confirm(`Fișa PDF nu a fost găsită. Dorești să adaugi acum un fișier PDF?`)) {
          return;
        }
      }
    }

    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.pdf,application/pdf';
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', () => {
      const file = input.files && input.files[0];
      input.remove();
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async (ev) => {
        try {
          const dataUrl = String(ev.target.result || '');
          await API.uploadDisciplinePdf(did, file.name, dataUrl);
          await loadExplorerSidebar();
          if (window.treeMap) {
            const p = window.treeMap._inspectorPanels && window.treeMap._inspectorPanels.get(did);
            if (p && p._inspectedNode) {
              p._inspectedNode.has_pdf = true;
              window.treeMap._activeInspectorPanel = p;
              window.treeMap._renderInspectorTopActions(p._inspectedNode);
            }
            await window.treeMap.loadKind(window.treeMap.currentKind, true);
            window.treeMap.showToast('✓ Fișa PDF a fost salvată!');
          }
        } catch (err) {
          alert(`Eroare la salvarea fișei PDF: ${err.message}`);
        }
      };
      reader.readAsDataURL(file);
    });
    input.click();
  };

  // 7d. Modal Adăugare Manuală Materii / Cursuri / Laboratoare / Seminare / Teme / Proiecte / Tematici
  const manualModal = document.getElementById('manual-add-modal');
  const btnManualOpen = document.getElementById('btn-add-manual-curriculum');
  const btnManualClose = document.getElementById('manual-add-close-btn');
  const manualDiscForm = document.getElementById('manual-disc-form');
  const manualItemForm = document.getElementById('manual-item-form');
  const manualTopicForm = document.getElementById('manual-topic-form');
  const manualPeriodsForm = document.getElementById('manual-periods-form');
  const manualProgSel = document.getElementById('manual-disc-program');
  const manualYearSel = document.getElementById('manual-disc-year');
  const periodProgSel = document.getElementById('period-prog-sel');
  const periodYearSel = document.getElementById('period-year-sel');
  const periodSemSel = document.getElementById('period-sem-sel');
  const periodListEl = document.getElementById('manual-periods-list');

  const getYearRangeForProgram = (prog) => {
    if (prog === 'generala') return [1, 8];
    if (prog === 'liceu') return [9, 12];
    if (prog === 'master') return [1, 2];
    return [1, 4];
  };

  const populateYearSelect = (progSel, yearSel) => {
    if (!progSel || !yearSel) return;
    const isEn = !window.I18N || window.I18N.lang === 'en';
    const prog = progSel.value || 'licenta';
    const [minY, maxY] = getYearRangeForProgram(prog);
    const prev = parseInt(yearSel.value || String(minY), 10);
    const prefix = (prog === 'generala' || prog === 'liceu')
      ? (isEn ? 'Grade' : 'Clasa')
      : (isEn ? 'Year' : 'An');
    const opts = [];
    for (let y = minY; y <= maxY; y++) {
      opts.push(`<option value="${y}">${prefix} ${y}</option>`);
    }
    yearSel.innerHTML = opts.join('');
    yearSel.value = String(Math.min(maxY, Math.max(minY, prev)));
  };

  const syncManualYearOptions = () => populateYearSelect(manualProgSel, manualYearSel);
  const syncPeriodYearOptions = () => populateYearSelect(periodProgSel, periodYearSel);
  if (manualProgSel) manualProgSel.addEventListener('change', syncManualYearOptions);
  if (periodProgSel) periodProgSel.addEventListener('change', syncPeriodYearOptions);
  syncManualYearOptions();
  syncPeriodYearOptions();

  const renderStudyPeriodsList = async () => {
    if (!periodListEl) return;
    const isEn = !window.I18N || window.I18N.lang === 'en';
    let added = [];
    try {
      const s = await API.fetchSettings();
      added = (s && s.study_structure && Array.isArray(s.study_structure.added_periods)) ? s.study_structure.added_periods : [];
    } catch (_) {}
    if (added.length === 0) {
      const emptyTxt = window.I18N ? window.I18N.t('manual.periods.empty') : 'No custom years/semesters added yet.';
      periodListEl.innerHTML = `<div class="apps-catalog-empty">${emptyTxt}</div>`;
      return;
    }
    const progName = (p) => {
      if (p === 'master') return 'Master';
      if (p === 'liceu') return isEn ? 'High School' : 'Liceu';
      if (p === 'generala') return isEn ? 'Middle School' : 'Generală';
      return isEn ? 'Bachelor' : 'Licență';
    };
    const remTitle = window.I18N ? window.I18N.t('manual.periods.remove') : 'Remove period';
    periodListEl.innerHTML = added.map((p) => {
      const yPrefix = (p.program === 'generala' || p.program === 'liceu') ? (isEn ? 'Grade' : 'Clasa') : (isEn ? 'Year' : 'An');
      const sPrefix = isEn ? 'Semester' : 'Semestrul';
      const label = `${progName(p.program)} · ${yPrefix} ${p.year} · ${sPrefix} ${p.semester}`;
      return `
        <div class="apps-catalog-item">
          <span class="apps-catalog-item-title">${label}</span>
          <button type="button" class="apps-catalog-remove-btn period-remove-btn" data-prog="${p.program}" data-year="${p.year}" data-sem="${p.semester}" title="${remTitle}">×</button>
        </div>
      `;
    }).join('');
  };

  if (periodListEl) {
    periodListEl.addEventListener('click', async (e) => {
      const btn = e.target.closest('.period-remove-btn');
      if (!btn) return;
      const prog = btn.getAttribute('data-prog');
      const yr = parseInt(btn.getAttribute('data-year'), 10);
      const sem = parseInt(btn.getAttribute('data-sem'), 10);
      try {
        await API.removeStudyPeriod(prog, yr, sem);
        await renderStudyPeriodsList();
        await loadExplorerSidebar();
      } catch (err) {
        alert(err.message);
      }
    });
  }

  if (manualPeriodsForm) {
    manualPeriodsForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const prog = periodProgSel ? periodProgSel.value : 'licenta';
      const yr = parseInt(periodYearSel ? periodYearSel.value : '1', 10);
      const sem = parseInt(periodSemSel ? periodSemSel.value : '1', 10);
      try {
        await API.addStudyPeriod(prog, yr, sem);
        await renderStudyPeriodsList();
        await loadExplorerSidebar();
      } catch (err) {
        alert(err.message);
      }
    });
  }

  const openManualAddModal = async () => {
    if (!manualModal) return;
    syncManualYearOptions();
    syncPeriodYearOptions();
    await renderStudyPeriodsList();
    const itemDiscSel = document.getElementById('manual-item-disc');
    const topicDiscSel = document.getElementById('manual-topic-disc');
    if (itemDiscSel || topicDiscSel) {
      try {
        const discs = await API.fetchDisciplines();
        const sortedDiscs = [...(discs || [])].sort((a, b) => (a.title || '').localeCompare(b.title || ''));
        const optsHtml = sortedDiscs.map((d) => `<option value="${d.id}">${d.title} (${d.initials || ''})</option>`).join('');
        if (itemDiscSel) itemDiscSel.innerHTML = optsHtml;
        if (topicDiscSel) topicDiscSel.innerHTML = optsHtml;
      } catch (_) {}
    }
    manualModal.classList.add('open');
  };

  const closeManualAddModal = () => {
    if (manualModal) manualModal.classList.remove('open');
  };

  if (btnManualOpen) btnManualOpen.addEventListener('click', openManualAddModal);
  if (btnManualClose) btnManualClose.addEventListener('click', closeManualAddModal);
  if (manualModal) {
    manualModal.querySelectorAll('.manual-add-cancel').forEach((b) => b.addEventListener('click', closeManualAddModal));
    manualModal.querySelectorAll('.manual-tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = btn.getAttribute('data-manual-tab');
        manualModal.querySelectorAll('.manual-tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
        if (manualDiscForm) manualDiscForm.classList.toggle('active', t === 'disc');
        if (manualItemForm) manualItemForm.classList.toggle('active', t === 'item');
        if (manualTopicForm) manualTopicForm.classList.toggle('active', t === 'topic');
        if (manualPeriodsForm) manualPeriodsForm.classList.toggle('active', t === 'periods');
      });
    });
  }

  if (manualDiscForm) {
    manualDiscForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const title = (document.getElementById('manual-disc-title')?.value || '').trim();
      if (!title) return;
      try {
        await API.addManualDiscipline({
          title,
          initials: document.getElementById('manual-disc-initials')?.value || '',
          program: document.getElementById('manual-disc-program')?.value || 'licenta',
          year: parseInt(document.getElementById('manual-disc-year')?.value || '1', 10),
          semester: parseInt(document.getElementById('manual-disc-sem')?.value || '1', 10),
          color: document.getElementById('manual-disc-color')?.value || '#2563eb',
          summary: document.getElementById('manual-disc-summary')?.value || '',
        });
        manualDiscForm.reset();
        syncManualYearOptions();
        closeManualAddModal();
        await loadExplorerSidebar();
        if (window.treeMap) {
          await window.treeMap.loadKind(window.treeMap.currentKind, true);
          window.treeMap.showToast('✓ Materie adăugată!');
        }
      } catch (err) {
        alert(`Eroare la adăugarea materiei: ${err.message}`);
      }
    });
  }

  if (manualItemForm) {
    manualItemForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const did = document.getElementById('manual-item-disc')?.value || '';
      const kind = document.getElementById('manual-item-kind')?.value || 'curs';
      const title = (document.getElementById('manual-item-title')?.value || '').trim();
      const description = document.getElementById('manual-item-desc')?.value || '';
      if (!did || !title) return;
      try {
        await API.addManualItem({ discipline_id: did, kind, title, description });
        document.getElementById('manual-item-title').value = '';
        document.getElementById('manual-item-desc').value = '';
        closeManualAddModal();
        await loadExplorerSidebar();
        if (window.treeMap) {
          await window.treeMap.loadKind(window.treeMap.currentKind, true);
          window.treeMap.showToast('✓ Activitate adăugată!');
        }
      } catch (err) {
        alert(`Eroare la adăugarea activității: ${err.message}`);
      }
    });
  }

  if (manualTopicForm) {
    manualTopicForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const did = document.getElementById('manual-topic-disc')?.value || '';
      const title = (document.getElementById('manual-topic-title')?.value || '').trim();
      const summary = document.getElementById('manual-topic-summary')?.value || '';
      const source_ref = document.getElementById('manual-topic-source')?.value || '';
      if (!did || !title) return;
      try {
        await API.addManualTopic({ discipline_id: did, title, summary, source_ref });
        document.getElementById('manual-topic-title').value = '';
        document.getElementById('manual-topic-summary').value = '';
        document.getElementById('manual-topic-source').value = '';
        closeManualAddModal();
        await loadExplorerSidebar();
        if (window.treeMap) {
          await window.treeMap.loadKind(window.treeMap.currentKind, true);
          window.treeMap.showToast('✓ Tematică adăugată!');
        }
      } catch (err) {
        alert(`Eroare la adăugarea tematicii: ${err.message}`);
      }
    });
  }

  // 8. Butonul Extrage Text (PDF)
  const btnExtractPdf = document.getElementById('btn-extract-pdf');
  btnExtractPdf.addEventListener('click', async () => {
    if (confirm('Doriți să lansați recitirea și extragerea tuturor fișelor PDF?')) {
      btnExtractPdf.disabled = true;
      btnExtractPdf.textContent = 'Extragere în curs...';
      try {
        const res = await API.extractText();
        alert(`Extragere finalizată cu succes: ${res.extracted_count} fișe procesate.`);
        window.treeMap.loadKind(window.treeMap.currentKind, true);
        loadExplorerSidebar();
      } catch (err) {
        alert(`Eroare la extragere: ${err.message}`);
      } finally {
        btnExtractPdf.disabled = false;
        btnExtractPdf.innerHTML = `
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line><polyline points="10 9 9 9 8 9"></polyline></svg>
          Extrage Text
        `;
      }
    }
  });

  // 11. Restaurăm automat tabul activ din sesiunea anterioară (Discipline sau Tematici)
  const savedKind = localStorage.getItem('academic_tree_current_kind') || 'disciplines';
  switchKind(savedKind);

  // 12. Controale Fereastră Desktop (-, □, ✕) și Drag Topbar
  const btnMin = document.getElementById('win-btn-minimize');
  const btnMax = document.getElementById('win-btn-maximize');
  const btnClose = document.getElementById('win-btn-close');

  if (btnMin) btnMin.addEventListener('click', () => API.minimizeWindow());
  if (btnMax) btnMax.addEventListener('click', () => API.maximizeWindow());
  if (btnClose) btnClose.addEventListener('click', () => API.closeWindow());

  // Tracțiune fereastră (Drag) prin bara de sus albă
  const topbar = document.getElementById('topbar');
  if (topbar) {
    let isDraggingWindow = false;
    let startScreenX = 0;
    let startScreenY = 0;

    topbar.addEventListener('mousedown', async (e) => {
      // Doar click stânga și nu pe elemente interactive
      if (e.button !== 0) return;
      if (e.target.closest('button, input, a, .win-btn, .search-box, .nav-actions')) return;

      const t0 = Date.now();
      // 1. Încercăm drag nativ prin Win32 API
      const nativeOk = await API.startDrag();
      const elapsed = Date.now() - t0;

      // Dacă Win32 a preluat bucla nativă de mișcare (a durat peste 80ms), nu e nevoie de fallback
      if (nativeOk && elapsed > 80) return;

      // 2. Fallback: dacă Win32 a fost refuzat sau returnat instantaneu (ex: după Alt+Tab)
      if (e.buttons === 1) {
        isDraggingWindow = true;
        startScreenX = e.screenX;
        startScreenY = e.screenY;
      }
    });

    window.addEventListener('mousemove', (e) => {
      if (!isDraggingWindow) return;
      if (e.buttons === 0) {
        isDraggingWindow = false;
        return;
      }
      const dx = e.screenX - startScreenX;
      const dy = e.screenY - startScreenY;
      if (dx !== 0 || dy !== 0) {
        startScreenX = e.screenX;
        startScreenY = e.screenY;
        API.dragWindow(dx, dy);
      }
    });

    window.addEventListener('mouseup', () => {
      isDraggingWindow = false;
    });

    // Dublu click pe bara de sus pentru Maximizează / Restaurează
    topbar.addEventListener('dblclick', (e) => {
      if (e.target.closest('button, input, a, .win-btn, .search-box, .nav-actions')) return;
      API.maximizeWindow();
    });
  }

  // 13. Scurtături de tastatură (Reload, Focus search, Escape pentru închidere panou Gemini și modale)
  window.addEventListener('keydown', (e) => {
    const match = (id) => (typeof SettingsModal !== 'undefined' && SettingsModal.matchesShortcut(e, id));
    if (match('reload_app') || e.key === 'F5' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r')) {
      e.preventDefault();
      window.location.reload();
    } else if (match('focus_search')) {
      e.preventDefault();
      const sInp = document.getElementById('search-input');
      if (sInp) { sInp.focus(); sInp.select(); }
    } else if (e.key === 'Escape') {
      if (API.closeGeminiPanel) {
        API.closeGeminiPanel();
      }
    }
  });

  // 14. Redimensionare Fereastră Desktop (Margini și Colțuri)
  const resizeBorders = document.getElementById('window-resize-borders');
  if (resizeBorders) {
    let currentResizeDir = null;
    let resizeStartScreenX = 0;
    let resizeStartScreenY = 0;

    const handles = resizeBorders.querySelectorAll('.win-resize-edge, .win-resize-corner');
    handles.forEach((handle) => {
      handle.addEventListener('mousedown', async (e) => {
        if (e.button !== 0) return;
        if (document.body.classList.contains('is-maximized')) return;
        e.preventDefault();
        e.stopPropagation();

        const dir = handle.getAttribute('data-dir');
        const t0 = Date.now();

        // 1. Încercăm resize nativ prin Win32 API dacă este disponibil
        const nativeStarted = await API.startNativeResize(dir);
        const elapsed = Date.now() - t0;
        if (nativeStarted && elapsed > 80) {
          return;
        }

        // 2. Fallback: tracking fluid cu delta coordonate ecran
        if (e.buttons === 1) {
          currentResizeDir = dir;
          resizeStartScreenX = e.screenX;
          resizeStartScreenY = e.screenY;
          document.body.classList.add('is-resizing-window');
        }
      });
    });

    window.addEventListener('mousemove', (e) => {
      if (!currentResizeDir) return;
      if (e.buttons === 0) {
        currentResizeDir = null;
        document.body.classList.remove('is-resizing-window');
        return;
      }
      const dx = e.screenX - resizeStartScreenX;
      const dy = e.screenY - resizeStartScreenY;
      if (dx !== 0 || dy !== 0) {
        resizeStartScreenX = e.screenX;
        resizeStartScreenY = e.screenY;
        API.resizeWindow(dx, dy, currentResizeDir);
      }
    });

    window.addEventListener('mouseup', () => {
      if (currentResizeDir) {
        currentResizeDir = null;
        document.body.classList.remove('is-resizing-window');
      }
    });
  }

  // Resetare sigură la pierderea/revenirea focusului
  window.addEventListener('blur', () => {
    document.body.classList.remove('is-resizing-window');
  });
  window.addEventListener('focus', () => {
    document.body.classList.remove('is-resizing-window');
  });
});
