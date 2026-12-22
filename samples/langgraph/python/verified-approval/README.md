# A verified approval, with proof you can keep

An approval for a high-risk action. The approver must prove they hold the address the request was sent to, and the graph checks CueHuman's signed receipt of the answer before it acts.

It builds on [pause and resume](../pause-and-resume/), and uses the same webhook endpoint. This page first shows the code you add to your own graph, then how to run the complete example in this folder.

## How it works

1. The graph creates the request with `verify_human` on, and pauses.
2. The approver opens the link. Before they see the request, CueHuman sends a six-digit code to their address and they enter it.
3. They approve or reject, and CueHuman calls your webhook with `request.human_submitted`.
4. The endpoint resumes the run. Before acting on an approval, the graph reads the request again and checks three things: the recorded answer is an approval, the approver verified, and the receipt matches the answer.
5. Only then does the action run. The verified address, the time, the receipt and the signatures that were checked are kept with the run.

## Add it to your graph

### 1. Turn verification on

It is one field on the create call. From `cuehuman.py`:

```python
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
```

### 2. Check the proof before acting

From `graph.py`:

```python
def check_proof(state: State) -> State:
    """Before acting on an approval, reads the request again and checks what CueHuman recorded."""
    if state["answer"]["choice"] != APPROVE:
        return {}
    request = cuehuman.get_request(state["request_id"])
    verification = request["verification"] or {}
    if (request["result"] or {}).get("choice") != APPROVE:
        return {"refused": "the recorded answer is not an approval"}
    if verification.get("status") != "verified":
        return {"refused": "the approver did not verify their address"}
    receipt = cuehuman.get_receipt(state["request_id"])
    signatures_checked = cuehuman.verify_receipt(request, receipt)
    if not signatures_checked:
        return {"refused": "the receipt does not match the answer"}
    # Keep the evidence: who verified, when, and the signed receipt. Store the request too if you need it later.
    proof = {
        "verified_address": verification["verified_contact"]["value"],
        "verified_at": verification["verified_at"],
        "receipt": receipt,
        "signatures_checked": signatures_checked,
    }
    return {"proof": proof}
```

- **`verification` says what the approver proved:** that they could read a code sent to `verified_contact`, and when.
- **The receipt says the answer was not changed.** It does not say who the person is.
- **Keep the evidence with your own records.** A receipt cannot be checked again once the request's content is deleted, by a cancel or at the end of your retention period.

### 3. Check the receipt

From `cuehuman.py`:

```python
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
```

The receipt is a SHA-512 hash of 30 values, covering the request, the answer and the verification, signed twice: with RSA (`PS512`) and with ML-DSA-87, a post-quantum signature. You read it with `GET /v1/requests/{id}/receipt`. The check rebuilds the hash from the request you read, compares it with the request's `receipt_hash` and the receipt's `hash`, then verifies both signatures with CueHuman's public keys from `/.well-known/jwks.json`. If any of the values was changed, the hash no longer matches.

`verify_receipt` returns the signatures it checked, and an empty list when the receipt is not valid. The pinned `cryptography` checks both. An older one cannot check ML-DSA-87: the receipt then passes on the hash and the RSA signature, and a warning says the second signature was not checked. `_receipt_input`, in the same file, lists the 30 values.

The webhook endpoint itself is the one from [pause and resume](../pause-and-resume/): it checks the `X-CueHuman-Signature` header, then resumes the run. It is part of your own app.

## Run the complete example

| File | What it does |
|---|---|
| `graph.py` | The graph: ask with verification on, wait, check the proof, then act |
| `webhook_server.py` | The webhook endpoint that resumes the waiting run |
| `cuehuman.py` | The CueHuman calls: create a verified request, read it, check its receipt, check a webhook's signature |
| `start_run.py` | Starts a run and exits while it waits |
| `show_run.py` | Shows where a run is |

### Set up

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
```

In the CueHuman Developer Portal:

1. Create an agent and copy its test key into `CUEHUMAN_API_KEY`.
2. Create a webhook profile that points at `https://<your-host>/webhooks/cuehuman`, with signing on. Subscribe it to `request.human_submitted`, `request.expired` and `request.canceled`.
3. Put the profile's name in `CUEHUMAN_WEBHOOK_NAME` and its signing secret in `CUEHUMAN_WEBHOOK_SECRET`.

CueHuman must be able to reach the endpoint over HTTPS. On your own machine, use a tunnel such as `cloudflared` or `ngrok` and give the profile the tunnel's address.

### Run it

Start the webhook endpoint:

```bash
uvicorn webhook_server:app --port 8000
```

In a second terminal, start a run. With a test key, the address must belong to a member of your organization.

```bash
python start_run.py "Wire \$25,000.00 to Example Company" approver@example.com
```

Open the email, enter the code CueHuman sends you, and approve. The endpoint logs the resume:

```
Resumed approval-1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed after request.human_submitted -> Approved by approver@example.com, verified at 2026-08-20T17:11:30.000Z. Carried out: Wire $25,000.00 to Example Company
```

Check a run at any time:

```bash
python show_run.py approval-1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed
```

## Before production

- Use a Postgres checkpointer in place of SQLite.
- Store the answered request with its receipt, so you can show the proof later.
- Replace `carry_out` with the real action.
- Switch to a `cue_live_` key to reach people outside your organization.

## Tracing with LangSmith

Set `LANGSMITH_TRACING=true`, `LANGSMITH_API_KEY` and `LANGSMITH_PROJECT` in `.env`. Each run then appears in LangSmith as one trace that ends at the pause, and one more for each resume.
