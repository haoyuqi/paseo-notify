# Airflow daily report

[All examples](README.md) · [简体中文](airflow.zh-CN.md)

## Scenario

A scheduled sales report finishes early each morning. The team wants to read the PDF in the Inbox when work starts, without a wake-up alert.

## Example request

[Caller setup](README.md#connect-a-caller) · [Full response example](README.md#what-the-caller-receives)

1. Use the [report configuration](callers/airflow.json), which allows only PDF attachments. Supply the original token to the worker as `NOTIFY_TOKEN` through your secret store and set `NOTIFY_URL`.
2. Run this code inside the Python task after it closes the report file. Adjust `report.pdf` to the path for this run. Keeping the upload in that task gives it access to the file and avoids sending during DAG parsing.

```python
import base64, json, os, urllib.request
from pathlib import Path

pdf = base64.b64encode(Path("report.pdf").read_bytes()).decode("ascii")
payload = {"title": "Daily report", "body": "Report ready.", "silent": True,
           "attachments": [{"name": "report.pdf", "mime": "application/pdf", "base64": pdf}]}
req = urllib.request.Request(os.environ["NOTIFY_URL"], json.dumps(payload).encode(),
    headers={"Authorization": "Bearer " + os.environ["NOTIFY_TOKEN"], "Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=30) as response:
    print(response.status, json.load(response)["status"])
```

## Test and verify

Trigger the DAG manually. Look for `201 accepted` in the task log. Open **Daily report** in the Inbox, check for “Report ready.” and select `report.pdf` to preview today’s data. With `silent: true`, there is no system push.

For `400 invalid_attachment`, check that the PDF is complete, unencrypted and at most 4 MiB. For `403 forbidden_attachment`, check that the caller associated with the token allows PDF files.
