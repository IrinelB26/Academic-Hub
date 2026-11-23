/**
 * app.js - Punctul de intrare JavaScript în frontend:
 * Inițializează harta, panourile, conexiunea WebSocket și evenimentele globale.
 */

document.addEventListener('DOMContentLoaded', () => {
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

  // 4. Toggle între Discipline și Tematici (Slider în dreapta jos)
  const btnDisc = document.getElementById('toggle-disciplines');
  const btnTopics = document.getElementById('toggle-topics');
  const toggleContainer = document.getElementById('tree-toggle-container');

  const switchKind = (kind) => {
    if (kind === 'topics') {
      btnTopics.classList.add('active');
      btnDisc.classList.remove('active');
      if (toggleContainer) toggleContainer.setAttribute('data-active', 'topics');
    } else {
      btnDisc.classList.add('active');
      btnTopics.classList.remove('active');
      if (toggleContainer) toggleContainer.setAttribute('data-active', 'disciplines');
    }
    localStorage.setItem('academic_tree_current_kind', kind);
    window.treeMap.loadKind(kind);
  };

  btnDisc.addEventListener('click', () => switchKind('disciplines'));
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

  // 6. Controale de Zoom
  document.getElementById('btn-zoom-in').addEventListener('click', () => window.treeMap.zoomBy(1.2));
  document.getElementById('btn-zoom-out').addEventListener('click', () => window.treeMap.zoomBy(0.8));
  document.getElementById('btn-zoom-reset').addEventListener('click', () => window.treeMap.resetZoom());
  document.getElementById('btn-zoom-fit').addEventListener('click', () => window.treeMap.fitToScreen());

  // 7. Inspector Close & Dragging (fereastra de detalii poate fi trasă oriunde pe ecran)
  document.getElementById('inspector-close').addEventListener('click', () => {
    window.treeMap.clearSelection();
  });

  const inspectorPanel = document.getElementById('inspector-panel');
  if (inspectorPanel) {
    let isDraggingInspector = false;
    let inspOffsetX = 0;
    let inspOffsetY = 0;

    inspectorPanel.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      // Permitem selecția textului în titlu, descriere, carduri și acțiuni
      if (e.target.closest('#inspector-close, #inspector-body, .panel-title-text, .inspector-card-item, .inspector-tag, .inspector-actions-group')) return;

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

    window.addEventListener('mousemove', (e) => {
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
    });

    window.addEventListener('mouseup', () => {
      if (isDraggingInspector) {
        isDraggingInspector = false;
        inspectorPanel.classList.remove('is-dragging');
      }
    });
  }

  // 7b. Sidebar Explorator (Stânga) & Deschidere Folder PDF
  const btnToggleSidebar = document.getElementById('btn-toggle-sidebar');
  const explorerSidebar = document.getElementById('explorer-sidebar');
  if (btnToggleSidebar && explorerSidebar) {
    btnToggleSidebar.addEventListener('click', () => {
      const isOpen = explorerSidebar.classList.toggle('open');
      document.body.classList.toggle('sidebar-open', isOpen);
      btnToggleSidebar.classList.toggle('active', isOpen);
    });
  }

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
  const seenDisciplines = new Set();

  const loadExplorerSidebar = async () => {
    window.reloadExplorerTree = loadExplorerSidebar;
    const treeEl = document.getElementById('explorer-tree');
    if (!treeEl) return;
    try {
      const disciplines = await API.fetchDisciplines();
      if (!Array.isArray(disciplines) || disciplines.length === 0) {
        treeEl.innerHTML = `<div class="explorer-empty">Nicio fișă extrasă momentan. Adăugați PDF-urile în folderul „Fișe PDF” și apăsați „Extrage Text”.</div>`;
        return;
      }

      // Implicit toate disciplinele sunt deselectate (debifate) la pornire
      disciplines.forEach((d) => {
        if (d && d.id && !seenDisciplines.has(d.id)) {
          seenDisciplines.add(d.id);
          disabledDisciplines.add(d.id);
        }
      });

      // Grupăm ierarhic: An de studiu (Licență / Master + An) -> Semestru -> Materie -> Cursuri / Laboratoare / Seminare / Proiect
      const yearMap = new Map();
      const sorted = [...disciplines].sort((a, b) => (a.sem_index || 0) - (b.sem_index || 0) || (a.title || '').localeCompare(b.title || ''));

      sorted.forEach((d) => {
        const progName = d.program === 'master' ? 'Master' : 'Licență';
        const yearKey = `${d.program || 'licenta'}_${d.year || 1}`;
        const yearLabel = `${progName} · Anul ${d.year || 1}`;
        if (!yearMap.has(yearKey)) {
          yearMap.set(yearKey, { key: yearKey, label: yearLabel, semesters: new Map() });
        }
        const semMap = yearMap.get(yearKey).semesters;
        const semNum = d.semester || 1;
        const semKey = `sem_${semNum}`;
        if (!semMap.has(semKey)) {
          semMap.set(semKey, { key: semKey, label: `Semestrul ${semNum}`, subjects: [] });
        }
        semMap.get(semKey).subjects.push(d);
      });

      const kindDefinitions = [
        { key: 'curs', label: 'Cursuri' },
        { key: 'laborator', label: 'Laboratoare' },
        { key: 'seminar', label: 'Seminare' },
        { key: 'proiect', label: 'Proiect' },
      ];

      treeEl.innerHTML = '';

      const makeChevron = () => `
        <svg class="tree-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="9 18 15 12 9 6"></polyline>
        </svg>
      `;

      const syncCheckboxHierarchy = () => {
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
      };

      yearMap.forEach((yearObj) => {
        const yearNode = document.createElement('div');
        yearNode.className = 'tree-folder open tree-year-node';
        yearNode.setAttribute('data-year-key', yearObj.key);

        const yearHeader = document.createElement('div');
        yearHeader.className = 'tree-row tree-level-year';
        yearHeader.innerHTML = `
          ${makeChevron()}
          <input type="checkbox" class="tree-check" title="Afișează / ascunde toate materiile din ${yearObj.label}">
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
          syncCheckboxHierarchy();
        });
        yearHeader.addEventListener('click', () => yearNode.classList.toggle('open'));

        const yearChildren = document.createElement('div');
        yearChildren.className = 'tree-children';

        yearObj.semesters.forEach((semObj) => {
          const semNode = document.createElement('div');
          semNode.className = 'tree-folder open tree-sem-node';
          semNode.setAttribute('data-sem-key', semObj.key);

          const semHeader = document.createElement('div');
          semHeader.className = 'tree-row tree-level-sem';
          semHeader.innerHTML = `
            ${makeChevron()}
            <input type="checkbox" class="tree-check" title="Afișează / ascunde materiile din ${semObj.label}">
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
            syncCheckboxHierarchy();
          });
          semHeader.addEventListener('click', () => semNode.classList.toggle('open'));

          const semChildren = document.createElement('div');
          semChildren.className = 'tree-children';

          semObj.subjects.forEach((subj) => {
            const subjNode = document.createElement('div');
            subjNode.className = 'tree-folder';
            subjNode.setAttribute('data-disc-folder', subj.id);

            const isSubjChecked = !disabledDisciplines.has(subj.id);
            const subjHeader = document.createElement('div');
            subjHeader.className = 'tree-row tree-level-subj';
            subjHeader.setAttribute('data-disc-id', subj.id);
            subjHeader.innerHTML = `
              ${makeChevron()}
              <input type="checkbox" class="tree-check" data-disc-id="${subj.id}" ${isSubjChecked ? 'checked' : ''} title="Afișează / ascunde tematicile materiei ${subj.title}">
              <span class="tree-subj-badge" style="border-color:${subj.color || '#3b82f6'}; color:${subj.color || '#3b82f6'};">${subj.initials || ''}</span>
              <span class="tree-row-label" title="${subj.title}">${subj.title}</span>
            `;
            const subjCheck = subjHeader.querySelector('.tree-check');
            subjCheck.addEventListener('click', (e) => e.stopPropagation());
            subjCheck.addEventListener('change', () => {
              if (subjCheck.checked) {
                disabledDisciplines.delete(subj.id);
              } else {
                disabledDisciplines.add(subj.id);
              }
              syncCheckboxHierarchy();
            });

            subjHeader.addEventListener('click', () => {
              subjNode.classList.toggle('open');
              if (window.treeMap) {
                treeEl.querySelectorAll('.tree-level-subj.active-focus').forEach((el) => el.classList.remove('active-focus'));
                subjHeader.classList.add('active-focus');

                if (window.treeMap.currentKind === 'topics') {
                  // Dacă toggle-ul este pe Tematici, evidențiem toate tematicile materiei fără a comuta pe Discipline
                  window.treeMap.highlightDisciplineTopics(subj.id);
                } else {
                  window.treeMap.focusNode(subj.id);
                }
              }
            });

            const subjChildren = document.createElement('div');
            subjChildren.className = 'tree-children';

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
                if (sepIdx !== -1) {
                  const mainTitle = it.text.slice(0, sepIdx).trim();
                  const subRaw = it.text.slice(sepIdx + 3).trim();
                  const subPoints = subRaw
                    .split(/;\s*(?=\d{1,2}(?:\.\d+)+\.\s)/)
                    .map((s) => s.trim())
                    .filter(Boolean);

                  if (subPoints.length > 0) {
                    const itemNode = document.createElement('div');
                    itemNode.className = 'tree-folder';
                    itemNode.setAttribute('data-disc-id', subj.id);
                    itemNode.setAttribute('data-item-key', itemKey);

                    const itemHeader = document.createElement('div');
                    itemHeader.className = 'tree-row tree-level-item';
                    itemHeader.innerHTML = `${makeChevron()}<span class="tree-row-label tree-wrap-label">${idx + 1}. ${mainTitle}</span>`;
                    itemHeader.addEventListener('click', () => itemNode.classList.toggle('open'));

                    const itemChildren = document.createElement('div');
                    itemChildren.className = 'tree-children';

                    subPoints.forEach((sp) => {
                      const subLeaf = document.createElement('div');
                      subLeaf.className = 'tree-leaf-item tree-subleaf-item';
                      subLeaf.textContent = sp;
                      itemChildren.appendChild(subLeaf);
                    });

                    itemNode.appendChild(itemHeader);
                    itemNode.appendChild(itemChildren);
                    catChildren.appendChild(itemNode);
                    return;
                  }
                }

                const leaf = document.createElement('div');
                leaf.className = 'tree-leaf-item';
                leaf.setAttribute('data-disc-id', subj.id);
                leaf.setAttribute('data-item-key', itemKey);
                leaf.textContent = `${idx + 1}. ${it.text}`;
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
              bibHeader.innerHTML = `${makeChevron()}<span class="tree-row-label">Bibliografie</span><span class="tree-count-badge">${bibList.length}</span>`;
              bibHeader.addEventListener('click', () => bibNode.classList.toggle('open'));

              const bibChildren = document.createElement('div');
              bibChildren.className = 'tree-children';

              bibList.forEach((entry, idx) => {
                const leaf = document.createElement('div');
                leaf.className = 'tree-leaf-item';
                leaf.setAttribute('data-disc-id', subj.id);
                leaf.setAttribute('data-item-key', `bibliografie_${idx + 1}`);
                leaf.textContent = `${idx + 1}. ${entry}`;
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

  // 9. Export Progres într-un fișier text / JSON cu dialog Explorer de salvare
  const btnExport = document.getElementById('btn-export-progress');
  if (btnExport) {
    btnExport.addEventListener('click', async () => {
      const defaultName = `progres_arbore_${new Date().toISOString().slice(0, 10)}.json`;

      // 1. Încercăm File System Access API nativ (deschide fereastra Explorer "Save As" în Chrome / Edge)
      if ('showSaveFilePicker' in window) {
        try {
          const res = await fetch(API.exportProgressUrl());
          if (!res.ok) throw new Error('Eroare la preluarea datelor din server');
          const jsonText = await res.text();

          const handle = await window.showSaveFilePicker({
            suggestedName: defaultName,
            types: [
              {
                description: 'Fișiere Progres Arbore (*.json, *.txt)',
                accept: {
                  'application/json': ['.json'],
                  'text/plain': ['.txt'],
                },
              },
            ],
          });
          const writable = await handle.createWritable();
          await writable.write(jsonText);
          await writable.close();
          alert('✓ Progresul a fost exportat cu succes în fișierul selectat!');
          return;
        } catch (pickerErr) {
          if (pickerErr.name === 'AbortError') {
            // Utilizatorul a apăsat Cancel / Renunță în fereastra Explorer
            return;
          }
          console.warn('showSaveFilePicker a eșuat sau nu este permis, se încearcă dialogul nativ Python:', pickerErr);
        }
      }

      // 2. Fallback: Dialogul nativ Explorer deschis prin Python (backend)
      try {
        const dialogRes = await API.exportViaDialog();
        if (dialogRes.status === 'saved') {
          alert(`✓ Progresul a fost salvat cu succes în:\n${dialogRes.path}`);
          return;
        } else if (dialogRes.status === 'cancelled') {
          return;
        }
      } catch (backendErr) {
        console.warn('exportViaDialog prin backend a eșuat:', backendErr);
      }

      // 3. Fallback clasic: descărcare directă prin browser (în Downloads)
      const a = document.createElement('a');
      a.href = API.exportProgressUrl();
      a.download = defaultName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      alert(`Fișierul a fost descărcat în folderul implicit (Downloads):\n${defaultName}`);
    });
  }

  // 10. Import Progres dintr-un fișier text / JSON salvat anterior
  const btnImport = document.getElementById('btn-import-progress');
  const inputImportFile = document.getElementById('input-import-file');
  if (btnImport && inputImportFile) {
    btnImport.addEventListener('click', () => {
      inputImportFile.value = '';
      inputImportFile.click();
    });

    inputImportFile.addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = async (evt) => {
        try {
          const content = evt.target.result;
          const parsed = JSON.parse(content);
          const res = await API.importProgress(parsed);
          alert(`✓ Progres restaurat cu succes! (${res.topics_count} tematici, ${res.edges_count} muchii)`);
          window.treeMap.loadKind(window.treeMap.currentKind);
          AgentsPanel.refreshStatus();
        } catch (err) {
          alert(`Eroare la importul fișierului: ${err.message}`);
        }
      };
      reader.readAsText(file, 'utf-8');
    });
  }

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

  // 13. Scurtături de tastatură (Reload cu F5/Ctrl+R, Escape pentru închidere panou Gemini și modale)
  window.addEventListener('keydown', (e) => {
    if (e.key === 'F5' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r')) {
      e.preventDefault();
      window.location.reload();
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
