from pathlib import Path

from app.catalog import local_catalog_sqlite as local_cat


def test_local_catalog_upsert_and_known(tmp_path: Path, monkeypatch):
    db = tmp_path / "local.sqlite"
    monkeypatch.setenv("CATALOG_LOCAL_SQLITE", str(db))
    monkeypatch.setenv("CATALOG_DUMP_LOCAL", "1")
    local_cat._conn = None  # type: ignore[attr-defined]

    n = local_cat.upsert_series(
        [
            {
                "qid": "OL1W",
                "name": "Livre Test",
                "name_norm": "livre test",
                "source": "test",
                "added_at": "now",
            }
        ]
    )
    assert n == 1
    assert "OL1W" in local_cat.known_qids()
    assert local_cat.count_series() == 1
    assert local_cat.count_unsynced() == 1

    local_cat.upsert_authors([("OL1A", "Alice Test", "alice test")])
    assert local_cat.resolve_authors(["OL1A"])["OL1A"] == "Alice Test"

    local_cat.mark_synced(["OL1W"])
    assert local_cat.count_unsynced() == 0


def test_local_catalog_search_and_detail(tmp_path: Path, monkeypatch):
    db = tmp_path / "search.sqlite"
    monkeypatch.setenv("CATALOG_LOCAL_SQLITE", str(db))
    monkeypatch.setenv("CATALOG_DUMP_LOCAL", "1")
    local_cat._conn = None  # type: ignore[attr-defined]
    local_cat._building = False  # type: ignore[attr-defined]

    local_cat.upsert_series(
        [
            {
                "qid": "Q1",
                "name": "Astérix",
                "name_norm": "asterix",
                "title_fr": "Astérix",
                "authors": ["René Goscinny", "Albert Uderzo"],
                "category": "bd",
                "cover_url": "http://cover/asterix",
                "description": "Le gaulois",
                "volumes": 2,
                "volume_titles": {"1": "Astérix le Gaulois", "2": "La serpe d'or"},
                "volume_details": {"1": {"isbn": "123", "author": "René Goscinny"}},
            },
            {
                "qid": "Q2",
                "name": "Fondation",
                "name_norm": "fondation",
                "authors": ["Isaac Asimov"],
                "category": "roman",
            },
        ]
    )

    by_title = local_cat.search_catalog("asterix", 10)
    assert by_title["source"] == "local_sqlite"
    assert by_title["results"][0]["qid"] == "Q1"
    assert by_title["results"][0]["category"] == "bd"
    assert by_title["results"][0]["totalBooks"] == 2

    by_author = local_cat.search_catalog("goscinny", 10)
    assert any(row["qid"] == "Q1" for row in by_author["results"])
    assert all(row["qid"] != "Q2" for row in by_author["results"])

    detail = local_cat.get_series_detail("Q1")
    assert detail is not None
    assert detail["books"][0]["title"] == "Astérix le Gaulois"
    assert detail["books"][0]["isbn"] == "123"
    assert local_cat.get_series_detail("absent") is None

    local_cat.upsert_series(
        [
            {
                "qid": "Q3",
                "name": "Harry Potter",
                "name_norm": "harry potter",
                "authors": ["J. K. Rowling"],
                "category": "roman",
            }
        ]
    )
    again = local_cat.search_catalog("rowling", 10)
    assert any(row["qid"] == "Q3" for row in again["results"])
