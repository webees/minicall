FROM rust:1.99-slim-bookworm@sha256:f2c004e3d2d8b547e8cf7ffbc29205385f4e71d23e53e4e383065db5e9f822cd AS build
WORKDIR /app
COPY api/Cargo.toml api/Cargo.lock ./
COPY api/src ./src
RUN cargo build --locked --release

FROM gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f
COPY --from=build /app/target/release/minicall-api /app/server
COPY LICENSE /app/LICENSE
EXPOSE 8080
ENTRYPOINT ["/app/server"]
