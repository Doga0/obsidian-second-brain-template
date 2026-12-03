---
type: system
---
# AI Center
← [[Home]]

> [!tip] How it works
> **Obsidian is the interface, Claude Code is the engine.** You write, read and approve here; analysis and reorganization happen in Claude Code through `/sb-…` commands. New note: `Ctrl/Cmd+N` lands in the Personal Inbox; for a work note use `Ctrl/Cmd+O` → `+ title` → *Work*. Leave work for the AI: [[AI Queue]], or add a property like `ai: challenge` to a note.

> **Two areas:** `Personal/` and `Work/`. Boards, calendar, heatmap and AI commands show both or just one (the *area* menu in Obsidian, `--scope work` in commands).

## AI commands
| Command | What it does | When |
|---|---|---|
| `/sb-ingest <note/URL/text>` | Classify, file and link with reasons | A new source arrives |
| `/sb-inbox` | Process the whole Inbox with one approval table | Weekly |
| `/sb-ask <question> [--save]` | Answer from your notes, with citations | "Where was I / what did we say?" |
| `/sb-brief <hub>` | Get back up to speed on a project | Returning to a project |
| `/sb-connect <note>` | Suggest meaningful links | After an important note |
| `/sb-distill <concept/note>` | Create/update a knowledge note | A concept shows up a 2nd time |
| `/sb-challenge <note/idea>` | Red team: assumptions, counter-evidence, cheapest test | Before deciding |
| `/sb-emerge [area]` | Cross-project patterns and new ideas | Monthly |
| `/sb-decide <hub> "<decision>"` · `review` | Record a decision / approve pending ones | When deciding |
| `/sb-experiment <hub> "<experiment>"` | Log an experiment and interpret results | Before/after experiments |
| `/sb-new <type> <name>` | New project / research / idea / MOC | Starting something |
| `/sb-task <task/text>` | Create, update or complete cards; extract tasks from text | Anytime |
| `/sb-plan <hub>` | Break a project into ordered, prioritized tasks | New milestone |
| `/sb-standup [days]` | Progress: done, in progress, overdue, today's focus | Start of day/week |
| `/sb-review` | Weekly review note | Weekly |
| `/sb-lint [--deep]` | Health check and repairs | Weekly |
| `/sb-queue` | Process the AI Queue and `ai:` requests | When the queue has items |

## AI queue
```base
filters:
  and:
    - 'file.hasProperty("ai")'
    - '!file.inFolder("99 System")'
views:
  - type: table
    name: Waiting
    order:
      - file.name
      - ai
      - ai_note
```
Free-form requests: [[AI Queue]]
