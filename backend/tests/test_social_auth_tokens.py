"""
Signed-token tests for social sign-in verification.

Apple: real RSA-signed JWTs run through _verify_apple_token, with the JWKS
cache seeded with the test key and the live fetch forced to fail, so no
network is needed. Google: _verify_google_token with the tokeninfo HTTP call
faked, exercising the accepted-audience logic.
"""
import asyncio
import json
import os
import sys
import time
from pathlib import Path

import jwt as pyjwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

# Importing routers.auth pulls in database and middleware, which refuse to
# start without these; the tests below never touch Mongo or mint app JWTs.
os.environ.setdefault("MONGO_URL", "mongodb://localhost:27017")
os.environ.setdefault("DB_NAME", "test_db_offline")
os.environ.setdefault("JWT_SECRET", "test-only-signing-key-not-production")

sys.path.insert(0, str(Path(__file__).parent.parent))
import routers.auth as auth  # noqa: E402

KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
KID = "test-key-1"


def _jwk() -> dict:
    from jwt.algorithms import RSAAlgorithm
    jwk = json.loads(RSAAlgorithm.to_jwk(KEY.public_key()))
    jwk["kid"] = KID
    return jwk


def _sign(aud="com.theprogramapp.ai", iss="https://appleid.apple.com",
          exp_delta=600, email="athlete@example.com") -> str:
    now = int(time.time())
    payload = {"iss": iss, "aud": aud, "iat": now, "exp": now + exp_delta,
               "sub": "001234.abcd", "email": email}
    return pyjwt.encode(payload, KEY, algorithm="RS256", headers={"kid": KID})


class _OfflineClient:
    """httpx.AsyncClient stand-in whose every request fails."""
    def __init__(self, *a, **k): ...
    async def __aenter__(self): return self
    async def __aexit__(self, *a): return False
    async def get(self, *a, **k): raise RuntimeError("offline test")


@pytest.fixture(autouse=True)
def _offline_jwks(monkeypatch):
    # Verification must come from the seeded cache, not the network.
    monkeypatch.setattr(auth, "_APPLE_JWKS_CACHE", [_jwk()])
    monkeypatch.setattr(auth.httpx, "AsyncClient", _OfflineClient)


# ── Apple ─────────────────────────────────────────────────────────────────────

def test_apple_right_audience_passes():
    info = asyncio.run(auth._verify_apple_token(_sign()))
    assert info is not None and info["email"] == "athlete@example.com"


def test_apple_wrong_audience_fails():
    assert asyncio.run(auth._verify_apple_token(_sign(aud="com.evil.other"))) is None


def test_apple_wrong_issuer_fails():
    assert asyncio.run(auth._verify_apple_token(_sign(iss="https://accounts.example.com"))) is None


def test_apple_expired_token_fails():
    assert asyncio.run(auth._verify_apple_token(_sign(exp_delta=-600))) is None


def test_apple_env_placeholder_client_id_still_accepts_bundle_id(monkeypatch):
    # The old tracked .env carried "placeholder_apple_client_id"; a bad env
    # value must never lock out tokens for the real bundle id.
    monkeypatch.setattr(auth, "APPLE_CLIENT_ID", "placeholder_apple_client_id")
    info = asyncio.run(auth._verify_apple_token(_sign()))
    assert info is not None and info["email"] == "athlete@example.com"


def test_apple_extra_env_client_id_accepted_too(monkeypatch):
    monkeypatch.setattr(auth, "APPLE_CLIENT_ID", "com.theprogramapp.ai.web")
    info = asyncio.run(auth._verify_apple_token(_sign(aud="com.theprogramapp.ai.web")))
    assert info is not None


# ── Google ────────────────────────────────────────────────────────────────────

def _fake_google_tokeninfo(monkeypatch, aud):
    class _Resp:
        status_code = 200
        def json(self):
            return {"aud": aud, "email": "athlete@example.com", "name": "Athlete"}

    class _Client:
        def __init__(self, *a, **k): ...
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False
        async def get(self, *a, **k): return _Resp()

    monkeypatch.setattr(auth.httpx, "AsyncClient", _Client)


IOS_ID = "123-ios.apps.googleusercontent.com"


def test_google_right_audience_passes(monkeypatch):
    monkeypatch.setattr(auth, "GOOGLE_APP_CLIENT_IDS", (IOS_ID,))
    _fake_google_tokeninfo(monkeypatch, IOS_ID)
    info = asyncio.run(auth._verify_google_token("tok"))
    assert info is not None and info["email"] == "athlete@example.com"


def test_google_wrong_audience_fails(monkeypatch):
    monkeypatch.setattr(auth, "GOOGLE_APP_CLIENT_IDS", (IOS_ID,))
    _fake_google_tokeninfo(monkeypatch, "attacker.apps.googleusercontent.com")
    assert asyncio.run(auth._verify_google_token("tok")) is None


def test_google_env_client_id_also_accepted(monkeypatch):
    monkeypatch.setattr(auth, "GOOGLE_APP_CLIENT_IDS", (IOS_ID,))
    monkeypatch.setattr(auth, "GOOGLE_CLIENT_ID", "456-web.apps.googleusercontent.com")
    _fake_google_tokeninfo(monkeypatch, "456-web.apps.googleusercontent.com")
    assert asyncio.run(auth._verify_google_token("tok")) is not None
