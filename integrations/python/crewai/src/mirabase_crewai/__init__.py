"""Mirabase for CrewAI: tools (search, answer, read, write and list files), a knowledge storage, so an agent's or a
crew's knowledge is searched in Mirabase instead of a local vector store, and a unified ``Memory`` on Mirabase.

    from crewai import Agent
    from mirabase import Mirabase
    from mirabase_crewai import mirabase_knowledge, mirabase_tools

    mb = Mirabase()
    agent = Agent(role="Researcher", goal="Answer from our notes", backstory="...",
                  tools=mirabase_tools(mb), knowledge=mirabase_knowledge(mb))
"""

from ._knowledge import MirabaseKnowledgeStorage, mirabase_knowledge
from ._memory import MirabaseMemory
from ._tools import mirabase_tools

__version__ = "0.11.0"

__all__ = ["MirabaseKnowledgeStorage", "MirabaseMemory", "__version__", "mirabase_knowledge", "mirabase_tools"]
