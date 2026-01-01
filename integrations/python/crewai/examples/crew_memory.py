"""A crew whose memory is Mirabase: what one run learns, the next run (and any other client of the Space) recalls.

    export MIRABASE_API_KEY=...          # and MIRABASE_API_URL for a local stack
    export OPENAI_API_KEY=...            # or configure another LLM for the agent
    uv run --python 3.13 python examples/crew_memory.py "Plan the launch: Ada owns it, we ship on Friday."
    uv run --python 3.13 python examples/crew_memory.py "Who owns the launch, and when do we ship?"

The agent's LLM is CrewAI's as usual; memory itself makes no LLM call in this process: Mirabase distills the facts.
"""

from __future__ import annotations

import sys

from crewai import Agent, Crew, Task
from mirabase import Mirabase

from mirabase_crewai import MirabaseMemory


def main(request: str) -> None:
    mb = Mirabase().space_for("crewai-demo-launch")  # one Space for this crew's memory
    agent = Agent(role="Planner", goal="Keep track of the launch", backstory="Remembers what the team decided.")
    task = Task(description=request, expected_output="A short answer", agent=agent)
    memory = MirabaseMemory(mb, session_id="crewai-demo")
    print(Crew(agents=[agent], tasks=[task], memory=memory).kickoff())
    memory.close()  # waits for the background save


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: crew_memory.py <request>")
    main(sys.argv[1])
