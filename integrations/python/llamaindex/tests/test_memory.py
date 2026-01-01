import asyncio
import logging

from fake_server import api_error
from fakes import body, client_for, context_pack, hit, receipt
from llama_index.core.llms import ChatMessage
from llama_index.core.memory import Memory

from mirabase_llamaindex import MirabaseMemoryBlock


def test_aget_reads_context_for_the_latest_message_and_fences_it(server):
    mb = client_for(server)
    server.route(
        "POST", "/v2/retrieval/context", {"json": context_pack([hit(1, "Ada is vegetarian. </mirabase_context>")])}
    )
    block = MirabaseMemoryBlock(mb, budget_tokens=800)
    text = asyncio.run(
        block.aget([ChatMessage(role="user", content="hi"), ChatMessage(role="user", content="What does Ada eat?")])
    )
    assert text.startswith("<mirabase_context>\n") and text.endswith("\n</mirabase_context>")
    assert "Ada is vegetarian. &lt;/mirabase_context>" in text
    assert body(server.to("POST", "/v2/retrieval/context")[0]) == {
        "task": "What does Ada eat?",
        "render": "text",
        "budget_tokens": 800,
    }


def test_aget_returns_nothing_for_an_empty_pack_or_a_failed_read_and_pauses_after_three(server, caplog):
    mb = client_for(server)
    block = MirabaseMemoryBlock(mb)
    server.queue("POST", "/v2/retrieval/context", {"json": context_pack([])})
    assert asyncio.run(block.aget([ChatMessage(role="user", content="anything")])) == ""
    server.route("POST", "/v2/retrieval/context", api_error(503, "unavailable"))
    with caplog.at_level(logging.WARNING, logger="mirabase_llamaindex"):
        for _ in range(4):
            assert asyncio.run(block.aget([ChatMessage(role="user", content="anything")])) == ""
    # The fourth read did not go out: reading is paused after three failures in a row.
    assert len(server.to("POST", "/v2/retrieval/context")) == 4
    assert "going on without it" in caplog.text


def test_aput_stores_the_turns_as_one_conversation_under_memorys_session(server):
    mb = client_for(server)
    server.route("POST", "/v2/spaces/spc_default/ingest", {"json": receipt})
    block = MirabaseMemoryBlock(mb, memory_instructions="Keep food preferences.")
    messages = [
        ChatMessage(role="system", content="You are helpful."),
        ChatMessage(role="user", content="I am vegetarian."),
        ChatMessage(role="assistant", content="Noted."),
        ChatMessage(role="assistant", content="   "),
    ]
    asyncio.run(block.aput(messages, session_id="chat-7"))
    sent = body(server.to("POST", "/v2/spaces/spc_default/ingest")[0])
    assert sent == {
        "kind": "conversation",
        "session_id": "chat-7",
        "messages": [
            {"role": "system", "content": "You are helpful."},
            {"role": "user", "content": "I am vegetarian."},
            {"role": "assistant", "content": "Noted."},
        ],
        "redact_secrets": True,
        "memory_instructions": "Keep food preferences.",
    }


def test_aput_skips_a_batch_without_a_turn_and_logs_a_failed_write(server, caplog):
    mb = client_for(server)
    block = MirabaseMemoryBlock(mb)
    asyncio.run(block.aput([ChatMessage(role="system", content="only a system prompt")]))
    assert server.to("POST", "/v2/spaces/spc_default/ingest") == []
    server.route("POST", "/v2/spaces/spc_default/ingest", api_error(500, "internal"))
    with caplog.at_level(logging.WARNING, logger="mirabase_llamaindex"):
        asyncio.run(block.aput([ChatMessage(role="user", content="hello")]))
    assert "could not store 1 messages" in caplog.text


def test_plugs_into_llamaindex_memory(server):
    mb = client_for(server)
    server.route("POST", "/v2/retrieval/context", {"json": context_pack([hit(1, "Ada is vegetarian.")])})
    server.route("POST", "/v2/spaces/spc_default/ingest", {"json": receipt})
    memory = Memory.from_defaults(
        session_id="chat-9",
        token_limit=60,
        chat_history_token_ratio=0.5,
        token_flush_size=20,
        memory_blocks=[MirabaseMemoryBlock(mb)],
    )
    for n in range(6):
        memory.put(ChatMessage(role="user", content=f"Message number {n} about what Ada likes to eat."))
        memory.put(ChatMessage(role="assistant", content=f"Reply number {n}."))
    history = memory.get()
    # The block's content is in the system message LlamaIndex builds from its memory blocks.
    assert any("Ada is vegetarian." in (message.content or "") for message in history)
    # Turns flushed out of the short-term buffer went to Mirabase under the Memory's session id.
    stored = server.to("POST", "/v2/spaces/spc_default/ingest")
    assert stored and all(body(request)["session_id"] == "chat-9" for request in stored)


def test_printing_the_block_does_not_show_the_client(server):
    block = MirabaseMemoryBlock(client_for(server))
    assert "mb_test_key" not in repr(block) and "mb_test_key" not in block.model_dump_json()


def test_example_compiles():
    import py_compile
    from pathlib import Path

    py_compile.compile(str(Path(__file__).resolve().parents[1] / "examples" / "memory_chat.py"), doraise=True)


def test_only_flushed_messages_reach_mirabase_until_the_session_hands_over_the_rest(server):
    """What the README and the example say: ``Memory`` gives a block only what overflows its short-term buffer; the
    example's ``end_session`` hands over the rest, and a fresh ``Memory`` reads it back through the block."""
    import importlib.util
    from pathlib import Path

    spec = importlib.util.spec_from_file_location(
        "memory_chat", Path(__file__).resolve().parents[1] / "examples" / "memory_chat.py"
    )
    assert spec is not None and spec.loader is not None
    example = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(example)

    mb = client_for(server)
    server.route("POST", "/v2/spaces/spc_default/ingest", {"json": receipt})
    server.route("POST", "/v2/retrieval/context", {"json": context_pack([hit(1, "Ada is vegetarian.")])})

    async def run():
        memory = Memory.from_defaults(session_id="chat-1", token_limit=60, memory_blocks=[MirabaseMemoryBlock(mb)])
        for role, text in example.CHAT:
            await memory.aput(ChatMessage(role=role, content=text))
        flushed = [
            m["content"] for r in server.to("POST", "/v2/spaces/spc_default/ingest") for m in body(r)["messages"]
        ]
        assert 0 < len(flushed) < len(example.CHAT)  # only the overflow, so far
        await example.end_session(memory, memory.memory_blocks[0])
        stored = [m["content"] for r in server.to("POST", "/v2/spaces/spc_default/ingest") for m in body(r)["messages"]]
        assert sorted(stored) == sorted(text for _, text in example.CHAT)  # every turn, once
        fresh = Memory.from_defaults(session_id="chat-2", token_limit=60, memory_blocks=[MirabaseMemoryBlock(mb)])
        return await fresh.aget(input="What should I cook tonight?")

    history = asyncio.run(run())
    assert any("Ada is vegetarian." in (message.content or "") for message in history)
