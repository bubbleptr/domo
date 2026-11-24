# Auth Callback Redesign

Moving token exchange out of the blocking request path so chat stays responsive.

## Topology

```mermaid
flowchart LR
  User --> Stage
  Stage -->|artifactRef| Domo
  Domo -->|present_artifact v2| Stage
```

## Rollout Checklist

- Keep existing `POST /send` callers backward compatible.
- Persist `artifact_ref` on `domo_feed` for reload continuity.
- Verify narrow-window overlay and wide-window split Stage.
