import asyncio
import json
import subprocess
from pathlib import Path
from typing import Any

from agents import Agent, Model, ModelResponse, Runner, Usage, set_tracing_disabled
from agents.items import ResponseFunctionToolCall, ResponseOutputMessage, ResponseOutputText
from fakes import answer, body, client_for, entry, hit, receipt, service_stores

from mirabase_openai_agents import MirabaseSession, mirabase_tools
from mirabase_openai_agents._shared import ConversationStore

# Tracing would export to OpenAI; these tests make no call beyond 127.0.0.1.
set_tracing_disabled(True)


def say(text: str) -> ResponseOutputMessage:
    return ResponseOutputMessage(
        id="msg_1",
        type="message",
        role="assistant",
        status="completed",
        content=[ResponseOutputText(type="output_text", text=text, annotations=[])],
    )


class ScriptedModel(Model):
    """A model that answers from a script and remembers what it was sent. No network, no paid call."""

    def __init__(self, replies: list[list[Any]]) -> None:
        self.replies = replies
        self.inputs: list[Any] = []

    async def get_response(self, system_instructions, input, *args, **kwargs) -> ModelResponse:
        self.inputs.append(input)
        return ModelResponse(output=self.replies.pop(0), usage=Usage(), response_id=None)

    def stream_response(self, *args, **kwargs):
        raise NotImplementedError


def test_an_agent_calls_mirabase_answer(server):
    mb = client_for(server)
    server.route("POST", "/v2/retrieval/answer", {"json": answer("Friday [c1]", [hit(1, "We ship on Friday.")])})
    call = ResponseFunctionToolCall(
        id="fc_1",
        call_id="call_1",
        type="function_call",
        name="mirabase_answer",
        arguments='{"question":"When do we ship?"}',
        status="completed",
    )
    model = ScriptedModel([[call], [say("We ship on Friday.")]])
    agent = Agent(name="Assistant", model=model, tools=mirabase_tools(mb, read_only=True))
    result = Runner.run_sync(agent, "When do we ship?")
    assert result.final_output == "We ship on Friday."
    output = next(item for item in model.inputs[1] if item.get("type") == "function_call_output")
    assert json.loads(output["output"])["citations"][0]["path"] == "/notes/1.md"
    assert body(server.to("POST", "/v2/retrieval/answer")[0]) == {"question": "When do we ship?"}


def test_tools_are_strict_and_named_like_everywhere_else(server):
    tools = mirabase_tools(client_for(server))
    assert [tool.name for tool in tools] == [
        "mirabase_search",
        "mirabase_answer",
        "mirabase_read_file",
        "mirabase_write_file",
        "mirabase_list_files",
    ]
    assert all(tool.strict_json_schema for tool in tools)


def stored_batch(server, mb, entry_id: str, session_id: str, messages: list[tuple[str, str]]) -> None:
    """Stores these messages as the store would, and serves the batch back as ``entry_id`` the way the service
    stores it (``fakes.service_stores``)."""
    server.queue("POST", "/v2/spaces/spc_default/ingest", {"json": receipt})
    ConversationStore(mb, session_id).add(messages)
    metadata, text = service_stores(body(server.to("POST", "/v2/spaces/spc_default/ingest")[-1]))
    server.route(
        "GET", "/v2/entries", {"json": {"data": [entry(entry_id, "2026-11-17T10:00:01Z", session_id, metadata)]}}
    )
    server.route("GET", f"/v2/entries/{entry_id}/content", {"json": {"entry_id": entry_id, "text": text}})
    server.requests.clear()


def test_session_reads_history_and_stores_the_turn(server):
    mb = client_for(server)
    stored_batch(server, mb, "ent_a", "chat-1", [("user", "I am vegetarian."), ("assistant", "Noted.")])
    server.route("POST", "/v2/spaces/spc_default/ingest", {"json": receipt})
    model = ScriptedModel([[say("Try the lentil soup.")]])
    session = MirabaseSession(mb, "chat-1")
    result = Runner.run_sync(Agent(name="Cook", model=model), "What should I eat?", session=session)
    assert result.final_output == "Try the lentil soup."
    assert [item.get("role") for item in model.inputs[0]] == ["user", "assistant", "user"]
    stored = body(server.to("POST", "/v2/spaces/spc_default/ingest")[0])
    assert stored["session_id"] == "chat-1"
    assert [(m["role"], m["content"]) for m in stored["messages"]] == [
        ("user", "What should I eat?"),
        ("assistant", "Try the lentil soup."),
    ]
    assert len(asyncio.run(session.get_items(limit=2))) == 2


def test_pop_and_clear(server):
    mb = client_for(server)
    stored_batch(server, mb, "ent_a", "chat-2", [("user", "Hi"), ("assistant", "Hello")])
    server.route("DELETE", "/v2/entries/ent_a", {"json": {"entry_id": "ent_a"}})
    server.route("DELETE", "/v2/entries/ent_b", {"json": {"entry_id": "ent_b"}})
    server.route("POST", "/v2/spaces/spc_default/ingest", {"json": {**receipt, "entry_id": "ent_b"}})
    session = MirabaseSession(mb, "chat-2")
    popped = asyncio.run(session.pop_item())
    assert popped["content"][0]["text"] == "Hello"
    assert len(server.to("DELETE", "/v2/entries/ent_a")) == 1
    assert [m["content"] for m in body(server.to("POST", "/v2/spaces/spc_default/ingest")[0])["messages"]] == ["Hi"]
    assert asyncio.run(session.get_items()) == [{"role": "user", "content": "Hi"}]
    asyncio.run(session.clear_session())
    assert asyncio.run(session.get_items()) == []


def test_shared_module_is_in_sync():
    script = Path(__file__).resolve().parents[3] / "scripts" / "sync-shared.mjs"
    subprocess.run(["node", str(script), "--check"], check=True)
