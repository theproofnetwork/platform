# A trusted test verifier that follows the F-003 verifier contract.
# Its behavior is picked by the submission's module name (see verifier.sh).
FROM alpine:3.22
COPY verifier.sh /verifier.sh
ENTRYPOINT ["/bin/sh", "/verifier.sh"]
