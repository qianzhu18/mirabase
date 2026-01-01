# Prompt pack: Mirabase in Claude Code and Cursor

Paste these into Claude Code or Cursor once the `mirabase` MCP server is connected (see README.md). Each names the
behaviour you want; the agent picks the `mira.*` tools itself. Replace the parts in angle brackets.

## Find and cite

1. **Answer from my files.** "Using Mirabase, answer: <question>. Use mira.answer, quote the answer with its [cN]
   citations, and list each cited file path with its version_id. If the status is abstained, say so; do not guess."
2. **Search before you write.** "Search Mirabase for everything about <topic> (mira.search, up to 10 passages). Group
   what you find by file path and tell me which files are worth reading in full."
3. **Context for this task.** "Before you start on <task>, call mira.context with the task and a 4000-token budget.
   Work from that pack, and when you use a passage, cite it as [cN]."

## Keep files up to date

4. **Edit safely.** "Read <path> from Mirabase with mira.files.read, make this change: <change>. Write it back with
   mira.files.edit, passing the version you read as if_match. If it fails because the file changed, read it again and
   redo the edit; never overwrite blindly."
5. **Record a decision.** "Write today's decision to Mirabase as /decisions/<yyyy-mm-dd>-<slug>.md: one paragraph on
   what we decided, one on why, and the alternatives we rejected. Use create_only so you never replace an existing
   file."
6. **Show what changed.** "Use mira.activity for the last 3 days and summarise which files changed and who changed
   them."

## Remember

7. **Remember a rule.** "Remember in Mirabase, as a project memory of kind preference: <rule, e.g. release notes are
   written in British English>." (mira.memory.remember)
8. **What do you know.** "List the confirmed project memories in Mirabase (mira.memory.list) and flag any that
   contradict each other."
9. **Save this session.** "Save this conversation to Mirabase with mira.conversation.ingest, session id
   <project>-<date>, redact_secrets true, so its decisions become memories."

## Rules for your project's CLAUDE.md or AGENTS.md

```markdown
## Mirabase
- Look things up in Mirabase (mira.answer, mira.search) before asking me about project history or decisions.
- Cite Mirabase sources as [cN] with their file path.
- Edit Mirabase files with mira.files.edit and if_match; never overwrite a file you have not read.
- Never store credentials in Mirabase; pass redact_secrets: true when saving conversations.
```

Branches, checkpoints and diffs are MCP tools in the `history` toolset (`/mcp?toolsets=core,history`): for "work on a
branch, I review the diff", list it, or use the REST API or an SDK (see `examples/branch-review`).
