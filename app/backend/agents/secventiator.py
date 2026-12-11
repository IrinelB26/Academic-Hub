"""
sequencer.py - Agent 2: Înlanțuie disciplinele (Faza A) și tematicile atomice (Faza B)
în ordinea logică a învățării, respectând precondițiile conceptuale.
"""

from __future__ import annotations

import asyncio
import logging
from typing import List, Optional
from pydantic import BaseModel, Field

from .baza import AgentBaza, BaseAgent
from .llm import BaseLLM
from ..depozit import Depozit, GraphStore
from ..curricula import Discipline

logger = logging.getLogger("arbore.sequencer")


class ProposedEdge(BaseModel):
    src_id: str = Field(description="ID-ul nodului sursă (precondiția necesară mai întâi)")
    dst_id: str = Field(description="ID-ul nodului destinație (care depinde de sursă)")
    reason: str = Field(description="Explicația logică clară a dependenței dintre cele două concepte")
    confidence: float = Field(default=0.85, description="Nivelul de încredere (0.0 - 1.0)")


class DisciplineEdgesResult(BaseModel):
    edges: List[ProposedEdge] = Field(description="Lista de muchii de precondiție între discipline")


class TopicEdgesResult(BaseModel):
    edges: List[ProposedEdge] = Field(description="Lista de muchii de precondiție între tematici")


class SequencerReconsideredEdge(BaseModel):
    src_id: str = Field(description="ID tematică precondiție (se învață prima)")
    dst_id: str = Field(description="ID tematică dependentă (se învață după)")
    reason: str = Field(description="Motivația pedagogică a ordinii de învățare")
    confidence: float = Field(default=0.9, description="Grad de încredere (0.0-1.0)")


class SequencerReconsiderResult(BaseModel):
    edges_to_add: List[SequencerReconsideredEdge] = Field(default_factory=list, description="Muchiile logice de precondiție recomandate")
    edges_to_remove: List[str] = Field(default_factory=list, description="ID-urile muchiilor existente eronate sau redundante ce trebuie eliminate")
    explanation: str = Field(default="", description="Justificarea noii structuri logice a ordinii de învățare")


DISC_SYSTEM_PROMPT = """Ești un arhitect curricular universitar.
Sarcina ta este să stabilești ordinea logică de predare între DISCIPLINE universitare.
Reguli:
1. 'src_id' este disciplina care trebuie învățată ÎNAINTE de 'dst_id'.
2. Folosește câmpul 'preconditii' menționat în fișă, dar și logica fundamentală a științei calculatoarelor (ex: Programarea calculatoarelor înaintea Structurilor de Date; Structurile de Date înaintea Proiectării Algoritmilor; Matematica/Algebra înaintea Criptografiei).
3. Ordinea logică de predare are PRIORITATE peste an și semestru!
4. Nu propune muchii redundante sau evidente în buclă. Fără cicluri!
"""

TOPIC_SYSTEM_PROMPT = """Ești un pedagog de top specializat în hărți de cunoștințe (knowledge graphs).
Sarcina ta este să stabilești relațiile de PRECONDIȚIE între TEMATICI de învățare, atât în interiorul aceleiași discipline, cât și ÎNTRE discipline diferite.
Reguli esențiale:
1. 'src_id' este tematica care TREBUIE ÎNVĂȚATĂ ÎNAINTE de 'dst_id'. (src_id -> dst_id).
2. Organizează tematicile în ordinea LOGICĂ a învățării, FĂRĂ SĂ CONTEZE anul și semestrul sau ordinea în care au fost adăugate disciplinele!
3. ATENȚIE LA CONECTAREA BIDIRECȚIONALĂ ÎNTRE DISCIPLINE:
   - Dacă o disciplină fundamentală/precondiție (ex: Teoria Sistemelor - TS) este procesată DUPĂ ce o disciplină avansată (ex: Modele ale Inteligenței Artificiale - MIA) are deja tematici în graf, TREBUIE să creezi muchii unde 'src_id' este o tematică nouă din TS și 'dst_id' este o tematică existentă din MIA care depinde de conceptul din TS!
   - Similar, dacă o tematică nouă are nevoie de o tematică existentă ca bază, creează muchia 'id_existent -> id_nou'.
4. Conectează doar dependențele directe și substanțiale, nu legături vagi.
5. Fără cicluri!
"""


class SequencerAgent(BaseAgent):
    def __init__(self, store: GraphStore, llm: BaseLLM):
        super().__init__("sequencer", store, llm)
        self.busy = False

    def _disc_label(self, did: str) -> str:
        d = self.store.disciplines.get(did)
        if not d:
            return did
        prog = "Master" if d.program == "master" else "Licență"
        return f"{d.initials} ({d.title}, {prog} An {d.year} Sem {d.semester})"

    def _topic_disc_tag(self, t: dict) -> str:
        discs = t.get("disciplines") or []
        labels = []
        for did in discs:
            d = self.store.disciplines.get(did)
            labels.append(f"{d.initials}: {d.title}" if d else did)
        return ", ".join(labels) if labels else "Nespecificat"

    async def run(self, stop_event: asyncio.Event):
        self.is_running = True
        self.busy = False
        logger.info("SequencerAgent pornit.")

        # 0. Sincronizăm imediat precondițiile explicite din fișele disciplinelor (ex: TS -> MIA)
        self.store.sync_explicit_discipline_edges()
        phase_a_failed = False

        try:
            # Faza A + Faza B în buclă cooperativă
            while not stop_event.is_set():
                # Faza A: Înlănțuirea TUTUROR disciplinelor în harta de materii, indiferent dacă sunt selectate sau nu pentru tematici
                current_disc_ids = set(self.store.disciplines.keys())
                done_disc_ids = set(self.store.progress.get("phase_a_disciplines", []))
                missing_disc_ids = current_disc_ids - done_disc_ids
                needs_phase_a = not phase_a_failed and (
                    not self.store.progress.get("phase_a_done")
                    or bool(missing_disc_ids)
                    or (len(current_disc_ids) >= 2 and not self.store.edges("discipline"))
                )
                if needs_phase_a:
                    self.busy = True
                    try:
                        target_ids = missing_disc_ids if (self.store.progress.get("phase_a_done") and missing_disc_ids and self.store.edges("discipline")) else None
                        ok = await self._run_phase_a(target_ids=target_ids)
                        if ok:
                            self.store.progress["phase_a_disciplines"] = list(current_disc_ids)
                            self.store.set_phase_a_done()
                        else:
                            phase_a_failed = True
                    finally:
                        self.busy = False

                # 1. Procesăm mesaje sosite
                processed_msg = False
                while not self.inbox.empty():
                    try:
                        msg = self.inbox.get_nowait()
                        await self.handle_message(msg)
                        processed_msg = True
                    except asyncio.QueueEmpty:
                        break

                # 2. Căutăm tematici care nu au fost încă secvențiate, ordonate după topologia disciplinelor
                active_topics = self.store.active_topics()
                disc_order = self.store.discipline_order()
                unsequenced = [t for t in active_topics if t["id"] not in self.store.progress["sequenced"]]
                unsequenced.sort(key=lambda t: (disc_order.get(self.store.owner_of(t, disc_order), (999, 999, "")), t["id"]))

                did_work = False
                if unsequenced:
                    self.busy = True
                    batch_size = 12 if self.pace_level in ("fast", "triage") else 6
                    batch = unsequenced[:batch_size]
                    try:
                        await self._sequence_topics_batch(batch, active_topics)
                        self.store.mark("sequenced", [t["id"] for t in batch])
                        did_work = True
                    except Exception as e:
                        logger.error("Eroare la secvențierea tematicilor: %s", e)
                        self.send_message("all", "agent_error", f"Eroare secvențiere: {str(e)}")
                        break
                    finally:
                        self.busy = False
                else:
                    # 3. Verificăm dacă există perechi de discipline cu relație de precondiție (ex: TS -> MIA)
                    # ale căror tematici au fost generate în momente diferite și nu au fost încă conectate între ele
                    cross_done = set(self.store.progress.setdefault("cross_sequenced", []))
                    for d_edge in self.store.edges("discipline"):
                        if stop_event.is_set():
                            break
                        d_src, d_dst = d_edge["src"], d_edge["dst"]
                        pair_key = f"{d_src}>{d_dst}"
                        src_topics = [t for t in active_topics if d_src in t.get("disciplines", [])]
                        dst_topics = [t for t in active_topics if d_dst in t.get("disciplines", [])]
                        if not src_topics or not dst_topics:
                            continue

                        src_tids = {t["id"] for t in src_topics}
                        dst_tids = {t["id"] for t in dst_topics}
                        has_cross_edge = any(
                            (e["src"] in src_tids and e["dst"] in dst_tids)
                            for e in self.store.edges("topic")
                        )
                        if pair_key in cross_done and has_cross_edge:
                            continue

                        self.busy = True
                        try:
                            await self._sequence_cross_discipline(d_src, d_dst, src_topics, dst_topics)
                            self.store.mark("cross_sequenced", pair_key)
                            did_work = True
                        except Exception as e:
                            logger.error("Eroare la secvențierea inter-disciplinară %s -> %s: %s", d_src, d_dst, e)
                            self.send_message("all", "agent_error", f"Eroare conectare inter-disciplinară: {str(e)}")
                        finally:
                            self.busy = False
                        break

                if not did_work and not processed_msg:
                    self.busy = False
                    await asyncio.sleep(0.5)
                else:
                    await asyncio.sleep(0.05)
        finally:
            self.busy = False
            self.is_running = False
            logger.info("SequencerAgent oprit.")

    async def _run_phase_a(self, target_ids: set[str] | None = None) -> bool:
        """
        Faza A: Propunere de muchii între TOATE disciplinele extrase (doar în harta de materii),
        indiferent dacă au fost selectate sau nu pentru generarea tematicilor.
        """
        self.store.sync_explicit_discipline_edges()
        all_disciplines = sorted(self.store.disciplines.values(), key=lambda d: (d.sem_index, d.title))
        if len(all_disciplines) < 2:
            return True

        disciplines_to_analyze = (
            [d for d in all_disciplines if d.id in target_ids]
            if target_ids
            else all_disciplines
        )
        if not disciplines_to_analyze:
            return True

        chunk_size = 30
        all_ok = True
        for i in range(0, len(disciplines_to_analyze), chunk_size):
            chunk = disciplines_to_analyze[i : i + chunk_size]
            prompt = "DISCIPLINE DE ANALIZAT:\n" + "\n".join(
                f"- ID: {d.id} | Titlu: {d.title} ({d.initials}) | "
                f"{'Master' if d.program == 'master' else 'Licență'} An {d.year} Sem {d.semester} | "
                f"Precondiții fișă: {d.preconditii} | "
                f"Teme principale: {', '.join(it.text.split(' — ')[0] for it in d.items[:6])}"
                for d in chunk
            )
            prompt += "\n\nTOATE DISCIPLINELE DISPONIBILE (pentru referință destinație/sursă):\n"
            prompt += "\n".join(f"- {d.id} ({d.initials}: {d.title}, An {d.year} Sem {d.semester})" for d in all_disciplines)
            prompt += (
                "\n\nIdentifică toate dependențele logice și curriculare unde src_id este precondiție pentru dst_id "
                "(adică disciplina src_id trebuie parcursă ÎNAINTE de disciplina dst_id)."
            )

            try:
                res: DisciplineEdgesResult = await self.llm.generate_structured(
                    prompt=prompt,
                    system_instruction=DISC_SYSTEM_PROMPT + self.lang_instruction(),
                    response_model=DisciplineEdgesResult,
                    temperature=0.1,
                )
                added_edges = []
                for edge in res.edges:
                    eid, status = self.store.add_edge(
                        kind="discipline",
                        src=edge.src_id,
                        dst=edge.dst_id,
                        reason=edge.reason,
                        confidence=edge.confidence,
                        author="sequencer",
                        status="accepted",
                    )
                    if eid and status == "ok":
                        added_edges.append(eid)
                if added_edges:
                    self.send_message(
                        recipient="critic",
                        msg_type="discipline_edges_added",
                        text=(
                            f"Added {len(added_edges)} course prerequisite edges in Phase A."
                            if self.is_en else
                            f"Am adăugat {len(added_edges)} muchii de disciplină în Faza A."
                        ),
                        payload={"edge_ids": added_edges},
                    )
            except Exception as e:
                logger.error("Eroare la Faza A disciplină: %s", e)
                all_ok = False
        return all_ok

    async def _sequence_topics_batch(self, batch: list[dict], all_topics: list[dict]):
        """Faza B: Conectează bidirecțional tematicile din lot cu tematicile existente."""
        batch_ids = {t["id"] for t in batch}
        other_topics = [t for t in all_topics if t["id"] not in batch_ids]

        # Identificăm disciplinele lotului curent și disciplinele aflate în relație directă de precondiție
        batch_discs = {d for t in batch for d in t.get("disciplines", [])}
        disc_edges = self.store.edges("discipline")
        related_discs = set()
        for de in disc_edges:
            if de["src"] in batch_discs:
                related_discs.add(de["dst"])
            if de["dst"] in batch_discs:
                related_discs.add(de["src"])

        # Prioritizăm în lista de candidați:
        # 1) tematicile din disciplinele direct conectate (precondiții sau dependente, ex: MIA pentru TS)
        # 2) tematicile deja existente din aceeași disciplină cu lotul curent
        # 3) restul tematicilor
        priority_related = [
            t for t in other_topics
            if any(d in related_discs for d in t.get("disciplines", []))
        ]
        priority_same = [
            t for t in other_topics
            if t not in priority_related and any(d in batch_discs for d in t.get("disciplines", []))
        ]
        remaining = [
            t for t in other_topics
            if t not in priority_related and t not in priority_same
        ]
        selected_candidates = (priority_related + priority_same + remaining[-25:])[:65]

        batch_desc = "\n".join(
            f"- ID: {t['id']} | Disciplină: [{self._topic_disc_tag(t)}] | Titlu: {t['title']} | Rezumat: {t['summary']}"
            for t in batch
        )

        candidates_desc = "\n".join(
            f"- ID: {t['id']} | Disciplină: [{self._topic_disc_tag(t)}] | Titlu: {t['title']} | Rezumat: {t['summary']}"
            for t in selected_candidates
        )

        disc_rels_desc = "\n".join(
            f"- {self._disc_label(de['src'])} este PRECONDIȚIE pentru {self._disc_label(de['dst'])}"
            for de in disc_edges
        ) or "Nu există relații explicite între discipline."

        batch_dids = set()
        batch_tids = set()
        for t in batch + selected_candidates:
            batch_tids.add(t["id"])
            batch_dids.update(t.get("disciplines") or [])
        resources_ctx = self.store.build_agents_resources_context(
            batch_dids,
            batch_tids,
            include_file_excerpts=False,
            max_total_chars=4500,
        )

        prompt = f"""RELAȚII DE PRECONDIȚIE ÎNTRE DISCIPLINE:
{disc_rels_desc}

TEMATICI DIN LOTUL CURENT DE ÎNLĂNȚUIT:
{batch_desc}

CELELALTE TEMATICI EXISTENTE ÎN GRAF:
{candidates_desc or 'Nu există alte tematici în graf.'}

RESURSE, FIȘIERE ȘI LINKURI DISPONIBILE:
{resources_ctx or 'Nicio resursă suplimentară.'}

Stabilește muchiile de precondiție (src_id -> dst_id, unde src_id trebuie învățat ÎNAINTE de dst_id) verificând TOATE cele 3 direcții:
1. Dinspre tematicile existente spre lotul curent (id_existent -> id_lot_curent): ce tematici existente sunt precondiții necesare înaintea tematicilor din lotul curent.
2. Dinspre lotul curent spre tematicile existente (id_lot_curent -> id_existent): OBLIGATORIU dacă lotul curent aparține unei discipline precondiție (ex: Teoria Sistemelor) adăugate după o disciplină avansată (ex: Modele ale Inteligenței Artificiale) — conectează tematicile din lotul curent care reprezintă baza teoretică/precondiția pentru tematicile existente!
3. În interiorul lotului curent (id_lot_curent_1 -> id_lot_curent_2): dependențe directe între tematicile din lotul curent."""

        user_feedback = self.store.get_user_feedback_prompt()
        if user_feedback:
            prompt += f"\n\n{user_feedback}"

        res: TopicEdgesResult = await self.llm.generate_structured(
            prompt=prompt,
            system_instruction=TOPIC_SYSTEM_PROMPT + self.lang_instruction(),
            response_model=TopicEdgesResult,
            temperature=0.2,
        )

        proposed_eids = []
        for edge in res.edges:
            eid, stat = self.store.add_edge(
                kind="topic",
                src=edge.src_id,
                dst=edge.dst_id,
                reason=edge.reason,
                confidence=edge.confidence,
                author="sequencer",
                status="proposed",
            )
            if eid and stat == "ok":
                proposed_eids.append(eid)

        if proposed_eids:
            self.send_message(
                recipient="critic",
                msg_type="edges_proposed",
                text=(
                    f"Proposed {len(proposed_eids)} new topic edges for review."
                    if self.is_en else
                    f"Am propus {len(proposed_eids)} muchii noi între tematici pentru revizuire."
                ),
                payload={"edge_ids": proposed_eids},
            )

    async def _sequence_cross_discipline(
        self,
        src_disc_id: str,
        dst_disc_id: str,
        src_topics: list[dict],
        dst_topics: list[dict],
    ):
        """
        Conectează tematicile unei discipline precondiție (src_disc_id, ex: TS)
        cu tematicile disciplinei dependente (dst_disc_id, ex: MIA), chiar și atunci
        când disciplina dependentă a fost generată prima.
        """
        src_d = self.store.disciplines.get(src_disc_id)
        dst_d = self.store.disciplines.get(dst_disc_id)
        src_label = f"{src_d.title} ({src_d.initials})" if src_d else src_disc_id
        dst_label = f"{dst_d.title} ({dst_d.initials})" if dst_d else dst_disc_id

        src_desc = "\n".join(
            f"- ID: {t['id']} | Titlu: {t['title']} | Rezumat: {t['summary']}"
            for t in src_topics
        )
        dst_desc = "\n".join(
            f"- ID: {t['id']} | Titlu: {t['title']} | Rezumat: {t['summary']}"
            for t in dst_topics
        )

        prompt = f"""CONECTARE INTER-DISCIPLINARĂ OBLIGATORIE:
Disciplina „{src_label}” este PRECONDIȚIE pentru disciplina „{dst_label}”.

TEMATICI DIN DISCIPLINA PRECONDIȚIE ({src_label}) — posibile noduri sursă (src_id):
{src_desc}

TEMATICI DIN DISCIPLINA DEPENDENTĂ ({dst_label}) — posibile noduri destinație (dst_id):
{dst_desc}

Identifică punțile conceptuale directe (muchii src_id -> dst_id) prin care conceptele din „{src_label}” fundamentează și sunt precondiții pentru tematicile din „{dst_label}” (de exemplu: sisteme dinamice, spațiul stărilor, funcții de transfer, stabilitate, reglare automată / regulatoare, identificarea proceselor -> modelarea proceselor senzorial-motorii/perceptuale pentru control, sisteme de inferență și control fuzzy/neuro-fuzzy, sisteme cognitive și autonome).
Propune între 4 și 12 muchii inter-disciplinare bine justificate (src_id din {src_d.initials if src_d else 'sursă'} -> dst_id din {dst_d.initials if dst_d else 'destinație'})."""

        user_feedback = self.store.get_user_feedback_prompt()
        if user_feedback:
            prompt += f"\n\n{user_feedback}"

        res: TopicEdgesResult = await self.llm.generate_structured(
            prompt=prompt,
            system_instruction=TOPIC_SYSTEM_PROMPT + self.lang_instruction(),
            response_model=TopicEdgesResult,
            temperature=0.2,
        )

        proposed_eids = []
        for edge in res.edges:
            eid, stat = self.store.add_edge(
                kind="topic",
                src=edge.src_id,
                dst=edge.dst_id,
                reason=edge.reason,
                confidence=edge.confidence,
                author="sequencer",
                status="proposed",
            )
            if eid and stat == "ok":
                proposed_eids.append(eid)

        if proposed_eids:
            self.send_message(
                recipient="critic",
                msg_type="edges_proposed",
                text=(
                    f"Connected {len(proposed_eids)} cross-course bridges between "
                    f"{src_d.initials if src_d else src_disc_id} and {dst_d.initials if dst_d else dst_disc_id}."
                    if self.is_en else
                    f"Am conectat {len(proposed_eids)} punți inter-disciplinare între "
                    f"{src_d.initials if src_d else src_disc_id} și {dst_d.initials if dst_d else dst_disc_id}."
                ),
                payload={"edge_ids": proposed_eids},
            )

    async def handle_message(self, msg: dict):
        mtype = msg.get("type")
        payload = msg.get("payload", {})

        if mtype == "critique":
            # Criticul a trimis un verdict/contra-argument despre o muchie
            edge_id = payload.get("edge_id")
            action = payload.get("action")  # accept | reject | reverse | contest
            critic_reason = payload.get("reason", "")

            edge = self.store.state["edges"].get(edge_id)
            if not edge:
                return

            if action == "reject":
                # Secvențiatorul poate accepta eliminarea sau poate contra-argumenta dacă e la runda 0
                if edge["round"] < 1:
                    # Acceptă retragerea
                    self.store.set_edge_status(edge_id, "rejected", author="sequencer", text=f"Acceptat refuzul criticului: {critic_reason}")
                else:
                    # S-a dezbătut deja -> devine disputed
                    self.store.set_edge_status(edge_id, "disputed", author="orchestrator", text=f"Dispută nerezolvată: {critic_reason}")

            elif action == "reverse":
                # Inversează muchia
                self.store.reverse_edge(edge_id, author="sequencer", text=f"Acceptat inversarea de la critic: {critic_reason}")

    async def reconsider_connections(self, topic_ids: list[str], custom_instruction: str = "") -> dict:
        """
        Regândește conexiunile și ordinea logică de învățare între tematicile vizibile pe ecran.
        Aplică de asemenea instrucțiunile specifice ale utilizatorului (dacă există).
        """
        active_map = {t["id"]: t for t in self.store.active_topics()}
        target_topics = [active_map[tid] for tid in topic_ids if tid in active_map]
        if len(target_topics) < 2:
            return {"added": 0, "removed": 0, "explanation": "Sunt necesare cel puțin 2 tematici pentru stabilirea conexiunilor."}

        target_ids = {t["id"] for t in target_topics}
        existing_edges = [
            e for e in self.store.edges("topic")
            if e["src"] in target_ids and e["dst"] in target_ids
        ]

        topics_text = "\n".join(
            f"- ID: {t['id']} | Materie: {', '.join(t.get('disciplines') or [])} | Titlu: {t['title']} | Descriere: {t.get('summary', '')[:90]}"
            for t in target_topics
        )

        edges_text = "\n".join(
            f"- Edge ID: {e['id']} | {e['src']} -> {e['dst']} | Motiv: {e.get('reason', '')} | Status: {e['status']}"
            for e in existing_edges
        ) if existing_edges else "Nu există conexiuni curente între aceste tematici."

        sys_prompt = (
            "Ești un pedagog universitar de top și arhitect curricular în știința calculatoarelor.\n"
            "Sarcina ta este să REGÂNDEȘTI CONEXIUNILE ȘI ORDINEA LOGICĂ DE ÎNVĂȚARE între tematicile vizibile pe ecran.\n\n"
            "Reguli esențiale:\n"
            "1. 'src_id -> dst_id' înseamnă că 'src_id' este un concept de bază / precondiție care TREBUIE ÎNVĂȚAT ÎNAINTE de 'dst_id'.\n"
            "2. Regândește ordinea de învățare naturală: concepte fundamentale/matematice/de bază mai întâi, "
            "concepte avansate/aplicate ulterior.\n"
            "3. Conectează atât tematicile din aceeași materie, cât și legăturile inter-disciplinare dintre materii fundamentale și avansate.\n"
            "4. Dacă o conexiune existentă este greșită, redundantă sau forțată, include ID-ul ei în `edges_to_remove`.\n"
            "5. Adaugă în `edges_to_add` legăturile de precondiție esențiale care lipsesc.\n"
            "6. FĂRĂ CICLURI (graful trebuie să rămână un DAG strict aciclic)!"
        )

        user_feedback = self.store.get_user_feedback_prompt()
        if custom_instruction:
            user_feedback = f"\n\nINSTRUCȚIUNE PRIORITARĂ DE LA UTILIZATOR PENTRU ACEASTĂ ETAPĂ:\n„{custom_instruction}”\n" + user_feedback

        user_prompt = (
            f"TEMATICI DE PE ECRAN:\n{topics_text}\n\n"
            f"CONEXIUNI EXISTENTE:\n{edges_text}\n"
            f"{user_feedback}\n"
            "Regândește conexiunile și ordinea logică de învățare pentru aceste tematici conform regulilor și indicațiilor utilizatorului."
        )

        res: SequencerReconsiderResult = await self.llm.generate_structured(
            prompt=user_prompt,
            system_instruction=sys_prompt + self.lang_instruction(),
            response_model=SequencerReconsiderResult,
            temperature=0.1,
        )

        removed_count = 0
        for eid in res.edges_to_remove:
            if eid in self.store.state["edges"]:
                self.store.set_edge_status(
                    eid, "rejected", author="sequencer",
                    text="Removed during learning-order reconsideration" if self.is_en else "Eliminată la reconsiderarea ordinii de învățare"
                )
                removed_count += 1

        added_count = 0
        for ne in res.edges_to_add:
            if ne.src_id in target_ids and ne.dst_id in target_ids and ne.src_id != ne.dst_id:
                eid, st = self.store.add_edge(
                    kind="topic",
                    src=ne.src_id,
                    dst=ne.dst_id,
                    reason=ne.reason,
                    confidence=ne.confidence,
                    author="sequencer",
                    status="accepted",
                )
                if st == "ok":
                    added_count += 1

        self.send_message(
            "all", "sequencer_reconsider_done",
            (
                f"Sequencer reconsidered learning order: +{added_count} edges created, -{removed_count} edges removed."
                if self.is_en else
                f"Secvențiatorul a regândit ordinea de învățare: +{added_count} muchii create, -{removed_count} muchii eliminate."
            )
        )
        return {"added": added_count, "removed": removed_count, "explanation": res.explanation}

    async def reconsider_discipline_connections(self, custom_instruction: str = "") -> dict:
        """
        Regândește și completează conexiunile dintre TOATE materiile în harta de materii,
        indiferent dacă au fost selectate sau nu pentru generarea tematicilor.
        """
        before_count = len(self.store.edges("discipline"))
        ok = await self._run_phase_a(target_ids=None)
        if ok:
            self.store.progress["phase_a_disciplines"] = list(self.store.disciplines.keys())
            self.store.set_phase_a_done()
        after_count = len(self.store.edges("discipline"))
        added = max(0, after_count - before_count)
        self.send_message(
            "all", "sequencer_reconsider_done",
            (
                f"Sequencer analyzed course map connections ({after_count} active connections, +{added} new)."
                if self.is_en else
                f"Secvențiatorul a analizat conexiunile din harta de materii ({after_count} conexiuni active, +{added} noi)."
            )
        )
        return {
            "added": added,
            "total": after_count,
            "explanation": "Course connections updated." if self.is_en else "Conexiuni între materii actualizate.",
        }

SecventiatorPreconditii = SequencerAgent

# ── Aliasuri metodologice românești (1-2 cuvinte) ─────────────────────────────
SequencerAgent.reconsidera_conexiuni = SequencerAgent.reconsider_connections
SequencerAgent.secventiaza_lot = SequencerAgent._sequence_topics_batch
SecventiatorPreconditii = SequencerAgent
