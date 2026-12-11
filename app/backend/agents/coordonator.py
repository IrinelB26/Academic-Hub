"""
orchestrator.py - Coordonează cei 3 agenți AI, rutează mesajele dintre ei,
gestionează Pacer-ul (bugetul de timp și ajustarea ritmului în fiecare minut),
oprirea prematură și reluarea muncii parțiale.
"""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Optional

from ..depozit import Depozit, GraphStore
from ..setari import load_settings, effective_agent_config
from .llm import VertexAILLM
from .extractor import TopicExtractorAgent, ExtractorTematici
from .secventiator import SequencerAgent, SecventiatorPreconditii
from .critic import CriticAgent, CriticBibliografic

logger = logging.getLogger("arbore.orchestrator")


class Orchestrator:
    def __init__(self, store: GraphStore):
        self.store = store
        self.extractor: TopicExtractorAgent | None = None
        self.sequencer: SequencerAgent | None = None
        self.critic: CriticAgent | None = None

        self._stop_event = asyncio.Event()
        self._tasks: list[asyncio.Task] = []
        self._reconsider_task: asyncio.Task | None = None
        self._pacer_task: asyncio.Task | None = None
        self._router_task: asyncio.Task | None = None

        self.start_time: float = 0.0
        self.budget_minutes: Optional[float] = None
        self.pace_info: dict = {"level": "normal", "remaining_min": 0.0, "pressure": 1.0}

    @property
    def is_running(self) -> bool:
        main_running = any(t and not t.done() for t in self._tasks)
        reconsider_running = bool(self._reconsider_task and not self._reconsider_task.done())
        return main_running or reconsider_running

    def _build_agents(self):
        settings = load_settings()

        is_en = settings.get("language", "en") != "ro"

        def make_llm(agent_name: str):
            cfg = effective_agent_config(settings, agent_name)
            key = cfg.get("api_key", "").strip()
            if not key:
                raise ValueError(
                    (
                        f"API key for agent '{agent_name}' is not configured! "
                        "Open 'Settings' -> 'Agents' and enter your Gemini API key."
                    ) if is_en else (
                        f"Cheia API Vertex AI pentru agentul '{agent_name}' nu este configurată! "
                        "Accesați meniul 'Setări' și introduceți cheia API generată în Google Cloud Studio."
                    )
                )
            return VertexAILLM(
                api_key=key,
                model=cfg.get("model", "gemini-4-argon"),
                level=cfg.get("level", "medium"),
                rpm=cfg.get("rpm", 10),
                vertexai=False,
            )

        self.extractor = TopicExtractorAgent(self.store, make_llm("extractor"))
        self.sequencer = SequencerAgent(self.store, make_llm("sequencer"))
        self.critic = CriticAgent(self.store, make_llm("critic"))

    def _ensure_agents(self):
        if not self.extractor or not self.sequencer or not self.critic:
            self._build_agents()

    async def reconsider_agent(self, agent_name: str, topic_ids: list[str], custom_instruction: str = "", kind: str = "topics") -> dict:
        self._ensure_agents()
        self._stop_event.clear()
        is_en = self.extractor.is_en if self.extractor else True
        target_label = ("All Agents" if is_en else "Toți Agenții") if agent_name == "all" else agent_name.capitalize()
        self.store.set_run(status="running", note=f"{'Active' if is_en else 'Activ'}: {target_label}...")
        self.store.emit({"type": "run", "run": self.store.state.get("run", {})})

        async def _do():
            if kind == "disciplines" and agent_name in ("sequencer", "all"):
                return await self.sequencer.reconsider_discipline_connections(custom_instruction=custom_instruction)
            if agent_name == "extractor":
                return await self.extractor.reconsider_topics(topic_ids, custom_instruction=custom_instruction)
            elif agent_name == "sequencer":
                return await self.sequencer.reconsider_connections(topic_ids, custom_instruction=custom_instruction)
            elif agent_name == "critic":
                return await self.critic.reconsider_critique(topic_ids, custom_instruction=custom_instruction)
            elif agent_name == "all":
                r1 = await self.extractor.reconsider_topics(topic_ids, custom_instruction=custom_instruction)
                r2 = await self.sequencer.reconsider_connections(topic_ids, custom_instruction=custom_instruction)
                r3 = await self.critic.reconsider_critique(topic_ids, custom_instruction=custom_instruction)
                return {"extractor": r1, "sequencer": r2, "critic": r3}
            else:
                raise ValueError(f"Agent necunoscut: {agent_name}")

        self._reconsider_task = asyncio.create_task(_do(), name=f"reconsider_{agent_name}")
        try:
            res = await self._reconsider_task
            # Sistemul trece în pauză la finalizarea sarcinii
            self.store.set_run(status="stopped", note=f"Reconsiderare {target_label} finalizată.")
            self.store.emit({"type": "run", "run": self.store.state.get("run", {})})
            return res
        except asyncio.CancelledError:
            logger.info("Task %s oprit de utilizator.", agent_name)
            self.store.set_run(status="stopped", note="Task oprit de utilizator.")
            self.store.emit({"type": "run", "run": self.store.state.get("run", {})})
            raise
        finally:
            self._reconsider_task = None

    async def execute_critic_directive(self, user_instruction: str, topic_ids: list[str]) -> dict:
        self._ensure_agents()
        self._stop_event.clear()
        self.store.set_run(status="running", note="Criticul evaluează corectura...")
        self.store.emit({"type": "run", "run": self.store.state.get("run", {})})

        async def _do():
            return await self.critic.handle_user_feedback_directive(user_instruction, topic_ids)

        self._reconsider_task = asyncio.create_task(_do(), name="critic_directive")
        try:
            res = await self._reconsider_task
            # După ce s-a făcut acțiunea de detaliere/corectare, agenții trec în pauză
            self.store.set_run(status="stopped", note="Corectură aplicată de Critic.")
            self.store.emit({"type": "run", "run": self.store.state.get("run", {})})
            return res
        except asyncio.CancelledError:
            logger.info("Directiva Criticului a fost oprită de utilizator.")
            self.store.set_run(status="stopped", note="Corectură oprită de utilizator.")
            self.store.emit({"type": "run", "run": self.store.state.get("run", {})})
            raise
        finally:
            self._reconsider_task = None

    async def start(self, budget_minutes: Optional[float] = None):
        if self.is_running:
            logger.warning("Orchestratorul rulează deja.")
            return

        self._stop_event.clear()
        self.budget_minutes = budget_minutes
        self.start_time = time.time()
        self.store.set_run(status="running", budget_minutes=budget_minutes, start_time=self.start_time)

        self._build_agents()

        # Pornim agenții în paralel
        self._tasks = [
            asyncio.create_task(self.extractor.run(self._stop_event), name="extractor"),
            asyncio.create_task(self.sequencer.run(self._stop_event), name="sequencer"),
            asyncio.create_task(self.critic.run(self._stop_event), name="critic"),
        ]

        # Pornim routerul de mesaje și pacer-ul
        self._router_task = asyncio.create_task(self._message_router_loop(), name="router")
        self._pacer_task = asyncio.create_task(self._pacer_loop(), name="pacer")

        logger.info("Toți agenții au fost lansați cu succes. Buget: %s minute.", budget_minutes)

    async def stop(self):
        """Oprire prematură cooperativă. Munca parțială rămâne intactă în GraphStore."""
        if not self.is_running and not self._stop_event.is_set():
            return

        logger.info("Oprire prematură solicitată de utilizator...")
        self._stop_event.set()

        if self._reconsider_task and not self._reconsider_task.done():
            self._reconsider_task.cancel()

        for t in self._tasks:
            if t and not t.done():
                t.cancel()

        if self._pacer_task and not self._pacer_task.done():
            self._pacer_task.cancel()
        if self._router_task and not self._router_task.done():
            self._router_task.cancel()

        # Așteptăm oprirea
        all_tasks = [t for t in self._tasks if t]
        if self._reconsider_task:
            all_tasks.append(self._reconsider_task)
        await asyncio.gather(*all_tasks, return_exceptions=True)
        self._tasks.clear()
        self._reconsider_task = None

        self.store.set_run(status="stopped", note="Oprit de utilizator.")
        self.store.save()
        self.store.emit({"type": "run", "run": self.store.state.get("run", {})})
        logger.info("Agenții au fost opriți. Starea parțială este salvată.")

    async def resume(self):
        """Reia execuția din punctul unde a fost oprită."""
        if self.is_running:
            return
        await self.start(budget_minutes=self.budget_minutes)

    async def reset(self):
        """Oprește agenții și curăță graful."""
        await self.stop()
        self.store.reset()

    def _has_pending_work(self) -> bool:
        """Verifică dacă mai există lucru activ sau în așteptare pentru oricare dintre cei 3 agenți."""
        for ag in (self.extractor, self.sequencer, self.critic):
            if ag and (getattr(ag, "busy", False) or not ag.inbox.empty()):
                return True

        current_disc_ids = set(self.store.disciplines.keys())
        done_disc_ids = set(self.store.progress.get("phase_a_disciplines", []))
        if len(current_disc_ids) >= 2 and (
            not self.store.progress.get("phase_a_done")
            or bool(current_disc_ids - done_disc_ids)
        ):
            if self.sequencer and self.sequencer.is_running:
                return True

        with_topics = self.store.disciplines_with_topics()
        extracted_set = set(self.store.progress.get("extracted", []))
        if self.extractor and self.extractor.is_running:
            has_unextracted = any(
                d.items and self.store.is_discipline_selected(d.id)
                and (d.id not in extracted_set or d.id not in with_topics)
                for d in self.store.disciplines.values()
            )
            if has_unextracted:
                return True

        active_topics = self.store.active_topics()
        sequenced_set = set(self.store.progress.get("sequenced", []))
        if any(t["id"] not in sequenced_set for t in active_topics):
            return True

        cross_done = set(self.store.progress.get("cross_sequenced", []))
        topic_edges = self.store.edges("topic")
        for d_edge in self.store.edges("discipline"):
            d_src, d_dst = d_edge["src"], d_edge["dst"]
            pair_key = f"{d_src}>{d_dst}"
            src_topics = [t for t in active_topics if d_src in t.get("disciplines", [])]
            dst_topics = [t for t in active_topics if d_dst in t.get("disciplines", [])]
            if not src_topics or not dst_topics:
                continue
            src_tids = {t["id"] for t in src_topics}
            dst_tids = {t["id"] for t in dst_topics}
            has_cross_edge = any((e["src"] in src_tids and e["dst"] in dst_tids) for e in topic_edges)
            if not (pair_key in cross_done and has_cross_edge):
                return True

        reviewed_set = set(self.store.progress.get("reviewed", []))
        if any(e["status"] == "proposed" and e["id"] not in reviewed_set for e in topic_edges):
            return True

        return False

    async def _message_router_loop(self):
        """Rutează mesajele din GraphStore către cozile inbox ale agenților destinatari și detectează finalizarea."""
        last_seen_msg_id = len(self.store.state.get("messages", []))
        if self.store.state.get("messages"):
            last_seen_msg_id = self.store.state["messages"][-1]["id"]
        agents_map = {
            "extractor": self.extractor,
            "sequencer": self.sequencer,
            "critic": self.critic,
        }
        idle_ticks = 0

        while not self._stop_event.is_set():
            msgs = self.store.state.get("messages", [])
            new_msgs = [m for m in msgs if m["id"] > last_seen_msg_id]
            for m in new_msgs:
                last_seen_msg_id = max(last_seen_msg_id, m["id"])
                rec = m.get("to")
                if rec == "all":
                    for ag in agents_map.values():
                        if ag:
                            await ag.inbox.put(m)
                elif rec in agents_map and agents_map[rec]:
                    await agents_map[rec].inbox.put(m)

            if (time.time() - self.start_time) >= 1.8 and not new_msgs and not self._has_pending_work():
                idle_ticks += 1
                if idle_ticks >= 6:
                    logger.info("Toate sarcinile selectate și conexiunile din harta de materii au fost finalizate.")
                    asyncio.create_task(self._complete_when_done())
                    break
            else:
                idle_ticks = 0

            await asyncio.sleep(0.15)

    async def _complete_when_done(self):
        """Oprește bucla agenților în mod curat după finalizarea tuturor sarcinilor curente."""
        if self._stop_event.is_set():
            return
        self._stop_event.set()
        for t in self._tasks:
            if t and not t.done():
                t.cancel()
        if self._pacer_task and not self._pacer_task.done():
            self._pacer_task.cancel()
        await asyncio.gather(*[t for t in self._tasks if t], return_exceptions=True)
        self._tasks.clear()
        self.store.set_run(status="completed", note="Generare finalizată.")
        self.store.save()
        self.store.emit({"type": "run", "run": self.store.state.get("run", {})})

    async def _pacer_loop(self):
        """Rulează periodic (la fiecare minut) pentru a regla ritmul agenților."""
        while not self._stop_event.is_set():
            await self._update_pacing()
            await asyncio.sleep(30.0)  # Verifică la fiecare 30 secunde

    async def _update_pacing(self):
        if not self.budget_minutes or self.budget_minutes <= 0:
            level = "normal"
            self.pace_info = {"level": level, "remaining_min": 999.0, "pressure": 1.0}
        else:
            elapsed_min = (time.time() - self.start_time) / 60.0
            remaining_min = max(0.0, self.budget_minutes - elapsed_min)

            # Calcul muncă rămasă
            total_disc = len(self.store.disciplines)
            extracted_disc = len(self.store.progress.get("extracted", []))
            remaining_disc = max(0, total_disc - extracted_disc)

            active_topics = self.store.active_topics()
            unsequenced_topics = len([t for t in active_topics if t["id"] not in self.store.progress.get("sequenced", [])])
            proposed_edges = len([e for e in self.store.edges("topic") if e["status"] == "proposed"])

            remaining_work_units = (remaining_disc * 3.0) + (unsequenced_topics * 1.0) + (proposed_edges * 0.5)

            if remaining_min <= 0.5 or (elapsed_min / self.budget_minutes) > 0.92:
                level = "finishing"
                pressure = 2.5
            else:
                # Estimăm câte unități se fac per minut
                work_done = (extracted_disc * 3.0) + len(self.store.progress.get("sequenced", []))
                rate = max(1.0, work_done / max(0.2, elapsed_min))
                estimated_time_needed = remaining_work_units / rate
                pressure = estimated_time_needed / max(0.1, remaining_min)

                if pressure < 0.6:
                    level = "deep"
                elif pressure <= 1.1:
                    level = "normal"
                elif pressure <= 1.7:
                    level = "fast"
                else:
                    level = "triage"

            self.pace_info = {
                "level": level,
                "remaining_min": round(remaining_min, 1),
                "pressure": round(pressure, 2),
                "remaining_work": round(remaining_work_units, 1),
            }

        # Transmitem ritmul fiecărui agent activ
        for ag in (self.extractor, self.sequencer, self.critic):
            if ag:
                ag.set_pace(self.pace_info)

        self.store.emit({"type": "pacer_update", "pace": self.pace_info})

        # Dacă timpul a expirat complet, încheiem
        if self.budget_minutes and self.pace_info["remaining_min"] <= 0:
            logger.info("Bugetul de timp a expirat. Finalizăm procesarea...")
            await self._finalize_run()

    async def _finalize_run(self):
        """Finalizare la expirarea timpului: acceptă muchiile rezonabile rămase propuse și salvează."""
        for e in self.store.edges("topic"):
            if e["status"] == "proposed":
                if e.get("confidence", 0.0) >= 0.65:
                    self.store.set_edge_status(e["id"], "accepted", author="orchestrator", text="Auto-acceptat la finalizarea bugetului.")
                else:
                    self.store.set_edge_status(e["id"], "rejected", author="orchestrator", text="Respins la finalizare din lipsă de timp pentru revizie.")
        self.store.set_run(status="completed", note="Finalizat conform bugetului de timp.")
        self.store.save()
        await self.stop()

Coordonator = Orchestrator

# ── Aliasuri metodologice românești (1-2 cuvinte) ─────────────────────────────
Orchestrator.porneste = Orchestrator.start
Orchestrator.opreste = Orchestrator.stop
Orchestrator.actualizeaza_ritm = Orchestrator._update_pacing
Coordonator = Orchestrator
