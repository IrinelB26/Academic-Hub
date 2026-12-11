"""
topic_extractor.py - Agent 1: Extrage tematicile atomice din fișele de disciplină
(cursuri, laboratoare, proiecte) și unifică duplicatele cu tematicile deja existente.
"""

from __future__ import annotations

import asyncio
import logging
from typing import List, Optional
from pydantic import BaseModel, Field
from rapidfuzz import fuzz, process

from .baza import AgentBaza, BaseAgent
from .llm import BaseLLM
from ..depozit import Depozit, GraphStore
from ..curricula import Discipline, extract_hw_sw_conditii, deduce_hw_sw_conditions

logger = logging.getLogger("arbore.extractor")


class ExtractedTopic(BaseModel):
    title: str = Field(description="Titlul concis și clar al tematicii atomice (ex: 'Algoritmi de căutare în grafuri', 'Calcul matriceal')")
    summary: str = Field(description="O scurtă descriere (1-2 fraze) a conceptelor acoperite (poate folosi formatare Markdown: **bold**, *italic*, `cod`, liste `-`)")
    source_items: List[str] = Field(description="Lista cheilor din fișă din care provine această tematică (ex: ['curs_1', 'laborator_2'])")
    merge_with_id: Optional[str] = Field(default=None, description="ID-ul unei tematici existente identice (din lista de candidați), dacă este duplicat. Altfel null.")


class ExtractionResult(BaseModel):
    topics: List[ExtractedTopic] = Field(description="Lista de tematici atomice identificate")
    required_tools: List[str] = Field(
        default_factory=list,
        description=(
            "Lista concisă DOAR cu programele software și aparatura hardware menționate în secțiunea 'conditii' "
            "(ex: ['Software proiectare asistată Cadence', 'Software Mentor Graphics', 'Calculatoare PC', 'Echipamente și aparatură de laborator']). "
            "FĂRĂ săli, număr de locuri, table, videoproiectoare sau ecrane de proiecție."
        ),
    )


class RefinedTopicItem(BaseModel):
    id: str = Field(description="ID-ul tematicii originale existente pe ecran")
    title: str = Field(description="Numele rafinat: mai ușor de înțeles, clar și inteligibil academic")
    summary: str = Field(description="Descrierea îmbunătățită și îmbogățită pedagogic (1-3 fraze clare; poate folosi formatare Markdown)")


class SplitTopicItem(BaseModel):
    parent_id: str = Field(description="ID-ul tematicii existente care este separată/granularizată")
    title: str = Field(description="Numele noului micro-concept atomic desprins din tematică")
    summary: str = Field(description="Descrierea noului micro-concept atomic (poate folosi formatare Markdown)")


class ExtractorReconsiderResult(BaseModel):
    refined_topics: List[RefinedTopicItem] = Field(default_factory=list, description="Tematici existente rafinate cu nume mai inteligibile și descrieri îmbunătățite")
    split_topics: List[SplitTopicItem] = Field(default_factory=list, description="Noi tematici atomice rezultate din separarea/granularizarea conceptelor compuse")
    explanation: str = Field(default="", description="Scurtă justificare a îmbunătățirilor aduse numelor și granularizării")


SYSTEM_PROMPT = """Ești un expert universitar în ingineria calculatoarelor și proiectarea curriculei academice.
Rolul tău este să analizezi conținutul detaliat al unei discipline (cursuri, laboratoare, proiecte) și să extragi o listă bogată și completă de TEMATICI ATOMICE la granularitate FINĂ (micro-concepte de învățare).

Instrucțiuni critice pentru granularitate:
1. GRANULARITATE FINĂ / ATOMICĂ OBLIGATORIE:
   Un curs sau laborator universitar conține de regulă 2-4 concepte distincte. NU comasa mai multe cursuri diferite într-o singură tematică umbrelă! Descompune fiecare curs, laborator și temă de proiect în concepte atomice individuale, bine delimitate.
   Pentru o disciplină universitară standard (14 cursuri + laboratoare + proiecte), trebuie să extragi între 20 și 35 de tematici atomice distincte!

   Exemple concrete pentru spargere atomică:
   - Din cursuri introductive: sparge în 'Limitele logicii formale deterministe', 'Raționament în condiții aproximative', 'Arhitecturi de sisteme cognitive'.
   - Din mulțimi fuzzy: sparge în 'Mulțimi fuzzy și funcții de apartenență', 'Operații și relații fuzzy', 'Sisteme de inferență fuzzy Mamdani', 'Sisteme de inferență fuzzy Sugeno', 'Metode de defuzificare', 'Sisteme fuzzy de Tip-2'.
   - Din rețele neuronale: sparge în 'Rețele neuronale artificiale și algoritmi de învățare', 'Rețele neuronale convoluționale', 'Integrare neuro-simbolică și sisteme neuro-fuzzy adaptive'.
   - Din laboratoare / proiecte: dacă conțin tehnici specifice (ex: 'Modelarea proceselor senzorial-motorii', 'Simularea decizională cu sisteme fuzzy', 'Extragerea cunoștințelor din date'), creează tematici de sine stătătoare.

2. FĂRĂ TITLURI GENERICE: Denumește conceptele tehnice concrete, nu formulări vagi.
3. ASOCIERE SURSE STRICTĂ:
   Specifică pentru fiecare tematică exact itemii sursă REALI din lista conținutului (ex: ['curs_1'], ['curs_4', 'laborator_2']).
   ATENȚIE: NU inventa numere de cursuri inexistente (dacă materia are 6 cursuri, cheile sunt STRICT curs_1 .. curs_6; NU genera curs_7, curs_18 etc.! Dacă o tematică derivă dintr-un subpunct al cursului 4, cheia este 'curs_4').
4. CANDIDAȚI EXISTENȚI: Doar dacă o tematică este IDENTICĂ cu un concept deja existent în universitate, pune `merge_with_id`. Altfel, lasă `null` pentru a crea o tematică nouă.
5. CONDIȚII NECESARE (SOFTWARE & HARDWARE): Din secțiunea `conditii` a fișei, extrage în `required_tools` NUMAI programele software și aparatura hardware menționate (ex: programe CAD, calculatoare PC, machete/echipamente de laborator), ignorând sălile, capacitatea de locuri, tablele, videoproiectoarele și ecranele de proiecție.
6. FORMATARE MARKDOWN: În descrierile (`summary`) tematicilor și în alte texte explicative generate, poți folosi formatare Markdown (**bold**, *italic*, `cod inline`, liste `-` / `1.`, `==evidențiere==`, subtitluri) pentru a structura clar conceptele cheie.
"""


class TopicExtractorAgent(BaseAgent):
    def __init__(self, store: GraphStore, llm: BaseLLM):
        super().__init__("extractor", store, llm)
        self.busy = False

    async def run(self, stop_event: asyncio.Event):
        self.is_running = True
        self.busy = False
        logger.info("TopicExtractorAgent pornit.")

        self.store.sync_explicit_discipline_edges()

        try:
            while not stop_event.is_set():
                # Procesăm orice mesaje sosite în inbox (ex: de la critic)
                while not self.inbox.empty():
                    try:
                        msg = self.inbox.get_nowait()
                        await self.handle_message(msg)
                    except asyncio.QueueEmpty:
                        break

                # Propunem spre generarea tematicilor DOAR disciplinele selectate de utilizator
                disc_order = self.store.discipline_order()
                with_topics = self.store.disciplines_with_topics()
                extracted_set = set(self.store.progress.get("extracted", []))
                unextracted = [
                    d for d in self.store.disciplines.values()
                    if d.items
                    and self.store.is_discipline_selected(d.id)
                    and (d.id not in extracted_set or d.id not in with_topics)
                ]
                if not unextracted:
                    self.busy = False
                    await asyncio.sleep(0.4)
                    continue

                unextracted.sort(key=lambda d: disc_order.get(d.id, (999, d.sem_index, d.title)))
                disc = unextracted[0]

                self.busy = True
                try:
                    added_count = await self._process_discipline(disc)
                    if added_count > 0 or not disc.items:
                        self.store.mark("extracted", disc.id)
                except Exception as e:
                    logger.error("Eroare la extragerea tematicilor pentru %s: %s", disc.id, e)
                    self.send_message(
                        "all", "agent_error",
                        f"Topic extraction error for {disc.initials}: {str(e)}" if self.is_en else f"Eroare la extragerea tematicilor pentru {disc.initials}: {str(e)}"
                    )
                    self.busy = False
                    break
                finally:
                    self.busy = False

                # Ritmare scurtă
                await asyncio.sleep(0.05)
        finally:
            self.busy = False
            self.is_running = False
            logger.info("TopicExtractorAgent finalizat.")

    async def _process_discipline(self, disc: Discipline):
        # 1. Pregătim itemii didactici și bibliografia
        lines = [f"{it.key}: {it.text}" for it in disc.items]
        for idx, bib_entry in enumerate(disc.bibliography, start=1):
            lines.append(f"bibliografie_{idx}: {bib_entry}")
        items_text = "\n".join(lines)
        if not items_text.strip():
            return 0

        # 2. Căutăm candidați existenți pentru unificare folosind rapidfuzz
        active_topics = self.store.active_topics()
        candidates_text = "Nu există tematici anterioare."
        if active_topics:
            candidates = []
            # Căutăm potriviri parțiale în raport cu titlul disciplinei sau mostre de text
            all_titles = [t["title"] for t in active_topics]
            matches = process.extract(
                disc.title, all_titles, scorer=fuzz.token_set_ratio, limit=25, score_cutoff=45
            )
            matched_titles = {m[0] for m in matches}
            for t in active_topics:
                if t["title"] in matched_titles or len(candidates) < 15:
                    candidates.append(f"- ID: {t['id']} | Titlu: {t['title']} | Descriere: {t['summary'][:60]}...")
            if candidates:
                candidates_text = "\n".join(candidates[:20])

        resources_ctx = self.store.build_agents_resources_context(
            [disc.id],
            include_file_excerpts=True,
            max_total_chars=6000,
        )

        prompt = f"""Disciplina: {disc.title} (Inițiale: {disc.initials}, An {disc.year}, Sem {disc.semester})

SECȚIUNEA CONDIȚII DIN FIȘĂ (extrage în required_tools DOAR programele software și aparatura hardware):
{disc.conditii or 'Nespecificat'}

CONȚINUT CURSURI / LABOARATOARE / PROIECTE:
{items_text}

RESURSE ATAȘATE (FIȘIERE, CUPRINSURI PDF, LINKURI WEB, OBSERVAȚII):
{resources_ctx or 'Nicio resursă suplimentară.'}

TEMATICI CANDIDATE PENTRU UNIFICARE (dacă găsești un duplicat exact, specifică merge_with_id):
{candidates_text}
{self.store.get_user_feedback_prompt()}
Ritm curent: {self.pace_level.upper()}.
IMPORTANT: Extrage o listă completă de tematici atomice la granularitate fină (țintește 20-30 de concepte atomice distincte pentru această materie), despărțind cursurile și laboratoarele în micro-conceptele lor componente conform instrucțiunilor, și completează `required_tools` doar cu programele software și aparatura hardware din secțiunea condiții."""

        # Apel LLM
        res: ExtractionResult = await self.llm.generate_structured(
            prompt=prompt,
            system_instruction=SYSTEM_PROMPT + self.lang_instruction(),
            response_model=ExtractionResult,
            temperature=0.2,
        )

        # Deducem și salvăm programele software, limbajele și aparatura hardware din totalitatea fișei
        deduced_tools = deduce_hw_sw_conditions(disc)
        extra_tools = [t.strip() for t in (res.required_tools or []) if t and t.strip()]
        combined_tools = []
        seen_tools = set()
        for t in deduced_tools + extra_tools:
            if t.lower() not in seen_tools:
                seen_tools.add(t.lower())
                combined_tools.append(t)
        self.store.set_discipline_conditions(disc.id, combined_tools)

        max_curs = sum(1 for it in disc.items if it.kind == "curs")
        max_lab = sum(1 for it in disc.items if it.kind == "laborator")
        valid_keys = {it.key for it in disc.items}
        for i in range(1, len(disc.bibliography) + 1):
            valid_keys.add(f"bibliografie_{i}")

        added_tids = []
        for top in res.topics:
            # Sanitizare strictă pentru source_items (evităm numere de curs inexistente precum curs_18)
            clean_items = []
            for it in (top.source_items or []):
                it_str = str(it).strip().lower()
                if it_str in valid_keys:
                    clean_items.append(it_str)
                elif it_str.startswith("curs_") and max_curs > 0:
                    try:
                        n = int(it_str.split("_")[1])
                        clean_items.append(f"curs_{min(max(1, n), max_curs)}")
                    except Exception:
                        pass
                elif it_str.startswith("laborator_") and max_lab > 0:
                    try:
                        n = int(it_str.split("_")[1])
                        clean_items.append(f"laborator_{min(max(1, n), max_lab)}")
                    except Exception:
                        pass

            if not clean_items and max_curs > 0:
                clean_items = ["curs_1"]
            clean_items = sorted(list(set(clean_items)))

            src_objs = [{"disc": disc.id, "items": clean_items}]

            # Verificăm dacă s-a cerut unificare și dacă id-ul există
            if top.merge_with_id and top.merge_with_id in self.store.topics:
                merged = self.store.attach_to_topic(
                    tid=top.merge_with_id,
                    discipline=disc.id,
                    sources=src_objs,
                )
                if merged:
                    added_tids.append(top.merge_with_id)
                    continue

            # Altfel creăm o tematică nouă
            tid = self.store.add_topic(
                title=top.title,
                summary=top.summary,
                discipline=disc.id,
                sources=src_objs,
                author="extractor",
            )
            added_tids.append(tid)

        # Dacă s-au adăugat tematici noi pentru această disciplină, invalidăm perechile cross-sequenced
        # în care apare această disciplină pentru ca Secvențiatorul să reconecteze punțile inter-disciplinare
        if added_tids:
            cross_list = self.store.progress.setdefault("cross_sequenced", [])
            self.store.progress["cross_sequenced"] = [
                pair for pair in cross_list
                if not (pair.startswith(f"{disc.id}>") or pair.endswith(f">{disc.id}"))
            ]

        self.send_message(
            recipient="sequencer",
            msg_type="topics_added",
            text=(
                f"Extracted {len(added_tids)} topics for course {disc.initials} ({disc.title})."
                if self.is_en else
                f"Am extras {len(added_tids)} tematici pentru disciplina {disc.initials} ({disc.title})."
            ),
            payload={"discipline": disc.id, "topic_ids": added_tids},
        )
        return len(added_tids)

    async def handle_message(self, msg: dict):
        mtype = msg.get("type")
        payload = msg.get("payload", {})
        if mtype == "extraction_issue":
            # Criticul a semnalat o problemă de extragere
            topic_id = payload.get("topic_id")
            action = payload.get("action")
            reason = payload.get("reason", "")
            if topic_id and action == "remove":
                self.store.remove_topic(topic_id, author="critic", reason=reason)
            elif topic_id and action == "rename" and payload.get("new_title"):
                self.store.rename_topic(topic_id, payload["new_title"], None, author="critic")

    async def reconsider_topics(self, topic_ids: list[str], custom_instruction: str = "") -> dict:
        """
        Reanalizează tematicile vizibile pe ecran:
        - Nume mai ușor de înțeles, clare și firești
        - Mai bine separate / granularizate (sparge concepte compuse în micro-concepte atomice)
        - Descriere (summary) îmbunătățită și mai cuprinzătoare pedagogic
        - Aplică instrucțiunile specifice primite de la utilizator
        """
        active_map = {t["id"]: t for t in self.store.active_topics()}
        target_topics = [active_map[tid] for tid in topic_ids if tid in active_map]
        if not target_topics:
            return {"updated": 0, "split": 0, "explanation": "Nicio tematică activă de reconsiderat."}

        # Pregătim contextul tematicilor
        topics_desc = []
        disc_ids = set()
        for t in target_topics:
            d_list = t.get("disciplines") or []
            disc_ids.update(d_list)
            topics_desc.append(
                f"- ID: {t['id']} | Materie: {', '.join(d_list)} | Titlu curent: {t['title']} | Descriere: {t.get('summary', '')}"
            )
        topics_text = "\n".join(topics_desc)

        # Pregătim extrase din fișele disciplinelor implicate pentru acuratețe terminologică
        disc_info = []
        for did in disc_ids:
            d = self.store.disciplines.get(did)
            if d:
                sample_items = ", ".join(it.text.split(" — ")[0] for it in d.items[:12])
                disc_info.append(f"• {d.initials} ({d.title}): {sample_items}")
        disc_text = "\n".join(disc_info) if disc_info else "Nespecificat"

        sys_prompt = (
            "Ești un expert universitar în ingineria calculatoarelor și curricula academică.\n"
            "Sarcina ta este să RECONSIDERI ȘI SĂ OPTIMIZEZI tematicile de învățare vizibile pe ecran.\n\n"
            "Cerințe primordiale:\n"
            "1. NUME MAI UȘOR DE ÎNȚELES: Redenumește fiecare tematică astfel încât titlul să fie clar, inteligibil, "
            "ușor de asimilat de către studenți, renunțând la formulări greoaie, nefirești sau abstracte.\n"
            "2. MAI BINE SEPARATE / GRANULARIZATE: Dacă o tematică include mai multe noțiuni distincte (concepte compuse), "
            "separ-o adăugând noile micro-concepte în `split_topics` (specificând `parent_id`).\n"
            "3. DESCRIERE MAI BUNĂ (SUMMARY): Formulează o descriere sintetică și clară (1-3 fraze) care explică "
            "exact ce abilități sau cunoștințe dobândește studentul la acea tematică."
        )

        user_fb = self.store.get_user_feedback_prompt()
        if custom_instruction:
            user_fb = f"\n\nINSTRUCȚIUNE PRIORITARĂ DE LA UTILIZATOR PENTRU ACEASTĂ REVIZIE:\n„{custom_instruction}”\n" + user_fb

        user_prompt = (
            f"DISCIPLINE ASOCIATE:\n{disc_text}\n\n"
            f"TEMATICI VIZIBILE DE RECONSIDERAT:\n{topics_text}\n\n"
            f"{user_fb}"
            "Reconsideră atent fiecare tematică conform cerințelor de claritate, inteligibilitate, separare atomică și indicațiilor utilizatorului."
        )

        res: ExtractorReconsiderResult = await self.llm.generate_structured(
            prompt=user_prompt,
            system_instruction=sys_prompt + self.lang_instruction(),
            response_model=ExtractorReconsiderResult,
            temperature=0.2,
        )

        updated_count = 0
        for rt in res.refined_topics:
            if rt.id in self.store.topics:
                self.store.rename_topic(rt.id, rt.title, rt.summary, author="extractor")
                self.store.add_topic_note(
                    rt.id,
                    author="extractor",
                    text="Name and description refined for clarity and granularity." if self.is_en else "Nume și descriere reconsiderate pentru claritate și granularitate.",
                )
                updated_count += 1

        split_count = 0
        for st in res.split_topics:
            parent = self.store.topics.get(st.parent_id)
            if parent:
                parent_disc = (parent.get("disciplines") or [""])[0]
                parent_sources = parent.get("sources") or []
                new_tid = self.store.add_topic(
                    title=st.title,
                    summary=st.summary,
                    discipline=parent_disc,
                    sources=parent_sources,
                    author="extractor",
                )
                if new_tid:
                    self.store.add_edge(
                        "topic", st.parent_id, new_tid,
                        "Granularized micro-concept from parent topic" if self.is_en else "Micro-concept granularizat din tematica părinte",
                        0.9, author="extractor", status="accepted"
                    )
                    split_count += 1

        self.send_message(
            "all", "extractor_reconsider_done",
            (
                f"Extractor refined {updated_count} topics and split {split_count} new concepts on screen."
                if self.is_en else
                f"Extractorul a optimizat {updated_count} tematici și a granularizat {split_count} concepte noi pe ecran."
            )
        )
        return {"updated": updated_count, "split": split_count, "explanation": res.explanation}

ExtractorTematici = TopicExtractorAgent

# ── Aliasuri metodologice românești (1-2 cuvinte) ─────────────────────────────
TopicExtractorAgent.reconsidera_tematici = TopicExtractorAgent.reconsider_topics
TopicExtractorAgent.extrage_disciplina = TopicExtractorAgent._process_discipline
ExtractorTematici = TopicExtractorAgent
