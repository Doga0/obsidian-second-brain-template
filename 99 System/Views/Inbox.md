---
type: system
---
# Inbox
← [[Home]]

[[README - Inbox|How to process the Inbox]] · or `/sb-inbox` (work only: `/sb-inbox --scope work`)
```base
filters:
  and:
    - 'file.inFolder("Personal/00 Inbox") || file.inFolder("Work/00 Inbox")'
    - '!file.name.startsWith("README")'
views:
  - type: table
    name: Inbox
    order:
      - file.name
      - file.ctime
    sort:
      - property: file.ctime
        direction: DESC
```
