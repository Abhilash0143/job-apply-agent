"""Encrypted per-user, per-portal Playwright storage_state persistence and auth/CAPTCHA detection."""

from __future__ import annotations

import time
from typing import Any, Optional
from urllib.parse import urlparse

from playwright.sync_api import Browser, BrowserContext, Page

from src.db import (
    get_portal_storage_state,
    invalidate_portal_session,
    log_application_event,
    save_portal_storage_state,
)

SUPPORTED_PORTALS = ("linkedin", "naukri", "apna", "workday")

_LOGIN_URL_MARKERS = (
    "/uas/login",
    "/checkpoint/",
    "/nlogin",
    "/login",
    "/signin",
    "/sign-in",
    "/authwall",
    "accounts.google.com",
)

_CAPTCHA_SELECTORS = (
    "iframe[src*='recaptcha']",
    "iframe[src*='hcaptcha']",
    "iframe[src*='turnstile']",
    "iframe[src*='challenges.cloudflare.com']",
    ".g-recaptcha",
    "#cf-challenge-running",
    "[data-sitekey]",
)

_CAPTCHA_TEXT_MARKERS = (
    "verify you are human",
    "are you a robot",
    "security verification",
    "complete the captcha",
    "enter the characters you see",
)

_OTP_TEXT_MARKERS = (
    "enter otp",
    "verification code",
    "two-step verification",
    "2-step verification",
    "authenticate your login",
)

_LOGIN_TEXT_MARKERS = (
    "sign in to apply",
    "log in to apply",
    "sign in to continue",
    "join now to apply",
    "already on linkedin? sign in",
)


def detect_portal_from_url(url: Optional[str]) -> str:
    """Map a job or application URL to a canonical portal key."""
    if not url:
        return "other"
    host = urlparse(url.strip()).netloc.lower()
    if "linkedin.com" in host:
        return "linkedin"
    if "naukri.com" in host:
        return "naukri"
    if "apna.co" in host:
        return "apna"
    if "myworkdayjobs.com" in host or "workday.com" in host:
        return "workday"
    if "greenhouse.io" in host:
        return "greenhouse"
    if "lever.co" in host:
        return "lever"
    if "ashbyhq.com" in host:
        return "ashby"
    return "other"


def load_user_storage_state(
    user_id: str,
    portal: str,
    *,
    client: Any = None,
) -> Optional[dict[str, Any]]:
    """Load and decrypt Playwright storage_state for (user_id, portal) if valid."""
    return get_portal_storage_state(
        user_id=user_id,
        portal=portal,
        require_valid=True,
        client=client,
    )


def create_authenticated_context(
    browser: Browser,
    user_id: str,
    portal: str,
    *,
    viewport: Optional[dict[str, int]] = None,
    client: Any = None,
) -> BrowserContext:
    """Create a Playwright BrowserContext preloaded with the user's encrypted storage_state."""
    storage_state = load_user_storage_state(user_id, portal, client=client)
    context_kwargs: dict[str, Any] = {
        "viewport": viewport or {"width": 1280, "height": 860},
    }
    if storage_state is not None:
        context_kwargs["storage_state"] = storage_state
    return browser.new_context(**context_kwargs)


def persist_context_storage_state(
    context: BrowserContext,
    user_id: str,
    portal: str,
    *,
    client: Any = None,
) -> dict[str, Any]:
    """Capture Playwright context.storage_state() and save it Fernet-encrypted in Supabase."""
    state = context.storage_state()
    return save_portal_storage_state(
        user_id=user_id,
        portal=portal,
        storage_state=state,
        is_valid=True,
        client=client,
    )


def detect_auth_or_captcha(page: Page) -> Optional[str]:
    """Inspect URL, DOM, and text for login walls, OTP prompts, or CAPTCHAs."""
    current_url = (page.url or "").lower()

    for selector in _CAPTCHA_SELECTORS:
        try:
            loc = page.locator(selector)
            if loc.count() > 0 and loc.first.is_visible():
                return "CAPTCHA_DETECTED"
        except Exception:
            continue

    body_text = ""
    try:
        body_text = (page.inner_text("body") or "")[:6000].lower()
    except Exception:
        body_text = ""

    if any(marker in body_text for marker in _CAPTCHA_TEXT_MARKERS):
        return "CAPTCHA_DETECTED"

    if any(marker in body_text for marker in _OTP_TEXT_MARKERS):
        return "OTP_REQUIRED"

    if any(marker in current_url for marker in _LOGIN_URL_MARKERS):
        return "LOGIN_REQUIRED"

    try:
        pw_inputs = page.locator("input[type='password']")
        if pw_inputs.count() > 0 and pw_inputs.first.is_visible():
            return "LOGIN_REQUIRED"
    except Exception:
        pass

    if any(marker in body_text for marker in _LOGIN_TEXT_MARKERS):
        return "LOGIN_REQUIRED"

    return None


def wait_for_manual_authentication(
    page: Page,
    context: BrowserContext,
    user_id: str,
    portal: str,
    *,
    job_id: Optional[str] = None,
    timeout_seconds: int = 300,
    poll_interval_seconds: float = 3.0,
    client: Any = None,
) -> bool:
    """Pause on login/CAPTCHA/OTP until user finishes manually, then persist encrypted session."""
    invalidate_portal_session(user_id=user_id, portal=portal, client=client)
    log_application_event(
        user_id=user_id,
        job_id=job_id,
        action="AUTH_REQUIRED",
        status="AUTH_REQUIRED",
        details={"portal": portal, "url": page.url},
        client=client,
    )

    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        time.sleep(poll_interval_seconds)
        blocker = detect_auth_or_captcha(page)
        if blocker is None:
            persist_context_storage_state(context, user_id, portal, client=client)
            log_application_event(
                user_id=user_id,
                job_id=job_id,
                action="AUTH_COMPLETED",
                status="SESSION_SAVED",
                details={"portal": portal, "url": page.url},
                client=client,
            )
            return True

    return False
