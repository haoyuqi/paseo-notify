import assert from "node:assert/strict";

// Keep the submitter credential out of all client processes.
for (const sensitive of [false, true]) {
  const response = await fetch(`http://127.0.0.1:${process.env.PASEO_NOTIFY_TEST_HTTP_PORT}/v1/notifications`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env.PASEO_NOTIFY_FIXTURE_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      title: sensitive ? "Private report" : "Build completed",
      body: sensitive ? "Synthetic detail only" : "Synthetic summary",
      silent: true,
      sensitive,
    }),
  });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).status, "accepted");
}
