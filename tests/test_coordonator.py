import asyncio
import pytest
from pathlib import Path
from app.backend.curricula import Discipline, Item
from app.backend.depozit import Depozit, GraphStore
from app.backend.agents.coordonator import Orchestrator, Coordonator
from app.backend.agents.extractor import TopicExtractorAgent, ExtractorTematici
from app.backend.agents.secventiator import SequencerAgent, SecventiatorPreconditii
from app.backend.agents.critic import CriticAgent
from app.backend.agents.llm import MockLLM
from app.backend.setari import save_settings, load_settings


@pytest.mark.asyncio
async def test_multi_agent_pipeline_with_mock(tmp_path: Path, monkeypatch):
    import app.backend.setari as settings_mod
    monkeypatch.setattr(settings_mod, "SETTINGS_FILE", tmp_path / "test_settings.json")
    # Creăm un set mic de discipline test
    disc1 = Discipline(
        id="anul_1/sem_1/PCLP",
        title="Programarea Calculatoarelor",
        initials="PCLP",
        program="licenta",
        year=1,
        semester=1,
        sem_index=1,
        preconditii="Nu este cazul",
        competente="Fundamente C/C++",
        items=[Item("curs_1", "curs", "Sintaxa limbajului C și variabile"), Item("curs_2", "curs", "Structuri de control și funcții")],
    )
    disc2 = Discipline(
        id="anul_1/sem_2/SD",
        title="Structuri de Date",
        initials="SD",
        program="licenta",
        year=1,
        semester=2,
        sem_index=2,
        preconditii="PCLP",
        competente="Liste, stive, cozi, arbori",
        items=[Item("curs_1", "curs", "Alocare dinamică și liste înlănțuite"), Item("curs_2", "curs", "Arbori binari de căutare")],
    )

    state_file = tmp_path / "test_state.json"
    store = GraphStore([disc1, disc2], path=state_file)
    orchestrator = Orchestrator(store)

    # 1. Verificăm că fără cheie configurată se aruncă ValueError clar
    settings = load_settings()
    settings["shared_key"] = True
    for a in ("extractor", "sequencer", "critic"):
        settings["agents"][a]["api_key"] = ""
    save_settings(settings)

    with pytest.raises(ValueError, match="Cheia API Vertex AI"):
        await orchestrator.start()

    # 2. Folosim MockLLM pentru a testa pipeline-ul asincron complet
    def mock_build():
        orchestrator.extractor = TopicExtractorAgent(store, MockLLM())
        orchestrator.sequencer = SequencerAgent(store, MockLLM())
        orchestrator.critic = CriticAgent(store, MockLLM())

    orchestrator._build_agents = mock_build

    # Pornim agenții
    await orchestrator.start(budget_minutes=2.0)
    assert orchestrator.is_running is True

    # Așteptăm câteva cicluri de lucru
    await asyncio.sleep(1.0)

    # Oprim prematur
    await orchestrator.stop()
    assert orchestrator.is_running is False

    # Verificăm că munca parțială este vizibilă
    topics = store.active_topics()
    assert len(topics) > 0, "Expected at least one topic extracted"
    assert len(store.progress["extracted"]) > 0

    # Reuăm execuția
    await orchestrator.resume()
    await asyncio.sleep(0.4)
    await orchestrator.stop()

    # Reset
    await orchestrator.reset()
    assert len(store.active_topics()) == 0


@pytest.mark.asyncio
async def test_reconsider_agents_with_mock(tmp_path: Path):
    disc1 = Discipline(
        id="anul_1/sem_1/PCLP",
        title="Programarea Calculatoarelor",
        initials="PCLP",
        program="licenta",
        year=1,
        semester=1,
        sem_index=1,
        preconditii="Nu este cazul",
        competente="Fundamente C/C++",
        items=[Item("curs_1", "curs", "Sintaxa limbajului C și variabile")],
        bibliography=["Kernighan & Ritchie - The C Programming Language"],
    )
    store = GraphStore([disc1], path=tmp_path / "test_reconsider_state.json")
    tid1 = store.add_topic(title="Sintaxa C", summary="Variabile si tipuri", discipline=disc1.id, sources=[], author="test")
    tid2 = store.add_topic(title="Functii C", summary="Functii si parametri", discipline=disc1.id, sources=[], author="test")

    orchestrator = Orchestrator(store)
    orchestrator.extractor = TopicExtractorAgent(store, MockLLM())
    orchestrator.sequencer = SequencerAgent(store, MockLLM())
    orchestrator.critic = CriticAgent(store, MockLLM())

    # Test reconsider Extractor
    res_ext = await orchestrator.reconsider_agent("extractor", [tid1, tid2])
    assert "updated" in res_ext

    # Test reconsider Sequencer
    res_seq = await orchestrator.reconsider_agent("sequencer", [tid1, tid2])
    assert "added" in res_seq

    # Test reconsider Critic
    res_crt = await orchestrator.reconsider_agent("critic", [tid1, tid2])
    assert "edges_reviewed" in res_crt
    # Sistemul trebuie să treacă în pauză (status = stopped) la terminarea task-ului de reconsiderare
    assert store.state["run"]["status"] == "stopped"

    # Test reconsider cu instrucțiune custom utilizator
    res_custom = await orchestrator.reconsider_agent("extractor", [tid1, tid2], custom_instruction="Redenumește clar")
    assert "updated" in res_custom
    assert store.state["run"]["status"] == "stopped"

    # Test feedback utilizator stocat și injectat în prompt
    store.add_message("user", "all", "user_feedback", "Separă conceptul de pointeri de alocarea dinamică.")
    feedbacks = store.get_user_feedbacks()
    assert len(feedbacks) == 1
    assert "pointeri" in feedbacks[0]
    prompt_snippet = store.get_user_feedback_prompt()
    assert "CORECTURI ȘI INSTRUCȚIUNI" in prompt_snippet
    assert "pointeri" in prompt_snippet
