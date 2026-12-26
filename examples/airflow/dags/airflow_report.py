from __future__ import annotations

import base64
import hashlib
import json
import os
import urllib.error
import urllib.request
from datetime import datetime

from airflow import DAG
from airflow.operators.python import PythonOperator


def build_pdf(lines: list[str]) -> bytes:
    """Build a small, valid one-page PDF using only the Python standard library."""
    commands = ["BT", "/F1 12 Tf", "50 740 Td"]
    for index, line in enumerate(lines):
        safe_line = line.encode("ascii", "replace").decode("ascii")
        safe_line = safe_line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        if index:
            commands.append("0 -20 Td")
        commands.append(f"({safe_line}) Tj")
    commands.append("ET")
    stream = "\n".join(commands).encode("ascii")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length " + str(len(stream)).encode("ascii") + b" >>\nstream\n" + stream + b"\nendstream",
    ]
    pdf = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for number, body in enumerate(objects, start=1):
        offsets.append(len(pdf))
        pdf.extend(f"{number} 0 obj\n".encode("ascii"))
        pdf.extend(body + b"\nendobj\n")
    xref_offset = len(pdf)
    pdf.extend(f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode("ascii"))
    for offset in offsets[1:]:
        pdf.extend(f"{offset:010d} 00000 n \n".encode("ascii"))
    pdf.extend(f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n".encode("ascii"))
    return bytes(pdf)


def create_and_send_report(**context: object) -> None:
    run_id = str(context["run_id"])
    report_name = "airflow-report.pdf"
    report = build_pdf(
        [
            "Synthetic Apache Airflow run report",
            f"DAG: {context['dag'].dag_id}",
            "Result: completed",
        ]
    )

    token_path = os.environ.get("PASEO_NOTIFY_TOKEN_FILE", "/run/secrets/airflow.token")
    with open(token_path, encoding="utf-8") as token_file:
        token = token_file.read().strip()
    if not token:
        raise RuntimeError("Paseo Notify token file is empty")
    endpoint = os.environ.get("PASEO_NOTIFY_URL", "http://notify:6766/v1/notifications")
    event_key = "airflow-report-" + hashlib.sha256(run_id.encode("utf-8")).hexdigest()[:32]
    payload = {
        "eventKey": event_key,
        "title": "Airflow report generated",
        "body": "Synthetic Apache Airflow report generated successfully.",
        "source": "airflow",
        "severity": "info",
        "silent": True,
        "attachments": [{
            "name": report_name,
            "mime": "application/pdf",
            "base64": base64.b64encode(report).decode("ascii"),
        }],
    }
    request = urllib.request.Request(
        endpoint,
        data=json.dumps(payload, separators=(",", ":")).encode("utf-8"),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            result = json.loads(response.read())
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"Paseo Notify rejected the Airflow report (HTTP {error.code})") from None
    except urllib.error.URLError:
        raise RuntimeError("Airflow could not reach Paseo Notify") from None

    if result.get("status") != "accepted" or not result.get("id"):
        raise RuntimeError("Paseo Notify did not accept the silent report")
    status_request = urllib.request.Request(
        f"{endpoint}/{result['id']}",
        headers={"Authorization": f"Bearer {token}"},
        method="GET",
    )
    try:
        with urllib.request.urlopen(status_request, timeout=30) as response:
            status = json.loads(response.read())
    except (urllib.error.HTTPError, urllib.error.URLError):
        raise RuntimeError("Airflow could not verify the submitted report") from None
    if status.get("id") != result["id"] or status.get("status") != "accepted":
        raise RuntimeError("Paseo Notify status lookup did not confirm acceptance")


with DAG(
    dag_id="paseo_notify_airflow_report",
    description="Generate a synthetic PDF report and submit it silently to Paseo Notify",
    start_date=datetime(2024, 1, 1),
    schedule="@daily",
    catchup=False,
    tags=["paseo-notify", "integration-example"],
) as dag:
    PythonOperator(
        task_id="generate_pdf_and_submit_silent_notification",
        python_callable=create_and_send_report,
    )
