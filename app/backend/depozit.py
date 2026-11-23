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
import threading
import time
from copy import deepcopy
from pathlib import Path
from typing import Callable

from .curricula import Discipline
from .algoritmi import longest_path_layers, would_create_cycle
from .setari import DATA_DIR

STATE_FILE = DATA_DIR / "state.json"
MAX_MESSAGES = 4000
ACTIVE = ("proposed", "accepted", "disputed")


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
    def __init__(self, disciplines: list[Discipline], path: Path | None = STATE_FILE):
        self.disciplines: dict[str, Discipline] = {d.id: d for d in disciplines}
        self.path = path
        self._lock = threading.RLock()
        self._listeners: list[Callable[[dict], None]] = []
        self.dirty = False
        self.state = _empty_state()
        if path is not None and path.exists():
            self.load()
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
        este mentionata explicit in campul 'preconditii' al altei discipline (ex: TS -> MIA).
        """
        added: list[str] = []
        with self._lock:
            discs = list(self.disciplines.values())
            for dst_d in discs:
                prec_norm = _norm_ro(dst_d.preconditii)
                if not prec_norm or prec_norm == "nu este cazul":
                    continue
                for src_d in discs:
                    if src_d.id == dst_d.id:
                        continue
                    title_norm = _norm_ro(src_d.title)
                    if len(title_norm) >= 5 and title_norm in prec_norm:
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
                        if eid:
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

    # ── tematici ─────────────────────────────────────────────────────────────
        with self._lock:
            cond_map = self.state.get("discipline_conditions") or {}
            return list(cond_map.get(did) or [])

    # ── editare manuală a disciplinelor ───────────────────────────────────────
    def aplica_editari_discipline(self) -> None:
        """
        Suprapune editările manuale ale utilizatorului (titlu) peste disciplinele
        extrase din fișele PDF. Se apelează la pornire, la import și la reîncărcarea corpusului.
        """
        with self._lock:
            editari = self.state.get("discipline_edits") or {}
            for did, d in self.disciplines.items():
                self._titluri_originale.setdefault(did, d.title)
                titlu = (editari.get(did) or {}).get("title")
                d.title = titlu or self._titluri_originale[did]

    def editeaza_disciplina(self, did: str, title: str | None = None, summary: str | None = None,
                            competente_list: list[str] | None = None,
                            obiective_list: list[str] | None = None,
                            conditii_hw_sw: list[str] | None = None) -> bool:
        """Salvează titlul, descrierea și listele structurate editate manual pentru o disciplină."""
        with self._lock:
            d = self.disciplines.get(did)
            if not d:
                return False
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
            self._touch("discipline_edited", discipline=did)
            return True

    def descriere_editata(self, did: str) -> str:
        """Descrierea scrisă manual de utilizator pentru o disciplină (sau șir gol)."""
        return ((self.state.get("discipline_edits") or {}).get(did) or {}).get("summary", "")

    # ── conexiuni manuale (utilizator) ────────────────────────────────────────
    def adauga_conexiune(self, kind: str, src: str, dst: str) -> tuple[str | None, str]:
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
                existing["author"] = "user"
                self._set_status(existing, "accepted", "user", "Reactivată manual de utilizator")
                self._touch("edge_added", edge=eid)
                return eid, "ok"
            return self.add_edge(kind, src, dst, "Conexiune adăugată manual de utilizator",
                                 1.0, author="user", status="accepted")

    def elimina_conexiune(self, eid: str) -> bool:
        """Elimină (respinge) manual o muchie; agenții nu o vor mai putea re-propune."""
        with self._lock:
            e = self.state["edges"].get(eid)
            if not e or e["status"] not in ACTIVE:
                return False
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
