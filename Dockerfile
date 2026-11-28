FROM golang:1.24 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
# Passed by `make docker`; .git is usually not in the build context.
ARG COMMIT=unknown
ARG BUILD_DATE=unknown
RUN CGO_ENABLED=0 go build -buildvcs=false \
    -ldflags "-s -w -X main.commit=${COMMIT} -X main.buildDate=${BUILD_DATE}" -o /clickview .

FROM gcr.io/distroless/static:nonroot
COPY --from=build /clickview /clickview
EXPOSE 8080
ENTRYPOINT ["/clickview"]
CMD ["run", "-c", "/etc/clickview/config.yaml"]
