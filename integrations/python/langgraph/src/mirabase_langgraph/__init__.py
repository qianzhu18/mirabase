"""Mirabase for LangGraph: a long-term memory store (``BaseStore``) whose items are versioned files in a Mirabase
Space, searchable by meaning without an embedder of your own.

    from langgraph.graph import StateGraph
    from mirabase import Mirabase
    from mirabase_langgraph import MirabaseStore

    store = MirabaseStore(Mirabase().space_for("user-42"))
    store.put(("user-42", "memories"), "diet", {"text": "Ada is vegetarian."})
    store.search(("user-42", "memories"), query="what does Ada eat?")
    graph = builder.compile(store=store)
"""

from ._paths import DEFAULT_ROOT, PathError, item_path
from ._store import MirabaseStore

__version__ = "0.11.0"

__all__ = ["DEFAULT_ROOT", "MirabaseStore", "PathError", "__version__", "item_path"]
