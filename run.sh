#!/usr/bin/env bash
# Start Opening Study on http://127.0.0.1:${PORT:-8742}
cd "$(dirname "$0")"
[ -d .venv ] || { python3 -m venv .venv && .venv/bin/pip install -q -r requirements.txt; }
exec .venv/bin/uvicorn opening_study.server:app --host 127.0.0.1 --port "${PORT:-8742}" "$@"
