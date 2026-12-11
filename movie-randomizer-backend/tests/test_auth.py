"""Signed-in users' data can only be read or changed with a valid token."""
import base64
import hashlib
import hmac
import json
import time

import pytest

from app.auth import verify_token
from app.config import settings
from conftest import roll, swipe

SECRET = "test-api-token-secret"
ME = "google:111"
OTHER = "google:222"


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def make_token(sub=ME, secret=SECRET, exp_in=900, aud="filmdice-api", alg="HS256"):
    header = b64(json.dumps({"alg": alg, "typ": "JWT"}).encode())
    payload = b64(json.dumps({"sub": sub, "aud": aud, "exp": int(time.time()) + exp_in}).encode())
    sig = b64(hmac.new(secret.encode(), f"{header}.{payload}".encode(), hashlib.sha256).digest())
    return f"{header}.{payload}.{sig}"


def bearer(token):
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture(autouse=True)
def api_secret(monkeypatch):
    monkeypatch.setattr(settings, "api_token_secret", SECRET)


# ---- token checks ----

def test_valid_token_names_its_user():
    assert verify_token(make_token(), SECRET) == ME


@pytest.mark.parametrize("token", [
    make_token(secret="wrong-secret"),
    make_token(exp_in=-3600),
    make_token(aud="someone-else"),
    make_token(alg="none"),
    "not.a.token",
    "garbage",
])
def test_bad_tokens_are_rejected(token):
    assert verify_token(token, SECRET) is None


# ---- endpoints ----

def test_signed_in_user_can_use_their_own_data(client):
    h = bearer(make_token())
    m = client.post("/random-movie", json={"user_id": ME, "filters": {}}, headers=h)
    assert m.status_code == 200
    r = client.post("/interactions", headers=h,
                    json={"user_id": ME, "tmdb_movie_id": m.json()["id"], "status": "liked"})
    assert r.status_code == 200
    assert len(client.get(f"/users/{ME}/history", headers=h).json()) == 1
    assert client.get(f"/users/{ME}/preferences", headers=h).status_code == 200
    assert client.delete(f"/users/{ME}", headers=h).status_code == 204


def every_user_request(client, user, headers=None):
    """One request to each endpoint that touches a user's data."""
    kw = {"headers": headers} if headers else {}
    return {
        "roll": client.post("/random-movie", json={"user_id": user, "filters": {}}, **kw),
        "for_you": client.post("/for-you", json={"user_id": user}, **kw),
        "swipe": client.post("/interactions", json={"user_id": user, "tmdb_movie_id": 1, "status": "liked"}, **kw),
        "undo": client.post("/interactions/undo", json={"user_id": user, "tmdb_movie_id": 1, "kind": "like", "context": "swipe"}, **kw),
        "remove": client.delete(f"/interactions/{user}/1", **kw),
        "history": client.get(f"/users/{user}/history", **kw),
        "preferences": client.get(f"/users/{user}/preferences", **kw),
        "delete_all": client.delete(f"/users/{user}", **kw),
    }


def test_signed_in_data_needs_a_token(client):
    codes = {k: r.status_code for k, r in every_user_request(client, ME).items()}
    assert set(codes.values()) == {401}, codes


def test_cannot_use_someone_elses_account(client):
    h = bearer(make_token(sub=OTHER))
    codes = {k: r.status_code for k, r in every_user_request(client, ME, h).items()}
    assert set(codes.values()) == {403}, codes


def test_expired_or_forged_token_is_refused(client):
    for token in (make_token(exp_in=-3600), make_token(secret="guess")):
        assert client.get(f"/users/{ME}/history", headers=bearer(token)).status_code == 403


def test_victims_history_stays_private_and_intact(client):
    h = bearer(make_token())
    client.post("/interactions", headers=h, json={"user_id": ME, "tmdb_movie_id": 7, "status": "liked"})
    assert client.delete(f"/users/{ME}").status_code == 401
    assert client.get(f"/users/{ME}/history").status_code == 401
    assert [r["tmdb_movie_id"] for r in client.get(f"/users/{ME}/history", headers=h).json()] == [7]


def test_anonymous_ids_work_without_a_token(client):
    m = roll(client, "anon-uuid").json()
    assert swipe(client, "anon-uuid", m["id"], "like").status_code == 200
    assert len(client.get("/users/anon-uuid/history").json()) == 1


def test_signed_in_requests_refused_if_secret_missing(client, monkeypatch):
    monkeypatch.setattr(settings, "api_token_secret", "")
    r = client.get(f"/users/{ME}/history", headers=bearer(make_token()))
    assert r.status_code == 503
    assert client.get("/users/anon-uuid/history").status_code == 200  # guests unaffected


def test_browsers_may_send_the_token_header(client):
    r = client.options("/interactions", headers={
        "Origin": "https://filmdice-bay.vercel.app",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type",
    })
    assert r.status_code == 200
    assert "authorization" in r.headers.get("access-control-allow-headers", "").lower()
