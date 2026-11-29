# Keep the existing server major version and data format; add only pgvector.
FROM postgres:19.0@sha256:4ea94de574c17f0372722806c949757050fbb1cd7648410fe45d6bba275cc00e
COPY install-pgvector.sh /tmp/install-pgvector.sh
RUN sh /tmp/install-pgvector.sh && rm /tmp/install-pgvector.sh
