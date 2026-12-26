FROM restic/restic:0.20.0 AS restic

FROM curlimages/curl:8.12.1
COPY --from=restic /usr/bin/restic /usr/bin/restic
COPY run.sh /usr/local/bin/paseo-notify-restic
USER root
RUN chmod 0755 /usr/bin/restic /usr/local/bin/paseo-notify-restic

ENTRYPOINT ["/usr/local/bin/paseo-notify-restic"]
