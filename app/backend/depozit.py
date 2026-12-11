"""
graph_store.py - "Tabla" comuna (blackboard) pe care lucreaza agentii.

Contine tematicile, muchiile (intre discipline si intre tematici), mesajele dintre
agenti si progresul. Orice modificare:
  - incrementeaza `version`;
  - notifica ascultatorii (WebSocket -> UI vede munca partiala live);
  - marcheaza starea ca 'dirty' -> salvata atomic in data/state.json.

Starea muchiilor:  proposed -> accepted | disputed | rejected
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
import time
from copy import deepcopy
from pathlib import Path
from typing import Callable

from .curricula import Discipline
from .algoritmi import longest_path_layers, would_create_cycle
from .setari import DATA_DIR, get_app_data_dir, ensure_data_structure

STATE_FILE = DATA_DIR / "state.json"
MAX_MESSAGES = 4000
ACTIVE = ("proposed", "accepted", "disputed")


def _recycle_bin_delete(path_str: str) -> bool:
    """Mută un fișier în Recycle Bin pe Windows (sau îl șterge pe alte OS-uri)."""
    if not path_str:
        return False
    p = Path(path_str)
    if not p.exists():
        return False
    if sys.platform == "win32":
        try:
            import ctypes
            from ctypes import wintypes

            class SHFILEOPSTRUCTW(ctypes.Structure):
                _fields_ = [
                    ("hwnd", wintypes.HWND),
                    ("wFunc", ctypes.c_uint),
                    ("pFrom", ctypes.c_wchar_p),
                    ("pTo", ctypes.c_wchar_p),
                    ("fFlags", ctypes.c_ushort),
                    ("fAnyOperationsAborted", wintypes.BOOL),
                    ("hNameMappings", ctypes.c_void_p),
                    ("lpszProgressTitle", ctypes.c_wchar_p),
                ]

            FO_DELETE = 3
            FOF_SILENT = 0x0004
            FOF_NOCONFIRMATION = 0x0010
            FOF_ALLOWUNDO = 0x0040
            FOF_NOERRORUI = 0x0400

            op = SHFILEOPSTRUCTW()
            op.hwnd = 0
            op.wFunc = FO_DELETE
            op.pFrom = str(p.resolve()) + "\0\0"
            op.pTo = None
            op.fFlags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI
            op.fAnyOperationsAborted = False
            op.hNameMappings = None
            op.lpszProgressTitle = None
            res = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op))
            return res == 0
        except Exception as e:
            print(f"[WARN] Recycle Bin delete failed for {path_str}: {e}")
    try:
        p.unlink()
        return True
    except Exception:
        return False


def _recycle_bin_restore(path_str: str) -> bool:
    """Restaurează un fișier din Windows Recycle Bin la calea sa originală."""
    if not path_str or sys.platform != "win32":
        return False
    p = Path(path_str).resolve()
    if p.exists():
        return True
    target_dir = str(p.parent)
    target_name = p.name
    target_stem = p.stem
    p.parent.mkdir(parents=True, exist_ok=True)
    ps_script = (
        "$shell = New-Object -ComObject Shell.Application; "
        "$bin = $shell.NameSpace(10); "
        "$tDir = $env:AGY_RESTORE_DIR; "
        "$tName = $env:AGY_RESTORE_NAME; "
        "$tStem = $env:AGY_RESTORE_STEM; "
        "foreach ($item in $bin.Items()) { "
        "  $origDir = $bin.GetDetailsOf($item, 1); "
        "  $origName = $item.Name; "
        "  if ($origDir -eq $tDir -and ($origName -eq $tName -or $origName -eq $tStem)) { "
        "    $item.InvokeVerb('undelete'); "
        "    break "
        "  } "
        "}"
    )
    try:
        env = os.environ.copy()
        env["AGY_RESTORE_DIR"] = target_dir
        env["AGY_RESTORE_NAME"] = target_name
        env["AGY_RESTORE_STEM"] = target_stem
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        subprocess.run(
            ["powershell", "-NoProfile", "-Command", ps_script],
            env=env,
            capture_output=True,
            timeout=8,
            creationflags=flags,
        )
        return p.exists()
    except Exception as e:
        print(f"[WARN] Recycle Bin restore failed for {path_str}: {e}")
        return False


def _now() -> float:
    return round(time.time(), 3)


def _norm_ro(s: str) -> str:
    """Normalizeaza un text in romana (fara diacritice, litere mici, spatii comprimate)."""
    import re
    s = (s or "").lower()
    for a, b in (("ă", "a"), ("â", "a"), ("î", "i"), ("ș", "s"), ("ş", "s"), ("ț", "t"), ("ţ", "t")):
        s = s.replace(a, b)
    s = re.sub(r"s\u0326", "s", s)
    s = re.sub(r"t\u0326", "t", s)
    s = re.sub(r"\s+", " ", s)
    return s.strip()


def _empty_state() -> dict:
    return {
        "version": 0,
        "topic_seq": 0,
        "topics": {},
        "edges": {},
        "messages": [],
        "discipline_conditions": {},
        "node_tags": {},
        "node_emojis": {},
        "node_notes": {},
        "node_banners": {},
        "manual_disciplines": {},
        "manual_items": {},
        "deleted_disciplines": [],
        "deleted_items": {},
        "course_edits": {},
        "discipline_files": {},
        "discipline_folders": {},
        "map_notes": {},
        "map_groups": {},
        "app_catalog": [],
        "node_apps": {},
        "hardware_catalog": [],
        "node_hardware": {},
        "gantt_prefs": {},
        "selected_disciplines": None,
        "progress": {
            "phase_a_done": False,
            "phase_a_disciplines": [],
            "extracted": [],
            "sequenced": [],
            "cross_sequenced": [],
            "reviewed": [],
        },
        "overrides": {"topics": {}, "disciplines": {}},
        "run": {"status": "idle", "note": ""},
    }


class GraphStore:
    def __init__(self, disciplines: list[Discipline], path: Path | None = None):
        if path is None:
            ensure_data_structure()
            path = get_app_data_dir() / "state.json"
        self.disciplines: dict[str, Discipline] = {d.id: d for d in disciplines}
        self._corpus_originale: dict[str, Discipline] = deepcopy(self.disciplines)
        self._titluri_originale: dict[str, str] = {d.id: d.title for d in disciplines}
        self._initiale_originale: dict[str, str] = {d.id: d.initials for d in disciplines}
        self.path = path
        self._lock = threading.RLock()
        self._listeners: list[Callable[[dict], None]] = []
        self.dirty = False
        self._undo_stack: list[dict] = []
        self._redo_stack: list[dict] = []
        self.state = _empty_state()
        if path is not None and path.exists():
            self.load()
        self.aplica_editari_discipline()
        self.sync_explicit_discipline_edges()

    # ── persistenta ──────────────────────────────────────────────────────────
    def load(self) -> None:
        with self._lock:
            try:
                data = json.loads(self.path.read_text(encoding="utf-8"))
                base = _empty_state()
                base.update(data)
                base["progress"] = {**_empty_state()["progress"], **data.get("progress", {})}
                base["overrides"] = {**_empty_state()["overrides"], **data.get("overrides", {})}
                # Nici tematicile, nici disciplinele nu pot fi mutate manual; curatam orice pozitie inghetata anterior
                base["overrides"] = {"topics": {}, "disciplines": {}}
                self.state = base
                if self.state["run"].get("status") == "running":
                    self.state["run"]["status"] = "stopped"
            except (json.JSONDecodeError, OSError):
                self.state = _empty_state()

    def sync_explicit_discipline_edges(self) -> list[str]:
        """
        Creeaza automat muchiile de preconditie intre discipline acolo unde o disciplina
        este mentionata explicit in campul 'preconditii' al altei discipline (ex: TS -> MIA),
        indiferent daca disciplina a fost selectata sau nu pentru generarea tematicilor.
        """
        import re
        added: list[str] = []
        with self._lock:
            # Eliminam muchiile de disciplina ale caror noduri nu mai exista (ex. PDF mutat in alt semestru)
            stale_eids = [
                eid for eid, e in self.state.get("edges", {}).items()
                if e.get("kind") == "discipline"
                and (e.get("src") not in self.disciplines or e.get("dst") not in self.disciplines)
            ]
            for eid in stale_eids:
                self.state["edges"].pop(eid, None)

            discs = sorted(self.disciplines.values(), key=lambda d: (d.sem_index, d.title))

            # Construim expresiile-candidat pentru fiecare disciplina (titlu complet + sub-titluri lungi)
            disc_phrases: dict[str, list[str]] = {}
            for d in discs:
                t_norm = _norm_ro(d.title)
                phrases: list[str] = []
                if len(t_norm) >= 5:
                    phrases.append(t_norm)
                for part in re.split(r"\s+si\s+|[,;/–—]", t_norm):
                    part = part.strip()
                    if len(part) >= 14 and part not in phrases:
                        phrases.append(part)
                disc_phrases[d.id] = phrases

            for dst_d in discs:
                prec_norm = _norm_ro(dst_d.preconditii)
                if not prec_norm or prec_norm == "nu este cazul":
                    continue

                matched_by_phrase: dict[str, list[Discipline]] = {}
                for src_d in discs:
                    if src_d.id == dst_d.id:
                        continue
                    for ph in disc_phrases.get(src_d.id, []):
                        if re.search(rf"\b{re.escape(ph)}\b", prec_norm):
                            matched_by_phrase.setdefault(ph, []).append(src_d)
                            break

                chosen_srcs: dict[str, Discipline] = {}
                for ph, cand_list in matched_by_phrase.items():
                    earlier = [c for c in cand_list if c.sem_index < dst_d.sem_index]
                    same_or_earlier = earlier or [c for c in cand_list if c.sem_index <= dst_d.sem_index]
                    best = (same_or_earlier or cand_list)[0]
                    chosen_srcs[best.id] = best

                for src_d in chosen_srcs.values():
                    eid, stat = self.add_edge(
                        kind="discipline",
                        src=src_d.id,
                        dst=dst_d.id,
                        reason=f"Disciplina „{src_d.title}” este specificată ca precondiție de curriculum pentru „{dst_d.title}”.",
                        confidence=0.98,
                        author="curriculum",
                        status="accepted",
                        _silent=True,
                    )
                    if eid and stat == "ok":
                        added.append(eid)
        return added

    def save(self) -> None:
        if self.path is None:
            self.dirty = False
            return
        with self._lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.state, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, self.path)
            self.dirty = False

    def reset(self) -> None:
        with self._lock:
            self.state = _empty_state()
            self.sync_explicit_discipline_edges()
            self._touch("reset")
            self.save()

    # ── evenimente ───────────────────────────────────────────────────────────
    def subscribe(self, fn: Callable[[dict], None]) -> None:
        self._listeners.append(fn)

    def unsubscribe(self, fn: Callable[[dict], None]) -> None:
        if fn in self._listeners:
            self._listeners.remove(fn)

    def emit(self, event: dict) -> None:
        for fn in list(self._listeners):
            try:
                fn(event)
            except Exception:  # un ascultator defect nu trebuie sa opreasca agentii
                pass

    def _touch(self, what: str, **extra) -> None:
        self.state["version"] += 1
        self.dirty = True
        self.save()
        self.emit({"type": "graph", "version": self.state["version"], "what": what, **extra})

    def _push_undo(self) -> None:
        """Salveaza un snapshot al starii curente in stiva de Undo inainte de o modificare a utilizatorului."""
        snap = deepcopy(self.state)
        self._undo_stack.append(snap)
        if len(self._undo_stack) > 60:
            self._undo_stack.pop(0)
        self._redo_stack.clear()

    @staticmethod
    def _collect_file_paths_map(state_dict: dict) -> dict[tuple[str, str], str]:
        out: dict[tuple[str, str], str] = {}
        df = (state_dict or {}).get("discipline_files") or {}
        if not isinstance(df, dict):
            return out
        for did, by_key in df.items():
            if not isinstance(by_key, dict):
                continue
            for flist in by_key.values():
                if not isinstance(flist, list):
                    continue
                for f in flist:
                    if isinstance(f, dict) and f.get("id") and f.get("stored_path"):
                        out[(str(did), str(f["id"]))] = str(f["stored_path"])
        return out

    @staticmethod
    def _sync_files_on_state_transition(before_state: dict, after_state: dict) -> None:
        before_map = GraphStore._collect_file_paths_map(before_state)
        after_map = GraphStore._collect_file_paths_map(after_state)
        all_keys = set(before_map.keys()) | set(after_map.keys())
        for key in all_keys:
            bp = before_map.get(key)
            ap = after_map.get(key)
            if bp and ap:
                if bp != ap:
                    bp_path = Path(bp)
                    ap_path = Path(ap)
                    if bp_path.exists() and not ap_path.exists():
                        ap_path.parent.mkdir(parents=True, exist_ok=True)
                        shutil.move(str(bp_path), str(ap_path))
            elif bp and not ap:
                _recycle_bin_delete(bp)
            elif ap and not bp:
                _recycle_bin_restore(ap)

    def undo(self) -> bool:
        with self._lock:
            if not self._undo_stack:
                return False
            before_state = deepcopy(self.state)
            self._redo_stack.append(before_state)
            prev = self._undo_stack.pop()
            self._sync_files_on_state_transition(before_state, prev)
            self.state = prev
            self.disciplines = deepcopy(self._corpus_originale)
            self.aplica_editari_discipline()
            self._touch("undo")
            return True

    def redo(self) -> bool:
        with self._lock:
            if not self._redo_stack:
                return False
            before_state = deepcopy(self.state)
            self._undo_stack.append(before_state)
            nxt = self._redo_stack.pop()
            self._sync_files_on_state_transition(before_state, nxt)
            self.state = nxt
            self.disciplines = deepcopy(self._corpus_originale)
            self.aplica_editari_discipline()
            self._touch("redo")
            return True

    def export_state_dict(self) -> dict:
        """Exportă întreaga stare a grafului (tematici, muchii, progres, poziții)."""
        with self._lock:
            return deepcopy(self.state)

    def import_state_dict(self, data: dict) -> None:
        """Importă și restaurează starea completă dintr-un dicționar/fișier."""
        with self._lock:
            base = _empty_state()
            base.update(data)
            base["progress"] = {**_empty_state()["progress"], **data.get("progress", {})}
            base["overrides"] = {**_empty_state()["overrides"], **data.get("overrides", {})}
            if base["run"].get("status") == "running":
                base["run"]["status"] = "stopped"
            self.state = base
            self._touch("imported")

    @property
    def version(self) -> int:
        return self.state["version"]

    def set_discipline_conditions(self, did: str, items: list[str]) -> None:
        with self._lock:
            cond_map = self.state.setdefault("discipline_conditions", {})
            cleaned = [str(x).strip() for x in (items or []) if str(x).strip()]
            cond_map[did] = cleaned
            self._touch("discipline_conditions", discipline=did)

    def get_discipline_conditions(self, did: str) -> list[str]:
        with self._lock:
            cond_map = self.state.get("discipline_conditions") or {}
            return list(cond_map.get(did) or [])

    # ── taguri manuale si categorii de taguri per nod ────────────────────────
    def get_node_tags(self, nid: str) -> dict:
        with self._lock:
            raw = (self.state.get("node_tags") or {}).get(nid) or {}
            tags = [str(t).strip() for t in (raw.get("tags") or []) if str(t).strip()]
            cats = []
            for c in (raw.get("categories") or []):
                if not isinstance(c, dict):
                    continue
                title = str(c.get("title") or "").strip()
                if not title:
                    continue
                cats.append({
                    "id": str(c.get("id") or "").strip() or f"cat_{len(cats) + 1}",
                    "title": title,
                    "subtitle": str(c.get("subtitle") or "").strip(),
                    "tags": [str(t).strip() for t in (c.get("tags") or []) if str(t).strip()],
                })
            return {"tags": tags, "categories": cats}

    def set_node_tags(self, nid: str, tags: list[str] | None = None, categories: list[dict] | None = None) -> dict:
        with self._lock:
            self._push_undo()
            nt_map = self.state.setdefault("node_tags", {})
            clean_tags: list[str] = []
            seen_tags: set[str] = set()
            for t in (tags or []):
                s = str(t).strip()
                if s and s.lower() not in seen_tags:
                    seen_tags.add(s.lower())
                    clean_tags.append(s)

            clean_cats: list[dict] = []
            for idx, c in enumerate(categories or []):
                if not isinstance(c, dict):
                    continue
                title = str(c.get("title") or "").strip()
                if not title:
                    continue
                subtitle = str(c.get("subtitle") or "").strip()
                cat_id = str(c.get("id") or "").strip() or f"cat_{idx + 1}_{int(_now() * 1000)}"
                c_tags: list[str] = []
                seen_ct: set[str] = set()
                for t in (c.get("tags") or []):
                    s = str(t).strip()
                    if s and s.lower() not in seen_ct:
                        seen_ct.add(s.lower())
                        c_tags.append(s)
                clean_cats.append({
                    "id": cat_id,
                    "title": title,
                    "subtitle": subtitle,
                    "tags": c_tags,
                })

            if clean_tags or clean_cats:
                nt_map[nid] = {"tags": clean_tags, "categories": clean_cats}
            else:
                nt_map.pop(nid, None)
            self._touch("node_tags", node=nid)
            return self.get_node_tags(nid)

    # ── catalog programe/aplicatii si asociere pe discipline ────────────────
    @staticmethod
    def _norm_opt_url(raw_url: str) -> str:
        u = str(raw_url or "").strip()
        if not u:
            return ""
        if not u.startswith(("http://", "https://")):
            u = "https://" + u
        return u

    def get_app_catalog(self) -> list[dict]:
        with self._lock:
            out: list[dict] = []
            for item in (self.state.get("app_catalog") or []):
                if not isinstance(item, dict):
                    continue
                aid = str(item.get("id") or "").strip()
                title = str(item.get("title") or "").strip()
                icon = str(item.get("icon") or "").strip()
                download_url = self._norm_opt_url(item.get("download_url") or "")
                if aid and title:
                    out.append({"id": aid, "title": title, "icon": icon, "download_url": download_url})
            return out

    def set_app_catalog(self, items: list[dict] | None) -> list[dict]:
        with self._lock:
            self._push_undo()
            clean: list[dict] = []
            seen: set[str] = set()
            for idx, item in enumerate(items or []):
                if not isinstance(item, dict):
                    continue
                title = str(item.get("title") or "").strip()
                if not title:
                    continue
                aid = str(item.get("id") or "").strip() or f"app_{idx + 1}_{int(_now() * 1000)}"
                if aid in seen:
                    continue
                seen.add(aid)
                icon = str(item.get("icon") or "").strip()
                download_url = self._norm_opt_url(item.get("download_url") or "")
                clean.append({"id": aid, "title": title, "icon": icon, "download_url": download_url})
            self.state["app_catalog"] = clean
            self._touch("app_catalog")
            return self.get_app_catalog()

    def get_node_apps(self, nid: str) -> dict:
        with self._lock:
            raw = (self.state.get("node_apps") or {}).get(nid) or {}
            apps = [str(a).strip() for a in (raw.get("apps") or []) if str(a).strip()]
            cats = []
            for c in (raw.get("categories") or []):
                if not isinstance(c, dict):
                    continue
                title = str(c.get("title") or "").strip()
                if not title:
                    continue
                cats.append({
                    "id": str(c.get("id") or "").strip() or f"appcat_{len(cats) + 1}",
                    "title": title,
                    "subtitle": str(c.get("subtitle") or "").strip(),
                    "apps": [str(a).strip() for a in (c.get("apps") or []) if str(a).strip()],
                })
            return {"apps": apps, "categories": cats}

    def set_node_apps(self, nid: str, apps: list[str] | None = None, categories: list[dict] | None = None) -> dict:
        with self._lock:
            self._push_undo()
            na_map = self.state.setdefault("node_apps", {})
            clean_apps: list[str] = []
            seen_a: set[str] = set()
            for a in (apps or []):
                s = str(a).strip()
                if s and s not in seen_a:
                    seen_a.add(s)
                    clean_apps.append(s)

            clean_cats: list[dict] = []
            for idx, c in enumerate(categories or []):
                if not isinstance(c, dict):
                    continue
                title = str(c.get("title") or "").strip()
                if not title:
                    continue
                subtitle = str(c.get("subtitle") or "").strip()
                cat_id = str(c.get("id") or "").strip() or f"appcat_{idx + 1}_{int(_now() * 1000)}"
                c_apps: list[str] = []
                seen_ca: set[str] = set()
                for a in (c.get("apps") or []):
                    s = str(a).strip()
                    if s and s not in seen_ca:
                        seen_ca.add(s)
                        c_apps.append(s)
                clean_cats.append({
                    "id": cat_id,
                    "title": title,
                    "subtitle": subtitle,
                    "apps": c_apps,
                })

            if clean_apps or clean_cats:
                na_map[nid] = {"apps": clean_apps, "categories": clean_cats}
            else:
                na_map.pop(nid, None)
            self._touch("node_apps", node=nid)
            return self.get_node_apps(nid)

    # ── catalog hardware si asociere pe noduri ───────────────────────────────
    def get_hardware_catalog(self) -> list[dict]:
        with self._lock:
            out: list[dict] = []
            for item in (self.state.get("hardware_catalog") or []):
                if not isinstance(item, dict):
                    continue
                hid = str(item.get("id") or "").strip()
                title = str(item.get("title") or "").strip()
                image = str(item.get("image") or "").strip()
                price = str(item.get("price") or "").strip()
                buy_url = self._norm_opt_url(item.get("buy_url") or "")
                if hid and title:
                    out.append({
                        "id": hid,
                        "title": title,
                        "image": image,
                        "price": price,
                        "buy_url": buy_url,
                    })
            return out

    def set_hardware_catalog(self, items: list[dict] | None) -> list[dict]:
        with self._lock:
            self._push_undo()
            clean: list[dict] = []
            seen: set[str] = set()
            for idx, item in enumerate(items or []):
                if not isinstance(item, dict):
                    continue
                title = str(item.get("title") or "").strip()
                if not title:
                    continue
                hid = str(item.get("id") or "").strip() or f"hw_{idx + 1}_{int(_now() * 1000)}"
                if hid in seen:
                    continue
                seen.add(hid)
                image = str(item.get("image") or "").strip()
                price = str(item.get("price") or "").strip()
                buy_url = self._norm_opt_url(item.get("buy_url") or "")
                clean.append({
                    "id": hid,
                    "title": title,
                    "image": image,
                    "price": price,
                    "buy_url": buy_url,
                })
            self.state["hardware_catalog"] = clean
            self._touch("hardware_catalog")
            return self.get_hardware_catalog()

    def get_node_hardware(self, nid: str) -> dict:
        with self._lock:
            raw = (self.state.get("node_hardware") or {}).get(nid) or {}
            hw = [str(h).strip() for h in (raw.get("hardware") or []) if str(h).strip()]
            cats = []
            for c in (raw.get("categories") or []):
                if not isinstance(c, dict):
                    continue
                title = str(c.get("title") or "").strip()
                if not title:
                    continue
                cats.append({
                    "id": str(c.get("id") or "").strip() or f"hwcat_{len(cats) + 1}",
                    "title": title,
                    "subtitle": str(c.get("subtitle") or "").strip(),
                    "hardware": [str(h).strip() for h in (c.get("hardware") or []) if str(h).strip()],
                })
            return {"hardware": hw, "categories": cats}

    def set_node_hardware(self, nid: str, hardware: list[str] | None = None, categories: list[dict] | None = None) -> dict:
        with self._lock:
            self._push_undo()
            nh_map = self.state.setdefault("node_hardware", {})
            clean_hw: list[str] = []
            seen_h: set[str] = set()
            for h in (hardware or []):
                s = str(h).strip()
                if s and s not in seen_h:
                    seen_h.add(s)
                    clean_hw.append(s)

            clean_cats: list[dict] = []
            for idx, c in enumerate(categories or []):
                if not isinstance(c, dict):
                    continue
                title = str(c.get("title") or "").strip()
                if not title:
                    continue
                subtitle = str(c.get("subtitle") or "").strip()
                cat_id = str(c.get("id") or "").strip() or f"hwcat_{idx + 1}_{int(_now() * 1000)}"
                c_hw: list[str] = []
                seen_ch: set[str] = set()
                for h in (c.get("hardware") or []):
                    s = str(h).strip()
                    if s and s not in seen_ch:
                        seen_ch.add(s)
                        c_hw.append(s)
                clean_cats.append({
                    "id": cat_id,
                    "title": title,
                    "subtitle": subtitle,
                    "hardware": c_hw,
                })

            if clean_hw or clean_cats:
                nh_map[nid] = {"hardware": clean_hw, "categories": clean_cats}
            else:
                nh_map.pop(nid, None)
            self._touch("node_hardware", node=nid)
            return self.get_node_hardware(nid)

    # ── selectie discipline pentru generarea tematicilor ─────────────────────
    def get_selected_disciplines(self) -> list[str] | None:
        """
        Returneaza lista disciplinelor selectate explicit de utilizator in sidebar,
        sau None daca nicio selectie UI nu a fost inca initializata.
        """
        with self._lock:
            sel = self.state.get("selected_disciplines")
            if sel is None:
                return None
            return [did for did in sel if did in self.disciplines]

    def effective_ui_selected_disciplines(self) -> list[str]:
        """
        Lista disciplinelor bifate in interfata:
        - daca utilizatorul a salvat deja o selectie, o folosim pe aceea;
        - altfel, doar disciplinele care au deja tematici generate apar bifate implicit,
          iar toate disciplinele nou extrase din PDF pornesc debifate.
        """
        with self._lock:
            sel = self.get_selected_disciplines()
            if sel is not None:
                return sel
            with_topics = self.disciplines_with_topics()
            return [did for did in self.disciplines if did in with_topics]

    def set_selected_disciplines(self, disc_ids: list[str] | None) -> list[str]:
        """Actualizeaza si persista lista disciplinelor selectate pentru generarea tematicilor."""
        with self._lock:
            if disc_ids is None:
                self.state["selected_disciplines"] = None
                cleaned: list[str] = []
            else:
                seen: set[str] = set()
                cleaned = []
                for did in disc_ids:
                    if did in self.disciplines and did not in seen:
                        seen.add(did)
                        cleaned.append(did)
                self.state["selected_disciplines"] = cleaned
            self.dirty = True
            self.save()
            self.emit({"type": "progress_changed"})
            return cleaned

    def is_discipline_selected(self, did: str) -> bool:
        """
        Verifica daca o disciplina poate fi propusa pentru generarea tematicilor:
        - daca `selected_disciplines` este o lista (setata din UI), DOAR cele din lista sunt permise;
        - daca `selected_disciplines` este None (apel programatic / teste unitare), toate sunt permise.
        """
        with self._lock:
            sel = self.state.get("selected_disciplines")
            if sel is None:
                return True
            return did in set(sel)

    def disciplines_with_topics(self) -> set[str]:
        """Multimea ID-urilor de discipline care au cel putin o tematica activa generata."""
        with self._lock:
            res: set[str] = set()
            for t in self.active_topics():
                for did in (t.get("disciplines") or []):
                    if did in self.disciplines:
                        res.add(did)
                for src in (t.get("sources") or []):
                    sd = src.get("disc") or src.get("discipline_id")
                    if sd and sd in self.disciplines:
                        res.add(sd)
            return res

    def topics_count_by_discipline(self) -> dict[str, int]:
        """Numarul de tematici active asociate fiecarei discipline."""
        with self._lock:
            counts: dict[str, int] = {}
            for t in self.active_topics():
                associated: set[str] = set(t.get("disciplines") or [])
                for src in (t.get("sources") or []):
                    sd = src.get("disc") or src.get("discipline_id")
                    if sd:
                        associated.add(sd)
                for did in associated:
                    if did in self.disciplines:
                        counts[did] = counts.get(did, 0) + 1
            return counts

    # ── editare manuală a disciplinelor ───────────────────────────────────────
    def aplica_editari_discipline(self) -> None:
        """
        Suprapune editările manuale ale utilizatorului (titlu) peste disciplinele
        extrase din fișele PDF. Se apelează la pornire, la import și la reîncărcarea corpusului.
        """
        with self._lock:
            from .curricula import Discipline, Item
            deleted_discs = set(self.state.get("deleted_disciplines") or [])
            for del_did in deleted_discs:
                self.disciplines.pop(del_did, None)

            manual_discs = self.state.get("manual_disciplines") or {}
            for did, md in manual_discs.items():
                if not isinstance(md, dict) or did in deleted_discs:
                    continue
                if did not in self.disciplines:
                    self.disciplines[did] = Discipline(
                        id=did,
                        title=str(md.get("title") or "Materie nouă"),
                        initials=str(md.get("initials") or "MAT"),
                        program=str(md.get("program") or "licenta"),
                        year=int(md.get("year") or 1),
                        semester=int(md.get("semester") or 1),
                        sem_index=int(md.get("sem_index") or 1),
                        preconditii="",
                        competente="",
                        conditii="",
                        obiective="",
                        items=[],
                        bibliography=[],
                        file="",
                    )

            deleted_items = self.state.get("deleted_items") or {}
            manual_items = self.state.get("manual_items") or {}
            for did, d in self.disciplines.items():
                del_keys = set(deleted_items.get(did) or [])
                if del_keys:
                    d.items = [it for it in d.items if it.key not in del_keys]
                existing_keys = {it.key for it in d.items}
                for mi in (manual_items.get(did) or []):
                    if not isinstance(mi, dict):
                        continue
                    k = str(mi.get("key") or "").strip()
                    kind = str(mi.get("kind") or "curs").strip()
                    text = str(mi.get("text") or "").strip()
                    if k and text and k not in existing_keys and k not in del_keys:
                        d.items.append(Item(key=k, kind=kind, text=text))
                        existing_keys.add(k)

            editari = self.state.get("discipline_edits") or {}
            for did, d in self.disciplines.items():
                self._titluri_originale.setdefault(did, d.title)
                self._initiale_originale.setdefault(did, d.initials)
                ed = editari.get(did) or {}
                titlu = ed.get("title")
                d.title = titlu or self._titluri_originale[did]
                init_ed = ed.get("initials")
                d.initials = init_ed or self._initiale_originale[did]
                if isinstance(ed.get("bibliography"), list):
                    d.bibliography = [str(b).strip() for b in ed["bibliography"] if str(b).strip()]
                if isinstance(ed.get("items_override"), list):
                    from .curricula import Item
                    d.items = [
                        Item(key=str(x.get("key") or ""), kind=str(x.get("kind") or "curs"), text=str(x.get("text") or ""))
                        for x in ed["items_override"]
                        if isinstance(x, dict) and x.get("key")
                    ]

    def adauga_disciplina_manuala(
        self,
        title: str,
        initials: str = "",
        program: str = "licenta",
        year: int = 1,
        semester: int = 1,
        summary: str = "",
        color: str = "",
    ):
        """Creează manual o disciplină nouă și o adaugă în corpusul activ."""
        import re
        from .curricula import Discipline
        with self._lock:
            clean_title = (title or "").strip()
            if not clean_title:
                raise ValueError("Titlul materiei nu poate fi gol.")
            self._push_undo()
            from .curricula import sem_index as calc_sem_index
            raw_prog = str(program or "licenta").strip().lower()
            prog = raw_prog if raw_prog in ("generala", "liceu", "licenta", "master") else "licenta"
            yr = max(1, min(12, int(year or 1)))
            sem = max(1, min(4, int(semester or 1)))
            sem_index = calc_sem_index(prog, yr, sem)

            clean_init = (initials or "").strip().upper()
            if not clean_init:
                words = [w for w in re.split(r"\s+", clean_title) if len(w) > 1]
                clean_init = "".join(w[0].upper() for w in words[:4]) or clean_title[:3].upper()

            slug = re.sub(r"[^a-zA-Z0-9]+", "_", _norm_ro(clean_title)).strip("_")[:28] or "materie"
            did = f"manual/{prog}_an{yr}_sem{sem}/{slug}_{int(_now() * 1000)}"

            self.state.setdefault("manual_disciplines", {})[did] = {
                "id": did,
                "title": clean_title,
                "initials": clean_init,
                "program": prog,
                "year": yr,
                "semester": sem,
                "sem_index": sem_index,
            }

            edit_entry = self.state.setdefault("discipline_edits", {}).setdefault(did, {})
            if summary and summary.strip():
                edit_entry["summary"] = summary.strip()
            if color and color.strip():
                edit_entry["color"] = color.strip()

            self.aplica_editari_discipline()
            sel = self.state.get("selected_disciplines")
            if isinstance(sel, list) and did not in sel:
                sel.append(did)
            self._touch("discipline_added", discipline=did)
            return self.disciplines[did]

    def adauga_activitate_manuala(self, did: str, kind: str, title: str, description: str = ""):
        """Adaugă manual un Curs, Laborator, Seminar, Temă sau Proiect unei discipline."""
        import re
        from .curricula import Item
        with self._lock:
            d = self.disciplines.get(did)
            if not d:
                raise ValueError("Disciplina selectată nu există.")
            k = str(kind or "").strip().lower()
            if k not in ("curs", "laborator", "seminar", "tema", "proiect"):
                raise ValueError("Tip de activitate invalid.")
            clean_title = (title or "").strip()
            if not clean_title:
                raise ValueError("Titlul activității nu poate fi gol.")

            self._push_undo()
            max_num = 0
            for it in d.items:
                if it.kind == k:
                    m = re.search(r"_(\d+)$", it.key or "")
                    if m:
                        max_num = max(max_num, int(m.group(1)))
                    else:
                        max_num += 1
            next_num = max_num + 1
            key = f"{k}_{next_num}"
            clean_desc = (description or "").strip()
            full_text = f"{clean_title} \u2014 {clean_desc}" if clean_desc else clean_title

            self.state.setdefault("manual_items", {}).setdefault(did, []).append({
                "key": key,
                "kind": k,
                "text": full_text,
            })
            d.items.append(Item(key=key, kind=k, text=full_text))
            self._touch("item_added", discipline=did, key=key)
            return d.items[-1]

    def sterge_disciplina(self, did: str) -> bool:
        """Șterge complet o disciplină (manuală sau extrasă din PDF) cu suport Undo/Redo."""
        with self._lock:
            if did not in self.disciplines:
                return False
            self._push_undo()
            self.disciplines.pop(did, None)
            (self.state.get("manual_disciplines") or {}).pop(did, None)
            (self.state.get("manual_items") or {}).pop(did, None)
            del_list = self.state.setdefault("deleted_disciplines", [])
            if did not in del_list:
                del_list.append(did)
            sel = self.state.get("selected_disciplines")
            if isinstance(sel, list) and did in sel:
                self.state["selected_disciplines"] = [x for x in sel if x != did]
            # Curățăm muchiile de disciplină și curs asociate
            for eid, e in list((self.state.get("edges") or {}).items()):
                if e.get("kind") == "discipline" and did in (e.get("src"), e.get("dst")):
                    self.state["edges"].pop(eid, None)
                elif e.get("kind") == "course" and (
                    str(e.get("src", "")).startswith(f"{did}::") or
                    str(e.get("dst", "")).startswith(f"{did}::")
                ):
                    self.state["edges"].pop(eid, None)
            # Actualizăm tematicile care aparțineau disciplinei
            for t in list((self.state.get("topics") or {}).values()):
                if t.get("status") != "active":
                    continue
                discs = [x for x in (t.get("disciplines") or []) if x != did]
                t["disciplines"] = discs
                t["sources"] = [s for s in (t.get("sources") or []) if s.get("disc") != did]
                if not discs:
                    t["status"] = "removed"
            self._touch("discipline_deleted", discipline=did)
            return True

    def sterge_activitate(self, did: str, item_key: str) -> bool:
        """Șterge un Curs, Laborator, Seminar, Temă sau Proiect dintr-o disciplină."""
        with self._lock:
            d = self.disciplines.get(did)
            if not d:
                return False
            if not any(it.key == item_key for it in d.items):
                return False
            self._push_undo()
            d.items = [it for it in d.items if it.key != item_key]
            m_items = (self.state.get("manual_items") or {}).get(did)
            if isinstance(m_items, list):
                self.state["manual_items"][did] = [m for m in m_items if m.get("key") != item_key]
            del_map = self.state.setdefault("deleted_items", {}).setdefault(did, [])
            if item_key not in del_map:
                del_map.append(item_key)
            # Eliminăm muchiile de curs legate de acest item
            nid = f"{did}::{item_key}"
            for eid, e in list((self.state.get("edges") or {}).items()):
                if e.get("kind") == "course" and nid in (e.get("src"), e.get("dst")):
                    self.state["edges"].pop(eid, None)
            self._touch("item_deleted", discipline=did, key=item_key)
            return True

    def adauga_tematica_manuala(self, did: str, title: str, summary: str = "", source_ref: str = "") -> dict:
        """Adaugă manual o tematică nouă asociată unei discipline."""
        with self._lock:
            if did not in self.disciplines:
                raise ValueError("Disciplina selectată nu există.")
            clean_title = (title or "").strip()
            if not clean_title:
                raise ValueError("Titlul tematicii nu poate fi gol.")
            self._push_undo()
            sources = [{"disc": did, "ref": source_ref.strip()}] if source_ref and source_ref.strip() else []
            t = self.add_topic(
                title=clean_title,
                summary=(summary or "").strip(),
                discipline=did,
                sources=sources,
                author="user",
            )
            return t

    def sterge_tematica(self, tid: str) -> bool:
        """Șterge (marchează ca eliminată) o tematică și muchiile ei, cu suport Undo/Redo."""
        with self._lock:
            t = (self.state.get("topics") or {}).get(tid)
            if not t or t.get("status") != "active":
                return False
            self._push_undo()
            t["status"] = "removed"
            for eid, e in list((self.state.get("edges") or {}).items()):
                if e.get("kind") == "topic" and tid in (e.get("src"), e.get("dst")):
                    self.state["edges"].pop(eid, None)
            self._touch("topic_deleted", topic=tid)
            return True

    def activitate_meta(self, did: str, item_key: str) -> tuple[float, int]:
        """Returnează (număr_ore, progres_0_100) pentru o activitate."""
        nid = f"{did}::{item_key}"
        ce = (self.state.get("course_edits") or {}).get(nid) or {}
        raw_h = ce.get("hours")
        hours = float(raw_h) if raw_h is not None else 2.0
        raw_p = ce.get("progress")
        progress = max(0, min(100, int(raw_p))) if raw_p is not None else 0
        return hours, progress

    def editeaza_curs(self, nid: str, title: str | None = None, full_text: str | None = None,
                      subpoints: list[str] | None = None,
                      hours: float | None = None,
                      progress: int | None = None) -> bool:
        """Salvează titlul, descrierea, subpunctele, orele și progresul editate manual pentru o activitate."""
        with self._lock:
            if "::" not in nid:
                return False
            did, item_key = nid.split("::", 1)
            d = self.disciplines.get(did)
            if not d or not any(it.key == item_key for it in d.items):
                return False
            self._push_undo()
            ce_map = self.state.setdefault("course_edits", {})
            entry = ce_map.setdefault(nid, {})
            if title is not None and title.strip():
                entry["title"] = title.strip()
            if full_text is not None:
                entry["full_text"] = full_text.strip()
                target_it = next((it for it in d.items if it.key == item_key), None)
                if target_it:
                    target_it.text = entry["full_text"]
                    self.state.setdefault("discipline_edits", {}).setdefault(did, {})["items_override"] = [
                        {"key": it.key, "kind": it.kind, "text": it.text} for it in d.items
                    ]
            if subpoints is not None:
                entry["subpoints"] = [str(s).strip() for s in subpoints if str(s).strip()]
            if hours is not None:
                entry["hours"] = max(0.0, round(float(hours), 2))
            if progress is not None:
                entry["progress"] = max(0, min(100, int(progress)))
            self._touch("course_edited", course=nid)
            return True

    def editeaza_activitate(self, did: str, item_key: str, text: str | None = None,
                            kind: str | None = None, hours: float | None = None,
                            progress: int | None = None) -> bool:
        """Editează textul, tipul, orele sau progresul unei activități a unei materii."""
        with self._lock:
            d = self.disciplines.get(did)
            if not d:
                return False
            target = next((it for it in d.items if it.key == item_key), None)
            if not target:
                return False
            self._push_undo()
            valid_kinds = {"curs", "seminar", "laborator", "tema", "proiect"}
            if kind is not None and kind.strip().lower() in valid_kinds:
                target.kind = kind.strip().lower()
            nid = f"{did}::{item_key}"
            ce_map = self.state.setdefault("course_edits", {})
            if text is not None and text.strip():
                target.text = text.strip()
                ce = ce_map.setdefault(nid, {})
                ce["full_text"] = target.text
                if " \u2014 " in target.text:
                    ce["title"] = target.text.split(" \u2014 ", 1)[0].strip()
                else:
                    ce["title"] = target.text
            if text is not None or kind is not None:
                self.state.setdefault("discipline_edits", {}).setdefault(did, {})["items_override"] = [
                    {"key": it.key, "kind": it.kind, "text": it.text} for it in d.items
                ]
            if hours is not None or progress is not None:
                entry = ce_map.setdefault(nid, {})
                if hours is not None:
                    entry["hours"] = max(0.0, round(float(hours), 2))
                if progress is not None:
                    entry["progress"] = max(0, min(100, int(progress)))
            m_list = (self.state.get("manual_items") or {}).get(did)
            if isinstance(m_list, list):
                for m in m_list:
                    if m.get("key") == item_key:
                        m["kind"] = target.kind
                        m["text"] = target.text
            self._touch("item_edited", discipline=did, key=item_key)
            return True

    def actualizeaza_setari_curs(self, nid: str, target_did: str | None = None,
                                 program: str | None = None, year: int | None = None,
                                 semester: int | None = None) -> dict | None:
        """Actualizează materia, programul, anul sau semestrul pentru un nod de curs/activitate."""
        with self._lock:
            if "::" not in nid:
                return None
            did, item_key = nid.split("::", 1)
            d = self.disciplines.get(did)
            if not d:
                return None
            item_obj = next((it for it in d.items if it.key == item_key), None)
            if not item_obj:
                return None
            self._push_undo()
            eff_did = did
            new_key = item_key
            new_nid = nid
            if target_did and target_did != did and target_did in self.disciplines:
                dest_d = self.disciplines[target_did]
                d.items = [it for it in d.items if it.key != item_key]
                existing_keys = {it.key for it in dest_d.items}
                if new_key in existing_keys:
                    idx = sum(1 for it in dest_d.items if it.kind == item_obj.kind) + 1
                    new_key = f"{item_obj.kind}_{idx}"
                    while new_key in existing_keys:
                        idx += 1
                        new_key = f"{item_obj.kind}_{idx}"
                    item_obj.key = new_key
                dest_d.items.append(item_obj)
                eff_did = target_did
                new_nid = f"{eff_did}::{new_key}"
                ce_map = self.state.setdefault("course_edits", {})
                if nid in ce_map:
                    ce_map[new_nid] = ce_map.pop(nid)
                for eid, e in list((self.state.get("edges") or {}).items()):
                    if e.get("kind") == "course":
                        if e.get("src") == nid:
                            e["src"] = new_nid
                        if e.get("dst") == nid:
                            e["dst"] = new_nid
            ce_map = self.state.setdefault("course_edits", {})
            entry = ce_map.setdefault(new_nid, {})
            if program in ("generala", "liceu", "licenta", "master"):
                entry["program"] = program
            if year is not None:
                entry["year"] = max(1, min(12, int(year)))
            if semester is not None:
                entry["semester"] = max(1, min(4, int(semester)))
            self._touch("course_settings", course=new_nid)
            return {"id": new_nid, "discipline_id": eff_did}

    def actualizeaza_setari_tematica(self, tid: str, discipline_id: str | None = None,
                                     course_ref: str | None = None, program: str | None = None,
                                     year: int | None = None, semester: int | None = None) -> bool:
        """Actualizează materia, cursul sursă, programul, anul sau semestrul unei tematici."""
        with self._lock:
            t = (self.state.get("topics") or {}).get(tid)
            if not t or t.get("status") != "active":
                return False
            self._push_undo()
            eff_did = t.get("owner_discipline") or (t.get("disciplines") or [""])[0]
            if discipline_id and discipline_id in self.disciplines:
                eff_did = discipline_id
                t["owner_discipline"] = discipline_id
                discs = [x for x in (t.get("disciplines") or []) if x != discipline_id]
                t["disciplines"] = [discipline_id] + discs
            if course_ref is not None:
                clean_ref = course_ref.strip()
                t["course_ref"] = clean_ref
                other_srcs = [s for s in (t.get("sources") or []) if s.get("disc") != eff_did]
                if clean_ref and eff_did:
                    t["sources"] = [{"disc": eff_did, "ref": clean_ref}] + other_srcs
                else:
                    t["sources"] = other_srcs
            if program in ("generala", "liceu", "licenta", "master"):
                t["program"] = program
            if year is not None:
                t["year"] = max(1, min(12, int(year)))
            if semester is not None:
                t["semester"] = max(1, min(4, int(semester)))
            self._touch("topic_settings", topic=tid)
            return True

    def reordoneaza_activitati(self, did: str, ordered_keys: list[str]) -> bool:
        """Reordonează un subset de activități (ex. toate cursurile), renumerotează cheile și actualizează referințele din tematici."""
        with self._lock:
            d = self.disciplines.get(did)
            if not d or not ordered_keys:
                return False
            key_set = set(ordered_keys)
            by_key = {it.key: it for it in d.items}
            reordered_subset = [by_key[k] for k in ordered_keys if k in by_key]
            if len(reordered_subset) < 2:
                return False
            self._push_undo()

            # Înlocuim în d.items pozițiile elementelor din subset în noua ordine
            new_items = []
            sub_iter = iter(reordered_subset)
            for it in d.items:
                if it.key in key_set:
                    new_items.append(next(sub_iter))
                else:
                    new_items.append(it)

            # Renumerotăm cheile secvențial pe fiecare tip (curs_1, curs_2, ...)
            counters: dict[str, int] = {}
            key_map: dict[str, str] = {}
            for it in new_items:
                counters[it.kind] = counters.get(it.kind, 0) + 1
                new_key = f"{it.kind}_{counters[it.kind]}"
                if it.key != new_key:
                    key_map[it.key] = new_key
                    it.key = new_key

            d.items = new_items
            self.state.setdefault("discipline_edits", {}).setdefault(did, {})["items_override"] = [
                {"key": it.key, "kind": it.kind, "text": it.text} for it in d.items
            ]

            if key_map:
                # Actualizăm manual_items
                m_list = (self.state.get("manual_items") or {}).get(did)
                if isinstance(m_list, list):
                    for m in m_list:
                        if m.get("key") in key_map:
                            m["key"] = key_map[m["key"]]

                # Actualizăm course_edits
                ce_map = self.state.get("course_edits") or {}
                new_ce: dict[str, dict] = {}
                prefix = f"{did}::"
                for k_nid, val in list(ce_map.items()):
                    if k_nid.startswith(prefix):
                        old_k = k_nid[len(prefix):]
                        mapped_k = key_map.get(old_k, old_k)
                        new_ce[f"{prefix}{mapped_k}"] = val
                        ce_map.pop(k_nid, None)
                ce_map.update(new_ce)

                # Actualizăm muchiile de curs
                for eid, e in list((self.state.get("edges") or {}).items()):
                    if e.get("kind") == "course":
                        for side in ("src", "dst"):
                            val = str(e.get(side) or "")
                            if val.startswith(prefix):
                                old_k = val[len(prefix):]
                                if old_k in key_map:
                                    e[side] = f"{prefix}{key_map[old_k]}"

                # Actualizăm referințele din tematici (sources.ref, sources.items, course_ref)
                for t in (self.state.get("topics") or {}).values():
                    if t.get("status") != "active":
                        continue
                    owner = t.get("owner_discipline") or ((t.get("disciplines") or [""])[0])
                    if owner == did and t.get("course_ref") in key_map:
                        t["course_ref"] = key_map[t["course_ref"]]
                    for src in (t.get("sources") or []):
                        if not isinstance(src, dict):
                            continue
                        s_disc = src.get("disc") or src.get("discipline_id") or owner
                        if s_disc != did:
                            continue
                        if src.get("ref") in key_map:
                            src["ref"] = key_map[src["ref"]]
                        if isinstance(src.get("items"), list):
                            src["items"] = [key_map.get(x, x) for x in src["items"]]

            self._touch("items_reordered", discipline=did)
            return True

    def editeaza_bibliografie(self, did: str, bibliography: list[str],
                              old_to_new_idx: dict[int, int] | None = None) -> bool:
        """Salvează lista de surse bibliografice (adăugare, editare, ștergere, reordonare) și actualizează tematicile."""
        with self._lock:
            d = self.disciplines.get(did)
            if not d:
                return False
            self._push_undo()
            clean_bib = [str(b).strip() for b in bibliography if str(b).strip()]
            d.bibliography = clean_bib
            self.state.setdefault("discipline_edits", {}).setdefault(did, {})["bibliography"] = clean_bib

            if old_to_new_idx:
                bib_map = {
                    f"bibliografie_{old_i + 1}": f"bibliografie_{new_i + 1}"
                    for old_i, new_i in old_to_new_idx.items()
                    if old_i != new_i
                }
                if bib_map:
                    for t in (self.state.get("topics") or {}).values():
                        if t.get("status") != "active":
                            continue
                        owner = t.get("owner_discipline") or ((t.get("disciplines") or [""])[0])
                        if owner == did and t.get("course_ref") in bib_map:
                            t["course_ref"] = bib_map[t["course_ref"]]
                        for src in (t.get("sources") or []):
                            if not isinstance(src, dict):
                                continue
                            s_disc = src.get("disc") or src.get("discipline_id") or owner
                            if s_disc != did:
                                continue
                            if src.get("ref") in bib_map:
                                src["ref"] = bib_map[src["ref"]]
                            if isinstance(src.get("items"), list):
                                src["items"] = [bib_map.get(x, x) for x in src["items"]]

            self._touch("bibliography_edited", discipline=did)
            return True

    def get_discipline_files(self, did: str) -> dict[str, list[dict]]:
        with self._lock:
            raw = (self.state.get("discipline_files") or {}).get(did) or {}
            return {str(k): list(v) for k, v in raw.items() if isinstance(v, list)}

    def add_discipline_file(self, did: str, item_key: str, file_meta: dict) -> dict:
        with self._lock:
            self._push_undo()
            df_map = self.state.setdefault("discipline_files", {}).setdefault(did, {})
            k = str(item_key or "").strip()
            lst = df_map.setdefault(k, [])
            lst.append(dict(file_meta))
            self._touch("discipline_file_added", discipline=did, key=k)
            return dict(file_meta)

    def move_discipline_file(self, did: str, file_id: str, from_key: str, to_key: str,
                             new_stored_path: str | None = None) -> dict | None:
        with self._lock:
            df_map = (self.state.get("discipline_files") or {}).get(did)
            if not isinstance(df_map, dict):
                return None
            fk = str(from_key or "").strip()
            tk = str(to_key or "").strip()
            if fk == tk:
                return None
            src_list = df_map.get(fk) or []
            target = next((f for f in src_list if f.get("id") == file_id), None)
            if not target:
                return None
            self._push_undo()
            df_map[fk] = [f for f in src_list if f.get("id") != file_id]
            moved = dict(target)
            if new_stored_path:
                moved["stored_path"] = new_stored_path
            df_map.setdefault(tk, []).append(moved)
            self._touch("discipline_file_moved", discipline=did, file=file_id)
            return moved

    def delete_discipline_file(self, did: str, file_id: str, item_key: str) -> dict | None:
        with self._lock:
            df_map = (self.state.get("discipline_files") or {}).get(did)
            if not isinstance(df_map, dict):
                return None
            k = str(item_key or "").strip()
            lst = df_map.get(k) or []
            target = next((f for f in lst if f.get("id") == file_id), None)
            if not target:
                return None
            self._push_undo()
            df_map[k] = [f for f in lst if f.get("id") != file_id]
            self._touch("discipline_file_deleted", discipline=did, file=file_id)
            return dict(target)

    def get_discipline_folders(self, did: str) -> list[dict]:
        with self._lock:
            raw = (self.state.get("discipline_folders") or {}).get(did) or []
            return [dict(x) for x in raw if isinstance(x, dict)]

    def add_discipline_folder(self, did: str, name: str, parent_id: str = "", item_key: str = "") -> dict:
        with self._lock:
            clean = (name or "").strip()
            if not clean:
                raise ValueError("Numele folderului nu poate fi gol.")
            self._push_undo()
            lst = self.state.setdefault("discipline_folders", {}).setdefault(did, [])
            fid = f"fld_{int(_now() * 1000)}_{len(lst) + 1}"
            folder = {
                "id": fid,
                "name": clean,
                "parent_id": str(parent_id or "").strip(),
                "item_key": str(item_key or "").strip(),
            }
            lst.append(folder)
            self._touch("discipline_folder_added", discipline=did, folder=fid)
            return dict(folder)

    def rename_discipline_folder(self, did: str, folder_id: str, new_name: str) -> bool:
        return self.update_discipline_folder(did, folder_id, name=new_name)

    def update_discipline_folder(self, did: str, folder_id: str, name: str | None = None,
                                 parent_id: str | None = None, item_key: str | None = None) -> bool:
        with self._lock:
            lst = (self.state.get("discipline_folders") or {}).get(did) or []
            target = next((f for f in lst if f.get("id") == folder_id), None)
            if not target:
                return False
            if parent_id is not None:
                pid = str(parent_id or "").strip()
                if pid == folder_id:
                    return False
                # Prevenim ciclurile în ierarhia folderelor
                cur = pid
                seen = {folder_id}
                while cur:
                    if cur in seen:
                        return False
                    seen.add(cur)
                    p_obj = next((x for x in lst if x.get("id") == cur), None)
                    cur = str((p_obj or {}).get("parent_id") or "").strip()
            self._push_undo()
            if name is not None and name.strip():
                target["name"] = name.strip()
            if parent_id is not None:
                target["parent_id"] = str(parent_id or "").strip()
            if item_key is not None:
                target["item_key"] = str(item_key or "").strip()
            self._touch("discipline_folder_updated", discipline=did, folder=folder_id)
            return True

    def delete_discipline_folder(self, did: str, folder_id: str) -> bool:
        with self._lock:
            lst = (self.state.get("discipline_folders") or {}).get(did)
            target = next((f for f in (lst or []) if f.get("id") == folder_id), None)
            if not isinstance(lst, list) or not target:
                return False
            self._push_undo()
            parent_fallback = str(target.get("parent_id") or "").strip()
            remaining = [f for f in lst if f.get("id") != folder_id]
            for f in remaining:
                if f.get("parent_id") == folder_id:
                    f["parent_id"] = parent_fallback
            self.state["discipline_folders"][did] = remaining
            df_map = (self.state.get("discipline_files") or {}).get(did) or {}
            for flist in df_map.values():
                if isinstance(flist, list):
                    for f in flist:
                        if f.get("folder_id") == folder_id:
                            f["folder_id"] = parent_fallback
            self._touch("discipline_folder_deleted", discipline=did, folder=folder_id)
            return True

    def rename_discipline_file(self, did: str, file_id: str, item_key: str,
                             new_name: str, new_stored_path: str | None = None) -> dict | None:
        with self._lock:
            clean = (new_name or "").strip()
            if not clean:
                return None
            df_map = (self.state.get("discipline_files") or {}).get(did) or {}
            k = str(item_key or "").strip()
            target = next((f for f in (df_map.get(k) or []) if f.get("id") == file_id), None)
            if not target:
                return None
            self._push_undo()
            target["name"] = clean
            if new_stored_path:
                target["stored_path"] = new_stored_path
            self._touch("discipline_file_renamed", discipline=did, file=file_id)
            return dict(target)

    def set_discipline_file_folder(self, did: str, file_id: str, item_key: str, folder_id: str) -> dict | None:
        with self._lock:
            df_map = (self.state.get("discipline_files") or {}).get(did) or {}
            k = str(item_key or "").strip()
            target = next((f for f in (df_map.get(k) or []) if f.get("id") == file_id), None)
            if not target:
                return None
            self._push_undo()
            target["folder_id"] = str(folder_id or "").strip()
            self._touch("discipline_file_folder", discipline=did, file=file_id)
            return dict(target)

    def reorder_discipline_files(self, did: str, ordered_refs: list[dict]) -> bool:
        """Salvează ordinea custom a fișierelor și folderelor unei discipline."""
        with self._lock:
            df_map = (self.state.get("discipline_files") or {}).get(did) or {}
            folders = (self.state.get("discipline_folders") or {}).get(did) or []
            if not isinstance(df_map, dict) and not isinstance(folders, list):
                return False
            self._push_undo()
            file_order_lookup = {}
            folder_order_lookup = {}
            for idx, ref in enumerate(ordered_refs):
                rid = str(ref.get("id") or "")
                if not rid:
                    continue
                if ref.get("type") == "folder":
                    folder_order_lookup[rid] = idx
                else:
                    file_order_lookup[rid] = idx
            if isinstance(df_map, dict):
                for flist in df_map.values():
                    if isinstance(flist, list):
                        for f in flist:
                            fid = f.get("id", "")
                            if fid in file_order_lookup:
                                f["order"] = file_order_lookup[fid]
            if isinstance(folders, list):
                for fld in folders:
                    fid = fld.get("id", "")
                    if fid in folder_order_lookup:
                        fld["order"] = folder_order_lookup[fid]
            self._touch("discipline_files_reordered", discipline=did)
            return True

    # ── referințe fișiere/foldere pentru tematici ────────────────────────────
    def get_topic_file_refs(self, tid: str) -> list[dict]:
        with self._lock:
            raw = (self.state.get("topic_file_refs") or {}).get(tid) or []
            return [dict(x) for x in raw if isinstance(x, dict)]

    def add_topic_file_ref(self, tid: str, ref: dict) -> list[dict]:
        with self._lock:
            self._push_undo()
            lst = self.state.setdefault("topic_file_refs", {}).setdefault(tid, [])
            rtype = str(ref.get("type") or "file").strip()
            did = str(ref.get("discipline_id") or "").strip()
            rid = str(ref.get("id") or "").strip()
            if rtype and did and rid:
                if not any(x.get("type") == rtype and x.get("discipline_id") == did and x.get("id") == rid for x in lst):
                    lst.append({
                        "type": rtype,
                        "discipline_id": did,
                        "id": rid,
                        "item_key": str(ref.get("item_key") or "").strip(),
                    })
            self._touch("topic_file_ref_added", topic=tid)
            return self.get_topic_file_refs(tid)

    def remove_topic_file_ref(self, tid: str, rtype: str, did: str, rid: str) -> list[dict]:
        with self._lock:
            tmap = self.state.setdefault("topic_file_refs", {})
            lst = tmap.get(tid) or []
            self._push_undo()
            tmap[tid] = [
                x for x in lst
                if not (x.get("type") == rtype and x.get("discipline_id") == did and x.get("id") == rid)
            ]
            self._touch("topic_file_ref_removed", topic=tid)
            return self.get_topic_file_refs(tid)

    def get_topic_file_refs_resolved(self, tid: str) -> list[dict]:
        with self._lock:
            refs = (self.state.get("topic_file_refs") or {}).get(tid) or []
            out: list[dict] = []
            for r in refs:
                if not isinstance(r, dict):
                    continue
                did = str(r.get("discipline_id") or "").strip()
                rid = str(r.get("id") or "").strip()
                rtype = str(r.get("type") or "file").strip()
                disc = self.disciplines.get(did)
                d_initials = disc.initials if disc else did
                d_title = disc.title if disc else did
                if rtype == "folder":
                    folders = (self.state.get("discipline_folders") or {}).get(did) or []
                    fld = next((f for f in folders if f.get("id") == rid), None)
                    if fld:
                        df_map = (self.state.get("discipline_files") or {}).get(did) or {}
                        all_disc_files = []
                        for ik, flist in df_map.items():
                            if isinstance(flist, list):
                                for f in flist:
                                    if isinstance(f, dict) and f.get("id"):
                                        all_disc_files.append({**f, "item_key": ik})
                        out.append({
                            "type": "folder",
                            "discipline_id": did,
                            "discipline_initials": d_initials,
                            "discipline_title": d_title,
                            "id": rid,
                            "name": fld.get("name", "Folder"),
                            "item_key": fld.get("item_key", ""),
                            "all_disc_folders": [dict(x) for x in folders if isinstance(x, dict)],
                            "all_disc_files": all_disc_files,
                        })
                else:
                    df_map = (self.state.get("discipline_files") or {}).get(did) or {}
                    found = None
                    found_key = ""
                    for ik, flist in df_map.items():
                        if isinstance(flist, list):
                            cand = next((f for f in flist if f.get("id") == rid), None)
                            if cand:
                                found = cand
                                found_key = ik
                                break
                    if found:
                        out.append({
                            "type": "file",
                            "discipline_id": did,
                            "discipline_initials": d_initials,
                            "discipline_title": d_title,
                            "id": rid,
                            "name": found.get("name", "Fișier"),
                            "size": found.get("size", 0),
                            "item_key": found_key,
                        })
            return out

    # ── link-uri web per activitate / sursă bibliografică ────────────────────
    def get_discipline_links(self, did: str) -> dict[str, list[dict]]:
        with self._lock:
            raw = (self.state.get("discipline_links") or {}).get(did) or {}
            return {str(k): [dict(x) for x in v if isinstance(x, dict)] for k, v in raw.items() if isinstance(v, list)}

    def add_discipline_link(self, did: str, item_key: str, url: str, title: str = "") -> dict:
        clean_url = str(url or "").strip()
        if not clean_url:
            raise ValueError("URL-ul nu poate fi gol.")
        if not clean_url.startswith(("http://", "https://")):
            clean_url = "https://" + clean_url
        clean_title = str(title or "").strip() or clean_url
        with self._lock:
            self._push_undo()
            dl_map = self.state.setdefault("discipline_links", {}).setdefault(did, {})
            k = str(item_key or "").strip()
            lst = dl_map.setdefault(k, [])
            lid = f"lnk_{int(_now() * 1000)}_{len(lst) + 1}"
            link_obj = {
                "id": lid,
                "url": clean_url,
                "title": clean_title,
                "added_at": _now(),
                "order": len(lst),
            }
            lst.append(link_obj)
            self._touch("discipline_link_added", discipline=did, key=k)
            return dict(link_obj)

    def rename_discipline_link(self, did: str, link_id: str, item_key: str, new_title: str) -> dict | None:
        clean = str(new_title or "").strip()
        if not clean:
            return None
        with self._lock:
            dl_map = (self.state.get("discipline_links") or {}).get(did) or {}
            k = str(item_key or "").strip()
            target = next((x for x in (dl_map.get(k) or []) if x.get("id") == link_id), None)
            if not target:
                return None
            self._push_undo()
            target["title"] = clean
            self._touch("discipline_link_renamed", discipline=did, link=link_id)
            return dict(target)

    def delete_discipline_link(self, did: str, link_id: str, item_key: str) -> bool:
        with self._lock:
            dl_map = (self.state.get("discipline_links") or {}).get(did) or {}
            k = str(item_key or "").strip()
            lst = dl_map.get(k) or []
            if not any(x.get("id") == link_id for x in lst):
                return False
            self._push_undo()
            dl_map[k] = [x for x in lst if x.get("id") != link_id]
            self._touch("discipline_link_deleted", discipline=did, link=link_id)
            return True

    def reorder_discipline_links(self, did: str, item_key: str, ordered_ids: list[str]) -> bool:
        with self._lock:
            dl_map = (self.state.get("discipline_links") or {}).get(did) or {}
            k = str(item_key or "").strip()
            lst = dl_map.get(k) or []
            if not lst:
                return False
            self._push_undo()
            order_lookup = {str(lid): i for i, lid in enumerate(ordered_ids)}
            for x in lst:
                if x.get("id") in order_lookup:
                    x["order"] = order_lookup[x["id"]]
            lst.sort(key=lambda x: x.get("order", 999999))
            self._touch("discipline_links_reordered", discipline=did, key=k)
            return True

    def move_discipline_link(self, did: str, link_id: str, from_key: str, to_key: str) -> dict | None:
        with self._lock:
            dl_map = (self.state.get("discipline_links") or {}).get(did) or {}
            fk = str(from_key or "").strip()
            tk = str(to_key or "").strip()
            if fk == tk:
                return None
            src_list = dl_map.get(fk) or []
            target = next((x for x in src_list if x.get("id") == link_id), None)
            if not target:
                return None
            self._push_undo()
            dl_map[fk] = [x for x in src_list if x.get("id") != link_id]
            moved = dict(target)
            dl_map.setdefault(tk, []).append(moved)
            self._touch("discipline_link_moved", discipline=did, link=link_id)
            return moved

    def find_discipline_file_by_ref(self, ref: str, preferred_did: str = "") -> dict | None:
        """Caută un fișier după ID sau nume (exact/case-insensitive), preferând disciplina dată."""
        q = str(ref or "").strip()
        if not q:
            return None
        q_low = q.lower()
        with self._lock:
            df_all = self.state.get("discipline_files") or {}
            search_dids = [preferred_did] if preferred_did and preferred_did in df_all else []
            for did in df_all:
                if did not in search_dids:
                    search_dids.append(did)
            for did in search_dids:
                by_key = df_all.get(did) or {}
                if not isinstance(by_key, dict):
                    continue
                for flist in by_key.values():
                    if not isinstance(flist, list):
                        continue
                    for f in flist:
                        if not isinstance(f, dict):
                            continue
                        if str(f.get("id") or "") == q or str(f.get("name") or "").strip().lower() == q_low:
                            return dict(f)
            return None

    # ── link-uri web pentru tematici ─────────────────────────────────────────
    def get_topic_links(self, tid: str) -> list[dict]:
        with self._lock:
            raw = (self.state.get("topic_links") or {}).get(tid) or []
            lst = [dict(x) for x in raw if isinstance(x, dict)]
            lst.sort(key=lambda x: x.get("order", 999999))
            return lst

    def add_topic_link(self, tid: str, url: str, title: str = "") -> dict:
        clean_url = str(url or "").strip()
        if not clean_url:
            raise ValueError("URL-ul nu poate fi gol.")
        if not clean_url.startswith(("http://", "https://")):
            clean_url = "https://" + clean_url
        clean_title = str(title or "").strip() or clean_url
        with self._lock:
            self._push_undo()
            lst = self.state.setdefault("topic_links", {}).setdefault(tid, [])
            lid = f"tlnk_{int(_now() * 1000)}_{len(lst) + 1}"
            obj = {
                "id": lid,
                "url": clean_url,
                "title": clean_title,
                "added_at": _now(),
                "order": len(lst),
            }
            lst.append(obj)
            self._touch("topic_link_added", topic=tid)
            return dict(obj)

    def rename_topic_link(self, tid: str, link_id: str, new_title: str) -> dict | None:
        clean = str(new_title or "").strip()
        if not clean:
            return None
        with self._lock:
            lst = (self.state.get("topic_links") or {}).get(tid) or []
            target = next((x for x in lst if x.get("id") == link_id), None)
            if not target:
                return None
            self._push_undo()
            target["title"] = clean
            self._touch("topic_link_renamed", topic=tid, link=link_id)
            return dict(target)

    def delete_topic_link(self, tid: str, link_id: str) -> bool:
        with self._lock:
            tmap = self.state.setdefault("topic_links", {})
            lst = tmap.get(tid) or []
            if not any(x.get("id") == link_id for x in lst):
                return False
            self._push_undo()
            tmap[tid] = [x for x in lst if x.get("id") != link_id]
            self._touch("topic_link_deleted", topic=tid, link=link_id)
            return True

    def reorder_topic_links(self, tid: str, ordered_ids: list[str]) -> bool:
        with self._lock:
            lst = (self.state.get("topic_links") or {}).get(tid) or []
            if not lst:
                return False
            self._push_undo()
            order_lookup = {str(lid): i for i, lid in enumerate(ordered_ids)}
            for x in lst:
                if x.get("id") in order_lookup:
                    x["order"] = order_lookup[x["id"]]
            lst.sort(key=lambda x: x.get("order", 999999))
            self._touch("topic_links_reordered", topic=tid)
            return True

    # ── context resurse (fișiere, cuprins PDF, linkuri, notițe) pentru agenți ─
    @staticmethod
    def _extract_file_preview_text(stored_path: str, max_chars: int = 1800) -> str:
        if not stored_path:
            return ""
        p = Path(stored_path)
        if not p.exists() or not p.is_file():
            return ""
        ext = p.suffix.lower()
        try:
            if ext == ".pdf":
                from pypdf import PdfReader
                reader = PdfReader(str(p))
                chunks: list[str] = []
                toc_chunks: list[str] = []
                for idx, page in enumerate(reader.pages[:14]):
                    txt = (page.extract_text() or "").strip()
                    if not txt:
                        continue
                    low = txt.lower()
                    if any(k in low for k in ("cuprins", "table of contents", "contents", "capitol", "chapter")):
                        toc_chunks.append(f"[Pag {idx + 1}] {txt[:900]}")
                    elif idx < 4:
                        chunks.append(f"[Pag {idx + 1}] {txt[:500]}")
                combined = "\n".join(toc_chunks if toc_chunks else chunks)
                return combined[:max_chars].strip()
            if ext in (".txt", ".md", ".csv", ".json", ".py", ".xml", ".html"):
                return p.read_text(encoding="utf-8", errors="replace")[:max_chars].strip()
        except Exception:
            return ""
        return ""

    def build_agents_resources_context(
        self,
        disc_ids,
        topic_ids=None,
        include_file_excerpts: bool = True,
        max_total_chars: int = 10000,
    ) -> str:
        """Construiește contextul bogat cu fișiere (și extrase/cuprinsuri PDF), foldere, linkuri web și notițe pentru agenți."""
        lines: list[str] = []
        total_len = 0

        def _append(line: str) -> bool:
            nonlocal total_len
            if total_len + len(line) > max_total_chars:
                return False
            lines.append(line)
            total_len += len(line) + 1
            return True

        with self._lock:
            notes_map = self.state.get("node_notes") or {}
            tags_map = self.state.get("node_tags") or {}
            for did in list(dict.fromkeys(disc_ids or [])):
                d = self.disciplines.get(did)
                d_lbl = f"{d.initials} ({d.title})" if d else did
                files_map = self.get_discipline_files(did)
                folders = self.get_discipline_folders(did)
                links_map = self.get_discipline_links(did)
                d_note = str(notes_map.get(did) or "").strip()
                d_tags = (tags_map.get(did) or {}).get("tags") or []

                has_any = bool(files_map or folders or links_map or d_note or d_tags)
                if not has_any:
                    continue
                if not _append(f"=== RESURSE DISCIPLINA {d_lbl} ==="):
                    break
                if d_tags:
                    _append(f"  Taguri manuale: {', '.join(d_tags[:12])}")
                if d_note:
                    _append(f"  Observații utilizator: {d_note[:400]}")
                if folders:
                    _append("  Foldere: " + ", ".join(f"{fl.get('name')} ({fl.get('item_key') or 'general'})" for fl in folders[:20]))
                for ik, flist in files_map.items():
                    key_lbl = ik or "general"
                    for f in flist[:8]:
                        fname = f.get("name", "")
                        if not _append(f"  [Fișier · {key_lbl}] {fname}"):
                            break
                        if include_file_excerpts and f.get("stored_path"):
                            excerpt = self._extract_file_preview_text(f["stored_path"], max_chars=1200)
                            if excerpt:
                                _append(f"    Extras/Cuprins ({fname}): {excerpt}")
                for ik, llist in links_map.items():
                    key_lbl = ik or "general"
                    for lnk in llist[:8]:
                        _append(f"  [Link · {key_lbl}] {lnk.get('title') or lnk.get('url')} -> {lnk.get('url')}")

            for tid in list(dict.fromkeys(topic_ids or [])):
                t_refs = self.get_topic_file_refs_resolved(tid)
                t_links = self.get_topic_links(tid)
                t_note = str(notes_map.get(tid) or "").strip()
                if not (t_refs or t_links or t_note):
                    continue
                t_obj = self.topics.get(tid) or {}
                if not _append(f"=== RESURSE TEMATICĂ {tid} ({t_obj.get('title', '')}) ==="):
                    break
                if t_note:
                    _append(f"  Observații: {t_note[:300]}")
                for r in t_refs[:8]:
                    _append(f"  [Referință {r.get('type')}] {r.get('name')} (din {r.get('discipline_initials')})")
                for lnk in t_links[:8]:
                    _append(f"  [Link] {lnk.get('title') or lnk.get('url')} -> {lnk.get('url')}")

        return "\n".join(lines)

    def editeaza_disciplina(self, did: str, title: str | None = None, summary: str | None = None,
                            competente_list: list[str] | None = None,
                            obiective_list: list[str] | None = None,
                            conditii_hw_sw: list[str] | None = None,
                            keywords: list[str] | None = None,
                            color: str | None = None,
                            emoji: str | None = None,
                            initials: str | None = None) -> bool:
        """Salvează titlul, descrierea, culoarea, emoji-ul și listele structurate editate manual pentru o disciplină."""
        with self._lock:
            d = self.disciplines.get(did)
            if not d:
                return False
            self._push_undo()
            editari = self.state.setdefault("discipline_edits", {})
            cur_entry = editari.setdefault(did, {})
            if title is not None and title.strip():
                cur_entry["title"] = title.strip()
                d.title = title.strip()
            if summary is not None:
                cur_entry["summary"] = summary.strip()
            if competente_list is not None:
                cur_entry["competente_list"] = competente_list
            if obiective_list is not None:
                cur_entry["obiective_list"] = obiective_list
            if conditii_hw_sw is not None:
                cur_entry["conditii_hw_sw"] = conditii_hw_sw
            if keywords is not None:
                cur_entry["keywords"] = [str(k).strip() for k in keywords if str(k).strip()]
            if color is not None and color.strip():
                cur_entry["color"] = color.strip()
            if emoji is not None:
                cur_entry["emoji"] = emoji.strip()
            if initials is not None and initials.strip():
                clean_init = initials.strip().upper()[:12]
                cur_entry["initials"] = clean_init
                d.initials = clean_init
            self._touch("discipline_edited", discipline=did)
            return True

    def emoji_disciplina(self, did: str) -> str:
        """Returnează emoji-ul personalizat al disciplinei (sau șir gol)."""
        return ((self.state.get("discipline_edits") or {}).get(did) or {}).get("emoji", "")

    def get_node_emoji(self, nid: str) -> str:
        with self._lock:
            return str((self.state.get("node_emojis") or {}).get(nid) or "").strip()

    def set_node_emoji(self, nid: str, emoji: str) -> str:
        with self._lock:
            self._push_undo()
            clean = str(emoji or "").strip()
            if nid in self.disciplines:
                editari = self.state.setdefault("discipline_edits", {})
                editari.setdefault(nid, {})["emoji"] = clean
            else:
                ne_map = self.state.setdefault("node_emojis", {})
                if clean:
                    ne_map[nid] = clean
                else:
                    ne_map.pop(nid, None)
            self._touch("node_emoji", node=nid)
            return clean

    def get_node_notes(self, nid: str) -> str:
        with self._lock:
            return str((self.state.get("node_notes") or {}).get(nid) or "").strip()

    def set_node_notes(self, nid: str, notes: str) -> str:
        with self._lock:
            self._push_undo()
            clean = str(notes or "").strip()
            nn_map = self.state.setdefault("node_notes", {})
            if clean:
                nn_map[nid] = clean
            else:
                nn_map.pop(nid, None)
            self._touch("node_notes", node=nid)
            return clean

    def get_node_banner(self, nid: str) -> str:
        with self._lock:
            return str((self.state.get("node_banners") or {}).get(nid) or "").strip()

    def set_node_banner(self, nid: str, banner: str) -> str:
        with self._lock:
            self._push_undo()
            clean = str(banner or "").strip()
            nb_map = self.state.setdefault("node_banners", {})
            if clean:
                nb_map[nid] = clean
            else:
                nb_map.pop(nid, None)
            self._touch("node_banner", node=nid)
            return clean

    def get_tab_prefs(self, kind: str) -> dict:
        with self._lock:
            k = kind if kind in ("disciplines", "courses", "topics") else "disciplines"
            raw = (self.state.get("tab_prefs") or {}).get(k) or {}
            return {
                "order": [str(x) for x in (raw.get("order") or []) if str(x)],
                "hidden": [str(x) for x in (raw.get("hidden") or []) if str(x)],
            }

    def set_tab_prefs(self, kind: str, order: list[str] | None = None, hidden: list[str] | None = None) -> dict:
        with self._lock:
            k = kind if kind in ("disciplines", "courses", "topics") else "disciplines"
            tp_map = self.state.setdefault("tab_prefs", {})
            tp_map[k] = {
                "order": [str(x) for x in (order or []) if str(x)],
                "hidden": [str(x) for x in (hidden or []) if str(x)],
            }
            self.dirty = True
            self.save()
            return dict(tp_map[k])

    def get_gantt_prefs(self) -> dict:
        with self._lock:
            raw = self.state.get("gantt_prefs")
            return dict(raw) if isinstance(raw, dict) else {}

    def set_gantt_prefs(self, prefs: dict) -> dict:
        with self._lock:
            cur = self.state.get("gantt_prefs")
            merged = dict(cur) if isinstance(cur, dict) else {}
            if isinstance(prefs, dict):
                if "workingDays" in prefs and isinstance(prefs["workingDays"], list):
                    merged["workingDays"] = [int(x) for x in prefs["workingDays"] if isinstance(x, (int, float)) and 0 <= int(x) <= 6]
                if "holidays" in prefs and isinstance(prefs["holidays"], list):
                    merged["holidays"] = sorted({str(x).strip() for x in prefs["holidays"] if str(x).strip()})
                if "hoursPerDay" in prefs and prefs["hoursPerDay"] is not None:
                    try:
                        h = float(prefs["hoursPerDay"])
                        if 0.5 <= h <= 24.0:
                            merged["hoursPerDay"] = round(h, 2)
                    except (TypeError, ValueError):
                        pass
                if "startHour" in prefs and isinstance(prefs["startHour"], str) and prefs["startHour"].strip():
                    merged["startHour"] = prefs["startHour"].strip()[:5]
                if "startDate" in prefs and isinstance(prefs["startDate"], str) and prefs["startDate"].strip():
                    merged["startDate"] = prefs["startDate"].strip()[:10]
                if "dayWidth" in prefs and prefs["dayWidth"] is not None:
                    try:
                        dw = float(prefs["dayWidth"])
                        if 2.0 <= dw <= 480.0:
                            merged["dayWidth"] = round(dw, 2)
                    except (TypeError, ValueError):
                        pass
            self.state["gantt_prefs"] = merged
            self.dirty = True
            self.save()
            return dict(merged)

    # ── canvas-uri personalizate ──────────────────────────────────────────────
    def list_canvases(self) -> list[dict]:
        with self._lock:
            raw = self.state.get("canvases") or {}
            out = [dict(v) for v in raw.values() if isinstance(v, dict) and v.get("id")]
            out.sort(key=lambda x: x.get("updated_at", 0), reverse=True)
            return out

    def get_canvas(self, cid: str) -> dict | None:
        with self._lock:
            c = (self.state.get("canvases") or {}).get(cid)
            return dict(c) if isinstance(c, dict) else None

    def create_canvas(self, name: str, kind: str = "disciplines") -> dict:
        clean_name = str(name or "").strip() or "Canvas nou"
        k = kind if kind in ("disciplines", "courses", "topics") else "disciplines"
        with self._lock:
            cmap = self.state.setdefault("canvases", {})
            cid = f"cvs_{int(_now() * 1000)}_{len(cmap) + 1}"
            canvas = {
                "id": cid,
                "name": clean_name,
                "kind": k,
                "node_ids": [],
                "positions": {},
                "edges": [],
                "notes": [],
                "groups": [],
                "updated_at": _now(),
            }
            cmap[cid] = canvas
            self.dirty = True
            self.save()
            return dict(canvas)

    def save_canvas(self, cid: str, data: dict) -> dict | None:
        with self._lock:
            cmap = self.state.setdefault("canvases", {})
            c = cmap.get(cid)
            if not isinstance(c, dict):
                return None
            if "name" in data and str(data["name"] or "").strip():
                c["name"] = str(data["name"]).strip()
            if "node_ids" in data and isinstance(data["node_ids"], list):
                c["node_ids"] = [str(x) for x in data["node_ids"] if str(x)]
            if "positions" in data and isinstance(data["positions"], dict):
                c["positions"] = data["positions"]
            if "edges" in data and isinstance(data["edges"], list):
                c["edges"] = data["edges"]
            if "notes" in data and isinstance(data["notes"], list):
                c["notes"] = data["notes"]
            if "groups" in data and isinstance(data["groups"], list):
                c["groups"] = data["groups"]
            c["updated_at"] = _now()
            self.dirty = True
            self.save()
            return dict(c)

    def delete_canvas(self, cid: str) -> bool:
        with self._lock:
            cmap = self.state.get("canvases") or {}
            if cid not in cmap:
                return False
            cmap.pop(cid, None)
            self.dirty = True
            self.save()
            return True

    # ── notite sticky pe harta (per vedere) ─────────────────────────────────
    def get_map_notes(self, kind: str) -> list[dict]:
        with self._lock:
            k = kind if kind in ("disciplines", "courses", "topics") else "disciplines"
            notes = (self.state.get("map_notes") or {}).get(k) or []
            return [dict(n) for n in notes if isinstance(n, dict) and n.get("id")]

    def upsert_map_note(self, kind: str, note: dict) -> dict:
        with self._lock:
            self._push_undo()
            k = kind if kind in ("disciplines", "courses", "topics") else "disciplines"
            mn_map = self.state.setdefault("map_notes", {})
            lst = mn_map.setdefault(k, [])
            nid = str(note.get("id") or "").strip() or f"note_{int(_now() * 1000)}"
            clean = {
                "id": nid,
                "kind": k,
                "x": round(float(note.get("x", 100)), 1),
                "y": round(float(note.get("y", 100)), 1),
                "w": max(160, round(float(note.get("w", 240)), 1)),
                "h": max(130, round(float(note.get("h", 220)), 1)),
                "text": str(note.get("text") or ""),
                "color": str(note.get("color") or "#fde68a"),
            }
            for idx, existing in enumerate(lst):
                if isinstance(existing, dict) and existing.get("id") == nid:
                    lst[idx] = clean
                    break
            else:
                lst.append(clean)
            self._touch("map_notes", note=nid)
            return dict(clean)

    def delete_map_note(self, kind: str, note_id: str) -> bool:
        with self._lock:
            k = kind if kind in ("disciplines", "courses", "topics") else "disciplines"
            mn_map = self.state.get("map_notes") or {}
            lst = mn_map.get(k) or []
            before = len(lst)
            filtered = [n for n in lst if not (isinstance(n, dict) and n.get("id") == note_id)]
            if len(filtered) != before:
                self._push_undo()
                mn_map[k] = filtered
                self._touch("map_notes", note=note_id)
                return True
            return False

    # ── chenare transparente de grupare pe harta (per vedere) ────────────────
    def get_map_groups(self, kind: str) -> list[dict]:
        with self._lock:
            k = kind if kind in ("disciplines", "courses", "topics") else "disciplines"
            groups = (self.state.get("map_groups") or {}).get(k) or []
            return [dict(g) for g in groups if isinstance(g, dict) and g.get("id")]

    def upsert_map_group(self, kind: str, group: dict) -> dict:
        with self._lock:
            self._push_undo()
            k = kind if kind in ("disciplines", "courses", "topics") else "disciplines"
            mg_map = self.state.setdefault("map_groups", {})
            lst = mg_map.setdefault(k, [])
            gid = str(group.get("id") or "").strip() or f"group_{int(_now() * 1000)}"
            clean = {
                "id": gid,
                "kind": k,
                "x": round(float(group.get("x", 100)), 1),
                "y": round(float(group.get("y", 100)), 1),
                "w": max(140, round(float(group.get("w", 420)), 1)),
                "h": max(100, round(float(group.get("h", 280)), 1)),
                "title": str(group.get("title") or "Grup nou").strip() or "Grup nou",
                "color": str(group.get("color") or "#3b82f6"),
            }
            for idx, existing in enumerate(lst):
                if isinstance(existing, dict) and existing.get("id") == gid:
                    lst[idx] = clean
                    break
            else:
                lst.append(clean)
            self._touch("map_groups", group=gid)
            return dict(clean)

    def delete_map_group(self, kind: str, group_id: str) -> bool:
        with self._lock:
            k = kind if kind in ("disciplines", "courses", "topics") else "disciplines"
            mg_map = self.state.get("map_groups") or {}
            lst = mg_map.get(k) or []
            before = len(lst)
            filtered = [g for g in lst if not (isinstance(g, dict) and g.get("id") == group_id)]
            if len(filtered) != before:
                self._push_undo()
                mg_map[k] = filtered
                self._touch("map_groups", group=group_id)
                return True
            return False

    def culoare_disciplina(self, did: str, default_color: str) -> str:
        """Returnează culoarea personalizată a disciplinei (sau culoarea implicită)."""
        return ((self.state.get("discipline_edits") or {}).get(did) or {}).get("color") or default_color

    def descriere_editata(self, did: str) -> str:
        """Descrierea scrisă manual de utilizator pentru o disciplină (sau șir gol)."""
        return ((self.state.get("discipline_edits") or {}).get(did) or {}).get("summary", "")

    # ── conexiuni manuale (utilizator) ────────────────────────────────────────
    def adauga_conexiune(self, kind: str, src: str, dst: str, dashed: bool = False) -> tuple[str | None, str]:
        """
        Adaugă manual o precondiție src -> dst. Spre deosebire de agenți, utilizatorul
        poate reactiva o muchie respinsă anterior; ciclurile rămân interzise (graful e DAG).
        """
        with self._lock:
            eid = self.edge_id(kind, src, dst)
            existing = self.state["edges"].get(eid)
            if existing and existing["status"] == "rejected":
                if would_create_cycle(self.edge_pairs(kind), src, dst):
                    return None, "ar crea un ciclu"
                self._push_undo()
                existing["author"] = "user"
                existing["dashed"] = bool(dashed)
                self._set_status(existing, "accepted", "user", "Reactivată manual de utilizator")
                self._touch("edge_added", edge=eid)
                return eid, "ok"
            self._push_undo()
            res_eid, msg = self.add_edge(kind, src, dst, "Conexiune adăugată manual de utilizator",
                                         1.0, author="user", status="accepted")
            if res_eid and res_eid in self.state["edges"]:
                self.state["edges"][res_eid]["dashed"] = bool(dashed)
                self._touch("edge_added", edge=res_eid)
            elif not res_eid and self._undo_stack:
                self._undo_stack.pop()
            return res_eid, msg

    def elimina_conexiune(self, eid: str) -> bool:
        """Elimină (respinge) manual o muchie; agenții nu o vor mai putea re-propune."""
        with self._lock:
            e = self.state["edges"].get(eid)
            if not e:
                # Suport pentru muchiile implicite din harta de cursuri (ex. c:did::curs_1>did::curs_2)
                if eid.startswith("c:") and ">" in eid[2:]:
                    src, dst = eid[2:].split(">", 1)
                    if self._node_exists("course", src) and self._node_exists("course", dst):
                        self._push_undo()
                        now = _now()
                        self.state["edges"][eid] = {
                            "id": eid, "kind": "course", "src": src, "dst": dst,
                            "status": "rejected", "reason": "Eliminată manual de utilizator",
                            "confidence": 1.0, "author": "user", "round": 0, "contested": False,
                            "history": [{"by": "user", "action": "rejected", "status": "rejected",
                                         "text": "Eliminată manual de utilizator", "ts": now}],
                            "created_at": now, "updated_at": now,
                        }
                        self._touch("edge_removed", edge=eid)
                        return True
                return False
            if e["status"] not in ACTIVE:
                return False
            self._push_undo()
            e["author"] = "user"
            self._set_status(e, "rejected", "user", "Eliminată manual de utilizator")
            self._touch("edge_removed", edge=eid)
            return True

    # ── tematici ─────────────────────────────────────────────────────────────
    @property
    def topics(self) -> dict[str, dict]:
        return self.state["topics"]

    def active_topics(self) -> list[dict]:
        return [t for t in self.topics.values() if t["status"] == "active"]

    def add_topic(self, title: str, summary: str, discipline: str,
                  sources: list[dict], author: str) -> str:
        with self._lock:
            self.state["topic_seq"] += 1
            tid = f"t{self.state['topic_seq']:04d}"
            self.topics[tid] = {
                "id": tid,
                "title": title.strip(),
                "summary": summary.strip(),
                "disciplines": [discipline],
                "sources": sources,
                "status": "active",
                "author": author,
                "created_at": _now(),
                "notes": [],
            }
            self._touch("topic_added", topic=tid)
            return tid

    def attach_to_topic(self, tid: str, discipline: str, sources: list[dict]) -> bool:
        """Ataseaza o disciplina si sursele ei la o tematica existenta (unificare duplicate)."""
        with self._lock:
            t = self.topics.get(tid)
            if not t or t.get("status") != "active":
                return False
            discs = t.setdefault("disciplines", [])
            if discipline and discipline not in discs:
                discs.append(discipline)
            cur_sources = t.setdefault("sources", [])
            for s in (sources or []):
                cur_sources.append(s)
            self._touch("topic_merged", topic=tid)
            return True

    def remove_topic(self, tid: str, author: str, reason: str = "") -> bool:
        with self._lock:
            t = self.topics.get(tid)
            if not t or t["status"] != "active":
                return False
            t["status"] = "removed"
            t["notes"].append({"by": author, "text": f"Eliminată: {reason}", "ts": _now()})
            for e in self.state["edges"].values():
                if e["kind"] == "topic" and e["status"] in ACTIVE and tid in (e["src"], e["dst"]):
                    self._set_status(e, "rejected", author, "Tematică eliminată")
            self._touch("topic_removed", topic=tid)
            return True

    def rename_topic(self, tid: str, title: str, summary: str | None, author: str) -> bool:
        with self._lock:
            t = self.topics.get(tid)
            if not t or t["status"] != "active" or not title.strip():
                return False
            t["notes"].append({"by": author, "text": f"Redenumită din „{t['title']}”", "ts": _now()})
            t["title"] = title.strip()
            if summary:
                t["summary"] = summary.strip()
            self._touch("topic_renamed", topic=tid)
            return True

    def add_topic_note(self, tid: str, author: str, text: str) -> None:
        with self._lock:
            t = self.topics.get(tid)
            if t:
                t["notes"].append({"by": author, "text": text, "ts": _now()})
                self._touch("topic_note", topic=tid)

    # ── muchii ───────────────────────────────────────────────────────────────
    @staticmethod
    def edge_id(kind: str, src: str, dst: str) -> str:
        return f"{kind[0]}:{src}>{dst}"

    def edges(self, kind: str, statuses=ACTIVE) -> list[dict]:
        return [e for e in self.state["edges"].values() if e["kind"] == kind and e["status"] in statuses]

    def edge_pairs(self, kind: str, statuses=ACTIVE) -> list[tuple[str, str]]:
        return [(e["src"], e["dst"]) for e in self.edges(kind, statuses)]

    def _node_exists(self, kind: str, nid: str) -> bool:
        if kind == "discipline":
            return nid in self.disciplines
        if kind == "course":
            if "::" not in nid:
                return False
            did, item_key = nid.split("::", 1)
            d = self.disciplines.get(did)
            if not d:
                return False
            return any(it.key == item_key for it in d.items)
        t = self.topics.get(nid)
        return bool(t and t["status"] == "active")

    def add_edge(self, kind: str, src: str, dst: str, reason: str, confidence: float,
                 author: str, status: str = "proposed", _silent: bool = False) -> tuple[str | None, str]:
        """
        Adauga o muchie src -> dst ("src este preconditie pentru dst").
        Returneaza (id, "ok") sau (None, motiv_refuz).
        """
        with self._lock:
            if not self._node_exists(kind, src) or not self._node_exists(kind, dst):
                return None, "nod inexistent"
            if src == dst:
                return None, "auto-buclă"
            eid = self.edge_id(kind, src, dst)
            existing = self.state["edges"].get(eid)
            if existing and existing["status"] in ACTIVE:
                return eid, "exista deja"
            if existing and existing["status"] == "rejected" and author != "critic":
                return None, "respinsă anterior de critic"
            if would_create_cycle(self.edge_pairs(kind), src, dst):
                return None, "ar crea un ciclu"
            now = _now()
            self.state["edges"][eid] = {
                "id": eid, "kind": kind, "src": src, "dst": dst, "status": status,
                "reason": reason.strip(), "confidence": float(max(0.0, min(1.0, confidence))),
                "author": author, "round": 0, "contested": False,
                "history": [{"by": author, "action": "propose", "status": status,
                             "text": reason.strip(), "ts": now}],
                "created_at": now, "updated_at": now,
            }
            if kind == "discipline":
                # Cand se adauga o muchie noua intre discipline, eliberam pozitiile manuale
                # ale celor doua discipline pentru a reflecta noua ordine ierarhica pe harta
                disc_ov = self.state["overrides"].get("disciplines", {})
                disc_ov.pop(src, None)
                disc_ov.pop(dst, None)
            if not _silent:
                self._touch("edge_added", edge=eid)
            return eid, "ok"

    def _set_status(self, e: dict, status: str, author: str, text: str,
                    sources: list | None = None, action: str | None = None) -> None:
        e["status"] = status
        e["updated_at"] = _now()
        e["history"].append({"by": author, "action": action or status, "status": status,
                             "text": text, "sources": sources or [], "ts": e["updated_at"]})

    def set_edge_status(self, eid: str, status: str, author: str, text: str,
                        sources: list | None = None, action: str | None = None) -> bool:
        with self._lock:
            e = self.state["edges"].get(eid)
            if not e:
                return False
            self._set_status(e, status, author, text, sources, action)
            if status != "proposed":
                e["contested"] = False
            self._touch("edge_status", edge=eid)
            return True

    def annotate_edge(self, eid: str, author: str, action: str, text: str,
                      sources: list | None = None, **fields) -> bool:
        with self._lock:
            e = self.state["edges"].get(eid)
            if not e:
                return False
            e.update(fields)
            e["updated_at"] = _now()
            e["history"].append({"by": author, "action": action, "status": e["status"],
                                 "text": text, "sources": sources or [], "ts": e["updated_at"]})
            self._touch("edge_note", edge=eid)
            return True

    def reverse_edge(self, eid: str, author: str, text: str, sources=None,
                     status: str = "accepted") -> str | None:
        with self._lock:
            e = self.state["edges"].get(eid)
            if not e:
                return None
            self._set_status(e, "rejected", author, text, sources, action="reverse")
            new_id, _ = self.add_edge(e["kind"], e["dst"], e["src"], f"(inversată) {text}",
                                      e["confidence"], author, status=status, _silent=True)
            self._touch("edge_reversed", edge=eid)
            return new_id

    # ── progres ──────────────────────────────────────────────────────────────
    @property
    def progress(self) -> dict:
        return self.state["progress"]

    def mark(self, bucket: str, ids) -> None:
        with self._lock:
            cur = self.progress[bucket]
            s = set(cur)
            for i in ([ids] if isinstance(ids, str) else ids):
                if i not in s:
                    cur.append(i)
                    s.add(i)
            self.dirty = True
            self.save()
            self.emit({"type": "progress_changed"})

    def set_phase_a_done(self) -> None:
        with self._lock:
            self.progress["phase_a_done"] = True
            self._touch("phase_a_done")

    def set_run(self, **fields) -> None:
        with self._lock:
            self.state["run"].update(fields)
            self.dirty = True
            self.save()
            self.emit({"type": "run", "run": deepcopy(self.state["run"])})

    # ── mesaje ───────────────────────────────────────────────────────────────
    def add_message(self, sender: str, recipient: str, mtype: str, text: str,
                    payload: dict | None = None) -> dict:
        with self._lock:
            msgs = self.state["messages"]
            msg = {"id": (msgs[-1]["id"] + 1) if msgs else 1, "ts": _now(), "from": sender,
                   "to": recipient, "type": mtype, "text": text, "payload": payload or {}}
            msgs.append(msg)
            if len(msgs) > MAX_MESSAGES:
                del msgs[: len(msgs) - MAX_MESSAGES]
            self.dirty = True
            self.emit({"type": "message", "message": msg})
            return msg

    def get_user_feedbacks(self, limit: int = 5) -> list[str]:
        with self._lock:
            msgs = self.state.get("messages", [])
            feedbacks = [m["text"] for m in msgs if m.get("from") == "user" and m.get("text")]
            return feedbacks[-limit:]

    def get_user_feedback_prompt(self) -> str:
        fbs = self.get_user_feedbacks(5)
        if not fbs:
            return ""
        lines = [f"- {fb}" for fb in fbs]
        return "\n\nCORECTURI ȘI INSTRUCȚIUNI EXPLICITE PRIMITE DE LA UTILIZATOR (AU PRIORITATE MAXIMĂ):\n" + "\n".join(lines) + "\n"

    # ── suprascrieri de pozitii (drag & drop manual dezactivat) ──────────────
    def set_override(self, kind: str, nid: str, xy: list[float] | None) -> None:
        return

    def clear_overrides(self, kind: str) -> None:
        with self._lock:
            self.state["overrides"][kind] = {}
            self._touch("overrides_cleared")

    # ── ordinea disciplinelor + disciplina-proprietar a tematicilor ──────────
    def discipline_order(self) -> dict[str, tuple]:
        """Cheie de ordonare logica: (nivel in graful de preconditii, sem_index, titlu)."""
        layers = longest_path_layers(list(self.disciplines), self.edge_pairs("discipline"))
        return {did: (layers.get(did, 0), d.sem_index, d.title) for did, d in self.disciplines.items()}

    def owner_of(self, topic: dict, order: dict[str, tuple] | None = None) -> str:
        order = order or self.discipline_order()
        ds = [d for d in topic["disciplines"] if d in order] or topic["disciplines"]
        return min(ds, key=lambda d: order.get(d, (999, 999, d)))

    def snapshot(self) -> dict:
        with self._lock:
            return deepcopy(self.state)

# ── Denumiri academice în limba română (1-2 cuvinte) ──────────────────────────
Depozit = GraphStore

# Metode alias românești pe clasa GraphStore
GraphStore.tematici_active = GraphStore.active_topics
GraphStore.ordine_discipline = GraphStore.discipline_order
GraphStore.adauga_muchie = GraphStore.add_edge
GraphStore.redenumeste_tematica = GraphStore.rename_topic
GraphStore.disciplina_parinte = GraphStore.owner_of
