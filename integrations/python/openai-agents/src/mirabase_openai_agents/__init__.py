"""Mirabase for the OpenAI Agents SDK (Python): tools and a session backed by Mirabase conversations.

from agents import Agent, Runner
from mirabase import Mirabase
from mirabase_openai_agents import MirabaseSession, mirabase_tools

mb = Mirabase().space_for("user-42")
agent = Agent(name="Assistant", tools=mirabase_tools(mb))
result = Runner.run_sync(agent, "What did we decide?", session=MirabaseSession(mb, "chat-1"))
"""

from ._session import MirabaseSession
from ._tools import mirabase_tools

__version__ = "0.11.0"

__all__ = ["MirabaseSession", "__version__", "mirabase_tools"]
