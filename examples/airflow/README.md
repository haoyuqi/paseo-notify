# Apache Airflow

**English** · [简体中文](README.zh-CN.md)

## Scenario

The `paseo_notify_airflow_report` DAG runs daily, creates a synthetic one-page PDF report, and submits it as a silent Paseo Notify event. The notification stays unread in the Inbox without an operating-system push. The DAG checks the submission response and then looks up the event status with the same caller credential.

## Prerequisites

- Apache Airflow 2.10.5, with its scheduler running for daily execution. This is the version used for the integration test.
- The Airflow worker must share a private Docker network with Paseo Notify and resolve the daemon as `notify` on port `6766`. Do not publish the notification listener on a host port for this example.
- The DAG uses only Python standard-library modules in addition to Airflow.

## Configure Paseo Notify

Read the [shared setup](../README.md#set-up-one-caller). Run these commands once from the repository root on the daemon host.

```sh
node examples/setup.mjs airflow
paseo plugin reload paseo-notify
```

The caller template in [`caller.json`](caller.json) permits the `airflow` source and PDF attachments, limits severity to `info`, and defaults to silent delivery. Keep the configured caller file private and reload Paseo Notify after creating it.

## Configure the caller

The helper installs the caller as `airflow.json` and creates owner-only `airflow.token` and `airflow.curl` files. Make the token available to the Airflow process as a read-only file; the DAG reads `/run/secrets/airflow.token` by default. Set `PASEO_NOTIFY_TOKEN_FILE` if the mounted path differs. Do not put the bearer token in DAG source, Airflow Variables, task arguments, or logs.

The endpoint defaults to `http://notify:6766/v1/notifications`. Set `PASEO_NOTIFY_URL` at runtime to override it. The caller file allows only `application/pdf` attachments, matching the generated report.

Place or mount [airflow_report.py](dags/airflow_report.py) in Airflow's configured `core.dags_folder`. Ensure the Airflow user can read the file and traverse its parent directories. If the DAG folder is customized, set `AIRFLOW__CORE__DAGS_FOLDER` for the Airflow process.

## Verify

Run the DAG in an initialized Airflow test environment.

```bash
airflow dags test paseo_notify_airflow_report "$(date -u +'%Y-%m-%dT%H:%M:%S+00:00')"
```

The DAG test executes the task and records a run in Airflow. A successful task means it generated the PDF, received an accepted response from `POST /v1/notifications`, and confirmed `accepted` with the authenticated status lookup. The event is silent and remains unread in the Paseo Notify Inbox. With the scheduler running, Airflow also creates runs on the DAG’s `@daily` schedule.

Open the attachment and check that it previews as a one-page PDF.

## Troubleshooting

- **401**: Check that the mounted token matches the generated `airflow.json` key and that Paseo Notify was reloaded after setup. Never print the token to diagnose authentication.
- **403**: Confirm the caller permits the `airflow` source and `application/pdf` attachments.
- **400 invalid attachment**: Confirm the task sends the generated PDF as `application/pdf`; the server validates the PDF before accepting it.
- **Connection or name-resolution failure**: Attach the Airflow worker to the same private Docker network and verify the daemon alias `notify` and port `6766` are reachable from that worker.
- **DAG missing or import error**: Check that `airflow_report.py` is in Airflow’s configured DAG folder and review `airflow dags list-import-errors`.
