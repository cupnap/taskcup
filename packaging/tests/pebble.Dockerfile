FROM golang:1.24-alpine AS build
RUN CGO_ENABLED=0 GOPROXY=https://proxy.golang.org GOSUMDB=sum.golang.org \
    go install github.com/letsencrypt/pebble/v2/cmd/pebble@v2.8.0

FROM alpine:3.22
COPY --from=build /go/bin/pebble /usr/local/bin/pebble
USER 65534:65534
ENTRYPOINT ["/usr/local/bin/pebble"]
