# One-shot OpenSSH recipe for local LucidSSH QA (linux/amd64).
# Pinned by digest; rebuilt only when this recipe changes.
FROM debian:trixie-slim@sha256:ab3b3c8c5159eebfca4376430132d53c4d425f869c765ecbe47177a030da575d

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssh-server passwd nftables \
    && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* \
    && adduser --disabled-password --gecos '' --uid 10001 --home /home/qa --shell /bin/sh qa \
    && install -d -m 0700 -o root -g root /run/lucidssh-qa

COPY entrypoint.sh /usr/local/bin/lucidssh-entrypoint
RUN chmod 0755 /usr/local/bin/lucidssh-entrypoint

ENTRYPOINT ["/usr/local/bin/lucidssh-entrypoint"]
CMD ["serve"]
