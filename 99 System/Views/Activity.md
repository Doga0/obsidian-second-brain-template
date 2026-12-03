---
type: system
---
# Activity
← [[Home]]

*Tasks completed/started, notes created/edited and git commits per day. Click a day to see what happened.*
```sb-heatmap
weeks: 52
source: tasks, notes, git
```

## Calendar
*✓ completed · 📅 due (red = overdue) · ▶ started · ⚖ decision. The board writes start/completion dates; set `due` on the card. For one project, add `project: <Hub>` to the block.*
```sb-calendar
show: completed, due, started, decided
```

## Tracking tables
```base
filters:
  and:
    - 'type == "task"'
    - '!file.inFolder("99 System")'
views:
  - type: table
    name: Open tasks by due date
    filters:
      and:
        - 'status != "done"'
    order:
      - file.name
      - project
      - status
      - priority
      - due
    sort:
      - property: due
        direction: ASC
  - type: table
    name: Recently completed
    filters:
      and:
        - 'status == "done"'
    order:
      - file.name
      - project
      - completed
    sort:
      - property: completed
        direction: DESC
```
