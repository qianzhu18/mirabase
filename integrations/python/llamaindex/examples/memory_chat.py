"""LlamaIndex ``Memory`` with Mirabase as its long-term memory block: what one process learns, a fresh one recalls.

    export MIRABASE_API_KEY=...          # and MIRABASE_API_URL for a local stack
    uv run --python 3.13 python examples/memory_chat.py session ada     # a short chat, then the flush
    uv run --python 3.13 python examples/memory_chat.py recall ada "What should I cook tonight?"

Only messages that ``Memory`` flushes out of its short-term buffer reach a memory block. ``Memory`` flushes when the
short-term messages pass ``token_limit * chat_history_token_ratio`` tokens; whatever is still in the buffer when the
process ends never reaches Mirabase unless you hand it over, as ``end_session`` does here. No model is called: put
``memory`` into an agent (``agent.run(..., memory=memory)``) for a real chat.
"""

from __future__ import annotations

import asyncio
import sys

from llama_index.core.llms import ChatMessage
from llama_index.core.memory import Memory
from llama_index.core.storage.chat_store.base_db import MessageStatus
from mirabase import Mirabase

from mirabase_llamaindex import MirabaseMemoryBlock

CHAT = [
    ("user", "Hi, I'm Ada. I am vegetarian and I don't eat mushrooms."),
    ("assistant", "Noted: vegetarian, no mushrooms."),
    ("user", "I cook on weeknights and have about thirty minutes."),
    ("assistant", "Quick weeknight recipes it is."),
    ("user", "My partner is allergic to peanuts."),
    ("assistant", "I'll keep peanuts out of every suggestion."),
]


def memory_for(user: str, session_id: str) -> tuple[Memory, MirabaseMemoryBlock]:
    # One Space per end user: nothing one user says is read back for another.
    block = MirabaseMemoryBlock(Mirabase().space_for(f"llamaindex-demo-{user}"), budget_tokens=800)
    # A small buffer, so this short chat overflows it: the oldest turns are flushed to the block as it goes.
    memory = Memory.from_defaults(session_id=session_id, token_limit=60, memory_blocks=[block])
    return memory, block


async def end_session(memory: Memory, block: MirabaseMemoryBlock) -> None:
    """Hand the turns still in the short-term buffer to Mirabase: ``Memory`` only flushes what overflows it."""
    remaining = await memory.aget_all(status=MessageStatus.ACTIVE)
    await block.aput(remaining, session_id=memory.session_id)


async def session(user: str) -> None:
    memory, block = memory_for(user, session_id=f"chat-{user}-1")
    for role, text in CHAT:
        await memory.aput(ChatMessage(role=role, content=text))
    archived = await memory.aget_all(status=MessageStatus.ARCHIVED)
    print(f"Flushed to Mirabase while chatting: {len(archived)} of {len(CHAT)} messages.")
    await end_session(memory, block)
    print("Handed the rest over at the end of the session. Mirabase distills memories from them in the background.")


async def recall(user: str, question: str) -> None:
    # A fresh process and a new session: the short-term buffer is empty, so anything about Ada comes from Mirabase.
    memory, _ = memory_for(user, session_id=f"chat-{user}-2")
    for message in await memory.aget(input=question):
        print(f"[{message.role.value}] {message.content}")


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "session":
        asyncio.run(session(sys.argv[2]))
    elif len(sys.argv) == 4 and sys.argv[1] == "recall":
        asyncio.run(recall(sys.argv[2], sys.argv[3]))
    else:
        sys.exit('usage: memory_chat.py session <user> | memory_chat.py recall <user> "<question>"')
