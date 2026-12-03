---
type: system
---
# Knowledge
← [[Home]]

## Maps of content
```base
filters:
  and:
    - 'type == "moc"'
    - '!file.inFolder("99 System")'
views:
  - type: table
    name: Maps
    order:
      - file.name
      - file.mtime
```

## Knowledge notes
```base
filters:
  and:
    - 'type == "knowledge"'
    - '!file.inFolder("99 System")'
views:
  - type: table
    name: Knowledge
    order:
      - file.name
      - status
      - file.mtime
    sort:
      - property: file.mtime
        direction: DESC
```

## Recent analyses
```base
filters:
  and:
    - 'type == "analysis"'
    - '!file.inFolder("99 System")'
views:
  - type: table
    name: Analyses
    order:
      - file.name
      - source
      - file.ctime
    sort:
      - property: file.ctime
        direction: DESC
```

## More
[[MOC - Work]] · [[Reading List]] · [[README - Ideas|Ideas]] · [[README - Archive|Archive]]
