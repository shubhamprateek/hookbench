FROM golang:1.27.5-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY main.go http.go store.go postgres.go export.go ./
COPY web/ web/
RUN CGO_ENABLED=1 go build -buildvcs=false -trimpath -o /hookbench .

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data && chown 10001:10001 /data
COPY --from=build /hookbench /usr/local/bin/hookbench
USER 10001:10001
ENV HOOKBENCH_DB=/data/hookbench.sqlite3
EXPOSE 8080
ENTRYPOINT ["hookbench", "--bind", "0.0.0.0"]
