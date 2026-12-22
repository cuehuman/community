"""The CueHuman calls this sample needs: create a verified request, read it, check its signed
receipt, and check a webhook's signature.

Reads CUEHUMAN_API_KEY, CUEHUMAN_WEBHOOK_NAME and CUEHUMAN_WEBHOOK_SECRET from the environment.
"""

import base64
import hashlib
import hmac
import json
import logging
import os
import time

import httpx
import rfc8785
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa

try:
    from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA87PublicKey
except ImportError:  # An older `cryptography`, which cannot check the receipt's second signature.
    MLDSA87PublicKey = None

log = logging.getLogger("cuehuman")

API_URL = os.environ.get("CUEHUMAN_API_URL", "https://api.cuehuman.ai")


class CueHumanError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(f"{status} {code}: {message}")
        self.code = code


def _call(method: str, path: str, json: dict | None = None) -> dict:
    headers = {"Authorization": f"Bearer {os.environ['CUEHUMAN_API_KEY']}"}
    for attempt in range(3):
        try:
            response = httpx.request(method, f"{API_URL}{path}", headers=headers, json=json, timeout=30.0)
            break
        except httpx.TransportError:  # A dropped or timed-out connection. Both calls are safe to repeat.
            if attempt == 2:
                raise
            time.sleep(2**attempt)
    if response.is_success:
        return response.json()
    error = response.json() if response.headers.get("content-type", "").startswith("application/json") else {}
    raise CueHumanError(response.status_code, error.get("code", "unknown"), error.get("error", response.text))


def create_request(*, external_task_id: str, email: str, prompt: str, options: list[str]) -> dict:
    """Asks one human to pick one of the options. Safe to call again with the same external_task_id."""
    body = {
        "external_task_id": external_task_id,
        "human": {"email": email},
        "type": "decision",
        "prompt": prompt,
        "schema": {"options": options},
        "allow_comment": True,
        "verify_human": True,  # The human must enter a code sent to their address before they can answer.
        "webhook_name": os.environ["CUEHUMAN_WEBHOOK_NAME"],  # The profile that points at your endpoint.
    }
    if os.environ.get("CUEHUMAN_EXPIRES_IN_SECONDS"):  # When not set, the human has 10 days to answer.
        body["expires_in_seconds"] = int(os.environ["CUEHUMAN_EXPIRES_IN_SECONDS"])
    try:
        return _call("POST", "/v1/requests", json=body)
    except CueHumanError as err:
        # The request for this task has already ended: read it instead of creating another.
        if err.code != "external_task_id_conflict":
            raise
        return get_request(external_task_id)


def get_request(request_id: str) -> dict:
    """Reads a request by its request ID or by your external_task_id."""
    return _call("GET", f"/v1/requests/{request_id}")


def get_receipt(request_id: str) -> dict:
    """Reads the signed receipt of an answered request."""
    return _call("GET", f"/v1/requests/{request_id}/receipt")


def verify_receipt(request: dict, receipt: dict) -> list[str]:
    """Checks CueHuman's signed receipt: that the request and answer you hold are the ones CueHuman recorded.

    Returns the signatures that were checked, and an empty list when the receipt is not valid.
    """
    if not request.get("receipt_hash") or receipt.get("version") != 1:
        return []  # Not answered yet, or a receipt version this code does not know.

    # The hash covers these 30 values, exactly as the request returns them, as RFC 8785 canonical JSON.
    digest = hashlib.sha512(rfc8785.dumps(_receipt_input(request))).hexdigest()
    if digest != request["receipt_hash"] or digest != receipt["hash"]:
        return []
    jws = receipt["jws"]
    if _base64url(jws["payload"]) != digest.encode() or len(jws["signatures"]) != 2:
        return []

    # Two signatures over the hash, one RSA (PS512) and one ML-DSA-87, each made with a key the receipt names.
    keys = httpx.get(f"{API_URL}/.well-known/jwks.json", timeout=30.0).json()["keys"]
    checked: list[str] = []
    seen: set[str] = set()
    for entry in jws["signatures"]:
        header = json.loads(_base64url(entry["protected"]))
        algorithm = header.get("alg")
        if sorted(header) != ["alg", "kid"] or algorithm in seen:
            return []
        seen.add(algorithm)
        key = next((key for key in keys if key["kid"] == header["kid"] and key.get("alg") == algorithm), None)
        if not key:
            return []
        signed, signature = f"{entry['protected']}.{jws['payload']}".encode("ascii"), _base64url(entry["signature"])
        try:
            if algorithm == "PS512":
                numbers = rsa.RSAPublicNumbers(_base64url_int(key["e"]), _base64url_int(key["n"]))
                pss = padding.PSS(mgf=padding.MGF1(hashes.SHA512()), salt_length=64)
                numbers.public_key().verify(signature, signed, pss, hashes.SHA512())
            elif algorithm == "ML-DSA-87" and MLDSA87PublicKey is None:
                log.warning("The receipt's second signature (ML-DSA-87) was not checked: upgrade `cryptography` to check it.")
                continue
            elif algorithm == "ML-DSA-87":
                MLDSA87PublicKey.from_public_bytes(_base64url(key["pub"])).verify(signature, signed)
            else:
                return []
        except InvalidSignature:
            return []
        checked.append(algorithm)
    # The RSA signature must be checked. The second is checked wherever `cryptography` can.
    return checked if seen == {"PS512", "ML-DSA-87"} and "PS512" in checked else []


def _receipt_input(request: dict) -> dict:
    """The 30 values of receipt version 1. Links that expire are not part of it."""
    verification = request.get("verification") or {}
    result = request["result"]
    if result and isinstance(result.get("files"), list):
        result = {**result, "files": [_without(file, "download_url") for file in result["files"]]}
    values = {key: request[key] for key in RECEIPT_KEYS}
    values.update(
        receipt_version=1,
        attachments=[_without(item, "download_url", "upload_status") for item in request["attachments"]],
        verification_method=verification.get("method"),
        verified_contact=verification.get("verified_contact"),
        verified_at=verification.get("verified_at"),
        verified_ip=verification.get("verified_ip"),
        verified_user_agent=verification.get("verified_user_agent"),
        verification_facts=verification.get("facts"),
        result=result,
    )
    return values


RECEIPT_KEYS = [
    "request_id", "organization_id", "agent_id", "external_task_id", "reissued_from", "is_test",
    "type", "prompt", "schema", "context", "config", "allow_comment", "webhook_name", "human",
    "created_at", "expires_at", "verify_human", "comment", "submitted_at", "submitted_ip",
    "submitted_user_agent",
]  # fmt: skip


def _without(value: dict, *keys: str) -> dict:
    return {key: item for key, item in value.items() if key not in keys}


def _base64url(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _base64url_int(text: str) -> int:
    return int.from_bytes(_base64url(text), "big")


def verify_webhook(raw_body: bytes, signature_header: str, tolerance_seconds: int = 300) -> bool:
    """Checks the X-CueHuman-Signature header, `t=<unix seconds>,v1=<signature>`, against the raw body."""
    parts = dict(part.split("=", 1) for part in signature_header.split(",") if "=" in part)
    timestamp, received = parts.get("t", ""), parts.get("v1", "")
    if not timestamp.isdigit() or abs(time.time() - int(timestamp)) > tolerance_seconds:
        return False
    secret = os.environ["CUEHUMAN_WEBHOOK_SECRET"].encode()
    expected = hmac.new(secret, f"{timestamp}.".encode() + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, received)
