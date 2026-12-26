# Airflow 发送日报

[全部示例](README.zh-CN.md) · [English](airflow.md)

## 示例场景

每天早上，Airflow 生成一份销售日报。团队希望上班后在收件箱里读 PDF，生成时无需打扰任何人。

## 调用示例

[调用方配置步骤](README.zh-CN.md#接入一个调用方) · [完整响应示例](README.zh-CN.md#调用方收到什么)

1. 使用[日报配置](callers/airflow.json)，它只允许 PDF 附件。通过密钥管理把原始 Token 注入执行任务的 worker，变量名为 `NOTIFY_TOKEN`，同时设置 `NOTIFY_URL`。
2. 在生成日报的 Python 函数内，等文件写完并关闭后执行以下代码。把 `report.pdf` 改为本次运行的文件路径。放在同一任务里可以直接读取文件，也能避免 DAG 解析时误发。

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

## 试发与结果

手动触发一次 DAG，任务日志应输出 `201 accepted`。打开收件箱里的 **Daily report**，正文为 “Report ready.”，点 `report.pdf` 预览当天数据。这里设置了 `silent: true`，没有系统推送。

若返回 `400 invalid_attachment`，先确认 PDF 已完整写入、未加密且不超过 4 MiB。若返回 `403 forbidden_attachment`，检查当前 Token 对应的配置是否允许 PDF。
