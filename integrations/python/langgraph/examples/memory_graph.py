"""A LangGraph graph with long-term memory in Mirabase: each user's memories are JSON files in their own Space.

    export MIRABASE_API_KEY=...          # and MIRABASE_API_URL for a local stack
    uv run --python 3.13 python examples/memory_graph.py ada "I am vegetarian"
    uv run --python 3.13 python examples/memory_graph.py ada "what should I cook tonight?"

No model is called: the graph stores what the user says and shows what it recalls for the next message. Put your
model call in `respond` and the recalled memories in its prompt.
"""

from __future__ import annotations

import sys
import uuid
from typing import TypedDict

from langgraph.graph import START, StateGraph
from langgraph.runtime import Runtime
from mirabase import Mirabase

from mirabase_langgraph import MirabaseStore


class State(TypedDict):
    user: str
    message: str
    recalled: list[str]


def respond(state: State, runtime: Runtime[None]) -> dict[str, list[str]]:
    assert runtime.store is not None
    namespace = (state["user"], "memories")
    recalled = [item.value["text"] for item in runtime.store.search(namespace, query=state["message"], limit=5)]
    runtime.store.put(namespace, str(uuid.uuid4()), {"text": state["message"]})
    return {"recalled": recalled}


def main(user: str, message: str) -> None:
    mb = Mirabase()
    # One Space per end user: nothing one user stores is visible to another.
    store = MirabaseStore(mb.space_for(f"langgraph-demo-{user}"))
    graph = StateGraph(State).add_node("respond", respond).add_edge(START, "respond").compile(store=store)
    result = graph.invoke({"user": user, "message": message, "recalled": []})
    print("Recalled before this message:", result["recalled"] or "nothing yet")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("usage: memory_graph.py <user> <message>")
    main(sys.argv[1], sys.argv[2])
