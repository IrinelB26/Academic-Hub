import urllib.request
import urllib.error
import json
import time

BASE = "http://127.0.0.1:8000"

def req(path, method="GET", data=None):
    url = f"{BASE}{path}"
    headers = {"Content-Type": "application/json"} if data else {}
    body = json.dumps(data).encode("utf-8") if data else None
    r = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(r) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode("utf-8"))

def main():
    print("1. Testing /api/graph/disciplines...")
    status, g = req("/api/graph/disciplines")
    assert status == 200
    nodes_cnt = len(g["nodes"])
    edges_cnt = len(g["edges"])
    pos_cnt = len(g["layout"]["positions"])
    print(f"   Discipline nodes: {nodes_cnt}, edges: {edges_cnt}, layout positions: {pos_cnt}")
    assert nodes_cnt > 50

    print("2. Testing /api/settings (Vertex AI config)...")
    status, s = req("/api/settings")
    assert status == 200
    print(f"   Settings: use_vertex_ai={s['use_vertex_ai']}, shared_key={s['shared_key']}")
    assert "demo_mode" not in s

    print("3. Testing start without API key (must reject with clear 400 error)...")
    req("/api/settings", method="PUT", data={"shared_key": True, "agents": {"extractor": {"api_key": ""}}})
    code, err_resp = req("/api/agents/start", method="POST", data={"budget_minutes": 5.0})
    print(f"   Status code: {code}, Message: {err_resp.get('detail')}")
    assert code == 400
    assert "Vertex AI" in err_resp.get("detail", "")

    print("4. Testing /api/settings/test-key endpoint with Vertex AI...")
    code, test_res = req("/api/settings/test-key", method="POST", data={
        "api_key": "AIzaSyTestKeyDummy123456",
        "model": "gemini-2.5-flash",
        "vertexai": True
    })
    print(f"   Test key response: ok={test_res.get('ok')}, msg={test_res.get('message')}")
    assert code == 200

    print("\nALL VERIFICATIONS PASSED SUCCESSFULLY!")

if __name__ == "__main__":
    main()
