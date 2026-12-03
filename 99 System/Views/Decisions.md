---
type: system
---
# Decisions
← [[Home]]

*Click a `status` cell and change it to `accepted` or `rejected`. The hub updates immediately.*
```base
filters:
  and:
    - 'type == "decision"'
    - 'status == "proposed"'
    - '!file.inFolder("99 System")'
views:
  - type: table
    name: Pending
    order:
      - file.name
      - project
      - status
      - origin
  - type: table
    name: All decisions
    filters:
      and:
        - 'status != "proposed"'
    order:
      - file.name
      - project
      - status
      - origin
      - decided
```
