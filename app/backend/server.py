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
    build_discipline_summary,
)
from .depozit import Depozit, GraphStore
from .algoritmi import transitive_reduction, layered_layout, ancestors, descendants, topo_order
from .setari import (
    load_settings,
    save_settings,
    apply_update,
    masked,
    get_data_root,
    get_app_data_dir,
    get_fise_dir,
    get_files_dir,
    ensure_data_structure,
    add_study_period,
    remove_study_period,
)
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
    ensure_data_structure()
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

def _find_discipline_pdf(did: str) -> Path | None:
    """Caută fișa PDF a unei discipline în folderul fise_discipline."""
    try:
        pdf_dir = get_fise_dir().resolve()
        if not pdf_dir.exists():
            return None
        candidate = (pdf_dir / f"{did}.pdf").resolve()
        if pdf_dir not in candidate.parents:
            return None
        if candidate.exists():
            return candidate
        target_rel = f"{did}.pdf".lower().replace("\\", "/")
        for p in pdf_dir.rglob("*.pdf"):
            try:
                if p.relative_to(pdf_dir).as_posix().lower() == target_rel:
                    return p.resolve()
            except Exception:
                continue
    except Exception as e:
        print(f"[WARN] _find_discipline_pdf({did}) error: {e}")
    return None


@app.get("/api/disciplines")
def get_disciplines():
    if not store:
        return []
    topic_counts = store.topics_count_by_discipline()
    selected_set = set(store.effective_ui_selected_disciplines())
    return [
        {
            **d.to_dict(),
            "color": store.culoare_disciplina(d.id, colors_cache.get(d.id, "hsl(210 70% 60%)")),
            "topics_count": topic_counts.get(d.id, 0),
            "has_topics": topic_counts.get(d.id, 0) > 0,
            "selected": d.id in selected_set,
            "has_pdf": bool(_find_discipline_pdf(d.id)),
            "files": store.get_discipline_files(d.id),
        }
        for d in store.disciplines.values()
    ]


class DisciplineSelectionRequest(BaseModel):
    selected_ids: List[str] = []


@app.put("/api/disciplines/selection")
def update_discipline_selection(req: DisciplineSelectionRequest):
    """Salvează lista materiilor selectate în explorator pentru generarea tematicilor."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    saved = store.set_selected_disciplines(req.selected_ids)
    return {"status": "ok", "selected_ids": saved, "count": len(saved)}


def _interleave_discipline_items(disc: Discipline) -> list:
    """
    Ordonează activitățile unei discipline începând cu Curs 1 și infiltrând
    seminarele, laboratoarele și orele de proiect proporțional cu numărul lor
    față de cursuri (ex: 14 cursuri + 7 laboratoare -> după fiecare 2 cursuri urmează 1 laborator).
    """
    courses = [it for it in disc.items if it.kind == "curs"]
    seminars = [it for it in disc.items if it.kind == "seminar"]
    labs = [it for it in disc.items if it.kind == "laborator"]
    teme = [it for it in disc.items if it.kind == "tema"]
    projects = [it for it in disc.items if it.kind == "proiect"]

    if courses:
        anchors = courses
        groups = [seminars, labs, teme, projects]
    elif seminars:
        anchors = seminars
        groups = [labs, teme, projects]
    elif labs:
        anchors = labs
        groups = [teme, projects]
    elif teme:
        anchors = teme
        groups = [projects]
    else:
        return list(projects)

    n_anch = len(anchors)
    after_buckets: dict[int, list] = {i: [] for i in range(1, n_anch + 1)}
    for grp in groups:
        k = len(grp)
        if k == 0:
            continue
        for j, item in enumerate(grp, start=1):
            pos = max(1, min(n_anch, int((j * n_anch) / k + 0.5)))
            after_buckets[pos].append(item)

    ordered = []
    for idx, anch in enumerate(anchors, start=1):
        ordered.append(anch)
        ordered.extend(after_buckets[idx])
    return ordered


@app.get("/api/graph/{kind}")
def get_graph(kind: str):
    """
    Returneaza datele arborelui pentru 'disciplines', 'courses' sau 'topics':
    - noduri cu stil, titlu, inițiale, culoare
    - muchii complete și muchiile reduse tranzitiv (liniile afișate)
    - layout ierarhic calculat
    """
    if not store:
        raise HTTPException(status_code=500, detail="Store neinițializat")

    if kind not in ("disciplines", "courses", "topics"):
        raise HTTPException(status_code=400, detail="Tip graf invalid (trebuie 'disciplines', 'courses' sau 'topics')")

    kind_single = {"disciplines": "discipline", "courses": "course", "topics": "topic"}[kind]
    active_edges = store.edges(kind_single)
    edge_pairs = [(e["src"], e["dst"]) for e in active_edges]

    if kind == "disciplines":
        nodes_list = []
        node_ids = list(store.disciplines.keys())
        disc_order = store.discipline_order()
        selected_set = set(store.effective_ui_selected_disciplines())

        course_active_edges = store.edges("course")
        all_saved_course_edges = store.state.get("edges", {})

        for did, d in store.disciplines.items():
            custom_summary = store.descriere_editata(did)
            disc_summary = custom_summary or build_discipline_summary(d)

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
            keywords = (store.state.get("discipline_edits") or {}).get(did, {}).get("keywords")
            if keywords is None:
                keywords = extract_discipline_keywords(d, topics_for_d)

            items_payload = []
            total_hours = 0.0
            weighted_prog = 0.0
            simple_prog_sum = 0
            for it in d.items:
                it_h, it_p = store.activitate_meta(did, it.key)
                total_hours += it_h
                weighted_prog += it_h * it_p
                simple_prog_sum += it_p
                items_payload.append({
                    "key": it.key,
                    "kind": it.kind,
                    "text": it.text,
                    "hours": it_h,
                    "progress": it_p,
                })
            if total_hours > 0:
                completion_pct = int(round(weighted_prog / total_hours))
            elif items_payload:
                completion_pct = int(round(simple_prog_sum / len(items_payload)))
            else:
                completion_pct = 0

            interleaved_d_items = _interleave_discipline_items(d)
            interleaved_keys = [it.key for it in interleaved_d_items]
            prefix = f"{did}::"
            intra_pairs = []
            for ce in course_active_edges:
                s_id, t_id = ce.get("src", ""), ce.get("dst", "")
                if s_id.startswith(prefix) and t_id.startswith(prefix):
                    sk = s_id[len(prefix):]
                    tk = t_id[len(prefix):]
                    if sk in interleaved_keys and tk in interleaved_keys and sk != tk:
                        intra_pairs.append((sk, tk))
            if intra_pairs:
                # Adăugăm și succesiunea implicită nerejectată acolo unde nu creează conflict direct invers
                existing_intra = set(intra_pairs)
                for idx_k in range(len(interleaved_keys) - 1):
                    ka, kb = interleaved_keys[idx_k], interleaved_keys[idx_k + 1]
                    eid_seq = store.edge_id("course", f"{did}::{ka}", f"{did}::{kb}")
                    saved_seq = all_saved_course_edges.get(eid_seq)
                    if not (saved_seq and saved_seq.get("status") == "rejected"):
                        if (ka, kb) not in existing_intra and (kb, ka) not in existing_intra:
                            intra_pairs.append((ka, kb))
                            existing_intra.add((ka, kb))
                rank_idx = {k: i for i, k in enumerate(interleaved_keys)}
                scheduled_item_keys = topo_order(interleaved_keys, intra_pairs, key=lambda k: rank_idx.get(k, 999999))
            else:
                scheduled_item_keys = interleaved_keys

            nodes_list.append({
                "id": did,
                "title": d.title,
                "initials": d.initials,
                "year": d.year,
                "semester": d.semester,
                "program": d.program,
                "label": d.label,
                "color": store.culoare_disciplina(did, colors_cache.get(did, "hsl(210 70% 60%)")),
                "emoji": store.emoji_disciplina(did),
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
                "items": items_payload,
                "scheduled_item_keys": scheduled_item_keys,
                "total_hours": round(total_hours, 2),
                "completion_pct": max(0, min(100, completion_pct)),
                "bibliography": list(d.bibliography),
                "bib_count": len(d.bibliography),
                "files": store.get_discipline_files(did),
                "folders": store.get_discipline_folders(did),
                "links": store.get_discipline_links(did),
                "topics_count": len(topics_for_d),
                "has_pdf": bool(_find_discipline_pdf(did)),
                "has_topics": len(topics_for_d) > 0,
                "selected": did in selected_set,
            })
        sort_key = lambda nid: disc_order.get(nid, (999, 999, nid))
        ordered_dids = topo_order(node_ids, edge_pairs, key=sort_key)
        disc_rank_map = {did: idx for idx, did in enumerate(ordered_dids)}
        for n_obj in nodes_list:
            n_obj["learning_rank"] = disc_rank_map.get(n_obj["id"], 999999)
        node_w, node_h = 240, 92

    elif kind == "courses":
        # Harta de Cursuri, Seminare, Laboratoare și Ore de Proiect (infiltrate proporțional)
        nodes_list = []
        node_ids = []
        disc_order = store.discipline_order()
        course_rank_map: dict[str, tuple] = {}

        kind_labels = {
            "curs": "Curs",
            "seminar": "Seminar",
            "laborator": "Laborator",
            "tema": "Temă",
            "proiect": "Proiect",
        }
        sorted_discs = sorted(store.disciplines.values(), key=lambda d: disc_order.get(d.id, (999, d.sem_index, d.title)))

        all_saved_course_edges = store.state.get("edges", {})
        virtual_edges = []
        existing_pairs = set(edge_pairs)

        for d in sorted_discs:
            ordered_items = _interleave_discipline_items(d)
            d_ord = disc_order.get(d.id, (999, d.sem_index, d.title))
            col = store.culoare_disciplina(d.id, colors_cache.get(d.id, "hsl(210 70% 60%)"))
            prev_nid = None

            for seq_idx, it in enumerate(ordered_items):
                nid = f"{d.id}::{it.key}"
                node_ids.append(nid)
                raw_text = it.text or ""
                if " \u2014 " in raw_text:
                    main_title, sub_raw = raw_text.split(" \u2014 ", 1)
                    subpoints = [
                        s.strip()
                        for s in re.split(r";\s*(?=\d{1,2}(?:\.\d+)+\.\s)", sub_raw)
                        if s.strip()
                    ]
                else:
                    main_title = raw_text
                    subpoints = []

                m_num = re.search(r"_(\d+)$", it.key)
                item_num = int(m_num.group(1)) if m_num else (seq_idx + 1)
                item_label = f"{kind_labels.get(it.kind, it.kind.capitalize())} {item_num}"

                course_rank_map[nid] = (d_ord, seq_idx, nid)
                c_edit = (store.state.get("course_edits") or {}).get(nid) or {}
                eff_title = c_edit.get("title") or main_title.strip() or item_label
                eff_full = c_edit.get("full_text") if c_edit.get("full_text") is not None else raw_text
                eff_subs = c_edit.get("subpoints") if isinstance(c_edit.get("subpoints"), list) else subpoints
                c_hours, c_prog = store.activitate_meta(d.id, it.key)
                nodes_list.append({
                    "id": nid,
                    "title": eff_title,
                    "full_text": eff_full,
                    "subpoints": eff_subs,
                    "hours": c_hours,
                    "progress": c_prog,
                    "item_key": it.key,
                    "item_kind": it.kind,
                    "item_num": item_num,
                    "item_label": item_label,
                    "seq_index": seq_idx,
                    "discipline_id": d.id,
                    "discipline_title": d.title,
                    "initials": d.initials,
                    "program": c_edit.get("program") or d.program,
                    "year": c_edit.get("year") if c_edit.get("year") is not None else d.year,
                    "semester": c_edit.get("semester") if c_edit.get("semester") is not None else d.semester,
                    "color": col,
                    "learning_rank": seq_idx,
                    "files": store.get_discipline_files(d.id),
                    "folders": store.get_discipline_folders(d.id),
                    "links": store.get_discipline_links(d.id),
                })

                if prev_nid is not None:
                    eid = store.edge_id("course", prev_nid, nid)
                    saved_e = all_saved_course_edges.get(eid)
                    is_rejected = bool(saved_e and saved_e.get("status") == "rejected")
                    if not is_rejected and (prev_nid, nid) not in existing_pairs:
                        virtual_edges.append({
                            "id": eid,
                            "kind": "course",
                            "src": prev_nid,
                            "dst": nid,
                            "status": "accepted",
                            "reason": f"Succesiune didactică în {d.initials}",
                            "confidence": 1.0,
                            "author": "curriculum",
                        })
                        existing_pairs.add((prev_nid, nid))
                prev_nid = nid

        active_edges = list(active_edges) + virtual_edges
        edge_pairs = [(e["src"], e["dst"]) for e in active_edges]
        sort_key = lambda nid: course_rank_map.get(nid, ((999, 999, ""), 999999, nid))
        ordered_cids = topo_order(node_ids, edge_pairs, key=sort_key)
        rank_map = {cid: idx for idx, cid in enumerate(ordered_cids)}
        for n_obj in nodes_list:
            n_obj["learning_rank"] = rank_map.get(n_obj["id"], 999999)
        node_w, node_h = 240, 92

    else:
        # Arborele de tematici
        nodes_list = []
        active_t = store.active_topics()
        node_ids = [t["id"] for t in active_t]
        disc_order = store.discipline_order()

        for t in active_t:
            # Determinăm disciplina proprietară (unde apare prima dată logic sau setată manual)
            manual_owner = t.get("owner_discipline")
            owner_did = manual_owner if (manual_owner and manual_owner in store.disciplines) else store.owner_of(t, disc_order)
            owner_disc = store.disciplines.get(owner_did)
            init = owner_disc.initials if owner_disc else "GEN"
            col = store.culoare_disciplina(owner_did, colors_cache.get(owner_did, "hsl(210 70% 60%)"))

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

            t_course_ref = t.get("course_ref")
            if t_course_ref is None:
                t_course_ref = next((s.get("ref", "") for s in (t.get("sources") or []) if s.get("disc") == owner_did and s.get("ref")), "")

            nodes_list.append({
                "id": t["id"],
                "title": t["title"],
                "summary": t["summary"],
                "owner_discipline": owner_did,
                "owner_discipline_title": owner_disc.title if owner_disc else "",
                "course_ref": t_course_ref,
                "keywords": t.get("keywords") if isinstance(t.get("keywords"), list) else extract_topic_keywords(t, owner_disc),
                "initials": init,
                "program": t.get("program") or (owner_disc.program if owner_disc else "licenta"),
                "year": t.get("year") if t.get("year") is not None else (owner_disc.year if owner_disc else 1),
                "semester": t.get("semester") if t.get("semester") is not None else (owner_disc.semester if owner_disc else 1),
                "color": col,
                "disciplines": all_discs_info,
                "sources": t["sources"],
                "notes": t.get("notes", []),
                "hours": float(t["hours"]) if t.get("hours") is not None else 2.0,
                "progress": max(0, min(100, int(t["progress"]))) if t.get("progress") is not None else 0,
                "author": t.get("author", "extractor"),
                "file_refs": store.get_topic_file_refs_resolved(t["id"]),
                "links": store.get_topic_links(t["id"]),
            })

        # Cheie pedagogică de învățare pentru ierarhizarea pe verticală a tematicilor de pe același rând:
        # 1. Ordinea disciplinei proprietare în planul de învățământ (nivel topologic disciplină, an/semestru, titlu)
        # 2. Etapa didactică din fișa disciplinei (Curs N -> Laborator/Seminar N -> Proiect N -> Bibliografie N)
        # 3. Numărul de strămoși (mai puține precondiții = mai fundamental = mai sus)
        # 4. Numărul de descendenți (deblochează mai multe tematici ulterioare = mai sus)
        # 5. Ordinea de apariție în fișa disciplinei (ID numeric)
        disc_interleaved_pos: dict[str, dict[str, int]] = {}
        for did_k, d_obj in store.disciplines.items():
            disc_interleaved_pos[did_k] = {
                it.key: idx_it for idx_it, it in enumerate(_interleave_discipline_items(d_obj))
            }

        topic_learning_keys: dict[str, tuple] = {}
        for n_obj in nodes_list:
            tid = n_obj["id"]
            owner_did_k = n_obj["owner_discipline"]
            d_ord = disc_order.get(owner_did_k, (999, 999, ""))
            pos_lookup = disc_interleaved_pos.get(owner_did_k, {})
            interleaved_idxs: list[int] = []
            bib_nums: list[int] = []

            c_ref = n_obj.get("course_ref") or ""
            if c_ref and c_ref in pos_lookup:
                interleaved_idxs.append(pos_lookup[c_ref])

            for s in n_obj.get("sources", []):
                ref = s.get("ref", "")
                s_disc = s.get("disc") or owner_did_k
                s_lookup = disc_interleaved_pos.get(s_disc, pos_lookup)
                if ref in s_lookup and (s_disc == owner_did_k or not interleaved_idxs):
                    interleaved_idxs.append(s_lookup[ref])
                else:
                    m = re.match(r"^bibliografie_(\d+)$", ref)
                    if m:
                        bib_nums.append(int(m.group(1)))

            if interleaved_idxs:
                didactic_stage = (0, min(interleaved_idxs), max(interleaved_idxs), 0)
            elif bib_nums:
                didactic_stage = (1, min(bib_nums), max(bib_nums), 999)
            else:
                didactic_stage = (2, 999, 999, 999)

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

    for n_obj in nodes_list:
        n_obj["custom_tags"] = store.get_node_tags(n_obj["id"])
        n_obj["custom_apps"] = store.get_node_apps(n_obj["id"])
        n_obj["custom_hardware"] = store.get_node_hardware(n_obj["id"])
        n_obj["user_notes"] = store.get_node_notes(n_obj["id"])
        n_obj["banner"] = store.get_node_banner(n_obj["id"])
        if kind != "disciplines":
            n_obj["emoji"] = store.get_node_emoji(n_obj["id"])

    return {
        "kind": kind,
        "nodes": nodes_list,
        "edges": edge_objs,
        "layout": layout_data,
        "app_catalog": store.get_app_catalog(),
        "hardware_catalog": store.get_hardware_catalog(),
        "map_notes": store.get_map_notes(kind),
        "map_groups": store.get_map_groups(kind),
        "tab_prefs": store.get_tab_prefs(kind),
        "gantt_prefs": store.get_gantt_prefs(),
        "version": store.version,
    }


# ── Editare manuală (utilizator) ──────────────────────────────────────────────

class EditNodeRequest(BaseModel):
    title: str | None = None
    summary: str | None = None
    competente_list: list[str] | None = None
    obiective_list: list[str] | None = None
    conditii_hw_sw: list[str] | None = None
    keywords: list[str] | None = None
    color: str | None = None
    emoji: str | None = None
    initials: str | None = None
    hours: float | None = None
    progress: int | None = None


@app.put("/api/topic/{tid}")
def edit_topic(tid: str, req: EditNodeRequest):
    """Editează manual titlul, descrierea, cuvintele cheie, orele și progresul unei tematici."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    t = store.topics.get(tid)
    if not t or t.get("status") != "active":
        raise HTTPException(status_code=400, detail="Tematică inexistentă")
    if req.hours is not None or req.progress is not None:
        store._push_undo()
        if req.hours is not None:
            t["hours"] = max(0.0, round(float(req.hours), 2))
        if req.progress is not None:
            t["progress"] = max(0, min(100, int(req.progress)))
        store._touch("topic_meta", topic=tid)
        if req.title is None and req.summary is None and req.keywords is None:
            return {"status": "ok"}
    if req.keywords is not None:
        store._push_undo()
        t["keywords"] = [str(k).strip() for k in req.keywords if str(k).strip()]
        store._touch("topic_keywords", topic=tid)
        if req.title is None and req.summary is None:
            return {"status": "ok"}
    title = req.title if req.title is not None else t.get("title", "")
    summary = req.summary if req.summary is not None else t.get("summary", "")
    if not title.strip():
        raise HTTPException(status_code=400, detail="Titlul nu poate fi gol")
    if not store.rename_topic(tid, title, summary, author="user"):
        raise HTTPException(status_code=400, detail="Eroare la editarea tematicii")
    return {"status": "ok"}


@app.delete("/api/topic/{tid:path}")
def delete_topic_route(tid: str):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    if not store.sterge_tematica(tid):
        raise HTTPException(status_code=404, detail="Tematică inexistentă")
    return {"status": "ok"}


class CourseEditRequest(BaseModel):
    title: str | None = None
    full_text: str | None = None
    subpoints: list[str] | None = None
    hours: float | None = None
    progress: int | None = None


@app.put("/api/course/{nid:path}")
def edit_course_route(nid: str, req: CourseEditRequest):
    """Editează manual titlul, descrierea, subpunctele, orele și progresul unui curs/lab/seminar/temă/proiect."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    if not store.editeaza_curs(
        nid,
        title=req.title,
        full_text=req.full_text,
        subpoints=req.subpoints,
        hours=req.hours,
        progress=req.progress,
    ):
        raise HTTPException(status_code=400, detail="Activitate inexistentă sau date invalide")
    return {"status": "ok"}


class EditDisciplineItemRequest(BaseModel):
    discipline_id: str
    key: str
    text: str | None = None
    kind: str | None = None
    hours: float | None = None
    progress: int | None = None


@app.put("/api/discipline-items/edit")
def edit_discipline_item_route(req: EditDisciplineItemRequest):
    """Editează textul, tipul, orele sau progresul unei activități din fișa disciplinei."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    if not store.editeaza_activitate(
        req.discipline_id,
        req.key,
        text=req.text,
        kind=req.kind,
        hours=req.hours,
        progress=req.progress,
    ):
        raise HTTPException(status_code=404, detail="Activitate inexistentă")
    return {"status": "ok"}


class CourseSettingsRequest(BaseModel):
    discipline_id: str | None = None
    program: str | None = None
    year: int | None = None
    semester: int | None = None


@app.put("/api/course-settings/{nid:path}")
def update_course_settings_route(nid: str, req: CourseSettingsRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    res = store.actualizeaza_setari_curs(
        nid,
        target_did=req.discipline_id,
        program=req.program,
        year=req.year,
        semester=req.semester,
    )
    if not res:
        raise HTTPException(status_code=404, detail="Activitate inexistentă")
    return {"status": "ok", **res}


class TopicSettingsRequest(BaseModel):
    discipline_id: str | None = None
    course_ref: str | None = None
    program: str | None = None
    year: int | None = None
    semester: int | None = None


@app.put("/api/topic-settings/{tid:path}")
def update_topic_settings_route(tid: str, req: TopicSettingsRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    if not store.actualizeaza_setari_tematica(
        tid,
        discipline_id=req.discipline_id,
        course_ref=req.course_ref,
        program=req.program,
        year=req.year,
        semester=req.semester,
    ):
        raise HTTPException(status_code=404, detail="Tematică inexistentă")
    return {"status": "ok"}


class ReorderItemsRequest(BaseModel):
    discipline_id: str
    ordered_keys: list[str]


@app.post("/api/discipline-items/reorder")
def reorder_discipline_items_route(req: ReorderItemsRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    if not store.reordoneaza_activitati(req.discipline_id, req.ordered_keys):
        raise HTTPException(status_code=400, detail="Nu s-a putut reordona lista")
    return {"status": "ok"}


def _safe_files_dir(did: str, item_key: str = "") -> Path:
    base = get_files_dir().resolve()
    safe_did = re.sub(r"[^a-zA-Z0-9._-]+", "_", str(did or "materie")).strip("_") or "materie"
    safe_sub = re.sub(r"[^a-zA-Z0-9._-]+", "_", str(item_key or "")).strip("_") or "_general"
    target = (base / safe_did / safe_sub).resolve()
    target.mkdir(parents=True, exist_ok=True)
    return target


class DisciplineFileUploadRequest(BaseModel):
    discipline_id: str
    item_key: str = ""
    folder_id: str = ""
    filename: str
    content_base64: str
    mime: str = ""


@app.post("/api/discipline-files/upload")
def upload_discipline_file_route(req: DisciplineFileUploadRequest):
    import base64
    import time
    if not store or req.discipline_id not in store.disciplines:
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
    raw_b64 = (req.content_base64 or "").strip()
    if "," in raw_b64 and raw_b64.startswith("data:"):
        raw_b64 = raw_b64.split(",", 1)[1]
    try:
        data = base64.b64decode(raw_b64)
    except Exception:
        raise HTTPException(status_code=400, detail="Conținut fișier invalid")

    folder = _safe_files_dir(req.discipline_id, req.item_key)
    orig_name = Path(req.filename or "fisier").name
    clean_name = re.sub(r'[<>:"/\\|?*]+', "_", orig_name).strip() or "fisier"
    dest = folder / clean_name
    stem, suf = dest.stem, dest.suffix
    counter = 1
    while dest.exists():
        dest = folder / f"{stem}_{counter}{suf}"
        counter += 1
    dest.write_bytes(data)

    file_id = f"f_{int(time.time() * 1000)}_{counter}"
    meta = {
        "id": file_id,
        "name": orig_name,
        "stored_path": str(dest),
        "size": len(data),
        "mime": req.mime or "",
        "folder_id": req.folder_id or "",
        "added_at": time.time(),
    }
    saved = store.add_discipline_file(req.discipline_id, req.item_key, meta)
    return {"status": "ok", "file": saved}


class DisciplineFileMoveRequest(BaseModel):
    discipline_id: str
    file_id: str
    from_key: str = ""
    to_key: str = ""


@app.post("/api/discipline-files/move")
def move_discipline_file_route(req: DisciplineFileMoveRequest):
    import shutil
    if not store or req.discipline_id not in store.disciplines:
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
    files_map = store.get_discipline_files(req.discipline_id)
    src_item = next((f for f in (files_map.get(req.from_key or "") or []) if f.get("id") == req.file_id), None)
    if not src_item:
        raise HTTPException(status_code=404, detail="Fișier inexistent")
    new_path_str = src_item.get("stored_path", "")
    old_path = Path(new_path_str) if new_path_str else None
    if old_path and old_path.exists():
        dest_dir = _safe_files_dir(req.discipline_id, req.to_key)
        dest = dest_dir / old_path.name
        stem, suf = dest.stem, dest.suffix
        c = 1
        while dest.exists() and dest != old_path:
            dest = dest_dir / f"{stem}_{c}{suf}"
            c += 1
        shutil.move(str(old_path), str(dest))
        new_path_str = str(dest)
    moved = store.move_discipline_file(req.discipline_id, req.file_id, req.from_key, req.to_key, new_path_str)
    if not moved:
        raise HTTPException(status_code=400, detail="Nu s-a putut muta fișierul")
    return {"status": "ok", "file": moved}


class DisciplineFileRefRequest(BaseModel):
    discipline_id: str
    file_id: str
    item_key: str = ""


@app.post("/api/discipline-files/delete")
def delete_discipline_file_route(req: DisciplineFileRefRequest):
    if not store or req.discipline_id not in store.disciplines:
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
    deleted = store.delete_discipline_file(req.discipline_id, req.file_id, req.item_key)
    if not deleted:
        raise HTTPException(status_code=404, detail="Fișier inexistent")
    from .depozit import _recycle_bin_delete
    if deleted.get("stored_path"):
        _recycle_bin_delete(deleted["stored_path"])
    return {"status": "ok"}


@app.post("/api/discipline-files/open")
def open_discipline_file_route(req: DisciplineFileRefRequest):
    import subprocess
    import sys
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    files_map = store.get_discipline_files(req.discipline_id)
    target = next((f for f in (files_map.get(req.item_key or "") or []) if f.get("id") == req.file_id), None)
    if not target or not target.get("stored_path"):
        raise HTTPException(status_code=404, detail="Fișier inexistent")
    p = Path(target["stored_path"])
    if not p.exists():
        raise HTTPException(status_code=404, detail="Fișierul nu mai există pe disc")
    try:
        if sys.platform == "win32":
            os.startfile(str(p))
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(p)])
        else:
            subprocess.Popen(["xdg-open", str(p)])
        return {"status": "opened"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Nu s-a putut deschide fișierul: {e}")


class DisciplineFileRenameRequest(BaseModel):
    discipline_id: str
    file_id: str
    item_key: str = ""
    new_name: str


@app.post("/api/discipline-files/rename")
def rename_discipline_file_route(req: DisciplineFileRenameRequest):
    if not store or req.discipline_id not in store.disciplines:
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
    clean_name = re.sub(r'[<>:"/\\|?*]+', "_", Path(req.new_name or "").name).strip()
    if not clean_name:
        raise HTTPException(status_code=400, detail="Nume invalid")
    files_map = store.get_discipline_files(req.discipline_id)
    target = next((f for f in (files_map.get(req.item_key or "") or []) if f.get("id") == req.file_id), None)
    if not target:
        raise HTTPException(status_code=404, detail="Fișier inexistent")
    new_path_str = target.get("stored_path", "")
    old_p = Path(new_path_str) if new_path_str else None
    if old_p and old_p.exists():
        dest = old_p.parent / clean_name
        stem, suf = dest.stem, dest.suffix
        c = 1
        while dest.exists() and dest != old_p:
            dest = old_p.parent / f"{stem}_{c}{suf}"
            c += 1
        old_p.rename(dest)
        new_path_str = str(dest)
    res = store.rename_discipline_file(req.discipline_id, req.file_id, req.item_key, clean_name, new_path_str)
    if not res:
        raise HTTPException(status_code=400, detail="Nu s-a putut redenumi fișierul")
    return {"status": "ok", "file": res}


class DisciplineFileSetFolderRequest(BaseModel):
    discipline_id: str
    file_id: str
    item_key: str = ""
    folder_id: str = ""


@app.post("/api/discipline-files/set-folder")
def set_discipline_file_folder_route(req: DisciplineFileSetFolderRequest):
    if not store or req.discipline_id not in store.disciplines:
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
    res = store.set_discipline_file_folder(req.discipline_id, req.file_id, req.item_key, req.folder_id)
    if not res:
        raise HTTPException(status_code=404, detail="Fișier inexistent")
    return {"status": "ok", "file": res}


class DisciplineFilesReorderRequest(BaseModel):
    discipline_id: str
    ordered_refs: list[dict]


@app.post("/api/discipline-files/reorder")
def reorder_discipline_files_route(req: DisciplineFilesReorderRequest):
    if not store or req.discipline_id not in store.disciplines:
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
    store.reorder_discipline_files(req.discipline_id, req.ordered_refs)
    return {"status": "ok"}


class DisciplineFolderAddRequest(BaseModel):
    discipline_id: str
    name: str
    parent_id: str = ""
    item_key: str = ""


@app.post("/api/discipline-folders/add")
def add_discipline_folder_route(req: DisciplineFolderAddRequest):
    if not store or req.discipline_id not in store.disciplines:
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
    try:
        folder = store.add_discipline_folder(req.discipline_id, req.name, req.parent_id, req.item_key)
        return {"status": "ok", "folder": folder}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


class DisciplineFolderUpdateRequest(BaseModel):
    discipline_id: str
    folder_id: str
    name: str | None = None
    parent_id: str | None = None
    item_key: str | None = None


@app.post("/api/discipline-folders/update")
def update_discipline_folder_route(req: DisciplineFolderUpdateRequest):
    if not store or req.discipline_id not in store.disciplines:
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
    if not store.update_discipline_folder(
        req.discipline_id,
        req.folder_id,
        name=req.name,
        parent_id=req.parent_id,
        item_key=req.item_key,
    ):
        raise HTTPException(status_code=400, detail="Nu s-a putut actualiza folderul")
    return {"status": "ok"}


class DisciplineFolderRenameRequest(BaseModel):
    discipline_id: str
    folder_id: str
    new_name: str


@app.post("/api/discipline-folders/rename")
def rename_discipline_folder_route(req: DisciplineFolderRenameRequest):
    if not store or req.discipline_id not in store.disciplines:
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
    if not store.rename_discipline_folder(req.discipline_id, req.folder_id, req.new_name):
        raise HTTPException(status_code=404, detail="Folder inexistent")
    return {"status": "ok"}


class DisciplineFolderDeleteRequest(BaseModel):
    discipline_id: str
    folder_id: str


@app.post("/api/discipline-folders/delete")
def delete_discipline_folder_route(req: DisciplineFolderDeleteRequest):
    if not store or req.discipline_id not in store.disciplines:
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
    if not store.delete_discipline_folder(req.discipline_id, req.folder_id):
        raise HTTPException(status_code=404, detail="Folder inexistent")
    return {"status": "ok"}


class DisciplineRootFolderRequest(BaseModel):
    discipline_id: str


@app.post("/api/discipline-files/open-root-folder")
def open_discipline_root_folder_route(req: DisciplineRootFolderRequest):
    import subprocess
    import sys
    base = get_files_dir().resolve()
    safe_did = re.sub(r"[^a-zA-Z0-9._-]+", "_", str(req.discipline_id or "materie")).strip("_") or "materie"
    target = (base / safe_did).resolve()
    target.mkdir(parents=True, exist_ok=True)
    try:
        if sys.platform == "win32":
            os.startfile(str(target))
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(target)])
        else:
            subprocess.Popen(["xdg-open", str(target)])
        return {"status": "opened", "path": str(target)}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Nu s-a putut deschide folderul: {e}")


@app.get("/api/all-files-index")
def get_all_files_index():
    """Returnează indexul tuturor fișierelor și folderelor din toate materiile pentru căutare în tematici."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    entries = []
    for did, d in store.disciplines.items():
        d_init = d.initials or did
        d_title = d.title or did
        for fld in store.get_discipline_folders(did):
            entries.append({
                "type": "folder",
                "discipline_id": did,
                "discipline_initials": d_init,
                "discipline_title": d_title,
                "id": fld.get("id", ""),
                "name": fld.get("name", ""),
                "item_key": fld.get("item_key", ""),
                "size": 0,
            })
        df_map = store.get_discipline_files(did)
        for ik, flist in df_map.items():
            for f in flist:
                entries.append({
                    "type": "file",
                    "discipline_id": did,
                    "discipline_initials": d_init,
                    "discipline_title": d_title,
                    "id": f.get("id", ""),
                    "name": f.get("name", ""),
                    "item_key": ik,
                    "size": f.get("size", 0),
                })
    return {"entries": entries}


class TopicFileRefRequest(BaseModel):
    topic_id: str
    action: str  # "add" | "remove"
    type: str = "file"
    discipline_id: str
    id: str
    item_key: str = ""


@app.post("/api/topic-file-refs")
def update_topic_file_refs(req: TopicFileRefRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    if req.action == "add":
        refs = store.add_topic_file_ref(req.topic_id, {
            "type": req.type,
            "discipline_id": req.discipline_id,
            "id": req.id,
            "item_key": req.item_key,
        })
    else:
        refs = store.remove_topic_file_ref(req.topic_id, req.type, req.discipline_id, req.id)
    return {"status": "ok", "refs": refs}


class OpenExternalUrlRequest(BaseModel):
    url: str


@app.post("/api/open-external-url")
def open_external_url_route(req: OpenExternalUrlRequest):
    import webbrowser
    raw = str(req.url or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail="URL gol")
    if not raw.startswith(("http://", "https://")):
        raw = "https://" + raw
    try:
        webbrowser.open(raw, new=2)
        return {"status": "opened", "url": raw}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Nu s-a putut deschide linkul: {e}")


class OpenFileByRefRequest(BaseModel):
    discipline_id: str = ""
    ref: str


@app.post("/api/discipline-files/open-by-ref")
def open_discipline_file_by_ref_route(req: OpenFileByRefRequest):
    import subprocess
    import sys
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    target = store.find_discipline_file_by_ref(req.ref, req.discipline_id)
    if not target or not target.get("stored_path"):
        raise HTTPException(status_code=404, detail=f"Fișierul „{req.ref}” nu a fost găsit în baza de date")
    p = Path(target["stored_path"])
    if not p.exists():
        raise HTTPException(status_code=404, detail="Fișierul nu mai există pe disc")
    try:
        if sys.platform == "win32":
            os.startfile(str(p))
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(p)])
        else:
            subprocess.Popen(["xdg-open", str(p)])
        return {"status": "opened", "name": target.get("name", "")}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Nu s-a putut deschide fișierul: {e}")


class DisciplineLinkAddRequest(BaseModel):
    discipline_id: str
    item_key: str = ""
    url: str
    title: str = ""


@app.post("/api/discipline-links/add")
def add_discipline_link_route(req: DisciplineLinkAddRequest):
    if not store or req.discipline_id not in store.disciplines:
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
    try:
        lnk = store.add_discipline_link(req.discipline_id, req.item_key, req.url, req.title)
        return {"status": "ok", "link": lnk}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


class DisciplineLinkRenameRequest(BaseModel):
    discipline_id: str
    link_id: str
    item_key: str = ""
    new_title: str


@app.post("/api/discipline-links/rename")
def rename_discipline_link_route(req: DisciplineLinkRenameRequest):
    if not store or req.discipline_id not in store.disciplines:
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
    res = store.rename_discipline_link(req.discipline_id, req.link_id, req.item_key, req.new_title)
    if not res:
        raise HTTPException(status_code=404, detail="Link inexistent")
    return {"status": "ok", "link": res}


class DisciplineLinkRefRequest(BaseModel):
    discipline_id: str
    link_id: str
    item_key: str = ""


@app.post("/api/discipline-links/delete")
def delete_discipline_link_route(req: DisciplineLinkRefRequest):
    if not store or req.discipline_id not in store.disciplines:
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
    if not store.delete_discipline_link(req.discipline_id, req.link_id, req.item_key):
        raise HTTPException(status_code=404, detail="Link inexistent")
    return {"status": "ok"}


class DisciplineLinksReorderRequest(BaseModel):
    discipline_id: str
    item_key: str = ""
    ordered_ids: list[str]


@app.post("/api/discipline-links/reorder")
def reorder_discipline_links_route(req: DisciplineLinksReorderRequest):
    if not store or req.discipline_id not in store.disciplines:
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
    store.reorder_discipline_links(req.discipline_id, req.item_key, req.ordered_ids)
    return {"status": "ok"}


class DisciplineLinkMoveRequest(BaseModel):
    discipline_id: str
    link_id: str
    from_key: str = ""
    to_key: str = ""


@app.post("/api/discipline-links/move")
def move_discipline_link_route(req: DisciplineLinkMoveRequest):
    if not store or req.discipline_id not in store.disciplines:
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
    res = store.move_discipline_link(req.discipline_id, req.link_id, req.from_key, req.to_key)
    if not res:
        raise HTTPException(status_code=404, detail="Link inexistent")
    return {"status": "ok", "link": res}


class TopicLinkAddRequest(BaseModel):
    topic_id: str
    url: str
    title: str = ""


@app.post("/api/topic-links/add")
def add_topic_link_route(req: TopicLinkAddRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    try:
        lnk = store.add_topic_link(req.topic_id, req.url, req.title)
        return {"status": "ok", "link": lnk}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


class TopicLinkRenameRequest(BaseModel):
    topic_id: str
    link_id: str
    new_title: str


@app.post("/api/topic-links/rename")
def rename_topic_link_route(req: TopicLinkRenameRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    res = store.rename_topic_link(req.topic_id, req.link_id, req.new_title)
    if not res:
        raise HTTPException(status_code=404, detail="Link inexistent")
    return {"status": "ok", "link": res}


class TopicLinkRefRequest(BaseModel):
    topic_id: str
    link_id: str


@app.post("/api/topic-links/delete")
def delete_topic_link_route(req: TopicLinkRefRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    if not store.delete_topic_link(req.topic_id, req.link_id):
        raise HTTPException(status_code=404, detail="Link inexistent")
    return {"status": "ok"}


class TopicLinksReorderRequest(BaseModel):
    topic_id: str
    ordered_ids: list[str]


@app.post("/api/topic-links/reorder")
def reorder_topic_links_route(req: TopicLinksReorderRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    store.reorder_topic_links(req.topic_id, req.ordered_ids)
    return {"status": "ok"}


class FormatMarkdownRequest(BaseModel):
    text: str
    field: str = "text"


class FormatMarkdownResult(BaseModel):
    formatted_text: str


@app.post("/api/ai/format-markdown")
async def ai_format_markdown_route(req: FormatMarkdownRequest):
    from .setari import effective_agent_config
    from .agents.llm import VertexAILLM

    raw_text = str(req.text or "").strip()
    if not raw_text:
        raise HTTPException(status_code=400, detail="Text gol")
    settings = load_settings()
    cfg = effective_agent_config(settings, "extractor")
    key = str(cfg.get("api_key") or "").strip()
    if not key:
        raise HTTPException(status_code=400, detail="Cheia API pentru agentul Extractor nu este configurată în Setări.")
    llm = VertexAILLM(
        api_key=key,
        model=cfg.get("model", "gemini-4-argon"),
        level=cfg.get("level", "medium"),
        rpm=cfg.get("rpm", 10),
        vertexai=False,
    )
    sys_inst = (
        "Ești agentul Extractor. Formatează textul primit în format Markdown curat, lizibil și bine structurat "
        "(poți folosi **bold**, *italic*, `cod inline`, liste `-` sau `1.`, `==evidențiere==`, subtitluri dacă textul are secțiuni). "
        "PĂSTREAZĂ EXACT același sens și aceleași informații fără să inventezi fapte noi sau să elimini informații importante. "
        "Dacă field='title' sau textul este un titlu scurt, păstrează-l pe un singur rând, concis."
    )
    prompt = f"Field: {req.field}\n\nText original de formatat în Markdown:\n{raw_text}"
    try:
        res: FormatMarkdownResult = await llm.generate_structured(
            prompt=prompt,
            system_instruction=sys_inst,
            response_model=FormatMarkdownResult,
            temperature=0.15,
        )
        return {"status": "ok", "formatted_text": (res.formatted_text or raw_text).strip()}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Eroare la formatarea AI: {str(e)}")


class BibliographyRequest(BaseModel):
    discipline_id: str
    bibliography: list[str]
    old_to_new_idx: dict[int, int] | None = None


@app.put("/api/discipline-bibliography")
def update_discipline_bibliography_route(req: BibliographyRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    if not store.editeaza_bibliografie(req.discipline_id, req.bibliography, req.old_to_new_idx):
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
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
        keywords=req.keywords,
        color=req.color,
        emoji=req.emoji,
        initials=req.initials,
    ):
        raise HTTPException(status_code=400, detail="Disciplină inexistentă sau date invalide")
    return {"status": "ok"}


@app.delete("/api/discipline/{did:path}")
def delete_discipline_route(did: str):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    if not store.sterge_disciplina(did):
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
    return {"status": "ok"}


class ManualDisciplineRequest(BaseModel):
    title: str
    initials: str = ""
    program: str = "licenta"
    year: int = 1
    semester: int = 1
    summary: str = ""
    color: str = ""


@app.post("/api/disciplines/manual")
def create_manual_discipline(req: ManualDisciplineRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    try:
        d = store.adauga_disciplina_manuala(
            title=req.title,
            initials=req.initials,
            program=req.program,
            year=req.year,
            semester=req.semester,
            summary=req.summary,
            color=req.color,
        )
        return {"status": "ok", "discipline": d.to_dict()}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


class ManualItemRequest(BaseModel):
    discipline_id: str
    kind: str
    title: str
    description: str = ""


@app.post("/api/discipline-items/manual")
def create_manual_item(req: ManualItemRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    try:
        it = store.adauga_activitate_manuala(
            did=req.discipline_id,
            kind=req.kind,
            title=req.title,
            description=req.description,
        )
        return {"status": "ok", "item": {"key": it.key, "kind": it.kind, "text": it.text}}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


class DeleteItemRequest(BaseModel):
    discipline_id: str
    key: str


@app.post("/api/discipline-items/delete")
def delete_manual_item(req: DeleteItemRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    if not store.sterge_activitate(req.discipline_id, req.key):
        raise HTTPException(status_code=404, detail="Activitate inexistentă")
    return {"status": "ok"}


class ManualTopicRequest(BaseModel):
    discipline_id: str
    title: str
    summary: str = ""
    source_ref: str = ""


@app.post("/api/topics/manual")
def create_manual_topic(req: ManualTopicRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    try:
        t = store.adauga_tematica_manuala(
            did=req.discipline_id,
            title=req.title,
            summary=req.summary,
            source_ref=req.source_ref,
        )
        return {"status": "ok", "topic": t}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


class NodeTagsRequest(BaseModel):
    tags: List[str] = []
    categories: List[Dict[str, Any]] = []


@app.put("/api/node-tags/{nid:path}")
def update_node_tags(nid: str, req: NodeTagsRequest):
    """Salvează tagurile manuale și categoriile de taguri cu subtitlu pentru un nod."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    saved = store.set_node_tags(nid, req.tags, req.categories)
    return {"status": "ok", "custom_tags": saved}


class AppCatalogRequest(BaseModel):
    apps: List[Dict[str, Any]] = []


class NodeAppsRequest(BaseModel):
    apps: List[str] = []
    categories: List[Dict[str, Any]] = []


@app.get("/api/apps-catalog")
def get_apps_catalog():
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    return {"apps": store.get_app_catalog()}


@app.put("/api/apps-catalog")
def update_apps_catalog(req: AppCatalogRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    saved = store.set_app_catalog(req.apps)
    return {"status": "ok", "apps": saved}


@app.put("/api/node-apps/{nid:path}")
def update_node_apps(nid: str, req: NodeAppsRequest):
    """Salvează programele/aplicațiile asociate și categoriile lor pentru un nod."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    saved = store.set_node_apps(nid, req.apps, req.categories)
    return {"status": "ok", "custom_apps": saved}


class HardwareCatalogRequest(BaseModel):
    hardware: List[Dict[str, Any]] = []


class NodeHardwareRequest(BaseModel):
    hardware: List[str] = []
    categories: List[Dict[str, Any]] = []


@app.get("/api/hardware-catalog")
def get_hardware_catalog_route():
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    return {"hardware": store.get_hardware_catalog()}


@app.put("/api/hardware-catalog")
def update_hardware_catalog_route(req: HardwareCatalogRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    saved = store.set_hardware_catalog(req.hardware)
    return {"status": "ok", "hardware": saved}


@app.put("/api/node-hardware/{nid:path}")
def update_node_hardware_route(nid: str, req: NodeHardwareRequest):
    """Salvează echipamentele hardware asociate și categoriile lor pentru un nod."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    saved = store.set_node_hardware(nid, req.hardware, req.categories)
    return {"status": "ok", "custom_hardware": saved}


class NodeEmojiRequest(BaseModel):
    emoji: str = ""


@app.put("/api/node-emoji/{nid:path}")
def update_node_emoji(nid: str, req: NodeEmojiRequest):
    """Salvează emoji-ul personalizat pentru orice nod (disciplină, curs, tematică)."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    saved = store.set_node_emoji(nid, req.emoji)
    return {"status": "ok", "emoji": saved}


class NodeNotesRequest(BaseModel):
    notes: str = ""


@app.put("/api/node-notes/{nid:path}")
def update_node_notes(nid: str, req: NodeNotesRequest):
    """Salvează observațiile utilizatorului (Markdown) pentru orice nod."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    saved = store.set_node_notes(nid, req.notes)
    return {"status": "ok", "user_notes": saved}


class NodeBannerRequest(BaseModel):
    banner: str = ""


@app.put("/api/node-banner/{nid:path}")
def update_node_banner(nid: str, req: NodeBannerRequest):
    """Salvează bannerul/fundalul reprezentativ pentru orice nod."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    saved = store.set_node_banner(nid, req.banner)
    return {"status": "ok", "banner": saved}


class TabPrefsRequest(BaseModel):
    order: List[str] = []
    hidden: List[str] = []


@app.put("/api/tab-prefs/{kind}")
def update_tab_prefs(kind: str, req: TabPrefsRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    saved = store.set_tab_prefs(kind, req.order, req.hidden)
    return {"status": "ok", "tab_prefs": saved}


class GanttPrefsRequest(BaseModel):
    workingDays: List[int] | None = None
    holidays: List[str] | None = None
    hoursPerDay: float | None = None
    startHour: str | None = None
    startDate: str | None = None
    dayWidth: float | None = None


@app.get("/api/gantt-prefs")
def get_gantt_prefs_route():
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    return {"gantt_prefs": store.get_gantt_prefs()}


@app.put("/api/gantt-prefs")
def update_gantt_prefs_route(req: GanttPrefsRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    payload = {k: v for k, v in req.model_dump().items() if v is not None}
    saved = store.set_gantt_prefs(payload)
    return {"status": "ok", "gantt_prefs": saved}


class CanvasCreateRequest(BaseModel):
    name: str
    kind: str = "disciplines"


class CanvasSaveRequest(BaseModel):
    name: str | None = None
    node_ids: List[str] | None = None
    positions: Dict[str, List[float]] | None = None
    edges: List[Dict[str, Any]] | None = None
    notes: List[Dict[str, Any]] | None = None
    groups: List[Dict[str, Any]] | None = None


@app.get("/api/canvases")
def list_canvases_route():
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    return {"canvases": store.list_canvases()}


@app.post("/api/canvases")
def create_canvas_route(req: CanvasCreateRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    c = store.create_canvas(req.name, req.kind)
    return {"status": "ok", "canvas": c}


@app.put("/api/canvases/{cid}")
def save_canvas_route(cid: str, req: CanvasSaveRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    payload = {k: v for k, v in req.model_dump().items() if v is not None}
    c = store.save_canvas(cid, payload)
    if not c:
        raise HTTPException(status_code=404, detail="Canvas inexistent")
    return {"status": "ok", "canvas": c}


@app.delete("/api/canvases/{cid}")
def delete_canvas_route(cid: str):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    if not store.delete_canvas(cid):
        raise HTTPException(status_code=404, detail="Canvas inexistent")
    return {"status": "ok"}


@app.post("/api/history/undo")
def history_undo():
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    ok = store.undo()
    return {
        "status": "ok" if ok else "empty",
        "can_undo": len(store._undo_stack) > 0,
        "can_redo": len(store._redo_stack) > 0,
    }


@app.post("/api/history/redo")
def history_redo():
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    ok = store.redo()
    return {
        "status": "ok" if ok else "empty",
        "can_undo": len(store._undo_stack) > 0,
        "can_redo": len(store._redo_stack) > 0,
    }


class MapNoteRequest(BaseModel):
    id: str = ""
    kind: str = "disciplines"
    x: float = 100.0
    y: float = 100.0
    w: float = 240.0
    h: float = 220.0
    text: str = ""
    color: str = "#fde68a"


@app.post("/api/map-notes")
def save_map_note(req: MapNoteRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    saved = store.upsert_map_note(req.kind, req.model_dump())
    return {"status": "ok", "note": saved}


@app.delete("/api/map-notes/{kind}/{note_id}")
def delete_map_note(kind: str, note_id: str):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    ok = store.delete_map_note(kind, note_id)
    return {"status": "ok" if ok else "not_found"}


class MapGroupRequest(BaseModel):
    id: str = ""
    kind: str = "disciplines"
    x: float = 100.0
    y: float = 100.0
    w: float = 420.0
    h: float = 280.0
    title: str = "Grup nou"
    color: str = "#3b82f6"


@app.post("/api/map-groups")
def save_map_group(req: MapGroupRequest):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    saved = store.upsert_map_group(req.kind, req.model_dump())
    return {"status": "ok", "group": saved}


@app.delete("/api/map-groups/{kind}/{group_id}")
def delete_map_group(kind: str, group_id: str):
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    ok = store.delete_map_group(kind, group_id)
    return {"status": "ok" if ok else "not_found"}


class EdgeRequest(BaseModel):
    kind: str          # "disciplines" | "topics"
    src: str = ""      # precondiția
    dst: str = ""      # tematica/disciplina dependentă
    id: str = ""       # pentru eliminare
    dashed: bool = False


@app.post("/api/edges/add")
def add_manual_edge(req: EdgeRequest):
    """Adaugă manual o conexiune (precondiție) între două noduri."""
    if not store:
        raise HTTPException(status_code=500, detail="Store indisponibil")
    kind_single = {"disciplines": "discipline", "courses": "course", "topics": "topic"}.get(req.kind, "topic")
    eid, motiv = store.adauga_conexiune(kind_single, req.src, req.dst, dashed=req.dashed)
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
    kind_single = {"disciplines": "discipline", "courses": "course", "topics": "topic"}.get(kind, "topic")
    edge_pairs = store.edge_pairs(kind_single)
    if kind == "courses" and store:
        all_saved_edges = store.state.get("edges", {})
        existing = set(edge_pairs)
        for d in store.disciplines.values():
            ordered_items = _interleave_discipline_items(d)
            for a, b in zip(ordered_items, ordered_items[1:]):
                src, dst = f"{d.id}::{a.key}", f"{d.id}::{b.key}"
                eid = store.edge_id("course", src, dst)
                saved_e = all_saved_edges.get(eid)
                if not (saved_e and saved_e.get("status") == "rejected") and (src, dst) not in existing:
                    edge_pairs.append((src, dst))
                    existing.add((src, dst))
    anc = list(ancestors(nid, edge_pairs))
    desc = list(descendants(nid, edge_pairs))
    return {"id": nid, "ancestors": anc, "descendants": desc}


class StartAgentsRequest(BaseModel):
    budget_minutes: Optional[float] = None
    selected_disciplines: Optional[List[str]] = None


@app.post("/api/agents/start")
async def start_agents(req: StartAgentsRequest):
    if not orchestrator or not store:
        raise HTTPException(status_code=500, detail="Orchestrator indisponibil")
    if req.selected_disciplines is not None:
        store.set_selected_disciplines(req.selected_disciplines)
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
async def resume_agents(req: Optional[StartAgentsRequest] = None):
    if not orchestrator or not store:
        raise HTTPException(status_code=500, detail="Orchestrator indisponibil")
    if req and req.selected_disciplines is not None:
        store.set_selected_disciplines(req.selected_disciplines)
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
    kind: str = "topics"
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

    # Dacă suntem în harta de materii și utilizatorul apasă Secvențiator, generăm/actualizăm conexiunile dintre TOATE materiile
    if req.kind == "disciplines" and agent_name in ("sequencer", "all"):
        try:
            res = await orchestrator.reconsider_agent(agent_name, [], custom_instruction=req.custom_instruction, kind="disciplines")
            store.save()
            return {
                "status": "ok",
                "agent": agent_name,
                "topics_count": len(store.disciplines),
                "details": res,
            }
        except Exception as e:
            print(f"[EROARE] reconsider_agent disciplines ({agent_name}): {e}")
            raise HTTPException(status_code=500, detail=f"Eroare la reconsiderare ({agent_name}): {str(e)}")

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
    with_topics = store.disciplines_with_topics()
    selected_ids = store.effective_ui_selected_disciplines()
    return {
        "is_running": orchestrator.is_running,
        "run": store.state.get("run", {}),
        "pace": orchestrator.pace_info,
        "progress": store.progress,
        "disciplines_with_topics": sorted(with_topics),
        "selected_disciplines": selected_ids,
        "counts": {
            "total_disciplines": len(store.disciplines),
            "extracted_disciplines": len(with_topics),
            "selected_disciplines": len(selected_ids),
            "selected_extracted_disciplines": sum(1 for did in selected_ids if did in with_topics),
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
    global store, colors_cache
    cur = load_settings()
    old_data_dir = str(cur.get("data_dir") or "").strip()
    new = apply_update(cur, update)
    saved = save_settings(new)
    new_data_dir = str(saved.get("data_dir") or "").strip()
    if new_data_dir != old_data_dir:
        ensure_data_structure(get_data_root())
        if store:
            store.path = get_app_data_dir() / "state.json"
            if store.path.exists():
                store.load()
            discs = load_corpus()
            colors_cache = discipline_colors(discs)
            store.disciplines = {d.id: d for d in discs}
            store._titluri_originale = {d.id: d.title for d in discs}
            store.aplica_editari_discipline()
            store.sync_explicit_discipline_edges()
            store._touch("data_dir_changed")
    return masked(saved)


class StudyPeriodRequest(BaseModel):
    program: str = "licenta"
    year: int = 1
    semester: int | None = 1


@app.post("/api/curriculum-structure/period")
def add_curriculum_period_route(req: StudyPeriodRequest):
    st = add_study_period(req.program, req.year, req.semester or 1)
    return {"status": "ok", "study_structure": st}


@app.delete("/api/curriculum-structure/period")
def remove_curriculum_period_route(program: str, year: int, semester: int | None = None):
    st = remove_study_period(program, year, semester)
    return {"status": "ok", "study_structure": st}


@app.post("/api/settings/browse-data-dir")
def browse_data_dir_route():
    """Deschide dialogul nativ Windows Explorer pentru a alege folderul de date al aplicației."""
    try:
        import tkinter as tk
        from tkinter import filedialog
        root = tk.Tk()
        root.withdraw()
        root.attributes("-topmost", True)
        cur_dir = str(get_data_root())
        chosen = filedialog.askdirectory(
            title="Alege folderul pentru datele aplicației",
            initialdir=cur_dir if os.path.isdir(cur_dir) else str(Path.home()),
        )
        root.destroy()
        if not chosen:
            return {"status": "cancelled"}
        return {"status": "selected", "path": str(Path(chosen).resolve())}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Eroare dialog selectare folder: {e}")


@app.post("/api/settings/open-data-dir")
def open_data_dir_route():
    """Deschide folderul de date configurat în Windows Explorer."""
    import subprocess
    import sys
    target = ensure_data_structure(get_data_root())
    try:
        if sys.platform == "win32":
            os.startfile(str(target))
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(target)])
        else:
            subprocess.Popen(["xdg-open", str(target)])
        return {"status": "opened", "path": str(target)}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Nu s-a putut deschide folderul: {e}")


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
        prev_selected = store.effective_ui_selected_disciplines()
        store.disciplines = {d.id: d for d in discs}
        store._titluri_originale = {d.id: d.title for d in discs}
        store.aplica_editari_discipline()
        # Materiile nou extrase din PDF pornesc neselectate (nu se propun automat pentru generarea tematicilor)
        store.set_selected_disciplines([did for did in prev_selected if did in store.disciplines])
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
    ensure_data_structure()
    pdf_dir = get_fise_dir()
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


@app.post("/api/open-discipline-pdf/{did:path}")
def open_discipline_pdf(did: str):
    """Deschide fișa de disciplină originală (PDF) în vizualizatorul implicit al sistemului."""
    import subprocess
    import sys
    candidate = _find_discipline_pdf(did)
    if not candidate:
        raise HTTPException(status_code=404, detail=f"Fișa PDF originală nu a fost găsită pentru: {did}")

    try:
        if sys.platform == "win32":
            os.startfile(str(candidate))
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(candidate)])
        else:
            subprocess.Popen(["xdg-open", str(candidate)])
        return {"status": "opened", "path": str(candidate)}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Nu s-a putut deschide fișa PDF: {e}")


class DisciplinePdfUploadRequest(BaseModel):
    filename: str = ""
    content_base64: str


@app.post("/api/discipline-pdf/{did:path}")
def upload_discipline_pdf(did: str, req: DisciplinePdfUploadRequest):
    """Adaugă sau înlocuiește fișa PDF pentru o disciplină."""
    import base64
    if not store or did not in store.disciplines:
        raise HTTPException(status_code=404, detail="Disciplină inexistentă")
    pdf_dir = get_fise_dir().resolve()
    target = (pdf_dir / f"{did}.pdf").resolve()
    if pdf_dir not in target.parents:
        raise HTTPException(status_code=400, detail="Cale disciplină invalidă")
    raw_b64 = (req.content_base64 or "").strip()
    if "," in raw_b64 and raw_b64.startswith("data:"):
        raw_b64 = raw_b64.split(",", 1)[1]
    try:
        pdf_bytes = base64.b64decode(raw_b64)
    except Exception:
        raise HTTPException(status_code=400, detail="Fișier PDF invalid (base64)")
    if not pdf_bytes.startswith(b"%PDF"):
        raise HTTPException(status_code=400, detail="Fișierul selectat nu pare a fi un PDF valid")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(pdf_bytes)
    store._touch("discipline_pdf_updated", discipline=did)
    return {"status": "ok", "has_pdf": True, "path": str(target)}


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
            theme = load_settings().get("theme", "dark")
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
