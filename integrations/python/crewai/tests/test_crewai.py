import json
import subprocess
from pathlib import Path
from typing import Any

from crewai import Agent, Crew, Task
from crewai.knowledge.source.string_knowledge_source import StringKnowledgeSource
from crewai.llms.base_llm import BaseLLM
from fake_server import api_error
from fakes import answer, body, client_for, hit

from mirabase_crewai import MirabaseKnowledgeStorage, mirabase_knowledge, mirabase_tools


class ScriptedLLM(BaseLLM):
    """An LLM that answers from a script and remembers the prompts. No network, no paid call."""

    replies: list[str] = []
    prompts: list[str] = []

    def call(self, messages, tools=None, callbacks=None, available_functions=None, **kwargs: Any) -> str:
        text = messages if isinstance(messages, str) else "\n".join(str(m.get("content", "")) for m in messages)
        self.prompts.append(text)
        return self.replies.pop(0) if self.replies else "Final Answer: done"


def test_tools_validate_and_call_the_api(server):
    mb = client_for(server)
    server.route("POST", "/v2/retrieval/answer", {"json": answer("Friday [c1]", [hit(1, "We ship on Friday.")])})
    tools = mirabase_tools(mb)
    assert [tool.name for tool in tools] == [
        "mirabase_search",
        "mirabase_answer",
        "mirabase_read_file",
        "mirabase_write_file",
        "mirabase_list_files",
    ]
    answer_tool = next(tool for tool in tools if tool.name == "mirabase_answer")
    result = json.loads(answer_tool.run(question="When do we ship?"))
    assert result["citations"][0]["path"] == "/notes/1.md"
    search_tool = tools[0]
    assert set(search_tool.args_schema.model_fields) == {"query", "limit", "path"}
    assert search_tool.args_schema.model_fields["limit"].default is None


def test_knowledge_storage_searches_mirabase(server):
    mb = client_for(server)
    server.route(
        "POST", "/v2/retrieval/search", {"json": {"data": [hit(2, "Tina owns it."), hit(1, "We ship on Friday.")]}}
    )
    storage = MirabaseKnowledgeStorage(mb, path="/notes")
    results = storage.search(["launch owner", "ship date"], limit=2, metadata_filter={"team": "core"})
    assert [result["content"] for result in results] == ["We ship on Friday.", "Tina owns it."]
    assert results[0]["metadata"]["version_id"] == "ver_1"
    first = body(server.to("POST", "/v2/retrieval/search")[0])
    assert first == {"query": "launch owner", "limit": 2, "path": "/notes", "filter": {"metadata": {"team": "core"}}}


def test_a_query_longer_than_the_service_takes_is_cut_to_its_end(server):
    """, the same mismatch: a query over the service's limit (1,000 characters) was a 422."""
    mb = client_for(server)
    server.route("POST", "/v2/retrieval/search", {"json": {"data": [hit(1, "We ship on Friday.")]}})
    long = "Here is the whole thread. " * 80 + "  When do we ship? "
    assert len(MirabaseKnowledgeStorage(mb).search([long], limit=1)) == 1
    query = body(server.to("POST", "/v2/retrieval/search")[0])["query"]
    assert len(long) > 1000 >= len(query) and query.endswith("When do we ship?")


def test_sources_are_saved_once_and_reset_trashes_the_folder(server):
    mb = client_for(server)
    server.queue(
        "PUT", "/v2/spaces/spc_default/files", {"json": {"entry": {}, "version_id": "ver_x", "version_created": True}}
    )
    server.queue("PUT", "/v2/spaces/spc_default/files", api_error(412, "precondition_failed"))
    server.route("POST", "/v2/spaces/spc_default/tree/operations", {"json": {"results": []}})
    knowledge = mirabase_knowledge(
        mb,
        collection_name="Release Notes",
        sources=[
            StringKnowledgeSource(content="We ship on Friday."),
            StringKnowledgeSource(content="We ship on Friday."),
        ],
    )
    puts = server.to("PUT", "/v2/spaces/spc_default/files")
    assert len(puts) == 2
    assert puts[0].query["path"].startswith("/crewai/knowledge/Release-Notes/")
    assert puts[0].headers["If-None-Match"] == "*"
    knowledge.reset()
    operation = body(server.to("POST", "/v2/spaces/spc_default/tree/operations")[0])
    assert operation == {"operations": [{"op": "delete", "path": "/crewai/knowledge/Release-Notes", "recursive": True}]}


def test_an_agent_gets_mirabase_knowledge_in_its_prompt(server):
    mb = client_for(server)
    server.route("POST", "/v2/retrieval/search", {"json": {"data": [hit(1, "We ship on Friday.")]}})
    llm = ScriptedLLM(model="scripted", replies=["ship date", "Final Answer: Friday"], prompts=[])
    agent = Agent(
        role="Planner",
        goal="Answer from the team's notes",
        backstory="Knows the release plan.",
        llm=llm,
        knowledge=mirabase_knowledge(mb),
    )
    task = Task(description="When do we ship?", expected_output="A day", agent=agent)
    result = Crew(agents=[agent], tasks=[task]).kickoff()
    assert "Friday" in str(result)
    assert any("We ship on Friday." in prompt for prompt in llm.prompts)
    assert server.to("POST", "/v2/retrieval/search")


def test_shared_module_is_in_sync():
    script = Path(__file__).resolve().parents[3] / "scripts" / "sync-shared.mjs"
    subprocess.run(["node", str(script), "--check"], check=True)
