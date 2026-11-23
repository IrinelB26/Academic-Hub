import pytest
from starlette.testclient import TestClient
from app.backend.server import app

def test_edit_discipline_and_connections():
    with TestClient(app) as client:
        # Fetch disciplines
        res = client.get("/api/disciplines")
        assert res.status_code == 200
        discs = res.json()
        assert len(discs) > 0
        first_did = discs[0]["id"]
        orig_title = discs[0]["title"]

        # 1. Edit discipline title and summary
        edit_res = client.put(f"/api/discipline/{first_did}", json={
            "title": orig_title + " (Modificat)",
            "summary": "Descriere test modificare"
        })
        assert edit_res.status_code == 200

        # Verify updated discipline in /api/disciplines
        res2 = client.get("/api/disciplines")
        updated = next(d for d in res2.json() if d["id"] == first_did)
        assert updated["title"] == orig_title + " (Modificat)"

        # Restore original title
        restore_res = client.put(f"/api/discipline/{first_did}", json={
            "title": orig_title,
            "summary": ""
        })
        assert restore_res.status_code == 200

        # 2. Add and remove connections
        if len(discs) >= 2:
            src = discs[0]["id"]
            dst = discs[1]["id"]

            add_res = client.post("/api/edges/add", json={
                "kind": "disciplines",
                "src": src,
                "dst": dst
            })
            if add_res.status_code == 200:
                eid = add_res.json()["id"]
                assert eid

                # Remove connection
                rem_res = client.post("/api/edges/remove", json={
                    "kind": "disciplines",
                    "id": eid
                })
                assert rem_res.status_code == 200
            else:
                assert "ciclu" in add_res.json()["detail"].lower()
