"""
Auth Router — user registration, login, social auth, and account management.

Endpoints:
  POST /api/auth/register        — email + password signup
  POST /api/auth/login           — email + password login
  POST /api/auth/social          — social token verification (Google/Apple/Facebook)
  GET  /api/auth/me              — get current user from JWT
  POST /api/auth/push-token      — register Expo push token
  PUT  /api/auth/preferences     — update marketingOptIn, etc.
  POST /api/auth/logout          — (informational; actual logout is client-side)
  GET  /api/admin/users          — admin: list all users (env ADMIN_API_SECRET required; disabled if unset)
"""
from __future__ import annotations

import os
import uuid
import secrets
import logging
from datetime import datetime, timezone, timedelta
from typing import Optional

import jwt
import bcrypt
import httpx
from fastapi import APIRouter, HTTPException, Header
from pydantic import BaseModel, EmailStr
from dotenv import load_dotenv
from pathlib import Path

load_dotenv(Path(__file__).parent.parent / '.env')
load_dotenv(Path(__file__).parent.parent / '.env.local', override=False)  # local secrets; K8s env vars take precedence

from database import db
from middleware import create_jwt, decode_jwt, get_current_user, DEFAULT_USER
from user_collections import USER_COLLECTIONS

logger = logging.getLogger(__name__)
auth_router = APIRouter(prefix="/api/auth")
admin_router = APIRouter(prefix="/api/admin")

RESEND_API_KEY   = os.environ.get("RESEND_API_KEY", "")
RESEND_FROM      = os.environ.get("RESEND_FROM_EMAIL", "noreply@theprogram.app")
# Admin secret: env-only, NO default. If ADMIN_API_SECRET is unset the admin
# endpoint is disabled (403). Prod must set it in Deployment Secrets.
ADMIN_API_SECRET = os.environ.get("ADMIN_API_SECRET")
GOOGLE_CLIENT_ID = os.environ.get("GOOGLE_CLIENT_ID", "")
FACEBOOK_APP_ID  = os.environ.get("FACEBOOK_APP_ID", "")

# Sign in with Apple server credentials — needed only for token revocation on
# account deletion (an App Store requirement). Until all four are configured,
# exchange/revocation are silent no-ops and sign-in itself is unaffected.
APPLE_TEAM_ID     = os.environ.get("APPLE_TEAM_ID", "")
APPLE_KEY_ID      = os.environ.get("APPLE_KEY_ID", "")
APPLE_PRIVATE_KEY = os.environ.get("APPLE_PRIVATE_KEY", "")  # contents of the .p8 file
APPLE_CLIENT_ID   = os.environ.get("APPLE_CLIENT_ID", "com.theprogramapp.ai")

# The app's bundle id — the audience Apple writes into identity tokens for The
# Program. Always accepted, so a bad APPLE_CLIENT_ID env value (empty, or the
# old tracked "placeholder_apple_client_id") can never lock every real token out.
APPLE_BUNDLE_ID = "com.theprogramapp.ai"

# The app's own Google OAuth client IDs (public identifiers, not secrets).
# An iPhone sign-in carries the iOS client id as the token's aud, so the server
# must accept each of the app's ids, not only the one GOOGLE_CLIENT_ID env value.
GOOGLE_APP_CLIENT_IDS: tuple = (
    "992431655499-s6seeaen86nfuj76uuuaik4668r76diq.apps.googleusercontent.com",  # iOS
    "992431655499-3elnqaarb62bs4ge8s6btid8cs7sikvj.apps.googleusercontent.com",  # Android
    "992431655499-6a9thk2cdgadtep2347oht3ksa0e494e.apps.googleusercontent.com",  # Web
)


def _apple_accepted_audiences() -> list:
    audiences = [APPLE_BUNDLE_ID]
    if APPLE_CLIENT_ID and not APPLE_CLIENT_ID.startswith("placeholder") and APPLE_CLIENT_ID not in audiences:
        audiences.append(APPLE_CLIENT_ID)
    return audiences


def _google_accepted_audiences() -> set:
    accepted = {cid for cid in GOOGLE_APP_CLIENT_IDS if cid}
    if GOOGLE_CLIENT_ID and not GOOGLE_CLIENT_ID.startswith("placeholder"):
        accepted.add(GOOGLE_CLIENT_ID)
    return accepted


def _apple_server_configured() -> bool:
    return bool(APPLE_TEAM_ID and APPLE_KEY_ID and APPLE_PRIVATE_KEY)


def _apple_client_secret() -> str:
    """ES256 client-secret JWT, as Apple's token/revoke endpoints require."""
    now = int(datetime.now(timezone.utc).timestamp())
    return jwt.encode(
        {"iss": APPLE_TEAM_ID, "iat": now, "exp": now + 600,
         "aud": "https://appleid.apple.com", "sub": APPLE_CLIENT_ID},
        APPLE_PRIVATE_KEY.replace("\\n", "\n"),
        algorithm="ES256",
        headers={"kid": APPLE_KEY_ID},
    )


async def _apple_store_refresh_token(user_id: str, authorization_code: str) -> None:
    """
    Exchange the one-shot authorization code (valid ~5 min) for a refresh
    token and keep it on the user, so the account-deletion endpoint can
    revoke the Apple sign-in as Apple requires. Best-effort: any failure is
    logged and ignored — sign-in must never break because of this.
    """
    if not _apple_server_configured():
        return
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.post(
                "https://appleid.apple.com/auth/token",
                data={
                    "client_id": APPLE_CLIENT_ID,
                    "client_secret": _apple_client_secret(),
                    "code": authorization_code,
                    "grant_type": "authorization_code",
                },
            )
        refresh = resp.json().get("refresh_token") if resp.status_code == 200 else None
        if refresh:
            await db.users.update_one(
                {"userId": user_id}, {"$set": {"appleRefreshToken": refresh}}
            )
        else:
            logger.warning(f"Apple code exchange failed ({resp.status_code}) for userId={user_id}")
    except Exception as e:
        logger.warning(f"Apple code exchange error for userId={user_id}: {e}")


async def _apple_revoke_refresh_token(refresh_token: str) -> None:
    """Revoke the stored Apple refresh token. Best-effort."""
    if not _apple_server_configured():
        return
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.post(
                "https://appleid.apple.com/auth/revoke",
                data={
                    "client_id": APPLE_CLIENT_ID,
                    "client_secret": _apple_client_secret(),
                    "token": refresh_token,
                    "token_type_hint": "refresh_token",
                },
            )
        logger.info(f"Apple token revocation returned {resp.status_code}")
    except Exception as e:
        logger.warning(f"Apple token revocation error: {e}")


# ── Helpers ───────────────────────────────────────────────────────────────────

def _new_user_doc(
    email: str,
    name: str,
    provider: str,
    password_hash: Optional[str] = None,
    marketing_opt_in: bool = False,
) -> dict:
    now = datetime.now(timezone.utc).isoformat()
    return {
        "userId":              str(uuid.uuid4()),
        "email":               email.lower().strip(),
        "name":                name,
        "authProvider":        provider,
        "passwordHash":        password_hash,
        "signupDate":          now,
        "lastLoginDate":       now,
        "onboardingComplete":  False,
        "goal":                None,
        "experience":          None,
        "pushNotificationToken": None,
        "emailVerified":       provider != "email",  # Social = auto-verified
        # Consent-based: off unless the user ticked the sign-up checkbox or
        # turned it on later in Settings.
        "marketingOptIn":      marketing_opt_in,
        "subscriptionTier":    "free",
        "role":                "athlete",  # read with .get("role", "athlete") — older docs lack it
    }


async def _send_welcome_email(email: str, name: str) -> None:
    """Send welcome email via Resend. Graceful no-op if key not configured."""
    if not RESEND_API_KEY or RESEND_API_KEY.startswith("re_placeholder"):
        logger.info(f"Welcome email skipped (placeholder key): {email}")
        return
    try:
        import resend
        resend.api_key = RESEND_API_KEY
        first = name.split()[0] if name else "Athlete"
        resend.Emails.send({
            "from":    RESEND_FROM,
            "to":      [email],
            "subject": "Welcome to The Program",
            "html":    f"""
                <div style="font-family:sans-serif;max-width:560px;margin:auto;background:#0A0A0C;color:#E8E8E6;padding:40px 32px;border-radius:12px">
                  <h1 style="color:#C9A84C;margin-bottom:8px">Welcome, {first}.</h1>
                  <p style="color:#B0B0AA;font-size:16px;line-height:1.6">
                    Your account is live. The Program is built for athletes who
                    train with intent. Every session is generated from your PRs,
                    goals, and injury history — no generic templates.
                  </p>
                  <p style="color:#B0B0AA;font-size:16px;line-height:1.6">
                    Complete your athlete intake to generate your 12-month training
                    calendar and start training.
                  </p>
                  <div style="margin-top:32px;text-align:center">
                    <a href="https://theprogramapp.com" style="background:#C9A84C;color:#0A0A0C;padding:14px 32px;border-radius:8px;font-weight:700;text-decoration:none;font-size:16px">
                      Open The Program
                    </a>
                  </div>
                  <p style="color:#666;font-size:12px;margin-top:32px">
                    You're receiving this because you signed up for The Program.
                    <a href="#" style="color:#C9A84C">Unsubscribe</a>
                  </p>
                </div>
            """,
        })
        logger.info(f"Welcome email sent to {email}")
    except Exception as e:
        logger.warning(f"Welcome email failed: {e}")


async def _verify_google_token(id_token: str) -> Optional[dict]:
    """Verify Google ID token and extract user info."""
    try:
        async with httpx.AsyncClient() as client:
            r = await client.get(
                f"https://oauth2.googleapis.com/tokeninfo?id_token={id_token}",
                timeout=10,
            )
        if r.status_code != 200:
            return None
        data = r.json()
        if "error" in data:
            return None
        accepted = _google_accepted_audiences()
        if accepted and data.get("aud") not in accepted:
            logger.warning(f"Google token rejected: aud {data.get('aud')} is not an accepted client id")
            return None
        return {"email": data.get("email"), "name": data.get("name", data.get("email", ""))}
    except Exception as e:
        logger.warning(f"Google token verification failed: {e}")
        return None


async def _verify_facebook_token(access_token: str) -> Optional[dict]:
    """Verify Facebook access token and extract user info."""
    try:
        async with httpx.AsyncClient() as client:
            r = await client.get(
                "https://graph.facebook.com/me",
                params={"fields": "id,name,email", "access_token": access_token},
                timeout=10,
            )
        if r.status_code != 200:
            return None
        data = r.json()
        if "error" in data:
            return None
        return {"email": data.get("email"), "name": data.get("name", "")}
    except Exception as e:
        logger.warning(f"Facebook token verification failed: {e}")
        return None


APPLE_JWKS_URL = "https://appleid.apple.com/auth/keys"
# Last successful JWKS response, kept in memory so a brief Apple outage
# doesn't block sign-in. Never a substitute for verification: if neither a
# fresh fetch nor this cache yields the signing key, the token is rejected.
_APPLE_JWKS_CACHE: list = []


def _extract_apple_name(user_data: Optional[dict]) -> str:
    """Extract display name from Apple's user_data object."""
    if not user_data:
        return ""
    name = user_data.get("name", "")
    if isinstance(name, dict):
        fn = name.get("firstName", "").strip()
        ln = name.get("lastName", "").strip()
        return f"{fn} {ln}".strip()
    return str(name).strip()


async def _verify_apple_token(identity_token: str, user_data: Optional[dict] = None) -> Optional[dict]:
    """
    Verify Apple Sign-In identity token using Apple's JWKS public keys.
    Apple tokens are RS256 JWTs signed with Apple's private key.
    Reference: https://developer.apple.com/documentation/sign_in_with_apple/sign_in_with_apple_rest_api/verifying_a_user
    """
    try:
        # 1. Extract header to find the key ID (kid) and algorithm
        header = jwt.get_unverified_header(identity_token)
        kid = header.get("kid")
        alg = header.get("alg", "RS256")

        # 2. Fetch Apple's current public keys from JWKS endpoint. A successful
        # fetch refreshes the in-memory cache; on failure, the cached keys from
        # the last good fetch ride out brief Apple outages.
        global _APPLE_JWKS_CACHE
        jwks = []
        try:
            async with httpx.AsyncClient(timeout=8) as client:
                resp = await client.get(APPLE_JWKS_URL)
            if resp.status_code == 200:
                jwks = resp.json().get("keys", [])
                if jwks:
                    _APPLE_JWKS_CACHE = jwks
        except Exception as jwks_err:
            logger.warning(f"Apple JWKS fetch failed (trying cached keys): {jwks_err}")
        if not jwks:
            jwks = _APPLE_JWKS_CACHE

        # Find the key matching the token's kid
        public_key = None
        for key_data in jwks:
            if key_data.get("kid") == kid:
                from jwt.algorithms import RSAAlgorithm
                public_key = RSAAlgorithm.from_jwk(key_data)
                break
        if not public_key and jwks:
            # Fallback: try first key if kid not matched
            from jwt.algorithms import RSAAlgorithm
            public_key = RSAAlgorithm.from_jwk(jwks[0])

        # 3. Verify the token signature — fail closed. There is no unverified
        # fallback: without a matching public key, anyone could mint a token
        # claiming any email and be logged in as that account.
        if not public_key:
            logger.warning("Apple sign-in rejected: no JWKS public key available (fetch failed and cache empty)")
            return None
        # audience is required: PyJWT rejects any token that carries an aud
        # claim when no audience is given, which silently failed every real
        # Apple sign-in ("Invalid audience").
        payload = jwt.decode(
            identity_token,
            public_key,
            algorithms=[alg],
            audience=_apple_accepted_audiences(),
            issuer="https://appleid.apple.com",
            options={"verify_exp": True},
        )
        logger.info("Apple token verified with JWKS public key")

        email = payload.get("email")
        if not email:
            # Apple may omit email for returning users — check user_data
            email = (user_data or {}).get("email") if user_data else None

        name = _extract_apple_name(user_data) or (email.split("@")[0] if email else "Apple User")
        return {"email": email, "name": name}

    except Exception as e:
        logger.warning(f"Apple token verification failed: {e}")
        return None


# ── Request / Response Models ──────────────────────────────────────────────────

class RegisterRequest(BaseModel):
    email: EmailStr
    password: str
    name: str = ""
    marketingOptIn: bool = False  # unchecked consent box at sign-up


class LoginRequest(BaseModel):
    email: EmailStr
    password: str


class SocialAuthRequest(BaseModel):
    provider: str          # "google" | "apple" | "facebook"
    token: str             # ID token / access token from provider
    user_data: Optional[dict] = None  # Apple passes extra user info on first login
    authorization_code: Optional[str] = None  # Apple: enables revocation on account delete


class PushTokenRequest(BaseModel):
    token: str


class PreferencesRequest(BaseModel):
    marketingOptIn: Optional[bool] = None


def _user_response(user: dict, token: str) -> dict:
    return {
        "token": token,
        "user": {
            "userId":             user["userId"],
            "email":              user["email"],
            "name":               user["name"],
            "authProvider":       user["authProvider"],
            "onboardingComplete": user.get("onboardingComplete", False),
            "emailVerified":      user.get("emailVerified", False),
            "marketingOptIn":     user.get("marketingOptIn", False),
            "subscriptionTier":   user.get("subscriptionTier", "free"),
            "role":               user.get("role", "athlete"),
        },
    }


# ── Auth Endpoints ─────────────────────────────────────────────────────────────

@auth_router.post("/register")
async def register(body: RegisterRequest):
    """Email + password registration."""
    email = body.email.lower().strip()

    existing = await db.users.find_one({"email": email})
    if existing:
        raise HTTPException(status_code=409, detail="Email already registered. Try logging in.")

    if len(body.password) < 8:
        raise HTTPException(status_code=400, detail="Password must be at least 8 characters.")

    pw_hash = bcrypt.hashpw(body.password.encode(), bcrypt.gensalt()).decode()
    name    = body.name.strip() or email.split("@")[0]
    user    = _new_user_doc(email, name, "email", pw_hash, marketing_opt_in=body.marketingOptIn)

    await db.users.insert_one(user)
    await db.users.create_index("email", unique=True, background=True)

    token = create_jwt(user["userId"], email, name, role=user.get("role", "athlete"))
    await _send_welcome_email(email, name)

    logger.info(f"New email user registered: {email}")
    return _user_response(user, token)


@auth_router.post("/login")
async def login(body: LoginRequest):
    """Email + password login."""
    email = body.email.lower().strip()
    user  = await db.users.find_one({"email": email})

    if not user:
        raise HTTPException(status_code=401, detail="Invalid email or password.")
    if user.get("authProvider") != "email":
        raise HTTPException(
            status_code=400,
            detail=f"This account uses {user['authProvider']} sign-in. Use that button instead.",
        )
    if not bcrypt.checkpw(body.password.encode(), user["passwordHash"].encode()):
        raise HTTPException(status_code=401, detail="Invalid email or password.")

    await db.users.update_one(
        {"userId": user["userId"]},
        {"$set": {"lastLoginDate": datetime.now(timezone.utc).isoformat()}},
    )
    token = create_jwt(user["userId"], email, user["name"], role=user.get("role", "athlete"))
    logger.info(f"User logged in: {email}")
    return _user_response(user, token)


class ForgotPasswordRequest(BaseModel):
    email: EmailStr


class ResetPasswordRequest(BaseModel):
    email: EmailStr
    code: str
    newPassword: str


RESET_CODE_TTL_MINUTES = 15
RESET_MAX_ATTEMPTS = 5


async def _send_reset_email(email: str, name: str, code: str) -> bool:
    """Send the reset code. Returns False when email isn't configured."""
    if not RESEND_API_KEY or RESEND_API_KEY.startswith("re_placeholder"):
        logger.warning("Password reset email NOT sent (no Resend key configured): %s", email)
        return False
    try:
        import resend
        resend.api_key = RESEND_API_KEY
        first = (name or "").split()[0] if name else "Athlete"
        resend.Emails.send({
            "from":    RESEND_FROM,
            "to":      [email],
            "subject": "Reset your password",
            "html": f"""
                <div style="font-family:sans-serif;max-width:520px;margin:auto;background:#0A0A0C;color:#E8E8E6;padding:36px 30px;border-radius:12px">
                  <h1 style="color:#C9A84C;margin:0 0 10px;font-size:22px">Reset your password</h1>
                  <p style="color:#B0B0AA;font-size:15px;line-height:1.6">
                    {first}, enter this code in the app to set a new password. It expires in
                    {RESET_CODE_TTL_MINUTES} minutes.
                  </p>
                  <p style="font-size:34px;letter-spacing:9px;font-weight:800;color:#fff;margin:26px 0;text-align:center">{code}</p>
                  <p style="color:#77756F;font-size:13px;line-height:1.6">
                    If you didn't ask for this, ignore this email — your password won't change.
                  </p>
                </div>
            """,
        })
        return True
    except Exception as e:
        logger.error("Failed to send reset email to %s: %s", email, e)
        return False


@auth_router.post("/forgot-password")
async def forgot_password(body: ForgotPasswordRequest):
    """Start a password reset.

    Always reports success. Telling an anonymous caller whether an address is
    registered would turn this into an account-enumeration oracle.
    """
    email = body.email.lower().strip()
    user = await db.users.find_one({"email": email})

    if user and user.get("authProvider") == "email":
        code = f"{secrets.randbelow(1_000_000):06d}"
        await db.password_resets.update_one(
            {"email": email},
            {"$set": {
                "email":     email,
                "codeHash":  bcrypt.hashpw(code.encode(), bcrypt.gensalt()).decode(),
                "expiresAt": datetime.now(timezone.utc) + timedelta(minutes=RESET_CODE_TTL_MINUTES),
                "attempts":  0,
                "createdAt": datetime.now(timezone.utc),
            }},
            upsert=True,
        )
        await db.password_resets.create_index("email", unique=True, background=True)
        sent = await _send_reset_email(email, user.get("name", ""), code)
        if not sent:
            logger.warning("Reset code generated for %s but could not be emailed.", email)
    elif user:
        logger.info("Reset requested for a %s account: %s", user.get("authProvider"), email)

    return {
        "success": True,
        "message": "If that email is registered, a reset code is on its way.",
    }


@auth_router.post("/reset-password")
async def reset_password(body: ResetPasswordRequest):
    """Complete a password reset with the emailed code."""
    email = body.email.lower().strip()
    if len(body.newPassword) < 8:
        raise HTTPException(status_code=400, detail="Password must be at least 8 characters.")

    rec = await db.password_resets.find_one({"email": email})
    if not rec:
        raise HTTPException(status_code=400, detail="That code isn't valid. Request a new one.")

    expires = rec.get("expiresAt")
    if isinstance(expires, str):
        expires = datetime.fromisoformat(expires)
    if expires and expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)
    if not expires or expires < datetime.now(timezone.utc):
        await db.password_resets.delete_one({"email": email})
        raise HTTPException(status_code=400, detail="That code has expired. Request a new one.")

    # Rate-limit guessing: a 6-digit code is only safe with a small attempt budget.
    if int(rec.get("attempts", 0)) >= RESET_MAX_ATTEMPTS:
        await db.password_resets.delete_one({"email": email})
        raise HTTPException(status_code=429, detail="Too many attempts. Request a new code.")

    if not bcrypt.checkpw(body.code.strip().encode(), rec["codeHash"].encode()):
        await db.password_resets.update_one({"email": email}, {"$inc": {"attempts": 1}})
        raise HTTPException(status_code=400, detail="That code isn't valid. Request a new one.")

    user = await db.users.find_one({"email": email})
    if not user:
        await db.password_resets.delete_one({"email": email})
        raise HTTPException(status_code=400, detail="That code isn't valid. Request a new one.")

    await db.users.update_one(
        {"userId": user["userId"]},
        {"$set": {"passwordHash": bcrypt.hashpw(body.newPassword.encode(), bcrypt.gensalt()).decode()}},
    )
    await db.password_resets.delete_one({"email": email})   # single use

    token = create_jwt(user["userId"], email, user.get("name", ""), role=user.get("role", "athlete"))
    logger.info("Password reset completed: %s", email)
    return _user_response(user, token)


@auth_router.post("/social")
async def social_auth(body: SocialAuthRequest):
    """Social login — verify provider token and create/find user."""
    provider = body.provider.lower()
    info: Optional[dict] = None

    if provider == "google":
        info = await _verify_google_token(body.token)
    elif provider == "apple":
        info = await _verify_apple_token(body.token, body.user_data)
    elif provider == "facebook":
        info = await _verify_facebook_token(body.token)
    else:
        raise HTTPException(status_code=400, detail=f"Unknown provider: {provider}")

    if not info or not info.get("email"):
        raise HTTPException(status_code=401, detail="Could not verify social token.")

    email = info["email"].lower().strip()
    name  = info.get("name") or email.split("@")[0]

    user = await db.users.find_one({"email": email})
    is_new = user is None

    if is_new:
        user = _new_user_doc(email, name, provider)
        await db.users.insert_one(user)
        await _send_welcome_email(email, name)
        logger.info(f"New {provider} user: {email}")
    else:
        await db.users.update_one(
            {"userId": user["userId"]},
            {"$set": {"lastLoginDate": datetime.now(timezone.utc).isoformat()}},
        )

    # Apple requires revoking sign-in tokens when the account is deleted; the
    # revocable refresh token only exists if we exchange the authorization
    # code now, while it is still valid.
    if provider == "apple" and body.authorization_code:
        await _apple_store_refresh_token(user["userId"], body.authorization_code)

    token = create_jwt(user["userId"], email, name, role=user.get("role", "athlete"))
    return _user_response(user, token)


@auth_router.get("/me")
async def get_me(authorization: Optional[str] = Header(None)):
    """Return current user info from JWT."""
    if not authorization:
        raise HTTPException(status_code=401, detail="No token provided.")
    token   = authorization.removeprefix("Bearer ").strip()
    payload = decode_jwt(token)
    if not payload:
        raise HTTPException(status_code=401, detail="Invalid or expired token.")

    user = await db.users.find_one({"userId": payload["userId"]})
    if not user:
        raise HTTPException(status_code=404, detail="User not found.")

    return {
        "userId":             user["userId"],
        "email":              user["email"],
        "name":               user["name"],
        "authProvider":       user["authProvider"],
        "onboardingComplete": user.get("onboardingComplete", False),
        "emailVerified":      user.get("emailVerified", False),
        "marketingOptIn":     user.get("marketingOptIn", False),
        "subscriptionTier":   user.get("subscriptionTier", "free"),
        "role":               user.get("role", "athlete"),
    }


@auth_router.post("/push-token")
async def register_push_token(
    body: PushTokenRequest,
    authorization: Optional[str] = Header(None),
):
    """Store Expo push notification token for the authenticated user."""
    if not authorization:
        return {"success": False, "message": "No auth token provided"}
    token   = authorization.removeprefix("Bearer ").strip()
    payload = decode_jwt(token)
    if not payload:
        return {"success": False, "message": "Invalid auth token"}

    await db.users.update_one(
        {"userId": payload["userId"]},
        {"$set": {"pushNotificationToken": body.token}},
        upsert=False,
    )
    logger.info(f"Push token updated for user: {payload['userId']}")
    return {"success": True}


@auth_router.put("/preferences")
async def update_preferences(
    body: PreferencesRequest,
    authorization: Optional[str] = Header(None),
):
    """Update user account preferences (marketingOptIn, etc.)"""
    if not authorization:
        raise HTTPException(status_code=401, detail="Not authenticated")
    token   = authorization.removeprefix("Bearer ").strip()
    payload = decode_jwt(token)
    if not payload:
        raise HTTPException(status_code=401, detail="Invalid token")

    updates = {}
    if body.marketingOptIn is not None:
        updates["marketingOptIn"] = body.marketingOptIn

    if updates:
        await db.users.update_one({"userId": payload["userId"]}, {"$set": updates})

    return {"success": True}


@auth_router.post("/logout")
async def logout():
    """Informational endpoint — actual logout is handled client-side by clearing the token."""
    return {"success": True, "message": "Token cleared on client."}


@auth_router.delete("/delete-account")
async def delete_account(authorization: Optional[str] = Header(None)):
    """
    C.3 — App Store compliance: account deletion endpoint.
    Permanently wipes the authenticated user's record from every collection.
    Requires: Authorization: Bearer {JWT}
    """
    user_id = await get_current_user(authorization)
    if not user_id:
        raise HTTPException(status_code=401, detail="Authentication required.")

    # Purge every collection that holds this user's data. The authoritative
    # inventory lives in user_collections.py (shared with the data export) so
    # the purge and export lists can never drift apart again.
    user = await db.users.find_one({"userId": user_id}) or {}
    # Apple compliance: revoke the Sign in with Apple session before the purge.
    if user.get("appleRefreshToken"):
        await _apple_revoke_refresh_token(user["appleRefreshToken"])
    for coll in USER_COLLECTIONS:
        await db[coll].delete_many({"userId": user_id})
    # password_resets is keyed by email, not userId — purge it explicitly.
    if user.get("email"):
        await db.password_resets.delete_many({"email": user["email"]})
    # Delete the account record itself last.
    await db.users.delete_one({"userId": user_id})

    logger.info(f"[DELETE ACCOUNT] All data purged for userId={user_id} across {len(USER_COLLECTIONS)} collections")
    return {"success": True, "message": "Account and all associated data permanently deleted."}


# ── Admin Endpoints ────────────────────────────────────────────────────────────

@admin_router.get("/users")
async def list_users(authorization: Optional[str] = Header(None)):
    """
    Admin endpoint — returns all registered users.
    Requires: Authorization: Bearer {ADMIN_API_SECRET (env)}.
    Disabled (403) when the ADMIN_API_SECRET env var is not set.
    """
    if not ADMIN_API_SECRET:
        raise HTTPException(status_code=403, detail="Admin endpoint disabled (ADMIN_API_SECRET not configured).")
    if not authorization:
        raise HTTPException(status_code=401, detail="Admin auth required.")
    secret = authorization.removeprefix("Bearer ").strip()
    if secret != ADMIN_API_SECRET:
        raise HTTPException(status_code=403, detail="Invalid admin secret.")

    users = await db.users.find({}, {"passwordHash": 0, "_id": 0}).to_list(10000)
    return {
        "count": len(users),
        "users": users,
    }


def _render_spend_html(r: dict) -> str:
    """Phone-readable HTML view of the spend report (?format=html).

    Plain inline-styled page: a browser shows labeled numbers instead of raw
    JSON. No secrets appear anywhere in the page."""
    import html as _html
    def esc(v): return _html.escape(str(v))
    bm = r["budgetMeter"]
    feat_rows = "".join(
        f"<tr><td>{esc(k)}</td><td style='text-align:right'>{v['calls']}</td>"
        f"<td style='text-align:right'>${v['costUsd']:.2f}</td></tr>"
        for k, v in r["byFeature"].items()
    ) or "<tr><td colspan=3>no AI calls this month</td></tr>"
    user_rows = "".join(
        f"<tr><td>{esc(u.get('email') or u['userId'][:8])}</td>"
        f"<td style='text-align:right'>{u['calls']}</td>"
        f"<td style='text-align:right'>${u['spentUsd']:.2f}</td>"
        f"<td style='text-align:right;color:{'#0a7' if u['netUsd'] >= 0 else '#c33'}'>${u['netUsd']:.2f}</td>"
        f"<td style='text-align:right'>{u['introImportsUsed']}</td></tr>"
        for u in r["introUsers"]
    ) or "<tr><td colspan=5>no intro users yet</td></tr>"
    tiers = r["byTierUsd"]
    caveats = "".join(f"<li>{esc(c)}</li>" for c in r["caveats"])
    th = "text-align:left;border-bottom:1px solid #ccc;padding:6px 8px"
    return f"""<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI spend — {esc(r['month'])}</title></head>
<body style="font-family:-apple-system,Segoe UI,sans-serif;margin:16px;color:#222">
<h2 style="margin:0 0 2px">AI spend — {esc(r['month'])}</h2>
<p style="margin:4px 0 16px;color:#666">All AI costs this month: <b>${r['totalAiCostUsd']:.2f}</b></p>
<div style="border:1px solid #ddd;border-radius:10px;padding:12px;margin-bottom:16px">
  <b>Budget meter</b> (free + intro spend, minus what intro users paid)<br>
  Net cost: <b>${bm['netNonPayerCostUsd']:.2f}</b> &middot; {bm['callsMetered']} metered calls<br>
  By tier: intro ${tiers.get('intro', 0):.2f} &middot; pro ${tiers.get('pro', 0):.2f} &middot; free ${tiers.get('free', 0):.2f}
</div>
<h3 style="margin:0 0 6px">Cost by feature</h3>
<table style="border-collapse:collapse;width:100%;margin-bottom:16px">
<tr><th style="{th}">Feature</th><th style="{th};text-align:right">Calls</th><th style="{th};text-align:right">Cost</th></tr>
{feat_rows}</table>
<h3 style="margin:0 0 6px">Intro users ($0.99 first month)</h3>
<p style="margin:0 0 6px;color:#666;font-size:13px">"Net" = the ~$0.84 their payment netted, minus their AI cost. Green means they're profitable.</p>
<table style="border-collapse:collapse;width:100%;margin-bottom:16px;font-size:13px">
<tr><th style="{th}">User</th><th style="{th};text-align:right">Calls</th><th style="{th};text-align:right">Spent</th><th style="{th};text-align:right">Net</th><th style="{th};text-align:right">Imports</th></tr>
{user_rows}</table>
<p style="color:#888;font-size:12px">Notes:</p><ul style="color:#888;font-size:12px;margin-top:0">{caveats}</ul>
</body></html>"""


@admin_router.get("/ai-spend")
async def ai_spend_report(month: Optional[str] = None,
                          key: Optional[str] = None,
                          format: Optional[str] = None,
                          authorization: Optional[str] = Header(None)):
    """Admin-only AI spend report (Eric, Dec 23) — phone-readable JSON.

    Auth: Authorization: Bearer {ADMIN_API_SECRET} or ?key={ADMIN_API_SECRET}
    (the ?key= form exists so it can be opened in a phone browser; the report
    is read-only and contains no tokens or passwords). Disabled when
    ADMIN_API_SECRET is unset. ?month=YYYY-MM defaults to the current month.

    Returns: the month's budget meter (net non-payer cost), totals by feature,
    overall spend split by tier (intro / full-price pro / free), and a
    per-intro-user table of spend vs the ~$0.84 their $0.99 netted.
    """
    if not ADMIN_API_SECRET:
        raise HTTPException(status_code=403, detail="Admin endpoint disabled (ADMIN_API_SECRET not configured).")
    supplied = (authorization or "").removeprefix("Bearer ").strip() or (key or "").strip()
    if not supplied:
        raise HTTPException(status_code=401, detail="Admin auth required.")
    if supplied != ADMIN_API_SECRET:
        raise HTTPException(status_code=403, detail="Invalid admin secret.")

    now = datetime.now(timezone.utc)
    mk = (month or "").strip() or now.strftime("%Y-%m")
    try:
        start_dt = datetime.strptime(mk, "%Y-%m").replace(tzinfo=timezone.utc)
    except ValueError:
        raise HTTPException(status_code=400, detail="month must be YYYY-MM")
    end_dt = (start_dt.replace(year=start_dt.year + 1, month=1) if start_dt.month == 12
              else start_dt.replace(month=start_dt.month + 1))
    start_iso, end_iso = start_dt.isoformat(), end_dt.isoformat()

    # Small at launch scale, so aggregate in Python rather than Mongo pipelines.
    # llm_calls stores createdAt as an ISO string; llm_extractions as datetime.
    calls = await db.llm_calls.find(
        {"createdAt": {"$gte": start_iso, "$lt": end_iso}},
        {"_id": 0, "userId": 1, "feature": 1, "approx_cost_usd": 1}).to_list(100000)
    extractions = await db.llm_extractions.find(
        {"createdAt": {"$gte": start_dt, "$lt": end_dt}},
        {"_id": 0, "userId": 1, "approxCostUsd": 1}).to_list(100000)

    by_feature: dict = {}
    per_user: dict = {}
    for c in calls:
        cost = float(c.get("approx_cost_usd") or 0)
        feat = c.get("feature") or "other"
        f = by_feature.setdefault(feat, {"calls": 0, "costUsd": 0.0})
        f["calls"] += 1; f["costUsd"] += cost
        uid = c.get("userId")
        if uid:
            u = per_user.setdefault(uid, {"calls": 0, "costUsd": 0.0})
            u["calls"] += 1; u["costUsd"] += cost
    imp = by_feature.setdefault("document_import", {"calls": 0, "costUsd": 0.0})
    for e in extractions:
        cost = float(e.get("approxCostUsd") or 0)
        imp["calls"] += 1; imp["costUsd"] += cost
        uid = e.get("userId")
        if uid:
            u = per_user.setdefault(uid, {"calls": 0, "costUsd": 0.0})
            u["calls"] += 1; u["costUsd"] += cost

    # Classify each spending user by entitlement tier.
    from routers.billing import _is_intro  # lazy: avoids import cycles
    tiers = {"intro": 0.0, "pro": 0.0, "free": 0.0}
    intro_rows = []
    for uid, u in per_user.items():
        ent = await db.entitlements.find_one({"userId": uid})
        status = (ent or {}).get("status")
        if ent and status == "pro" and _is_intro(ent):
            tiers["intro"] += u["costUsd"]
            user_doc = await db.users.find_one({"id": uid}) or await db.users.find_one({"userId": uid}) or {}
            intro_rows.append({
                "userId": uid,
                "email": user_doc.get("email"),
                "calls": u["calls"],
                "spentUsd": round(u["costUsd"], 4),
                # What their $0.99 netted after the store's ~15% small-business cut
                "estPaidNetUsd": 0.84,
                "netUsd": round(0.84 - u["costUsd"], 4),
                "introImportsUsed": int(ent.get("introImportsUsed") or 0),
            })
        elif ent and status == "pro":
            tiers["pro"] += u["costUsd"]
        else:
            tiers["free"] += u["costUsd"]
    intro_rows.sort(key=lambda r: -r["spentUsd"])

    meter = await db.billing_meters.find_one({"month": mk}) or {}
    total = sum(f["costUsd"] for f in by_feature.values())
    report = {
        "month": mk,
        "budgetMeter": {
            "netNonPayerCostUsd": round(float(meter.get("nonPayerAiCostUsd") or 0), 4),
            "callsMetered": int(meter.get("nonPayerAiCalls") or 0),
            "note": "free + intro spend, minus what intro users paid (~$0.84 each)",
        },
        "totalAiCostUsd": round(total, 4),
        "byTierUsd": {k: round(v, 4) for k, v in tiers.items()},
        "byFeature": {k: {"calls": v["calls"], "costUsd": round(v["costUsd"], 4)}
                      for k, v in sorted(by_feature.items(), key=lambda kv: -kv[1]["costUsd"])},
        "introUsers": intro_rows[:200],
        "caveats": [
            "costs are estimates from token counts at current model prices",
            "photo/text parses appear only after the scan-metering fix is deployed",
        ],
    }
    if (format or "").strip().lower() == "html":
        from fastapi.responses import HTMLResponse
        return HTMLResponse(_render_spend_html(report))
    return report
