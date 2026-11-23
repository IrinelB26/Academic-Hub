"""
server.py - Serverul FastAPI al aplicației:
  - Rute REST pentru grafurile de discipline și tematici (cu reducere tranzitivă și layout)
  - WebSocket (/ws) pentru actualizări live în timp real către interfața grafică
  - Control agenți (start, stop, resume, reset, ritm)
  - Setări și testare chei API
  - Servire frontend web static (HOI4 style)
"""

from __future__ import annotations

import asyncio
import os
import re
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional, List, Dict, Any

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, HTTPException, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .curricula import (
    load_corpus,
    discipline_colors,
    Discipline,
    ROOT_DIR,
    parse_competente_list,
    parse_obiective_list,
    extract_hw_sw_conditii,
    deduce_hw_sw_conditions,
    extract_discipline_keywords,
    extract_topic_keywords,
)
from .depozit import Depozit, GraphStore
from .algoritmi import transitive_reduction, layered_layout, ancestors, descendants, topo_order
from .setari import load_settings, save_settings, apply_update, masked
from .agents.llm import test_api_key
from .agents.coordonator import Orchestrator, Coordonator

FRONTEND_DIR = ROOT_DIR / "app" / "frontend"

store: Optional[GraphStore] = None
orchestrator: Optional[Orchestrator] = None
connected_websockets: set[WebSocket] = set()
colors_cache: dict[str, str] = {}


async def _periodic_save():
    while True:
        await asyncio.sleep(5.0)
        if store and store.dirty:
            store.save()


@asynccontextmanager
async def lifespan(app: FastAPI):
    global store, orchestrator, colors_cache
    disciplines = load_corpus()
    colors_cache = discipline_colors(disciplines)
    store = GraphStore(disciplines)
    orchestrator = Orchestrator(store)

    # Conectăm emițătorul store-ului la WebSockets
    def on_store_event(evt: dict):
        asyncio.create_task(broadcast_ws(evt))

    store.subscribe(on_store_event)

    save_task = asyncio.create_task(_periodic_save())
    yield
    save_task.cancel()
    if orchestrator and orchestrator.is_running:
        await orchestrator.stop()
    if store:
        store.save()


app = FastAPI(title="Arbore Tematici Academice", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


async def broadcast_ws(message: dict):
    dead = set()
    for ws in list(connected_websockets):
        try:
            await ws.send_json(message)
        except Exception:
            dead.add(ws)
    connected_websockets.difference_update(dead)


# ── Rute REST ─────────────────────────────────────────────────────────────────

@app.get("/api/disciplines")
def get_disciplines():
    if not store:
        return []
    return [
        {
            **d.to_dict(),
            "color": colors_cache.get(d.id, "hsl(210 70% 60%)"),
        }
        for d in store.disciplines.values()
    ]


@app.get("/api/graph/{kind}")
def get_graph(kind: str):
    """
    Returneaza datele arborelui pentru 'disciplines' sau 'topics':
    - noduri cu stil, titlu, inițiale, culoare
    - muchii complete și muchiile reduse tranzitiv (liniile afișate)
    - layout ierarhic calculat (cu pozițiile manuale salvate de utilizator)
    """
    if not store:
        raise HTTPException(status_code=500, detail="Store neinițializat")

    if kind not in ("disciplines", "topics"):
        raise HTTPException(status_code=400, detail="Tip graf invalid (trebuie 'disciplines' sau 'topics')")

    kind_single = "discipline" if kind == "disciplines" else "topic"
    active_edges = store.edges(kind_single)
    edge_pairs = [(e["src"], e["dst"]) for e in active_edges]

    if kind == "disciplines":
        nodes_list = []
        node_ids = list(store.disciplines.keys())
        disc_order = store.discipline_order()

        for did, d in store.disciplines.items():
            custom_summary = store.descriere_editata(did)
            disc_summary = custom_summary or (d.competente or "").strip()
            if not disc_summary and d.items:
                disc_summary = " · ".join(it.text for it in d.items[:8])

            curs_count = sum(1 for it in d.items if it.kind == "curs")
            lab_count = sum(1 for it in d.items if it.kind == "laborator")
            sem_count = sum(1 for it in d.items if it.kind == "seminar")
            proj_count = sum(1 for it in d.items if it.kind == "proiect")
            
            # Găsim tematicile asociate acestei materii pentru deducere bogată
            topics_for_d = [
                t for t in store.active_topics()
                if did in (t.get("disciplines") or [])
                or any(src.get("disc") == did for src in t.get("sources", []))
            ]
            
            cond_hw_sw = deduce_hw_sw_conditions(d, topics_for_d)
            keywords = extract_discipline_keywords(d, topics_for_d)

            nodes_list.append({
                "id": did,
                "title": d.title,
                "initials": d.initials,
                "year": d.year,
                "semester": d.semester,
                "program": d.program,
                "label": d.label,
                "color": colors_cache.get(did, "hsl(210 70% 60%)"),
                "summary": (store.state.get("discipline_edits") or {}).get(did, {}).get("summary") or disc_summary,
                "custom_summary": (store.state.get("discipline_edits") or {}).get(did, {}).get("summary", ""),
                "preconditii": d.preconditii,
                "competente": d.competente,
                "conditii": d.conditii,
                "obiective": d.obiective,
                "competente_list": (store.state.get("discipline_edits") or {}).get(did, {}).get("competente_list") if (store.state.get("discipline_edits") or {}).get(did, {}).get("competente_list") is not None else parse_competente_list(d.competente),
                "obiective_list": (store.state.get("discipline_edits") or {}).get(did, {}).get("obiective_list") if (store.state.get("discipline_edits") or {}).get(did, {}).get("obiective_list") is not None else parse_obiective_list(d.obiective),
                "conditii_hw_sw": (store.state.get("discipline_edits") or {}).get(did, {}).get("conditii_hw_sw") if (store.state.get("discipline_edits") or {}).get(did, {}).get("conditii_hw_sw") is not None else cond_hw_sw,
                "keywords": keywords,
                "curs_count": curs_count,
                "lab_count": lab_count,
                "sem_count": sem_count,
                "proj_count": proj_count,
                "items_count": len(d.items),
                "bib_count": len(d.bibliography),
            })
        sort_key = lambda nid: disc_order.get(nid, (999, 999, nid))
        node_w, node_h = 240, 92

    else:
        # Arborele de tematici
        nodes_list = []
        active_t = store.active_topics()
        node_ids = [t["id"] for t in active_t]
        disc_order = store.discipline_order()

        for t in active_t:
            # Determinăm disciplina proprietară (unde apare prima dată logic)
            owner_did = store.owner_of(t, disc_order)
            owner_disc = store.disciplines.get(owner_did)
            init = owner_disc.initials if owner_disc else "GEN"
            col = colors_cache.get(owner_did, "hsl(210 70% 60%)")

            # Lista numelor tuturor disciplinelor unde se găsește
            all_discs_info = []
            for did in t["disciplines"]:
                disc_obj = store.disciplines.get(did)
                if disc_obj:
                    all_discs_info.append({
                        "id": did,
                        "title": disc_obj.title,
                        "initials": disc_obj.initials,
                        "program": disc_obj.program,
                        "year": disc_obj.year,
                        "semester": disc_obj.semester,
                    })

            nodes_list.append({
                "id": t["id"],
                "title": t["title"],
                "summary": t["summary"],
                "owner_discipline": owner_did,
                "owner_discipline_title": owner_disc.title if owner_disc else "",
                "keywords": extract_topic_keywords(t, owner_disc),
                "initials": init,
                "program": owner_disc.program if owner_disc else "licenta",
                "year": owner_disc.year if owner_disc else 1,
                "semester": owner_disc.semester if owner_disc else 1,
                "color": col,
                "disciplines": all_discs_info,
                "sources": t["sources"],
                "notes": t.get("notes", []),
                "author": t.get("author", "extractor"),
            })

        # Cheie pedagogică de învățare pentru ierarhizarea pe verticală a tematicilor de pe același rând:
        # 1. Ordinea disciplinei proprietare în planul de învățământ (nivel topologic disciplină, an/semestru, titlu)
        # 2. Etapa didactică din fișa disciplinei (Curs N -> Laborator/Seminar N -> Proiect N -> Bibliografie N)
        # 3. Numărul de strămoși (mai puține precondiții = mai fundamental = mai sus)
        # 4. Numărul de descendenți (deblochează mai multe tematici ulterioare = mai sus)
        # 5. Ordinea de apariție în fișa disciplinei (ID numeric)
        topic_learning_keys: dict[str, tuple] = {}
        for n_obj in nodes_list:
            tid = n_obj["id"]
            d_ord = disc_order.get(n_obj["owner_discipline"], (999, 999, ""))
            curs_nums: list[int] = []
            lab_nums: list[int] = []
            proj_nums: list[int] = []
            bib_nums: list[int] = []
            for s in n_obj.get("sources", []):
                ref = s.get("ref", "")
                m = re.match(r"^([a-z]+)_(\d+)$", ref)
                if m:
                    cat, num_str = m.group(1), int(m.group(2))
                    if cat == "curs":
                        curs_nums.append(num_str)
                    elif cat in ("laborator", "seminar"):
                        lab_nums.append(num_str)
                    elif cat == "proiect":
                        proj_nums.append(num_str)
                    elif cat == "bibliografie":
                        bib_nums.append(num_str)
            if curs_nums:
                didactic_stage = (0, min(curs_nums), max(curs_nums), min(lab_nums) if lab_nums else 999)
            elif lab_nums:
                didactic_stage = (1, min(lab_nums), max(lab_nums), 999)
            elif proj_nums:
                didactic_stage = (2, min(proj_nums), max(proj_nums), 999)
            elif bib_nums:
                didactic_stage = (3, min(bib_nums), max(bib_nums), 999)
            else:
                didactic_stage = (4, 999, 999, 999)

            anc_cnt = len(ancestors(tid, edge_pairs))
            desc_cnt = len(descendants(tid, edge_pairs))
            m_id = re.search(r"(\d+)", tid)
            num_id = int(m_id.group(1)) if m_id else 999999
            topic_learning_keys[tid] = (d_ord, didactic_stage, anc_cnt, -desc_cnt, num_id, tid)

        sort_key = lambda tid: topic_learning_keys.get(tid, ((999, 999, ""), (9, 999, 999, 999), 999, 0, 999999, tid))
        ordered_tids = topo_order(node_ids, edge_pairs, key=sort_key)
        rank_map = {tid: idx for idx, tid in enumerate(ordered_tids)}
        for n_obj in nodes_list:
            n_obj["learning_rank"] = rank_map.get(n_obj["id"], 999999)

        node_w, node_h = 250, 96

    # 1. Reducere tranzitivă pentru a desena DOAR liniile din capul înlănțuirii
    reduced_pairs = transitive_reduction(node_ids, edge_pairs)
    reduced_set = {f"{a}>{b}" for a, b in reduced_pairs}

    # Marcăm pe fiecare muchie dacă este în setul redus (se desenează pe hartă)
    edge_objs = []
    for e in active_edges:
        is_reduced = f"{e['src']}>{e['dst']}" in reduced_set
        edge_objs.append({
            **e,
            "is_reduced": is_reduced,
        })

    # 2. Calcul layout ierarhic (tragerea manuală pe hartă este dezactivată pentru ambele vederi)
    layout_data = layered_layout(
        nodes=node_ids,
        edges=edge_pairs,
        sort_key=sort_key,
        node_w=node_w,
        node_h=node_h,
        stagger_rows=(kind == "topics"),
    )

    return {
        "kind": kind,
        "nodes": nodes_list,
        "edges": edge_objs,
        "layout": layout_data,
        "version": store.version,
    }


# ── Editare manuală (utilizator) ──────────────────────────────────────────────

class EditNodeRequest(BaseModel):
    title: str | None = None
    summary: str | None = None
    competente_list: list[str] | None = None
    obiective_list: list[str] | None = None
    conditii_hw_sw: list[str] | None = None


@app.put("/api/topic/{tid}")
def edit_topic(tid: str, req: EditNodeRequest):
    """Editează manual titlul și descrierea unei tematici."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    t = store.topics.get(tid)
    if not t or t.get("status") != "active":
        raise HTTPException(status_code=400, detail="Tematică inexistentă")
    title = req.title if req.title is not None else t.get("title", "")
    summary = req.summary if req.summary is not None else t.get("summary", "")
    if not title.strip():
        raise HTTPException(status_code=400, detail="Titlul nu poate fi gol")
    if not store.rename_topic(tid, title, summary, author="user"):
        raise HTTPException(status_code=400, detail="Eroare la editarea tematicii")
    return {"status": "ok"}


@app.put("/api/discipline/{did:path}")
def edit_discipline(did: str, req: EditNodeRequest):
    """Editează manual componentele unei discipline."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    if not store.editeaza_disciplina(
        did,
        title=req.title,
        summary=req.summary,
        competente_list=req.competente_list,
        obiective_list=req.obiective_list,
        conditii_hw_sw=req.conditii_hw_sw,
    ):
        raise HTTPException(status_code=400, detail="Disciplină inexistentă sau date invalide")
    return {"status": "ok"}


class EdgeRequest(BaseModel):
    kind: str          # "disciplines" | "topics"
    src: str = ""      # precondiția
    dst: str = ""      # tematica/disciplina dependentă
    id: str = ""       # pentru eliminare


@app.post("/api/edges/add")
def add_manual_edge(req: EdgeRequest):
    """Adaugă manual o conexiune (precondiție) între două noduri."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    kind_single = "discipline" if req.kind == "disciplines" else "topic"
    eid, motiv = store.adauga_conexiune(kind_single, req.src, req.dst)
    if not eid:
        raise HTTPException(status_code=400, detail=f"Conexiune refuzată: {motiv}")
    return {"status": "ok", "id": eid, "note": motiv}


@app.post("/api/edges/remove")
def remove_manual_edge(req: EdgeRequest):
    """Elimină manual o conexiune existentă."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    if not store.elimina_conexiune(req.id):
        raise HTTPException(status_code=400, detail="Conexiune inexistentă")
    return {"status": "ok"}


@app.get("/api/node/{kind}/{nid}/lineage")
def get_node_lineage(kind: str, nid: str):
    """Returnează toți strămoșii și descendenții unui nod pentru highlight la apăsare."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    kind_single = "discipline" if kind == "disciplines" else "topic"
    edge_pairs = store.edge_pairs(kind_single)
    anc = list(ancestors(nid, edge_pairs))
    desc = list(descendants(nid, edge_pairs))
    return {"id": nid, "ancestors": anc, "descendants": desc}


class StartAgentsRequest(BaseModel):
    budget_minutes: Optional[float] = None


@app.post("/api/agents/start")
async def start_agents(req: StartAgentsRequest):
    if not orchestrator:
        raise HTTPException(status_code=500, detail="Orchestrator indisponibil")
    try:
        await orchestrator.start(budget_minutes=req.budget_minutes)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"status": "started", "budget_minutes": req.budget_minutes}


@app.post("/api/agents/stop")
async def stop_agents():
    if not orchestrator:
        raise HTTPException(status_code=500, detail="Orchestrator indisponibil")
    await orchestrator.stop()
    return {"status": "stopped"}


@app.post("/api/agents/resume")
async def resume_agents():
    if not orchestrator:
        raise HTTPException(status_code=500, detail="Orchestrator indisponibil")
    try:
        await orchestrator.resume()
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"status": "resumed"}


@app.post("/api/agents/reset")
async def reset_agents():
    if not orchestrator:
        raise HTTPException(status_code=500, detail="Orchestrator indisponibil")
    await orchestrator.reset()
    return {"status": "reset"}


class ReconsiderRequest(BaseModel):
    agent: str  # "extractor" | "sequencer" | "critic" | "all"
    topic_ids: List[str] = []
    discipline_ids: List[str] = []
    custom_instruction: str = ""


@app.post("/api/agents/reconsider")
async def reconsider_agent(req: ReconsiderRequest):
    if not orchestrator or not store:
        raise HTTPException(status_code=500, detail="Orchestrator indisponibil")

    agent_name = req.agent.lower().strip()
    if agent_name not in ("extractor", "sequencer", "critic", "all"):
        raise HTTPException(status_code=400, detail=f"Agent necunoscut: {req.agent}")

    # 1. Determinăm ID-urile exacte de tematici țintă de pe ecran
    target_tids = set(req.topic_ids)

    # Dacă au fost trimise discipline_ids, ne asigurăm că includem tematicile lor
    if req.discipline_ids:
        disc_set = set(req.discipline_ids)
        for t in store.active_topics():
            t_discs = set(t.get("disciplines") or [])
            if t_discs & disc_set:
                target_tids.add(t["id"])

        # Includem și tematicile precondiții (strămoși) din alte discipline
        pred_edges = [e for e in store.edges("topic") if e["dst"] in target_tids and e["src"] not in target_tids]
        for e in pred_edges:
            target_tids.add(e["src"])

    final_tids = [tid for tid in target_tids if tid in store.topics and store.topics[tid].get("status") == "active"]
    if not final_tids:
        # Fallback: toate tematicile active
        final_tids = [t["id"] for t in store.active_topics()]

    if not final_tids:
        return {"status": "empty", "message": "Nu există tematici active pe ecran de reconsiderat."}

    try:
        res = await orchestrator.reconsider_agent(agent_name, final_tids, custom_instruction=req.custom_instruction)
        store.save()
        return {
            "status": "ok",
            "agent": agent_name,
            "topics_count": len(final_tids),
            "details": res,
        }
    except Exception as e:
        print(f"[EROARE] reconsider_agent ({agent_name}): {e}")
        raise HTTPException(status_code=500, detail=f"Eroare la reconsiderare ({agent_name}): {str(e)}")


class UserMessageRequest(BaseModel):
    text: str
    target: str = "critic"
    topic_ids: List[str] = []
    discipline_ids: List[str] = []


@app.post("/api/agents/user-message")
async def send_user_message(req: UserMessageRequest):
    if not store or not orchestrator:
        raise HTTPException(status_code=500, detail="Store sau Orchestrator indisponibil")
    text = (req.text or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="Mesajul nu poate fi gol")

    user_msg = store.add_message("user", "critic", "user_feedback", text)
    ack_text = f"Am predat instrucțiunea către Critic: „{text}”. Criticul analizează punctual cerința..."
    ack_msg = store.add_message("orchestrator", "user", "ack", ack_text)
    store.save()

    # Determinăm ID-urile exacte de tematici țintă de pe ecran
    target_tids = set(req.topic_ids)
    if req.discipline_ids:
        disc_set = set(req.discipline_ids)
        for t in store.active_topics():
            if set(t.get("disciplines") or []) & disc_set:
                target_tids.add(t["id"])
        for e in store.edges("topic"):
            if e["dst"] in target_tids and e["src"] not in target_tids:
                target_tids.add(e["src"])

    final_tids = [tid for tid in target_tids if tid in store.topics and store.topics[tid].get("status") == "active"]
    if not final_tids:
        final_tids = [t["id"] for t in store.active_topics()]

    try:
        # Se vorbește implicit cu Criticul care acționează punctual și dă instrucțiuni specifice
        res = await orchestrator.execute_critic_directive(text, final_tids)
        store.save()
        return {
            "status": "ok",
            "target": "critic",
            "user_message": user_msg,
            "ack": ack_msg,
            "details": res,
        }
    except Exception as e:
        print(f"[EROARE] send_user_message: {e}")
        raise HTTPException(status_code=500, detail=f"Eroare la executarea corecturii: {str(e)}")


@app.get("/api/agents/status")
def get_agents_status():
    if not store or not orchestrator:
        return {}
    return {
        "is_running": orchestrator.is_running,
        "run": store.state.get("run", {}),
        "pace": orchestrator.pace_info,
        "progress": store.progress,
        "counts": {
            "total_disciplines": len(store.disciplines),
            "extracted_disciplines": len(store.progress.get("extracted", [])),
            "total_topics": len(store.active_topics()),
            "sequenced_topics": len(store.progress.get("sequenced", [])),
            "discipline_edges": len(store.edges("discipline")),
            "topic_edges": len(store.edges("topic")),
            "messages": len(store.state.get("messages", [])),
        },
    }


@app.get("/api/messages")
def get_messages(limit: int = 150):
    if not store:
        return []
    return store.state.get("messages", [])[-limit:]


@app.get("/api/settings")
def get_settings():
    return masked(load_settings())


@app.put("/api/settings")
def update_settings(update: dict):
    cur = load_settings()
    new = apply_update(cur, update)
    saved = save_settings(new)
    return masked(saved)


class TestKeyRequest(BaseModel):
    api_key: str
    model: str = "gemini-4-argon"
    level: str = "medium"
    agent: str = "extractor"
    vertexai: bool = False
    project: str = ""
    location: str = ""


@app.post("/api/settings/test-key")
async def api_test_key(req: TestKeyRequest):
    agent_name = req.agent if req.agent in ("extractor", "sequencer", "critic") else "extractor"
    key = req.api_key.strip()
    saved_s = load_settings()
    if not key:
        key = saved_s.get("agents", {}).get(agent_name, {}).get("api_key", "")
    else:
        # Salvăm automat cheia, modelul și nivelul pentru agentul testat ca să rămână reținute pe disc
        saved_s["agents"].setdefault(agent_name, {})["api_key"] = key
        if req.model:
            saved_s["agents"][agent_name]["model"] = req.model.strip()
        if req.level in ("low", "medium", "high"):
            saved_s["agents"][agent_name]["level"] = req.level
        save_settings(saved_s)

    ok, msg = await test_api_key(
        api_key=key,
        model=req.model,
        level=req.level,
        vertexai=False,
    )
    return {"ok": ok, "message": msg}


class OverridePositionRequest(BaseModel):
    kind: str
    id: str
    xy: List[float]


@app.put("/api/layout/override")
def save_position_override(req: OverridePositionRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    return {"status": "ignored"}


@app.delete("/api/layout/override/{kind}")
def reset_position_overrides(kind: str):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    store.clear_overrides(kind)
    return {"status": "cleared"}


@app.get("/api/progress/export")
def export_progress():
    """Exportă starea curentă a progresului (tematici, muchii, layout) ca fișier text descărcabil."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    import json
    data = store.export_state_dict()
    text = json.dumps(data, ensure_ascii=False, indent=2)
    return Response(
        content=text,
        media_type="application/json",
        headers={"Content-Disposition": 'attachment; filename="progres_arbore_academic.json"'}
    )


@app.post("/api/progress/export-dialog")
def export_via_native_dialog():
    """Deschide dialogul nativ Windows Explorer pentru a alege folderul de salvare."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    import json
    from datetime import date
    try:
        import tkinter as tk
        from tkinter import filedialog
        root = tk.Tk()
        root.withdraw()
        root.attributes("-topmost", True)
        default_name = f"progres_arbore_{date.today().isoformat()}.json"
        file_path = filedialog.asksaveasfilename(
            title="Salvare progres arbore academic",
            initialfile=default_name,
            defaultextension=".json",
            filetypes=[("Fișiere JSON", "*.json"), ("Fișiere Text", "*.txt"), ("Toate fișierele", "*.*")]
        )
        root.destroy()
        if not file_path:
            return {"status": "cancelled"}

        data = store.export_state_dict()
        with open(file_path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        return {"status": "saved", "path": file_path}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Eroare dialog salvare: {str(e)}")


class ImportProgressRequest(BaseModel):
    state: dict


@app.post("/api/progress/import")
def import_progress(req: ImportProgressRequest):
    """Încarcă și restaurează progresul dintr-un fișier text exportat anterior."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    try:
        store.import_state_dict(req.state)
        return {
            "status": "imported",
            "topics_count": len(store.topics),
            "edges_count": len(store.state.get("edges", {})),
            "version": store.version,
        }
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Eroare la importul progresului: {str(e)}")


@app.post("/api/extract-text")
async def trigger_pdf_extraction():
    """Rulează procesarea PDF-urilor din extractor.py într-un thread dedicat și reîncarcă corpusul."""
    global store, colors_cache
    import sys
    if str(ROOT_DIR) not in sys.path:
        sys.path.insert(0, str(ROOT_DIR))
    from .fise_pdf import proceseaza_fise
    loop = asyncio.get_event_loop()
    count = await loop.run_in_executor(None, proceseaza_fise)

    # Reîncărcăm corpusul în memorie
    discs = load_corpus()
    colors_cache = discipline_colors(discs)
    if store:
        store.disciplines = {d.id: d for d in discs}
        store.aplica_editari_discipline()
        store.sync_explicit_discipline_edges()
        done_discs = set(store.progress.get("phase_a_disciplines", []))
        if set(store.disciplines.keys()) - done_discs:
            store.progress["phase_a_done"] = False
        store._touch("corpus_reloaded")

    return {"status": "completed", "extracted_count": count}


@app.post("/api/open-pdf-folder")
def open_pdf_folder():
    """Deschide în Windows Explorer folderul unde se pun fișele de disciplină PDF (fise_discipline)."""
    import subprocess
    import sys
    pdf_dir = ROOT_DIR / "fise_discipline"
    pdf_dir.mkdir(parents=True, exist_ok=True)
    try:
        if sys.platform == "win32":
            os.startfile(str(pdf_dir))
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(pdf_dir)])
        else:
            subprocess.Popen(["xdg-open", str(pdf_dir)])
        return {"status": "opened", "path": str(pdf_dir)}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Nu s-a putut deschide folderul: {e}")


class OpenExternalRequest(BaseModel):
    url: str


@app.post("/api/open-external")
def open_external_url(req: OpenExternalRequest):
    """Deschide un URL extern în browser-ul implicit al sistemului de operare."""
    import webbrowser
    url = req.url.strip()
    if not url:
        raise HTTPException(status_code=400, detail="URL lipsă")
    try:
        webbrowser.open(url)
        return {"status": "opened", "url": url}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Eroare deschidere browser extern: {e}")


# ── Controale Fereastră Desktop (Frameless Window) ─────────────────────────────
_active_window = None

def set_window(w):
    global _active_window
    _active_window = w

@app.post("/api/window/minimize")
def window_minimize():
    if _active_window:
        try:
            _active_window.minimize()
        except Exception as e:
            print(f"[WARN] minimize error: {e}")
    return {"status": "ok"}

@app.post("/api/window/maximize")
def window_maximize():
    if _active_window:
        try:
            if getattr(_active_window, "_is_maximized", False):
                _active_window.restore()
                _active_window._is_maximized = False
            else:
                _active_window.maximize()
                _active_window._is_maximized = True
        except Exception as e:
            print(f"[WARN] maximize error: {e}")
    return {"status": "ok"}

@app.post("/api/window/close")
def window_close():
    if _active_window:
        try:
            _active_window.destroy()
        except Exception as e:
            print(f"[WARN] close error: {e}")
    else:
        os._exit(0)
    return {"status": "ok"}

def _get_active_hwnd():
    if not _active_window:
        return None
    native = getattr(_active_window, "native", None)
    if native and hasattr(native, "Handle"):
        try:
            return int(native.Handle.ToInt64())
        except Exception:
            pass
    try:
        from webview.platforms import winforms
        for form in winforms.BrowserView.instances.values():
            return int(form.Handle.ToInt64())
    except Exception:
        pass
    return None

@app.post("/api/window/start_drag")
def window_start_drag():
    import sys
    if sys.platform == 'win32':
        hwnd = _get_active_hwnd()
        if hwnd:
            try:
                import ctypes
                user32 = ctypes.windll.user32
                user32.ReleaseCapture()
                user32.SendMessageW(hwnd, 0x00A1, 2, 0)  # WM_NCLBUTTONDOWN, HTCAPTION
                return {"status": "ok", "native": True}
            except Exception as e:
                print(f"[WARN] start_drag error: {e}")
    return {"status": "fallback", "native": False}

@app.post("/api/window/drag")
def window_drag(payload: dict):
    dx = int(payload.get("dx", 0))
    dy = int(payload.get("dy", 0))
    import sys
    if sys.platform == 'win32':
        hwnd = _get_active_hwnd()
        if hwnd:
            try:
                import ctypes
                user32 = ctypes.windll.user32
                class RECT(ctypes.Structure):
                    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                                ("right", ctypes.c_long), ("bottom", ctypes.c_long)]
                rect = RECT()
                user32.GetWindowRect(hwnd, ctypes.byref(rect))
                user32.SetWindowPos(
                    hwnd, 0,
                    rect.left + dx, rect.top + dy,
                    0, 0,
                    0x0001 | 0x0004 | 0x0010 | 0x0040  # SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW
                )
                if _active_window:
                    _active_window.x = rect.left + dx
                    _active_window.y = rect.top + dy
                return {"status": "ok"}
            except Exception as e:
                print(f"[WARN] native window_drag error: {e}")
    if _active_window:
        try:
            _active_window.move(_active_window.x + dx, _active_window.y + dy)
        except Exception:
            pass
    return {"status": "ok"}

@app.post("/api/window/start_native_resize")
def window_start_native_resize(payload: dict):
    direction = str(payload.get("direction", ""))
    import sys
    if direction and sys.platform == 'win32':
        hwnd = _get_active_hwnd()
        if hwnd:
            codes = {
                "left": 10,
                "right": 11,
                "top": 12,
                "top-left": 13,
                "top-right": 14,
                "bottom": 15,
                "bottom-left": 16,
                "bottom-right": 17,
            }
            code = codes.get(direction)
            if code:
                try:
                    import ctypes
                    user32 = ctypes.windll.user32
                    user32.ReleaseCapture()
                    user32.SendMessageW(hwnd, 0x00A1, code, 0)
                    return {"status": "ok", "native": True}
                except Exception as e:
                    print(f"[WARN] start_native_resize error: {e}")
    return {"status": "fallback", "native": False}

@app.post("/api/window/resize_delta")
def window_resize_delta(payload: dict):
    dx = int(payload.get("dx", 0))
    dy = int(payload.get("dy", 0))
    direction = str(payload.get("direction", ""))
    import sys
    if sys.platform == 'win32':
        hwnd = _get_active_hwnd()
        if hwnd:
            try:
                import ctypes
                user32 = ctypes.windll.user32
                class RECT(ctypes.Structure):
                    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                                ("right", ctypes.c_long), ("bottom", ctypes.c_long)]
                rect = RECT()
                user32.GetWindowRect(hwnd, ctypes.byref(rect))

                cur_x = int(rect.left)
                cur_y = int(rect.top)
                cur_w = int(rect.right - rect.left)
                cur_h = int(rect.bottom - rect.top)

                native = getattr(_active_window, "native", None) if _active_window else None
                scale = getattr(native, "_scale", 1.25) if native else 1.25
                if not scale or scale <= 0:
                    scale = 1.0

                if native and hasattr(native, "MinimumSize") and native.MinimumSize.Width > 0:
                    min_w = int(native.MinimumSize.Width)
                    min_h = int(native.MinimumSize.Height)
                else:
                    min_w = int(940 * scale)
                    min_h = int(600 * scale)

                new_x, new_y = cur_x, cur_y
                new_w, new_h = cur_w, cur_h

                idx = int(dx)
                idy = int(dy)

                if 'right' in direction:
                    new_w = max(min_w, cur_w + idx)
                elif 'left' in direction:
                    right_anchor = cur_x + cur_w
                    if cur_w <= min_w and idx >= 0:
                        return {"status": "ok"}
                    new_w = max(min_w, cur_w - idx)
                    new_x = right_anchor - new_w

                if 'bottom' in direction:
                    new_h = max(min_h, cur_h + idy)
                elif 'top' in direction:
                    bottom_anchor = cur_y + cur_h
                    if cur_h <= min_h and idy >= 0:
                        return {"status": "ok"}
                    new_h = max(min_h, cur_h - idy)
                    new_y = bottom_anchor - new_h

                if new_x == cur_x and new_y == cur_y and new_w == cur_w and new_h == cur_h:
                    return {"status": "ok"}

                user32.SetWindowPos(
                    hwnd, 0,
                    new_x, new_y, new_w, new_h,
                    0x0004 | 0x0010 | 0x0040  # SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW
                )
                return {"status": "ok"}
            except Exception as e:
                print(f"[WARN] native window_resize_delta error: {e}")
    return {"status": "ok"}

_last_paste_trigger_ts = 0.0

def _trigger_fallback_paste_enter(delay: float = 0.75):
    global _last_paste_trigger_ts
    import time, threading
    now = time.time()
    if now - _last_paste_trigger_ts < 1.0:
        return
    _last_paste_trigger_ts = now

    def _worker():
        time.sleep(delay)
        try:
            import ctypes
            user32 = ctypes.windll.user32
            VK_CONTROL = 0x11
            VK_V = 0x56
            VK_RETURN = 0x0D
            KEYEVENTF_KEYUP = 0x0002

            user32.keybd_event(VK_CONTROL, 0, 0, 0)
            time.sleep(0.04)
            user32.keybd_event(VK_V, 0, 0, 0)
            time.sleep(0.05)
            user32.keybd_event(VK_V, 0, KEYEVENTF_KEYUP, 0)
            time.sleep(0.04)
            user32.keybd_event(VK_CONTROL, 0, KEYEVENTF_KEYUP, 0)

            time.sleep(0.12)
            user32.keybd_event(VK_RETURN, 0, 0, 0)
            time.sleep(0.05)
            user32.keybd_event(VK_RETURN, 0, KEYEVENTF_KEYUP, 0)
        except Exception as e:
            print(f"[WARN] fallback paste error: {e}")

    threading.Thread(target=_worker, daemon=True).start()

_gemini_manager = None

def set_gemini_manager(mgr):
    global _gemini_manager
    _gemini_manager = mgr

@app.post("/api/gemini-panel/open")
def gemini_panel_open(payload: dict = None):
    theme = payload.get("theme") if payload else None
    if _gemini_manager:
        ok = _gemini_manager.open(theme=theme)
        if ok:
            return {"status": "ok", "mode": "internal_panel"}
    _trigger_fallback_paste_enter(0.75)
    return open_gemini_popup()

@app.post("/api/gemini-panel/close")
def gemini_panel_close():
    if _gemini_manager:
        ok = _gemini_manager.close()
        return {"status": "ok" if ok else "failed"}
    return {"status": "ok"}

@app.post("/api/gemini-panel/theme")
def gemini_panel_theme(payload: dict):
    theme = str(payload.get("theme", ""))
    if _gemini_manager and theme:
        _gemini_manager.set_theme(theme)
    return {"status": "ok"}

@app.post("/api/open-gemini-popup")
def open_gemini_popup():
    if _gemini_manager:
        ok = _gemini_manager.open()
        if ok:
            return {"status": "ok", "mode": "internal_panel"}
    import sys, subprocess, os
    try:
        import webview
        windows = getattr(webview, "windows", [])
        if len(windows) > 0:
            for win in windows:
                if getattr(win, "title", "") == "Gemini AI":
                    win.show()
                    win.restore()
                    return {"status": "ok", "mode": "pywebview_existing"}
            theme = "dark"
            settings_path = ROOT_DIR / "data" / "settings.json"
            if settings_path.exists():
                import json
                try:
                    theme = json.loads(settings_path.read_text(encoding="utf-8")).get("theme", "dark")
                except Exception:
                    pass
            bg_color = "#171717" if theme == "dark" else "#ffffff"
            webview.create_window(
                title="Gemini AI",
                url="https://gemini.google.com/app",
                width=1040,
                height=780,
                resizable=True,
                background_color=bg_color,
                min_size=(600, 450),
            )
            return {"status": "ok", "mode": "pywebview_new"}
    except Exception as e:
        print(f"[WARN] pywebview create_window for Gemini: {e}")

    browsers = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ]
    for b in browsers:
        if os.path.exists(b):
            try:
                subprocess.Popen([b, "--app=https://gemini.google.com/app", "--window-size=1040,780"])
                return {"status": "ok", "mode": "browser_app"}
            except Exception:
                pass

    import webbrowser
    webbrowser.open("https://gemini.google.com/app")
    return {"status": "ok", "mode": "default_browser"}


# ── WebSocket ─────────────────────────────────────────────────────────────────

@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    await ws.accept()
    connected_websockets.add(ws)
    try:
        # Trimitem starea initiala imediat dupa conectare
        if store and orchestrator:
            await ws.send_json({
                "type": "init",
                "version": store.version,
                "is_running": orchestrator.is_running,
                "pace": orchestrator.pace_info,
            })
        while True:
            # Așteptăm ping-uri de keep-alive de la client
            data = await ws.receive_text()
    except WebSocketDisconnect:
        connected_websockets.discard(ws)
    except Exception:
        connected_websockets.discard(ws)


# Servire frontend dacă există folderul
if FRONTEND_DIR.exists():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIR), html=True), name="frontend")
