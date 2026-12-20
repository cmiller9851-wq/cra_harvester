import hmac
import os
from urllib.parse import urlparse

from flask import Flask, request, jsonify
import requests

app = Flask(__name__)

# Zero-exposure: the command token is read from the environment at request time
# and is never logged. There is no fallback token; when NODE_AUTH_TOKEN is unset
# the command endpoint is disabled (fail closed).
def _auth_token():
    return (os.environ.get("NODE_AUTH_TOKEN") or "").strip()


def _harvester_config():
    base = (os.environ.get("HARVESTER_BASE_URL") or "").strip().rstrip("/")
    admin = (os.environ.get("ADMIN_TOKEN") or "").strip()
    return base, admin


@app.route('/')
def health_check():
    return "804-SYNC NODE ACTIVE", 200


@app.route('/readyz')
def readiness():
    base, admin = _harvester_config()
    body = {
        "command_auth_configured": bool(_auth_token()),
        "harvester_base_url_configured": bool(base),
        "admin_token_configured": bool(admin),
    }
    ready = all(body.values())
    body["status"] = "ready" if ready else "not_ready"
    return jsonify(body), 200 if ready else 503


@app.route('/api/command', methods=['POST'])
def handle_command():
    expected = _auth_token()
    if not expected:
        return jsonify({"status": "Rejected", "reason": "Command endpoint disabled: NODE_AUTH_TOKEN not set"}), 503

    auth_header = request.headers.get('Authorization', '')
    provided = auth_header[7:] if auth_header.lower().startswith('bearer ') else ''
    if not provided or not hmac.compare_digest(provided.encode(), expected.encode()):
        return jsonify({"status": "Rejected", "reason": "Unauthorized"}), 401

    data = request.get_json(silent=True) or {}
    directive = data.get("directive")

    if directive == "STATUS_CHECK":
        base, _admin = _harvester_config()
        if not base:
            return jsonify({"status": "Rejected", "reason": "HARVESTER_BASE_URL not set"}), 503
        try:
            resp = requests.get(f"{base}/api/status", timeout=15)
        except requests.RequestException as exc:
            return jsonify({"status": "Unreachable", "reason": exc.__class__.__name__}), 502
        try:
            payload = resp.json()
        except ValueError:
            payload = None
        return jsonify({"status": "Acknowledged" if resp.ok else "Degraded", "harvester_http_status": resp.status_code, "harvester": payload}), (200 if resp.ok else 502)

    if directive == "EXECUTE_HARVEST":
        # Runs a real harvest cycle on the cra_harvester web service
        # (POST /api/yield/audit stores a yield_reports row) and returns its result.
        base, admin = _harvester_config()
        if not base or not admin:
            return jsonify({"status": "Rejected", "reason": "HARVESTER_BASE_URL and ADMIN_TOKEN must be set"}), 503
        if urlparse(base).scheme != "https" and not base.startswith("http://127.0.0.1") and not base.startswith("http://localhost"):
            return jsonify({"status": "Rejected", "reason": "HARVESTER_BASE_URL must use https"}), 503
        try:
            resp = requests.post(
                f"{base}/api/yield/audit",
                headers={"Authorization": f"Bearer {admin}"},
                timeout=60,
            )
        except requests.RequestException as exc:
            return jsonify({"status": "Failed", "reason": exc.__class__.__name__}), 502
        try:
            payload = resp.json()
        except ValueError:
            payload = None
        if resp.status_code != 200 or not isinstance(payload, dict) or "id" not in payload:
            return jsonify({"status": "Failed", "harvester_http_status": resp.status_code, "harvester": payload}), 502
        return jsonify({"status": "Executed", "report_id": payload["id"], "report": payload}), 200

    return jsonify({"status": "Unknown Directive"}), 400


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8080))
    app.run(host='0.0.0.0', port=port)
