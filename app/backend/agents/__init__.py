"""
Pachetul agenților inteligenți academici (Extractor, Secvențiator, Critic, Coordonator).
Include arhitectura multi-agent pentru sinteza automată și rafinarea arborilor curriculari.
"""
from .baza import AgentBaza
from .extractor import TopicExtractorAgent
from .secventiator import SequencerAgent
from .critic import CriticAgent
from .coordonator import Orchestrator

# Denumiri academice în limba română (1-2 cuvinte)
ExtractorTematici = TopicExtractorAgent
SecventiatorPreconditii = SequencerAgent
CriticBibliografic = CriticAgent
Coordonator = Orchestrator

__all__ = [
    "AgentBaza",
    "TopicExtractorAgent",
    "SequencerAgent",
    "CriticAgent",
    "Orchestrator",
    "ExtractorTematici",
    "SecventiatorPreconditii",
    "CriticBibliografic",
    "Coordonator",
]

