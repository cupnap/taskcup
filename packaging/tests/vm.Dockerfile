FROM debian:13-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    qemu-system-x86 qemu-utils cloud-image-utils openssh-client \
    && rm -rf /var/lib/apt/lists/*
ENTRYPOINT ["qemu-system-x86_64"]
