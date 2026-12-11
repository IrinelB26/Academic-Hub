"""
settings.py - Setarile aplicatiei (chei API separate pe agent, modele, nivel de utilizare, limite), salvate in data/settings.json.

ATENTIE: cheile sunt salvate local in data/settings.json; folderul data/ este exclus din git.
"""

from __future__ import annotations

import json
import os
import shutil
import threading
from copy import deepcopy
from pathlib import Path

from .curricula import DEFAULT_EXCLUDE, ROOT_DIR

APP_DATA_DIR = ROOT_DIR / "data"
DATA_DIR = APP_DATA_DIR
LEGACY_SETTINGS_FILE = APP_DATA_DIR / "settings.json"
LOCATION_FILE = APP_DATA_DIR / "location.json"
DEFAULT_DATA_ROOT = Path.home() / "Desktop" / "arbori_academici"

ESSENTIAL_FISE_SUBDIRS = (
    ("anul_1", "semestrul_1"),
    ("anul_1", "semestrul_2"),
    ("anul_2", "semestrul_1"),
    ("anul_2", "semestrul_2"),
    ("anul_3", "semestrul_1"),
    ("anul_3", "semestrul_2"),
    ("anul_4", "semestrul_1"),
    ("anul_4", "semestrul_2"),
    ("anul_1_master", "semestrul_1"),
    ("anul_1_master", "semestrul_2"),
    ("anul_2_master", "semestrul_1"),
    ("anul_2_master", "semestrul_2"),
)

AGENT_NAMES = ("extractor", "sequencer", "critic")

DEFAULT_SHORTCUTS: dict[str, str] = {
    "undo": "Ctrl+Z",
    "redo": "Ctrl+Y",
    "delete_hold": "Ctrl+D",
    "save_note": "Ctrl+Enter",
    "cancel_draw": "Escape",
    "focus_search": "Ctrl+F",
    "reload_app": "F5",
}

DEFAULTS: dict = {
    "language": "en",
    "theme": "light",
    "currency": "EUR",
    "snap_to_grid": False,
    "data_dir": str(DEFAULT_DATA_ROOT),
    "shared_key": False,
    "use_vertex_ai": False,
    "gcp_project": "",
    "gcp_location": "",
    "agents": {
        "extractor": {"api_key": "", "model": "gemini-4-argon", "level": "medium", "rpm": 10},
        "sequencer": {"api_key": "", "model": "gemini-4-argon", "level": "medium", "rpm": 10},
        "critic":    {"api_key": "", "model": "gemini-4-carbon", "level": "high", "rpm": 5},
    },
    "max_debate_rounds": 2,
    "exclude_patterns": list(DEFAULT_EXCLUDE),
    "study_structure": {
        "added_periods": [],
        "removed_periods": [],
    },
    "shortcuts": dict(DEFAULT_SHORTCUTS),
}

_lock = threading.RLock()


def _merge(base: dict, override: dict) -> dict:
    out = deepcopy(base)
    for k, v in (override or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _merge(out[k], v)
        else:
            out[k] = v
    return out


def _read_location_data_dir() -> str:
    if LOCATION_FILE.exists():
        try:
            raw = json.loads(LOCATION_FILE.read_text(encoding="utf-8")).get("data_dir", "")
            if str(raw).strip():
                return str(raw).strip()
        except Exception:
            pass
    if LEGACY_SETTINGS_FILE.exists():
        try:
            raw = json.loads(LEGACY_SETTINGS_FILE.read_text(encoding="utf-8")).get("data_dir", "")
            if str(raw).strip():
                return str(raw).strip()
        except Exception:
            pass
    return ""


def _write_location_data_dir(data_dir: str) -> None:
    clean = str(data_dir or "").strip() or str(DEFAULT_DATA_ROOT)
    APP_DATA_DIR.mkdir(parents=True, exist_ok=True)
    tmp = LOCATION_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps({"data_dir": clean}, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, LOCATION_FILE)


def get_settings_file() -> Path:
    return get_app_data_dir() / "settings.json"


def _migrate_legacy_settings_if_needed() -> None:
    if not LEGACY_SETTINGS_FILE.exists():
        return
    try:
        legacy_data = json.loads(LEGACY_SETTINGS_FILE.read_text(encoding="utf-8"))
        if not isinstance(legacy_data, dict):
            legacy_data = {}
    except Exception:
        legacy_data = {}

    raw_dir = str(legacy_data.get("data_dir") or "").strip() or str(DEFAULT_DATA_ROOT)
    if not LOCATION_FILE.exists():
        _write_location_data_dir(raw_dir)

    ext_file = get_settings_file()
    ext_file.parent.mkdir(parents=True, exist_ok=True)
    if not ext_file.exists():
        tmp = ext_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(legacy_data, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, ext_file)

    try:
        LEGACY_SETTINGS_FILE.unlink()
    except Exception:
        pass


def load_settings() -> dict:
    with _lock:
        _migrate_legacy_settings_if_needed()
        settings_file = get_settings_file()
        if settings_file.exists():
            try:
                data = json.loads(settings_file.read_text(encoding="utf-8"))
                data.pop("demo_mode", None)
                merged = _merge(DEFAULTS, data)
                merged["shared_key"] = False
                merged["use_vertex_ai"] = False
                if merged.get("language") not in ("en", "ro"):
                    merged["language"] = "en"
                if merged.get("currency") not in ("EUR", "USD", "RON"):
                    merged["currency"] = "EUR"
                for name in AGENT_NAMES:
                    ag = merged["agents"].setdefault(name, {})
                    def_ag = DEFAULTS["agents"][name]
                    if not ag.get("model"):
                        ag["model"] = def_ag["model"]
                    if ag.get("level") not in ("low", "medium", "high"):
                        ag["level"] = def_ag["level"]
                return merged
            except (json.JSONDecodeError, OSError):
                pass
        return deepcopy(DEFAULTS)


def save_settings(data: dict) -> dict:
    with _lock:
        _migrate_legacy_settings_if_needed()
        merged = _merge(DEFAULTS, data)
        merged.pop("demo_mode", None)
        merged["shared_key"] = False
        merged["use_vertex_ai"] = False
        if merged.get("language") not in ("en", "ro"):
            merged["language"] = "en"
        if merged.get("currency") not in ("EUR", "USD", "RON"):
            merged["currency"] = "EUR"
        _write_location_data_dir(str(merged.get("data_dir") or DEFAULT_DATA_ROOT))
        settings_file = get_settings_file()
        settings_file.parent.mkdir(parents=True, exist_ok=True)
        tmp = settings_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(merged, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, settings_file)
        if LEGACY_SETTINGS_FILE.exists():
            try:
                LEGACY_SETTINGS_FILE.unlink()
            except Exception:
                pass
        return merged


def get_data_root() -> Path:
    """Returneaza directorul configurat pentru datele ne-cod ale aplicatiei (implicit Desktop/arbori_academici)."""
    raw = _read_location_data_dir()
    if raw:
        try:
            return Path(raw).expanduser().resolve()
        except Exception:
            pass
    return DEFAULT_DATA_ROOT.resolve()


def get_app_data_dir() -> Path:
    return get_data_root() / "data"


def get_fise_dir() -> Path:
    return get_data_root() / "fise_discipline"


def get_text_dir() -> Path:
    return get_data_root() / "text_fd"


def get_files_dir() -> Path:
    return get_data_root() / "fisiere_materii"


def _copy_missing_tree(src: Path, dst: Path) -> None:
    if not src.exists():
        return
    if src.is_file():
        if not dst.exists():
            dst.parent.mkdir(parents=True, exist_ok=True)
            try:
                shutil.copy2(src, dst)
            except Exception as e:
                print(f"[WARN] Nu s-a putut copia {src} -> {dst}: {e}")
        return
    for item in src.rglob("*"):
        rel = item.relative_to(src)
        target = dst / rel
        if item.is_dir():
            target.mkdir(parents=True, exist_ok=True)
        elif not target.exists():
            target.parent.mkdir(parents=True, exist_ok=True)
            try:
                shutil.copy2(item, target)
            except Exception as e:
                print(f"[WARN] Nu s-a putut copia {item} -> {target}: {e}")


def ensure_data_structure(root: Path | None = None, migrate_from_root: bool = True) -> Path:
    """
    Creeaza automat toate folderele esentiale in locatia specificata pentru date
    (data, text_fd, fisiere_materii, fise_discipline/anul_1..anul_4 + master/semestrul_1..2)
    si copiaza ne-distructiv datele existente din folderul aplicatiei daca lipsesc.
    """
    target_root = (root or get_data_root()).expanduser().resolve()
    (target_root / "data").mkdir(parents=True, exist_ok=True)
    (target_root / "text_fd").mkdir(parents=True, exist_ok=True)
    (target_root / "fisiere_materii").mkdir(parents=True, exist_ok=True)
    fise_root = target_root / "fise_discipline"
    fise_root.mkdir(parents=True, exist_ok=True)
    for yr, sem in ESSENTIAL_FISE_SUBDIRS:
        (fise_root / yr / sem).mkdir(parents=True, exist_ok=True)

    if migrate_from_root and target_root != ROOT_DIR.resolve():
        _copy_missing_tree(ROOT_DIR / "data" / "state.json", target_root / "data" / "state.json")
        _copy_missing_tree(ROOT_DIR / "fise_discipline", target_root / "fise_discipline")
        _copy_missing_tree(ROOT_DIR / "text_fd", target_root / "text_fd")
        _copy_missing_tree(ROOT_DIR / "fisiere_materii", target_root / "fisiere_materii")
        cleanup_legacy_project_data(target_root)

    return target_root


def cleanup_legacy_project_data(target_root: Path | None = None) -> list[str]:
    """
    Elimina din folderul proiectului folderele si fisierele de date ne-cod redundante
    (fise_discipline, text_fd, fisiere_materii, data/state.json) dupa ce s-a confirmat
    ca acestea exista in locatia externa configurata (ex. Desktop/arbori_academici).
    Pastreaza data/settings.json unde este salvata calea catre date.
    """
    resolved_target = (target_root or get_data_root()).expanduser().resolve()
    if resolved_target == ROOT_DIR.resolve():
        return []
    if not (resolved_target / "data").exists() or not (resolved_target / "text_fd").exists():
        return []

    removed: list[str] = []
    for folder_name in ("fise_discipline", "text_fd", "fisiere_materii"):
        legacy_dir = ROOT_DIR / folder_name
        if legacy_dir.exists() and legacy_dir.is_dir():
            try:
                shutil.rmtree(legacy_dir)
                removed.append(str(legacy_dir))
            except Exception as e:
                print(f"[WARN] Nu s-a putut sterge {legacy_dir}: {e}")

    for fname in ("state.json", "state.json.tmp"):
        legacy_file = ROOT_DIR / "data" / fname
        if legacy_file.exists() and legacy_file.is_file():
            try:
                legacy_file.unlink()
                removed.append(str(legacy_file))
            except Exception as e:
                print(f"[WARN] Nu s-a putut sterge {legacy_file}: {e}")

    return removed


def effective_agent_config(settings: dict, agent: str) -> dict:
    """Configurația efectivă a unui agent (cheie proprie, model și nivel de utilizare)."""
    def_ag = DEFAULTS["agents"].get(agent, {"model": "gemini-4-argon", "level": "medium"})
    cfg = dict(settings["agents"][agent])
    cfg["api_key"] = (cfg.get("api_key") or "").strip()
    cfg["model"] = (cfg.get("model") or def_ag["model"]).strip()
    cfg["level"] = (cfg.get("level") or def_ag["level"]).strip().lower()
    cfg["use_vertex_ai"] = False
    cfg["gcp_project"] = ""
    cfg["gcp_location"] = ""
    return cfg


def masked(settings: dict) -> dict:
    """Returnează setările către interfața desktop locală păstrând cheile salvate."""
    out = deepcopy(settings)
    out.pop("demo_mode", None)
    for name in AGENT_NAMES:
        key = out["agents"][name].get("api_key", "")
        out["agents"][name]["api_key"] = key
        out["agents"][name]["has_key"] = bool(key)
        out["agents"][name]["key_hint"] = f"…{key[-4:]}" if len(key) >= 8 else ""
    return out


def apply_update(current: dict, update: dict) -> dict:
    """Aplică un update din UI și păstrează cheile în clar în data/settings.json."""
    new = deepcopy(current)
    new.pop("demo_mode", None)
    new["shared_key"] = False
    new["use_vertex_ai"] = False

    for k in ("theme", "max_debate_rounds", "exclude_patterns"):
        if k in update and update[k] is not None:
            new[k] = update[k]
    if update.get("language") in ("en", "ro"):
        new["language"] = update["language"]
    if update.get("currency") in ("EUR", "USD", "RON"):
        new["currency"] = update["currency"]
    if isinstance(update.get("shortcuts"), dict):
        cur_sc = dict(new.get("shortcuts") or DEFAULT_SHORTCUTS)
        for k, v in update["shortcuts"].items():
            if k in DEFAULT_SHORTCUTS and isinstance(v, str) and v.strip():
                cur_sc[k] = v.strip()
        new["shortcuts"] = cur_sc
    if "data_dir" in update and update["data_dir"] is not None:
        clean_dir = str(update["data_dir"]).strip()
        new["data_dir"] = clean_dir or str(DEFAULT_DATA_ROOT)
    if "snap_to_grid" in update and update["snap_to_grid"] is not None:
        new["snap_to_grid"] = bool(update["snap_to_grid"])

    for name in AGENT_NAMES:
        upd = (update.get("agents") or {}).get(name) or {}
        for field in ("model", "level", "rpm"):
            if upd.get(field) not in (None, ""):
                new["agents"][name][field] = upd[field]
        if upd.get("clear_key"):
            new["agents"][name]["api_key"] = ""
        elif "api_key" in upd and upd["api_key"] is not None:
            val = upd["api_key"].strip()
            if val:
                new["agents"][name]["api_key"] = val

    return new

# ── Denumiri academice în limba română (1-2 cuvinte) ──────────────────────────
incarca_setari = load_settings
salveaza_setari = save_settings
aplica_actualizare = apply_update
mascheaza_secrete = masked


def program_folder_name(program: str, year: int) -> str:
    p = str(program or "licenta").strip().lower()
    y = max(1, min(12, int(year or 1)))
    if p == "master":
        return f"anul_{y}_master"
    if p == "liceu":
        return f"anul_{y}_liceu"
    if p == "generala":
        return f"anul_{y}_generala"
    return f"anul_{y}"


def add_study_period(program: str, year: int, semester: int = 1) -> dict:
    p = str(program or "licenta").strip().lower()
    if p not in ("generala", "liceu", "licenta", "master"):
        p = "licenta"
    y = max(1, min(12, int(year or 1)))
    s = max(1, min(4, int(semester or 1)))
    folder = program_folder_name(p, y)
    sem_dir = f"semestrul_{s}"
    (get_fise_dir() / folder / sem_dir).mkdir(parents=True, exist_ok=True)
    (get_text_dir() / folder / sem_dir).mkdir(parents=True, exist_ok=True)

    cur = load_settings()
    st = cur.setdefault("study_structure", {"added_periods": [], "removed_periods": []})
    added = [x for x in (st.get("added_periods") or []) if not (x.get("program") == p and int(x.get("year", 0)) == y and int(x.get("semester", 0)) == s)]
    added.append({"program": p, "year": y, "semester": s})
    removed = [x for x in (st.get("removed_periods") or []) if not (x.get("program") == p and int(x.get("year", 0)) == y and (x.get("semester") is None or int(x.get("semester", 0)) == s))]
    st["added_periods"] = added
    st["removed_periods"] = removed
    save_settings(cur)
    return st


def remove_study_period(program: str, year: int, semester: int | None = None) -> dict:
    p = str(program or "licenta").strip().lower()
    y = max(1, min(12, int(year or 1)))
    s = max(1, min(4, int(semester))) if semester is not None else None
    cur = load_settings()
    st = cur.setdefault("study_structure", {"added_periods": [], "removed_periods": []})
    added = st.get("added_periods") or []
    if s is None:
        st["added_periods"] = [x for x in added if not (x.get("program") == p and int(x.get("year", 0)) == y)]
    else:
        st["added_periods"] = [x for x in added if not (x.get("program") == p and int(x.get("year", 0)) == y and int(x.get("semester", 0)) == s)]

    removed = st.get("removed_periods") or []
    entry = {"program": p, "year": y, "semester": s}
    if entry not in removed:
        removed.append(entry)
    st["removed_periods"] = removed
    save_settings(cur)

    # Curăță folderele goale dacă nu conțin fișiere
    folder = program_folder_name(p, y)
    for root_dir in (get_fise_dir(), get_text_dir()):
        target = (root_dir / folder / f"semestrul_{s}") if s is not None else (root_dir / folder)
        if target.exists() and target.is_dir():
            try:
                if not any(target.rglob("*")):
                    shutil.rmtree(target)
            except Exception:
                pass
    return st
