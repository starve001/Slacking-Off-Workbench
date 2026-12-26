# Contributing

## Before opening a pull request

1. Keep personal data out of the repository: no real profiles, timetables, credentials, courseware, notebooks, PDFs, run traces, or absolute machine paths.
2. Preserve the human gates: dry-run before upload, explicit confirmation before side effects, and no silent fallback from a real backend to mock data.
3. Add or update tests for behavior changes, especially around approvals, credentials, file paths, and network endpoints.
4. Run the relevant test suite:

```bash
cd moyu-agent-workbench
npm run check
npm test

cd ..
python -m pytest -q tests
```

## Scope notes

The repository contains two related pieces:

- the root `jupyter-lab-report` skill and Python CLI;
- `moyu-agent-workbench/`, the zero-dependency local web workbench.

Please state which piece a change affects and whether it is real functionality, a bridge contract, or an offline simulation.
