"""Construit l'index de recherche du catalogue SQLite local.

  python scripts/build_local_catalog_fts.py
"""
from __future__ import annotations

import logging
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app.catalog import local_catalog_sqlite as local_cat  # noqa: E402


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    print(f"catalogue={local_cat.db_path()}", flush=True)
    result = local_cat.build_search_index(force=True)
    print(f"index={result}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
