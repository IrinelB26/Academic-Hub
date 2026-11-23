"""
baza.py - Arhitectura de bază pentru agenții cognitivi autonomi.
Definește protocolul de comunicare asincronă bazat pe cozi de mesaje și starea operațională.
"""

from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from ..depozit import Depozit, GraphStore
    from .llm import BaseLLM

logger = logging.getLogger("arbore.agent")


class AgentBaza:
    """
    Clasa abstractă de bază pentru agenții din sistemul multi-agent academic.
    Asigură recepționarea asincronă a mesajelor, ajustarea ritmului (pace) și înregistrarea deciziilor.
    """
    def __init__(self, nume: str, depozit: "Depozit", llm: "BaseLLM"):
        self.name = nume
        self.nume = nume
        self.store = depozit
        self.depozit = depozit
        self.llm = llm
        self.inbox: asyncio.Queue = asyncio.Queue()
        self.pace_level: str = "normal"  # deep | normal | fast | triage | finishing
        self.time_remaining_min: float = 0.0
        self.is_running: bool = False
        self._current_task: asyncio.Task | None = None

    def set_pace(self, pace: dict):
        """Ajustează ritmul de lucru și timpul rămas conform planificării coordonatorului."""
        self.pace_level = pace.get("level", "normal")
        self.time_remaining_min = pace.get("remaining_min", 0.0)

    def send_message(self, recipient: str, msg_type: str, text: str, payload: dict | None = None):
        """Publică un mesaj pe magistrala de evenimente a depozitului de stare."""
        self.store.add_message(
            sender=self.name,
            recipient=recipient,
            mtype=msg_type,
            text=text,
            payload=payload or {},
        )

    async def run(self, stop_event: asyncio.Event):
        """Bucla asincronă de execuție a agentului. Se implementează specific în fiecare agent derivat."""
        raise NotImplementedError

    async def handle_message(self, msg: dict):
        """Procesează un mesaj primit în coada proprie de recepție (inbox)."""
        pass


# Alias pentru compatibilitate
BaseAgent = AgentBaza
