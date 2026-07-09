# Power Platform CLI Skill

Use this skill for deployment, retrieval, and checks.

Rules:
- JSON definitions are the local design source of truth.
- pac handles environment authentication, solution export/import, solution pack/unpack, and checker runs.
- Prefer unmanaged solutions for development retrieval and managed solutions for downstream deployment.
- Commands should be repeatable and logged.
