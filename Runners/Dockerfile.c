FROM alpine:3.20

LABEL org.opencontainers.image.source="https://github.com/leighkun147/CloudExecBox"

# Install GCC and standard C headers/libraries
RUN apk add --no-cache gcc musl-dev

WORKDIR /code
RUN chown 65534:65534 /code

USER 65534:65534

CMD ["sh"]