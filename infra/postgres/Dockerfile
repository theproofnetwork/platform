# Keep the existing server major version and data format; add only pgvector.
FROM postgres:19.0
COPY install-pgvector.sh /tmp/install-pgvector.sh
RUN sh /tmp/install-pgvector.sh && rm /tmp/install-pgvector.sh
