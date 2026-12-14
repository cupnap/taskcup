FROM node:22
RUN apt-get update && apt-get install -y --no-install-recommends fonts-dejavu-core fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@10.28.2
WORKDIR /work
RUN install -d -m 1777 /home/node/.taskcup-attachments /home/node/.taskcup-audit /home/node/.taskcup-backups /home/node/.taskcup-restore-uploads
USER node
