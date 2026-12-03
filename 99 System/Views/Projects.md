---
type: system
---
# Projects
← [[Home]]

*Active projects appear as cards on [[Home]]; this is the full list. Tasks: [[Board]].*

```base
filters:
  and:
    - 'type == "project" || type == "research"'
    - '!file.inFolder("99 System")'
properties:
  file.name:
    displayName: Hub
  status:
    displayName: Status
  file.mtime:
    displayName: Last change
views:
  - type: table
    name: Active
    filters:
      and:
        - 'status == "active"'
    order:
      - file.name
      - type
      - status
      - file.mtime
    sort:
      - property: file.mtime
        direction: DESC
  - type: table
    name: All
    order:
      - file.name
      - type
      - status
      - file.mtime
```
