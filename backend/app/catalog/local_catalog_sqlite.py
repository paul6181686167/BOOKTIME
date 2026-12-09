"""Catalogue dump local (SQLite) — tampon tant qu'Atlas est saturé.

  Chemin défaut : backend/data/local_catalog.sqlite (disque local).
  Env : CATALOG_LOCAL_SQLITE=/chemin/custom.sqlite
"""
from __future__ import annotations

import json
import logging
import os
import re
import sqlite3
import threading
import unicodedata
from pathlib import Path
from typing import Any

logger = logging.getLogger("booktime.local_catalog")

_lock = threading.RLock()
_conn: sqlite3.Connection | None = None
_read_lock = threading.RLock()
_read_conn: sqlite3.Connection | None = None
_read_path: Path | None = None
_build_thread: threading.Thread | None = None
_building = False

# En dessous de ce volume, la recherche construit l'index tout de suite (tests, petite base).
_INLINE_BUILD_MAX = 20000
_FTS_BATCH = 80000
_TOKEN_RE = re.compile(r"[0-9A-Za-zÀ-ÖØ-öø-ÿ]{2,}")


def _default_path() -> Path:
    raw = (os.getenv("CATALOG_LOCAL_SQLITE") or "").strip()
    if raw:
        return Path(raw)
    return Path(__file__).resolve().parents[2] / "data" / "local_catalog.sqlite"


def db_path() -> Path:
    return _default_path()


def _connect_read() -> sqlite3.Connection:
    """Lecture seule : ne prend pas le verrou d'écriture des scripts d'enrichissement."""
    global _read_conn, _read_path
    path = db_path()
    if _read_conn is not None and _read_path == path:
        return _read_conn
    with _read_lock:
        if _read_conn is not None and _read_path == path:
            return _read_conn
        uri = path.resolve().as_posix()
        conn = sqlite3.connect(
            f"file:{uri}?mode=ro",
            uri=True,
            check_same_thread=False,
            timeout=8,
        )
        _read_conn = conn
        _read_path = path
        return _read_conn


def enabled() -> bool:
    """Actif sauf si CATALOG_DUMP_LOCAL=0."""
    raw = (os.getenv("CATALOG_DUMP_LOCAL") or "1").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def _connect() -> sqlite3.Connection:
    global _conn
    if _conn is not None:
        return _conn
    with _lock:
        if _conn is not None:
            return _conn
        path = db_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(path), check_same_thread=False, timeout=60)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS catalog_daily_series (
                qid TEXT PRIMARY KEY,
                name TEXT,
                name_norm TEXT,
                doc_json TEXT NOT NULL,
                source TEXT,
                added_at TEXT,
                synced INTEGER NOT NULL DEFAULT 0
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS ol_author_cache (
                olid TEXT PRIMARY KEY,
                name TEXT,
                name_norm TEXT
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS catalog_authors (
                id TEXT PRIMARY KEY,
                name TEXT,
                name_norm TEXT,
                doc_json TEXT NOT NULL,
                added_at TEXT,
                synced INTEGER NOT NULL DEFAULT 0
            )
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_series_synced ON catalog_daily_series(synced)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_authors_synced ON catalog_authors(synced)"
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS catalog_meta (
                k TEXT PRIMARY KEY,
                v TEXT
            )
            """
        )
        conn.commit()
        _conn = conn
        return _conn


def upsert_series(docs: list[dict[str, Any]], *, synced: int = 0) -> int:
    if not docs:
        return 0
    conn = _connect()
    synced_flag = 1 if int(synced) else 0
    rows = []
    for doc in docs:
        qid = (doc.get("qid") or doc.get("wikidata_qid") or "").strip()
        if not qid:
            continue
        rows.append(
            (
                qid,
                str(doc.get("name") or ""),
                str(doc.get("name_norm") or ""),
                json.dumps(doc, ensure_ascii=False, default=str),
                str(doc.get("source") or ""),
                str(doc.get("added_at") or ""),
                synced_flag,
            )
        )
    if not rows:
        return 0
    with _lock:
        conn.executemany(
            """
            INSERT INTO catalog_daily_series (qid, name, name_norm, doc_json, source, added_at, synced)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(qid) DO UPDATE SET
              name=excluded.name,
              name_norm=excluded.name_norm,
              doc_json=excluded.doc_json,
              source=excluded.source,
              added_at=excluded.added_at,
              synced=excluded.synced
            """,
            rows,
        )
        _sync_fts_for_qids(conn, [r[0] for r in rows])
        conn.commit()
    return len(rows)


def upsert_author_docs(docs: list[dict[str, Any]], *, synced: int = 0) -> int:
    if not docs:
        return 0
    conn = _connect()
    synced_flag = 1 if int(synced) else 0
    rows = []
    for doc in docs:
        aid = (
            str(doc.get("id") or "").strip()
            or str(doc.get("wikidata_qid") or "").strip()
            or str(doc.get("name_normalized") or "").strip()
        )
        if not aid:
            continue
        rows.append(
            (
                aid,
                str(doc.get("name") or ""),
                str(doc.get("name_normalized") or doc.get("name_norm") or ""),
                json.dumps(doc, ensure_ascii=False, default=str),
                str(doc.get("created_at") or doc.get("added_at") or ""),
                synced_flag,
            )
        )
    if not rows:
        return 0
    with _lock:
        conn.executemany(
            """
            INSERT INTO catalog_authors (id, name, name_norm, doc_json, added_at, synced)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              name=excluded.name,
              name_norm=excluded.name_norm,
              doc_json=excluded.doc_json,
              added_at=excluded.added_at,
              synced=excluded.synced
            """,
            rows,
        )
        conn.commit()
    return len(rows)


def upsert_authors(rows_in: list[tuple[str, str, str]]) -> int:
    if not rows_in:
        return 0
    conn = _connect()
    with _lock:
        conn.executemany(
            """
            INSERT INTO ol_author_cache (olid, name, name_norm)
            VALUES (?, ?, ?)
            ON CONFLICT(olid) DO UPDATE SET
              name=excluded.name,
              name_norm=excluded.name_norm
            """,
            rows_in,
        )
        conn.commit()
    return len(rows_in)


def known_qids() -> set[str]:
    conn = _connect()
    with _lock:
        cur = conn.execute("SELECT qid FROM catalog_daily_series")
        return {str(r[0]) for r in cur.fetchall() if r and r[0]}


def resolve_authors(olids: list[str]) -> dict[str, str]:
    if not olids:
        return {}
    conn = _connect()
    out: dict[str, str] = {}
    with _lock:
        qmarks = ",".join("?" for _ in olids)
        cur = conn.execute(
            f"SELECT olid, name FROM ol_author_cache WHERE olid IN ({qmarks})",
            olids,
        )
        for olid, name in cur.fetchall():
            out[str(olid)] = str(name or "")
    return out


def count_series() -> int:
    conn = _connect()
    with _lock:
        return int(conn.execute("SELECT COUNT(*) FROM catalog_daily_series").fetchone()[0])


def count_unsynced() -> int:
    conn = _connect()
    with _lock:
        return int(
            conn.execute(
                "SELECT COUNT(*) FROM catalog_daily_series WHERE synced=0"
            ).fetchone()[0]
        )


def iter_unsynced(limit: int = 5000) -> list[dict[str, Any]]:
    conn = _connect()
    with _lock:
        cur = conn.execute(
            "SELECT qid, doc_json FROM catalog_daily_series WHERE synced=0 LIMIT ?",
            (max(1, int(limit)),),
        )
        rows = cur.fetchall()
    out: list[dict[str, Any]] = []
    for qid, raw in rows:
        try:
            doc = json.loads(raw)
        except Exception:
            continue
        if isinstance(doc, dict):
            doc["qid"] = qid
            out.append(doc)
    return out


def mark_synced(qids: list[str]) -> None:
    if not qids:
        return
    conn = _connect()
    with _lock:
        conn.executemany(
            "UPDATE catalog_daily_series SET synced=1 WHERE qid=?",
            [(q,) for q in qids],
        )
        conn.commit()


def _meta_get(conn: sqlite3.Connection, key: str) -> str:
    row = conn.execute("SELECT v FROM catalog_meta WHERE k=?", (key,)).fetchone()
    return str(row[0]) if row and row[0] is not None else ""


def _meta_set(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute(
        """
        INSERT INTO catalog_meta (k, v) VALUES (?, ?)
        ON CONFLICT(k) DO UPDATE SET v=excluded.v
        """,
        (key, value),
    )


def _fold(value: str) -> str:
    text = unicodedata.normalize("NFD", value or "")
    text = "".join(ch for ch in text if unicodedata.category(ch) != "Mn")
    text = re.sub(r"[^a-z0-9]+", " ", text.lower())
    return " ".join(text.split())


def _first_author(doc: dict[str, Any]) -> str:
    authors = doc.get("authors")
    if isinstance(authors, list):
        for author in authors:
            if isinstance(author, str) and author.strip():
                return author.strip()
            if isinstance(author, dict) and str(author.get("name") or "").strip():
                return str(author["name"]).strip()
    if isinstance(authors, str) and authors.strip():
        return authors.strip()
    author = doc.get("author")
    return author.strip() if isinstance(author, str) else ""


def _author_text(doc: dict[str, Any]) -> str:
    authors = doc.get("authors")
    parts: list[str] = []
    if isinstance(authors, list):
        for author in authors[:4]:
            if isinstance(author, str) and author.strip():
                parts.append(author.strip())
            elif isinstance(author, dict) and str(author.get("name") or "").strip():
                parts.append(str(author["name"]).strip())
    elif isinstance(authors, str) and authors.strip():
        parts.append(authors.strip())
    if not parts:
        first = _first_author(doc)
        if first:
            parts.append(first)
    return " ".join(parts)


def _category(doc: dict[str, Any]) -> str:
    raw = str(doc.get("category") or "").strip().lower()
    if raw in {"roman", "bd", "manga"}:
        return raw
    blob = " ".join(
        str(doc.get(key) or "") for key in ("genre", "type", "name", "title_fr")
    ).lower()
    if any(word in blob for word in ("manga", "manhwa", "manhua", "webtoon")):
        return "manga"
    if any(word in blob for word in ("bande dessinee", "comic", "graphic novel")):
        return "bd"
    return "roman"


def _total_books(doc: dict[str, Any]) -> int:
    titles = doc.get("volume_titles") if isinstance(doc.get("volume_titles"), dict) else {}
    details = doc.get("volume_details") if isinstance(doc.get("volume_details"), dict) else {}
    total = 0
    try:
        total = int(doc.get("volumes") or 0)
    except (TypeError, ValueError):
        total = 0
    listed = max(len(titles), len(details))
    if listed > total:
        total = listed
    return total if total > 0 else 1


def _volume_books(doc: dict[str, Any]) -> list[dict[str, Any]]:
    details = doc.get("volume_details") if isinstance(doc.get("volume_details"), dict) else {}
    titles = doc.get("volume_titles") if isinstance(doc.get("volume_titles"), dict) else {}
    keys = set(details) | set(titles)

    def sort_key(key: object) -> tuple[int, str]:
        text = str(key)
        return (int(text) if text.isdigit() else 10**9, text)

    books: list[dict[str, Any]] = []
    author = _first_author(doc)
    for key in sorted(keys, key=sort_key):
        detail = details.get(key) if isinstance(details.get(key), dict) else {}
        number = int(key) if str(key).isdigit() else None
        books.append(
            {
                "title": titles.get(key) or detail.get("title") or doc.get("title_fr") or doc.get("name") or "",
                "volume_number": number,
                "author": detail.get("author") or author,
                "isbn": detail.get("isbn") or "",
                "cover_url": detail.get("cover_url") or "",
                "ol_key": detail.get("ol_key") or "",
                "description": detail.get("description") or "",
            }
        )
    if books:
        return books
    return [
        {
            "title": doc.get("title_fr") or doc.get("name") or "",
            "volume_number": 1,
            "author": author,
            "isbn": doc.get("isbn") or "",
            "cover_url": doc.get("cover_url") or "",
            "ol_key": doc.get("ol_key") or doc.get("key") or "",
            "description": doc.get("description") if isinstance(doc.get("description"), str) else "",
        }
    ]


def _light_card(doc: dict[str, Any], score: int) -> dict[str, Any]:
    description = doc.get("description") if isinstance(doc.get("description"), str) else ""
    genre = doc.get("genre") if isinstance(doc.get("genre"), str) else ""
    return {
        "qid": str(doc.get("qid") or ""),
        "name": str(doc.get("title_fr") or doc.get("name") or "").strip(),
        "author": _first_author(doc),
        "category": _category(doc),
        "cover_url": doc.get("cover_url") or "",
        "description": description[:400],
        "totalBooks": _total_books(doc),
        "first_published": str(doc.get("first_published") or ""),
        "genre": genre,
        "relevanceScore": score,
    }


def _fts_exists(conn: sqlite3.Connection) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='series_fts'"
    ).fetchone()
    return row is not None


def _create_fts(conn: sqlite3.Connection) -> None:
    conn.execute("DROP TABLE IF EXISTS series_fts")
    conn.execute(
        """
        CREATE VIRTUAL TABLE series_fts USING fts5(
            qid UNINDEXED,
            name,
            name_norm,
            title_fr,
            author_norm,
            tokenize = "unicode61 remove_diacritics 2"
        )
        """
    )


def _sync_fts_for_qids(conn: sqlite3.Connection, qids: list[str]) -> None:
    """Met à jour l'index si la construction est déjà terminée."""
    if not qids or _meta_get(conn, "series_fts_state") != "ready" or not _fts_exists(conn):
        return
    marks = ",".join("?" for _ in qids)
    rows = conn.execute(
        f"""
        SELECT rowid, qid, name, name_norm, doc_json
        FROM catalog_daily_series
        WHERE qid IN ({marks})
        """,
        qids,
    ).fetchall()
    for rowid, qid, name, name_norm, raw in rows:
        try:
            doc = json.loads(raw)
        except Exception:
            doc = {}
        if not isinstance(doc, dict):
            doc = {}
        conn.execute("DELETE FROM series_fts WHERE rowid=?", (rowid,))
        conn.execute(
            """
            INSERT INTO series_fts(rowid, qid, name, name_norm, title_fr, author_norm)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                rowid,
                qid,
                name or "",
                name_norm or "",
                str(doc.get("title_fr") or ""),
                _author_text(doc),
            ),
        )


def build_search_index(*, force: bool = False) -> dict[str, Any]:
    """Construit l'index plein texte des séries. Reprise depuis zéro si incomplet."""
    global _building
    conn = _connect()
    with _lock:
        if _building:
            return {"skipped": True, "reason": "building"}
        state = _meta_get(conn, "series_fts_state")
        if state == "ready" and _fts_exists(conn) and not force:
            return {"ready": True}
        _building = True
        _meta_set(conn, "series_fts_state", "building")
        _create_fts(conn)
        conn.commit()
        max_row = int(
            conn.execute("SELECT COALESCE(MAX(rowid), 0) FROM catalog_daily_series").fetchone()[0]
        )
    inserted = 0
    try:
        start = 0
        while start < max_row:
            end = start + _FTS_BATCH
            with _lock:
                cur = conn.execute(
                    """
                    INSERT INTO series_fts(rowid, qid, name, name_norm, title_fr, author_norm)
                    SELECT
                      rowid,
                      qid,
                      coalesce(name, ''),
                      coalesce(name_norm, ''),
                      coalesce(json_extract(doc_json, '$.title_fr'), ''),
                      trim(
                        coalesce(json_extract(doc_json, '$.authors[0]'), '') || ' ' ||
                        coalesce(json_extract(doc_json, '$.authors[1]'), '') || ' ' ||
                        coalesce(json_extract(doc_json, '$.author'), '')
                      )
                    FROM catalog_daily_series
                    WHERE rowid > ? AND rowid <= ?
                    """,
                    (start, end),
                )
                conn.commit()
                if cur.rowcount and cur.rowcount > 0:
                    inserted += int(cur.rowcount)
            start = end
            if max_row > _INLINE_BUILD_MAX:
                logger.info("index catalogue local %s/%s", min(start, max_row), max_row)
        with _lock:
            _meta_set(conn, "series_fts_state", "ready")
            _meta_set(conn, "series_fts_rows", str(inserted))
            conn.commit()
        return {"ready": True, "rows": inserted}
    except Exception:
        logger.exception("échec index catalogue local")
        with _lock:
            _meta_set(conn, "series_fts_state", "error")
            conn.commit()
        raise
    finally:
        with _lock:
            _building = False


def _kick_background_build() -> None:
    global _build_thread
    with _lock:
        if _build_thread is not None and _build_thread.is_alive():
            return
        _build_thread = threading.Thread(
            target=_build_search_index_safe,
            name="catalog-fts",
            daemon=True,
        )
        _build_thread.start()


def _build_search_index_safe() -> None:
    try:
        build_search_index()
    except Exception:
        logger.exception("index catalogue local en arrière-plan")


def build_name_index() -> dict[str, Any]:
    """Index sur le titre normalisé : la recherche par préfixe reste rapide."""
    conn = _connect()
    with _lock:
        if _meta_get(conn, "name_index_state") == "ready":
            return {"ready": True}
        _meta_set(conn, "name_index_state", "building")
        conn.commit()
    try:
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_series_name_norm ON catalog_daily_series(name_norm)"
        )
        with _lock:
            _meta_set(conn, "name_index_state", "ready")
            conn.commit()
        return {"ready": True}
    except Exception:
        logger.exception("échec index des titres")
        with _lock:
            _meta_set(conn, "name_index_state", "error")
            conn.commit()
        raise


def _match_expr(query: str) -> str:
    tokens = _TOKEN_RE.findall(query or "")[:6]
    if not tokens:
        return ""
    return " AND ".join(
        "{name name_norm title_fr author_norm} : " + token + "*" for token in tokens
    )


def search_catalog(query: str, limit: int = 20) -> dict[str, Any]:
    """Recherche les fiches du SQLite local. Index en cours = résultat vide."""
    q = (query or "").strip()
    limit = max(1, min(int(limit or 20), 40))
    empty = {"results": [], "query": q, "source": "local_sqlite"}
    if len(q) < 2 or not enabled():
        return empty
    try:
        conn = _connect_read()
    except sqlite3.OperationalError as exc:
        logger.warning("catalogue local illisible: %s", exc)
        return empty
    with _read_lock:
        state = _meta_get(conn, "series_fts_state")
        ready = state == "ready" and _fts_exists(conn)
        series_count = 0
        if not ready:
            series_count = int(
                conn.execute("SELECT COALESCE(MAX(rowid), 0) FROM catalog_daily_series").fetchone()[0]
            )
    if not ready:
        if state == "building":
            return {**empty, "indexing": True}
        if series_count <= _INLINE_BUILD_MAX:
            build_search_index()
        else:
            _kick_background_build()
            return {**empty, "indexing": True}
    match = _match_expr(q)
    if not match:
        return empty
    folded = _fold(q)
    if series_count and series_count <= _INLINE_BUILD_MAX:
        write = _connect()
        with _lock:
            if _meta_get(write, "name_index_state") != "ready":
                write.execute(
                    "CREATE INDEX IF NOT EXISTS idx_series_name_norm ON catalog_daily_series(name_norm)"
                )
                _meta_set(write, "name_index_state", "ready")
                write.commit()
    seen_names: set[str] = set()
    chosen: list[tuple[int, str]] = []

    def take(qid: str, name: str, band: int) -> None:
        key = _fold(name) or qid
        if key in seen_names:
            return
        seen_names.add(key)
        chosen.append((band, qid))

    with _read_lock:
        if _meta_get(conn, "name_index_state") == "ready" and folded:
            upper = folded + "\uffff"
            try:
                prefix_rows = conn.execute(
                    """
                    SELECT qid, name, name_norm
                    FROM catalog_daily_series INDEXED BY idx_series_name_norm
                    WHERE name_norm >= ? AND name_norm < ?
                    LIMIT ?
                    """,
                    (folded, upper, max(limit * 5, 40)),
                ).fetchall()
            except sqlite3.OperationalError as exc:
                logger.warning("préfixe catalogue local: %s", exc)
                prefix_rows = []
            for qid, name, name_norm in prefix_rows:
                folded_name = _fold(str(name_norm or name or ""))
                band = 0 if folded_name == folded else 1
                take(str(qid), str(name or name_norm or ""), band)
        if len(chosen) < limit:
            try:
                fts_rows = conn.execute(
                    """
                    SELECT qid, name FROM series_fts
                    WHERE series_fts MATCH ?
                    LIMIT ?
                    """,
                    (match, max(limit * 5, 40)),
                ).fetchall()
            except sqlite3.OperationalError as exc:
                logger.warning("recherche catalogue local: %s", exc)
                fts_rows = []
            for qid, name in fts_rows:
                folded_name = _fold(str(name or ""))
                if folded and folded_name == folded:
                    band = 0
                elif folded and (folded_name.startswith(folded) or folded.startswith(folded_name)):
                    band = 1
                else:
                    band = 2
                take(str(qid), str(name or ""), band)
                if len(chosen) >= limit * 2:
                    break
    chosen.sort(key=lambda item: item[0])
    chosen = chosen[:limit]
    if not chosen:
        return empty
    qids = [qid for _, qid in chosen]
    marks = ",".join("?" for _ in qids)
    with _read_lock:
        docs = conn.execute(
            f"""
            SELECT
              qid,
              coalesce(nullif(json_extract(doc_json, '$.title_fr'), ''), name),
              coalesce(json_extract(doc_json, '$.authors[0]'), json_extract(doc_json, '$.author'), ''),
              coalesce(json_extract(doc_json, '$.category'), ''),
              coalesce(json_extract(doc_json, '$.cover_url'), ''),
              substr(coalesce(json_extract(doc_json, '$.description'), ''), 1, 400),
              coalesce(json_extract(doc_json, '$.volumes'), 0),
              coalesce(json_extract(doc_json, '$.genre'), ''),
              coalesce(json_extract(doc_json, '$.first_published'), '')
            FROM catalog_daily_series
            WHERE qid IN ({marks})
            """,
            qids,
        ).fetchall()
    by_qid = {
        str(qid): {
            "qid": qid,
            "name": name or "",
            "title_fr": name or "",
            "authors": [author] if author else [],
            "category": category or "",
            "cover_url": cover or "",
            "description": description or "",
            "volumes": volumes,
            "genre": genre or "",
            "first_published": published or "",
        }
        for qid, name, author, category, cover, description, volumes, genre, published in docs
    }
    results: list[dict[str, Any]] = []
    bases = {0: 130000, 1: 129000, 2: 128000}
    for index, (band, qid) in enumerate(chosen):
        doc = by_qid.get(qid)
        if not doc:
            continue
        results.append(_light_card(doc, bases[band] - index * 10))
    return {"results": results, "query": q, "source": "local_sqlite"}


def get_series_detail(qid: str) -> dict[str, Any] | None:
    key = (qid or "").strip()
    if not key:
        return None
    try:
        conn = _connect_read()
    except sqlite3.OperationalError:
        return None
    with _read_lock:
        row = conn.execute(
            "SELECT doc_json FROM catalog_daily_series WHERE qid=?",
            (key,),
        ).fetchone()
    if not row:
        return None
    try:
        doc = json.loads(row[0])
    except Exception:
        return None
    if not isinstance(doc, dict):
        return None
    doc["qid"] = key
    card = _light_card(doc, 130000)
    description = doc.get("description") if isinstance(doc.get("description"), str) else ""
    card["description"] = description
    card["books"] = _volume_books(doc)
    card["totalBooks"] = max(card["totalBooks"], len(card["books"]))
    return card
