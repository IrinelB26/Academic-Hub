"""
settings.py - Setarile aplicatiei (chei API separate pe agent, modele, nivel de utilizare, limite), salvate in data/settings.json.

ATENTIE: cheile sunt salvate local in data/settings.json; folderul data/ este exclus din git.
"""

from __future__ import annotations

import json
import os
import threading
from copy import deepcopy
from pathlib import Path

from .curricula import DEFAULT_EXCLUDE, ROOT_DIR

DATA_DIR = ROOT_DIR / "data"
SETTINGS_FILE = DATA_DIR / "settings.json"

AGENT_NAMES = ("extractor", "sequencer", "critic")

DEFAULTS: dict = {
    "theme": "light",
    "shared_key": False,
    "use_vertex_ai": False,
    "gcp_project": "",
    "gcp_location": "",
    "agents": {
        "extractor": {"api_key": "", "model": "gemini-4-argon", "level": "medium", "rpm": 10},
        "sequencer": {"api_key": "", "model": "gemini-4-argon", "level": "medium", "rpm": 10},
        "critic":    {"api_key": "", "model": "gemini-4-argon", "level": "medium", "rpm": 5},
    },
    "max_debate_rounds": 2,
    "exclude_patterns": list(DEFAULT_EXCLUDE),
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


def load_settings() -> dict:
    with _lock:
        if SETTINGS_FILE.exists():
            try:
                data = json.loads(SETTINGS_FILE.read_text(encoding="utf-8"))
                data.pop("demo_mode", None)
                merged = _merge(DEFAULTS, data)
                merged["shared_key"] = False
                merged["use_vertex_ai"] = False
                for name in AGENT_NAMES:
                    ag = merged["agents"].setdefault(name, {})
                    if not ag.get("model"):
                        ag["model"] = "gemini-4-argon"
                    if ag.get("level") not in ("low", "medium", "high"):
                        ag["level"] = "medium"
                return merged
            except (json.JSONDecodeError, OSError):
                pass
        return deepcopy(DEFAULTS)


def save_settings(data: dict) -> dict:
    with _lock:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        merged = _merge(DEFAULTS, data)
        merged.pop("demo_mode", None)
        merged["shared_key"] = False
        merged["use_vertex_ai"] = False
        tmp = SETTINGS_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(merged, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, SETTINGS_FILE)
        return merged


def effective_agent_config(settings: dict, agent: str) -> dict:
    """Configurația efectivă a unui agent (cheie proprie, model și nivel de utilizare)."""
    cfg = dict(settings["agents"][agent])
    cfg["api_key"] = (cfg.get("api_key") or "").strip()
    cfg["model"] = (cfg.get("model") or "gemini-4-argon").strip()
    cfg["level"] = (cfg.get("level") or "medium").strip().lower()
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
