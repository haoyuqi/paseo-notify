#!/bin/sh
set -u
waited=0
while [ ! -r /run/secrets/jenkins.curl ] && [ "$waited" -lt 30 ]; do
  sleep 1
  waited=$((waited + 1))
done
test -r /run/secrets/jenkins.curl

rm -f "$WORKSPACE/jenkins-failure.png"

set +e
node /opt/paseo-jenkins/synthetic-failure.cjs
check_status=$?
set -e

if [ "$check_status" -eq 0 ]; then
  echo 'Expected the synthetic Playwright assertion to fail.' >&2
  exit 2
fi
if [ "$check_status" -ne 1 ] || [ ! -s "$WORKSPACE/jenkins-failure.png" ]; then
  echo 'Playwright failed before producing the expected screenshot.' >&2
  exit 2
fi

bash /opt/paseo-jenkins/notify-failure.sh
exit 1
