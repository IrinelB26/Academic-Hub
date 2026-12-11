"""
critic.py - Agent 3: Face research academic pe baza bibliografiei disciplinelor
și Google Search grounding, critică și validează muchiile propuse de Secvențiator.
"""

from __future__ import annotations

import asyncio
import logging
from typing import List, Optional
from pydantic import BaseModel, Field

from .baza import AgentBaza, BaseAgent
from .llm import BaseLLM
from ..depozit import Depozit, GraphStore

logger = logging.getLogger("arbore.critic")


class EdgeVerdict(BaseModel):
    edge_id: str = Field(description="ID-ul muchiei evaluate")
    action: str = Field(description="Verdictul: 'accept' (validă), 'reject' (greșită/falsă), 'reverse' (ordinea e inversă), 'contest' (neclară/discutabilă)")
    reason: str = Field(description="Argumentul academic clar bazat pe cercetare/bibliografie")
    sources: List[str] = Field(default_factory=list, description="Surse sau cărți de referință din bibliografie / web care susțin decizia")
    confidence: float = Field(default=0.9, description="Nivelul de încredere al criticului")


class CritiqueResult(BaseModel):
    verdicts: List[EdgeVerdict] = Field(description="Lista de verdicte pentru muchiile evaluate")


class CriticEdgeCritique(BaseModel):
    src_id: str = Field(description="ID tematică sursă")
    dst_id: str = Field(description="ID tematică destinație")
    action: str = Field(description="'accept' (validată), 'reject' (greșită/falsă), 'reverse' (ordinea e inversă)")
    reason: str = Field(description="Argumentul academic clar")
    sources: List[str] = Field(default_factory=list, description="Cărți din bibliografie sau referințe web care susțin decizia (ex: cuprinsul cărții X)")


class CriticTopicCritique(BaseModel):
    topic_id: str = Field(description="ID-ul tematicii criticate/corectate")
    suggested_title: Optional[str] = Field(default=None, description="Titlu corectat după bibliografie")
    suggested_summary: Optional[str] = Field(default=None, description="Descriere corectată/completată după bibliografie (poate folosi formatare Markdown)")
    sources: List[str] = Field(default_factory=list, description="Referințe bibliografice")
    critique_note: str = Field(default="", description="Observația critică")


class CriticReconsiderResult(BaseModel):
    edge_critiques: List[CriticEdgeCritique] = Field(default_factory=list, description="Verdicte și corecturi pentru muchii după bibliografie")
    topic_critiques: List[CriticTopicCritique] = Field(default_factory=list, description="Corecturi pentru tematici după bibliografie")
    summary: str = Field(default="", description="Sinteza evaluării critice pe baza bibliografiei și web-ului")


class TargetedTopicUpdate(BaseModel):
    topic_id: str = Field(description="ID-ul exact al tematicii vizate de instrucțiune")
    new_title: Optional[str] = Field(default=None, description="Noul titlu dacă utilizatorul a cerut redenumire sau titlu mai clar")
    new_summary: Optional[str] = Field(default=None, description="Noua descriere academică detaliată, completă și clară dacă s-a cerut detaliere/clarificare (poate folosi formatare Markdown)")
    rationale: str = Field(default="", description="Motivația modificării punctuale")


class TargetedEdgeAction(BaseModel):
    action: str = Field(description="'add' | 'remove' | 'reverse'")
    src_id: str = Field(description="ID tematică precondiție")
    dst_id: str = Field(description="ID tematică dependentă")
    reason: str = Field(default="", description="Motivația conexiunii")


class TargetedConcept(BaseModel):
    parent_id: str = Field(description="ID tematică părinte")
    title: str = Field(description="Titlul noului micro-concept")
    summary: str = Field(description="Descrierea conceptului (poate folosi formatare Markdown)")


class CriticDirectiveResponse(BaseModel):
    targeted_topics: List[TargetedTopicUpdate] = Field(default_factory=list, description="Tematicile SPECIFICE modificate conform cerinței utilizatorului")
    targeted_edges: List[TargetedEdgeAction] = Field(default_factory=list, description="Muchiile SPECIFICE adăugate, eliminate sau inversate conform cerinței utilizatorului")
    new_concepts: List[TargetedConcept] = Field(default_factory=list, description="Concepte noi atomice adăugate NUMAI dacă utilizatorul a cerut explicit acest lucru")
    agent_message: str = Field(description="Răspunsul clar și concis al Criticului către utilizator explicând exact ce modificări specifice a efectuat")


CRITIC_SYSTEM_PROMPT = """Ești un recenzor academic de cel mai înalt nivel (Fellow IEEE / ACM), specialist în curriculum universitar.
Sarcina ta este să CRITICI și să VALIDEZI relațiile de dependență (precondiții) propuse între concepte.

Pentru fiecare muchie evaluată (src -> dst, adică 'src este precondiție pentru dst'):
1. Verifică dacă este cu adevărat necesar să înveți 'src' înainte de 'dst'.
2. Dacă direcția e inversă (dst este de fapt baza pentru src), dă acțiunea 'reverse'.
3. Dacă legătura este falsă, forțată sau inexistentă, dă 'reject'.
4. Dacă este o dependență directă și esențială în curricula academică, dă 'accept'.
5. Dacă există argumente contradictorii puternice, dă 'contest'.
Menționează clar motivele și trimiterile bibliografice. Fii riguros!
Când generezi sau actualizezi descrieri de tematici (`suggested_summary`, `new_summary`, `summary`), poți folosi formatare Markdown (**bold**, *italic*, `cod inline`, liste `-` / `1.`, `==evidențiere==`, subtitluri) pentru claritate.
"""


class CriticAgent(BaseAgent):
    def __init__(self, store: GraphStore, llm: BaseLLM):
        super().__init__("critic", store, llm)
        self.busy = False

    async def run(self, stop_event: asyncio.Event):
        self.is_running = True
        self.busy = False
        logger.info("CriticAgent pornit.")

        try:
            while not stop_event.is_set():
                # 1. Consumă mesaje
                while not self.inbox.empty():
                    try:
                        msg = self.inbox.get_nowait()
                        await self.handle_message(msg)
                    except asyncio.QueueEmpty:
                        break

                # 2. Găsește muchii de tematici în starea 'proposed'
                proposed_edges = [
                    e for e in self.store.edges("topic")
                    if e["status"] == "proposed" and e["id"] not in self.store.progress["reviewed"]
                ]

                if proposed_edges:
                    self.busy = True
                    try:
                        # În funcție de ritm, filtrăm sau luăm loturi
                        if self.pace_level in ("fast", "triage"):
                            cutoff = 0.7 if self.pace_level == "fast" else 0.5
                            eval_batch = [e for e in proposed_edges if e.get("confidence", 1.0) <= cutoff][:8]
                            auto_accept = [e for e in proposed_edges if e.get("confidence", 1.0) > cutoff][:16]
                            for ae in auto_accept:
                                self.store.set_edge_status(ae["id"], "accepted", author="critic", text="Auto-acceptat pe baza încrederii ridicate (mod ritm rapid)")
                                self.store.mark("reviewed", ae["id"])
                        else:
                            eval_batch = proposed_edges[:6]

                        if eval_batch:
                            await self._critique_batch(eval_batch)
                            self.store.mark("reviewed", [e["id"] for e in eval_batch])
                    except Exception as e:
                        logger.error("Eroare la evaluarea critică a lotului: %s", e)
                        self.send_message("all", "agent_error", f"Eroare critic: {str(e)}")
                    finally:
                        self.busy = False

                if not proposed_edges:
                    self.busy = False
                    await asyncio.sleep(0.5)
                else:
                    await asyncio.sleep(0.05)
        finally:
            self.busy = False
            self.is_running = False
            logger.info("CriticAgent oprit.")

    async def _critique_batch(self, batch: list[dict]):
        # Pregătim contextul muchiilor
        lines = []
        bib_references = []
        for e in batch:
            src_topic = self.store.topics.get(e["src"], {})
            dst_topic = self.store.topics.get(e["dst"], {})
            src_discs = ", ".join(
                (self.store.disciplines[d].title if d in self.store.disciplines else d)
                for d in (src_topic.get("disciplines") or [])
            )
            dst_discs = ", ".join(
                (self.store.disciplines[d].title if d in self.store.disciplines else d)
                for d in (dst_topic.get("disciplines") or [])
            )
            lines.append(
                f"- Muchie ID: {e['id']}\n"
                f"  Sursă (Precondiție): '{src_topic.get('title')}' [Disciplină: {src_discs}] - {src_topic.get('summary')}\n"
                f"  Destinație: '{dst_topic.get('title')}' [Disciplină: {dst_discs}] - {dst_topic.get('summary')}\n"
                f"  Justificare propusă de secvențiator: {e.get('reason')}\n"
                f"  Încredere: {e.get('confidence')}"
            )

            # Culegem bibliografie din disciplinele asociate
            disc_ids = (src_topic.get("disciplines") or []) + (dst_topic.get("disciplines") or [])
            for did in set(disc_ids):
                d = self.store.disciplines.get(did)
                if d and d.bibliography:
                    bib_references.extend(d.bibliography[:2])

        # Culegem bibliografie, fișiere, cuprinsuri PDF și linkuri din disciplinele/tematicile asociate
        batch_disc_ids = set()
        batch_topic_ids = set()
        for e in batch:
            src_topic = self.store.topics.get(e["src"], {})
            dst_topic = self.store.topics.get(e["dst"], {})
            batch_topic_ids.update([e["src"], e["dst"]])
            batch_disc_ids.update((src_topic.get("disciplines") or []) + (dst_topic.get("disciplines") or []))

        resources_ctx = self.store.build_agents_resources_context(
            batch_disc_ids,
            batch_topic_ids,
            include_file_excerpts=True,
            max_total_chars=8000,
        )

        prompt = "MUCHII DE EVALUAT:\n" + "\n\n".join(lines)
        if bib_references:
            unique_bib = list(dict.fromkeys(bib_references))[:10]
            prompt += "\n\nBIBLIOGRAFIE DISPONIBILĂ DIN FIȘELE DISCIPLINELOR:\n" + "\n".join(f"- {b}" for b in unique_bib)
        if resources_ctx:
            prompt += (
                "\n\nFIȘIERE ATAȘATE (INCLUSIV EXTRAS/CUPRINS CĂRȚI PDF), LINKURI WEB ȘI OBSERVAȚII:\n"
                "Folosește cuprinsurile cărților/PDF-urilor și resursele atașate pentru a deduce ordinea corectă și conexiunile dintre cursuri/activități/tematici.\n"
                + resources_ctx
            )

        prompt += "\n\nOferă un verdict bine documentat pentru fiecare muchie (accept, reject, reverse sau contest)."
        user_feedback = self.store.get_user_feedback_prompt()
        if user_feedback:
            prompt += f"\n\n{user_feedback}"

        use_search = (self.pace_level not in ("fast", "triage"))

        res: CritiqueResult = await self.llm.generate_structured(
            prompt=prompt,
            system_instruction=CRITIC_SYSTEM_PROMPT + self.lang_instruction(),
            response_model=CritiqueResult,
            use_search=use_search,
            temperature=0.1,
        )

        for v in res.verdicts:
            eid = v.edge_id
            if eid not in self.store.state["edges"]:
                continue

            if v.action == "accept":
                self.store.set_edge_status(
                    eid, "accepted", author="critic", text=v.reason, sources=v.sources
                )
            elif v.action == "reject":
                # Notificăm secvențiatorul pentru dezbatere/confirmare
                self.store.annotate_edge(
                    eid, author="critic", action="reject_proposed", text=v.reason, sources=v.sources, contested=True
                )
                self.send_message(
                    recipient="sequencer",
                    msg_type="critique",
                    text=f"Critic contests edge {eid}: {v.reason}" if self.is_en else f"Criticul contestă muchia {eid}: {v.reason}",
                    payload={"edge_id": eid, "action": "reject", "reason": v.reason},
                )
            elif v.action == "reverse":
                # Cere inversarea ordinii
                self.send_message(
                    recipient="sequencer",
                    msg_type="critique",
                    text=f"Critic requests reversing edge {eid}: {v.reason}" if self.is_en else f"Criticul solicită inversarea muchiei {eid}: {v.reason}",
                    payload={"edge_id": eid, "action": "reverse", "reason": v.reason},
                )
            elif v.action == "contest":
                # Muchie marcată direct disputed
                self.store.set_edge_status(
                    eid, "disputed", author="critic", text=v.reason, sources=v.sources
                )

    async def handle_message(self, msg: dict):
        pass

    async def reconsider_critique(self, topic_ids: list[str], custom_instruction: str = "") -> dict:
        """
        Critică și corectează tematicile și muchiile de pe ecran folosind sursele bibliografice și web.
        Aplică de asemenea instrucțiunile specifice primite de la utilizator (dacă există).
        """
        active_map = {t["id"]: t for t in self.store.active_topics()}
        target_topics = [active_map[tid] for tid in topic_ids if tid in active_map]
        if not target_topics:
            return {"edges_reviewed": 0, "topics_reviewed": 0, "summary": "Nicio tematică de evaluat."}

        target_ids = {t["id"] for t in target_topics}
        disc_ids = set()
        for t in target_topics:
            disc_ids.update(t.get("disciplines") or [])

        # Colectăm bibliografiile disciplinelor implicate (cuprinsul și cărțile recomandate)
        bib_lines = []
        for did in disc_ids:
            d = self.store.disciplines.get(did)
            if d:
                bib_lines.append(f"Bibliografia pentru {d.initials} ({d.title}):")
                for idx, b in enumerate(d.bibliography, 1):
                    bib_lines.append(f"  [{idx}] {b}")
        bib_text = "\n".join(bib_lines) if bib_lines else "Nu există bibliografie specificată."

        existing_edges = [
            e for e in self.store.edges("topic")
            if e["src"] in target_ids and e["dst"] in target_ids
        ]

        topics_text = "\n".join(
            f"- ID: {t['id']} | Materie: {', '.join(t.get('disciplines') or [])} | Titlu: {t['title']} | Descriere: {t.get('summary', '')}"
            for t in target_topics
        )

        edges_text = "\n".join(
            f"- Muchie: {e['id']} | {e['src']} -> {e['dst']} | Motiv curent: {e.get('reason', '')} | Status: {e['status']}"
            for e in existing_edges
        ) if existing_edges else "Nu există muchii curente între aceste tematici."

        sys_prompt = (
            "Ești un recenzor academic de cel mai înalt nivel (Fellow IEEE / ACM).\n"
            "Sarcina ta este să CRITICI ȘI SĂ CORECTEZI tematicile și ordinea de învățare stabilite de ceilalți doi agenți, "
            "strict pe baza SURSELOR BIBLIOGRAFICE ale disciplinelor (cărți de referință, tratate, cuprinsul cărților) "
            "și referințelor web academice.\n\n"
            "Instrucțiuni:\n"
            "1. Pentru fiecare conexiune (src -> dst), verifică dacă conform manualelor, cărților de referință și cuprinsului acestora, "
            "'src' este cu adevărat fundamentul pedagogic pentru 'dst'.\n"
            "   - 'accept': dacă ordinea este confirmată de bibliografie/cuprinsul cărților.\n"
            "   - 'reject': dacă legătura este falsă sau nejustificată bibliografic.\n"
            "   - 'reverse': dacă ordinea e inversată în bibliografie (dst este baza lui src).\n"
            "2. Pentru tematici: verifică dacă denumirile și granularitatea respectă standardele din cărțile din bibliografie. "
            "Propune titluri sau descrieri corectate acolo unde este cazul.\n"
            "3. Citează explicit sursele bibliografice (titlu carte / autori / capitole) pentru fiecare verdict!"
        )

        resources_ctx = self.store.build_agents_resources_context(
            disc_ids,
            target_ids,
            include_file_excerpts=True,
            max_total_chars=12000,
        )

        user_feedback = self.store.get_user_feedback_prompt()
        if custom_instruction:
            user_feedback = f"\n\nINSTRUCȚIUNE PRIORITARĂ DE LA UTILIZATOR PENTRU ACEASTĂ EVALUARE:\n„{custom_instruction}”\n" + user_feedback
        user_prompt = (
            f"BIBLIOGRAFIA OFICIALĂ A DISCIPLINELOR:\n{bib_text}\n\n"
            f"FIȘIERE ATAȘATE, CUPRINSURI PDF, LINKURI WEB ȘI RESURSE TEMATICI:\n{resources_ctx or 'Nicio resursă suplimentară.'}\n\n"
            f"TEMATICI DE PE ECRAN:\n{topics_text}\n\n"
            f"CONEXIUNI CURENTE:\n{edges_text}\n"
            f"{user_feedback}\n"
            "Evaluează critic tematicile și conexiunile conform surselor bibliografice, cuprinsurilor cărților/fișierelor atașate, tratatelor de specialitate și indicațiilor utilizatorului."
        )

        res: CriticReconsiderResult = await self.llm.generate_structured(
            prompt=user_prompt,
            system_instruction=sys_prompt + self.lang_instruction(),
            response_model=CriticReconsiderResult,
            use_search=True,
            temperature=0.1,
        )

        edges_reviewed = 0
        for ec in res.edge_critiques:
            eid = f"t:{ec.src_id}>{ec.dst_id}"
            if eid not in self.store.state["edges"]:
                rev = f"t:{ec.dst_id}>{ec.src_id}"
                if rev in self.store.state["edges"]:
                    eid = rev
            if eid in self.store.state["edges"]:
                if ec.action == "reject":
                    self.store.set_edge_status(eid, "rejected", author="critic", text=f"Respins de Critic după bibliografie: {ec.reason}. Surse: {', '.join(ec.sources)}")
                elif ec.action == "reverse":
                    self.store.reverse_edge(eid, author="critic", text=f"Inversat de Critic după bibliografie: {ec.reason}", sources=ec.sources)
                elif ec.action == "accept":
                    self.store.set_edge_status(eid, "accepted", author="critic", text=f"Validat conform bibliografiei: {ec.reason}")
                    self.store.annotate_edge(eid, author="critic", action="accept", text=ec.reason, sources=ec.sources)
                edges_reviewed += 1

        topics_reviewed = 0
        for tc in res.topic_critiques:
            if tc.topic_id in self.store.topics:
                orig = self.store.topics[tc.topic_id]
                new_title = tc.suggested_title or orig["title"]
                new_sum = tc.suggested_summary or orig.get("summary", "")
                if new_title != orig["title"] or new_sum != orig.get("summary", ""):
                    self.store.rename_topic(tc.topic_id, new_title, new_sum, author="critic")
                self.store.add_topic_note(
                    tc.topic_id, author="critic",
                    text=f"Critica bibliografică: {tc.critique_note}. Surse: {', '.join(tc.sources)}"
                )
                topics_reviewed += 1

        self.send_message(
            "all", "critic_reconsider_done",
            (
                f"Critic reviewed {edges_reviewed} connections and {topics_reviewed} topics using bibliographic sources."
                if self.is_en else
                f"Criticul a evaluat {edges_reviewed} conexiuni și {topics_reviewed} tematici după surse bibliografice."
            )
        )
        return {"edges_reviewed": edges_reviewed, "topics_reviewed": topics_reviewed, "summary": res.summary}

    async def handle_user_feedback_directive(self, user_instruction: str, topic_ids: list[str]) -> dict:
        """
        Criticul acționează ca dirijor și recenzor direct pentru instrucțiunea utilizatorului:
        - Identifică EXACT tematicile sau conexiunile vizate de cerință.
        - NU modifică în masă alte tematici dacă cerința vizează un element punctual.
        - Dacă s-a cerut detalierea descrierii unei tematici (ex: Transformata Z), generează o descriere academică bogată și clară doar pentru acea tematică.
        - Dacă s-a cerut o modificare de ordine sau conexiune, aplică punctual doar acea muchie.
        """
        active_map = {t["id"]: t for t in self.store.active_topics()}
        target_topics = [active_map[tid] for tid in topic_ids if tid in active_map]
        if not target_topics:
            target_topics = self.store.active_topics()

        topics_desc = "\n".join(
            f"- ID: {t['id']} | Materie: {', '.join(t.get('disciplines') or [])} | Titlu: {t['title']} | Descriere curentă: {t.get('summary', '')}"
            for t in target_topics
        )

        existing_edges = [
            e for e in self.store.edges("topic")
            if e["src"] in active_map and e["dst"] in active_map
        ]
        edges_desc = "\n".join(
            f"- Muchie: {e['id']} | {e['src']} -> {e['dst']} | Motiv: {e.get('reason', '')}"
            for e in existing_edges[:60]
        )

        # Culegem bibliografie relevantă
        disc_ids = set()
        for t in target_topics:
            disc_ids.update(t.get("disciplines") or [])
        bib_lines = []
        for did in disc_ids:
            d = self.store.disciplines.get(did)
            if d and d.bibliography:
                bib_lines.append(f"• {d.initials}: {', '.join(d.bibliography[:2])}")
        bib_text = "\n".join(bib_lines) if bib_lines else "Nu există bibliografie specificată."

        sys_prompt = (
            "Ești Criticul Principal al sistemului academic multi-agent (Senior Academic Reviewer).\n"
            "Utilizatorul ți-a adresat o instrucțiune directă pentru îmbunătățirea sau corectarea arborelui de tematici.\n\n"
            "REGULI CRUCIALE:\n"
            "1. ACȚIONEAZĂ PUNCTUAL ȘI SPECIFIC: Modifică DOAR elementele la care se referă direct utilizatorul!\n"
            "   - Dacă utilizatorul spune că descrierea unei anumite tematici este vagă sau slabă, generează o descriere nouă "
            "completă, detaliată, riguroasă și clară (3-5 fraze) PENTRU ACEA TEMATICĂ SPECIFICĂ. NU atinge alte 30 de tematici!\n"
            "   - Dacă utilizatorul cere conectarea a două concepte, propune acea conexiune specifică în `targeted_edges`.\n"
            "   - Dacă utilizatorul cere redenumirea unei tematici, propune noul titlu doar pentru acea tematică.\n"
            "2. NU crea concepte noi sau modificări nesolicitate. Păstrează stabilitatea grafului!\n"
            "3. Bazează-te pe bibliografia universitară a disciplinelor și pe cunoștințe academice solide.\n"
            "4. Răspunde utilizatorului în `agent_message` explicând exact ce ai ajustat."
        )

        resources_ctx = self.store.build_agents_resources_context(
            disc_ids,
            [t["id"] for t in target_topics],
            include_file_excerpts=True,
            max_total_chars=8000,
        )

        user_prompt = (
            f"INSTRUCȚIUNEA DIRECTĂ A UTILIZATORULUI:\n„{user_instruction}”\n\n"
            f"BIBLIOGRAFIE DISPONIBILĂ:\n{bib_text}\n\n"
            f"FIȘIERE ATAȘATE, CUPRINSURI PDF, LINKURI WEB ȘI RESURSE:\n{resources_ctx or 'Nicio resursă suplimentară.'}\n\n"
            f"TEMATICI DE PE ECRAN:\n{topics_desc}\n\n"
            f"CONEXIUNI CURENTE:\n{edges_desc or 'Nicio muchie.'}\n\n"
            "Identifică elementele vizate și aplică punctual corecturile cerute de utilizator."
        )

        res: CriticDirectiveResponse = await self.llm.generate_structured(
            prompt=user_prompt,
            system_instruction=sys_prompt + self.lang_instruction(),
            response_model=CriticDirectiveResponse,
            temperature=0.1,
        )

        # 1. Aplicăm actualizările de tematici
        updated_topics = []
        for tu in res.targeted_topics:
            if tu.topic_id in self.store.topics:
                orig = self.store.topics[tu.topic_id]
                new_t = tu.new_title or orig["title"]
                new_s = tu.new_summary or orig.get("summary", "")
                self.store.rename_topic(tu.topic_id, new_t, new_s, author="critic")
                self.store.add_topic_note(
                    tu.topic_id, author="critic",
                    text=f"Corectură solicitată de utilizator: {tu.rationale}"
                )
                updated_topics.append(new_t)

        # 2. Aplicăm modificările de muchii
        edges_changed = 0
        for ea in res.targeted_edges:
            if ea.action == "add":
                if ea.src_id in self.store.topics and ea.dst_id in self.store.topics:
                    eid, st = self.store.add_edge(
                        kind="topic", src=ea.src_id, dst=ea.dst_id,
                        reason=ea.reason or "Conexiune adăugată la cererea utilizatorului",
                        confidence=0.95, author="critic", status="accepted"
                    )
                    if st == "ok":
                        edges_changed += 1
            elif ea.action == "remove":
                eid = f"t:{ea.src_id}>{ea.dst_id}"
                if eid in self.store.state["edges"]:
                    self.store.set_edge_status(eid, "rejected", author="critic", text="Eliminată la cererea utilizatorului")
                    edges_changed += 1
            elif ea.action == "reverse":
                eid = f"t:{ea.src_id}>{ea.dst_id}"
                if eid in self.store.state["edges"]:
                    self.store.reverse_edge(eid, author="critic", text="Inversată la cererea utilizatorului")
                    edges_changed += 1

        # 3. Aplicăm conceptele noi (dacă au fost cerute explicit)
        for nc in res.new_concepts:
            parent = self.store.topics.get(nc.parent_id)
            if parent:
                parent_disc = (parent.get("disciplines") or [""])[0]
                nid = self.store.add_topic(
                    title=nc.title, summary=nc.summary,
                    discipline=parent_disc, sources=parent.get("sources", []),
                    author="critic"
                )
                if nid:
                    self.store.add_edge("topic", nc.parent_id, nid, "Concept nou derivat la cererea utilizatorului", 0.9, author="critic", status="accepted")

        msg_text = res.agent_message or (
            f"Critic processed instruction: {len(updated_topics)} topics updated."
            if self.is_en else
            f"Criticul a procesat instrucțiunea: {len(updated_topics)} tematici actualizate punctual."
        )
        self.send_message("user", "critic_directive_done", msg_text)

        return {
            "status": "ok",
            "updated_topics": updated_topics,
            "edges_changed": edges_changed,
            "message": msg_text,
        }

CriticBibliografic = CriticAgent

# ── Aliasuri metodologice românești (1-2 cuvinte) ─────────────────────────────
CriticAgent.reconsidera_critica = CriticAgent.reconsider_critique
CriticAgent.proceseaza_directiva = CriticAgent.handle_user_feedback_directive
CriticBibliografic = CriticAgent
