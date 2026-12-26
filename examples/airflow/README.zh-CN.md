# Apache Airflow

[English](README.md) · **简体中文**

## 场景

`paseo_notify_airflow_report` DAG 每天运行一次，生成一页合成 PDF 报告，并将其作为静默 Paseo Notify 事件提交。通知会以未读状态留在收件箱中，不会发送操作系统推送。DAG 会检查提交响应，并使用同一调用方凭据查询事件状态。

## 前置条件

- Apache Airflow 2.10.5；如需按日执行，需运行 Airflow scheduler。本集成已使用 Apache Airflow 2.10.5 实际验证。
- Airflow worker 必须与 Paseo Notify 位于同一私有 Docker 网络，并能通过 `notify` 解析 daemon，访问端口 `6766`。此案例不应将通知监听器发布到宿主机端口。
- 除 Airflow 外，DAG 仅使用 Python 标准库模块。

## 配置 Paseo Notify

请先阅读[通用配置](../README.zh-CN.md#配置一个调用方)。在 daemon 所在机器的仓库根目录执行一次以下命令。

```sh
node examples/setup.mjs airflow
paseo plugin reload paseo-notify
```

[`caller.json`](caller.json) 模板允许 `airflow` 来源和 PDF 附件，将严重级别限制为 `info`，并默认使用静默投递。请保持已配置的调用方文件为私密文件，并在创建后重载 Paseo Notify。

## 配置调用方

助手会将调用方安装为 `airflow.json`，并创建仅所有者可访问的 `airflow.token` 与 `airflow.curl` 文件。请将 Token 以只读文件形式提供给 Airflow 进程；DAG 默认从 `/run/secrets/airflow.token` 读取。挂载路径不同时，可设置 `PASEO_NOTIFY_TOKEN_FILE`。不要将 Bearer Token 写入 DAG 源码、Airflow Variables、任务参数或日志。

默认接口为 `http://notify:6766/v1/notifications`。可在运行时设置 `PASEO_NOTIFY_URL` 进行覆盖。调用方配置仅允许 `application/pdf` 附件，与生成的报告类型一致。

请将 [airflow_report.py](dags/airflow_report.py) 放入或挂载到 Airflow 配置的 `core.dags_folder`。确保 Airflow 用户可以读取该文件并遍历其父目录。若自定义 DAG 目录，请为 Airflow 进程设置 `AIRFLOW__CORE__DAGS_FOLDER`。

## 验证

在已初始化的 Airflow 测试环境中运行以下命令。

```bash
airflow dags test paseo_notify_airflow_report "$(date -u +'%Y-%m-%dT%H:%M:%S+00:00')"
```

DAG 测试会执行任务，并在 Airflow 中记录一次运行。任务成功表示已生成 PDF、收到 `POST /v1/notifications` 的已接受响应，并通过带认证的状态查询确认状态为 `accepted`。该事件以静默方式投递，并在 Paseo Notify 收件箱中保持未读。运行 scheduler 后，Airflow 也会按 DAG 的 `@daily` 计划创建运行。

打开事件附件，确认能预览一页 PDF。

## 故障排查

- **401**：检查挂载的 Token 是否与生成的 `airflow.json` 密钥匹配，并确认设置后已重载 Paseo Notify。排查认证时不要输出 Token。
- **403**：确认调用方允许 `airflow` 来源和 `application/pdf` 附件。
- **400 invalid attachment**：确认任务以 `application/pdf` 发送生成的 PDF；服务端会在接受前校验 PDF。
- **连接或名称解析失败**：将 Airflow worker 接入同一私有 Docker 网络，并确认 worker 能访问 daemon 别名 `notify` 和端口 `6766`。
- **找不到 DAG 或导入错误**：确认 `airflow_report.py` 位于 Airflow 配置的 DAG 目录中，并查看 `airflow dags list-import-errors`。
