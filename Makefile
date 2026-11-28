.PHONY: build test run version demo demo-cluster demo-stop populate otel-logs ttl-demo load screenshots site site-preview site-publish docker clean release

BIN := bin/clickview

VERSION    := $(shell cat VERSION.txt)
COMMIT     := $(shell git rev-parse --short HEAD 2>/dev/null || echo unknown)
DIRTY      := $(shell git rev-parse --git-dir >/dev/null 2>&1 && git rev-parse HEAD >/dev/null 2>&1 && { git diff --quiet HEAD || echo -dirty; })
BUILD_DATE := $(shell date -u +%Y-%m-%dT%H:%M:%SZ)
LDFLAGS    := -s -w -X main.commit=$(COMMIT)$(DIRTY) -X main.buildDate=$(BUILD_DATE)

build:
	go build -ldflags "$(LDFLAGS)" -o $(BIN) .

test:
	go vet ./...
	go test ./...
	node --check web/static/app.js

version:
	@echo $(VERSION) $(COMMIT)$(DIRTY)

run: build
	./$(BIN) run -c config.yaml

# A local 4-node ClickHouse cluster (2 shards x 2 replicas + Keeper) using
# only the `clickhouse` binary, with demo data. Data lives in ./.demo.
demo-cluster:
	scripts/demo-cluster.sh start
	scripts/populate.sh -n 400000

demo-stop:
	scripts/demo-cluster.sh stop

# The demo cluster + some live query load + clickview on http://127.0.0.1:8090
demo: build demo-cluster
	scripts/load.sh & ./$(BIN) run -c config.demo.yaml; kill %1 2>/dev/null || true

# Fill test tables on a real cluster (bash + curl only).
#   make populate CH_URL=https://ch1:8443 CH_USER=admin CH_PASSWORD=... CLUSTER=prod ARGS="-n 5000000"
populate:
	scripts/populate.sh $(ARGS)

# OpenTelemetry logs test table (otel.otel_logs) with generated data.
#   make otel-logs ARGS="-n 50m -d 14"        (see scripts/otel-logs.sh -h)
otel-logs:
	scripts/otel-logs.sh $(ARGS)

# TTL situations on the demo cluster, for the TTL page.
ttl-demo:
	scripts/ttl-demo.sh

# Keep a few long queries, inserts and a mutation running (for the Queries page).
load:
	scripts/load.sh

# Needs `make demo` running in another terminal and Chrome installed.
screenshots:
	scripts/screenshots.sh http://127.0.0.1:8090 docs/screenshots

# ---- Product site (site/), deployed to GitHub Pages by .github/workflows/pages.yml
SITE_PORT ?= 8000
PAGES_URL := https://hartfordfive.github.io/clickview/

# Copy the current UI screenshots into the site (the Pages workflow does the same).
site:
	@cp docs/screenshots/*.png site/assets/screens/
	@echo "site/ ready ($$(ls site/assets/screens | wc -l | tr -d ' ') screenshots)"

# Preview the site on http://localhost:8000 (SITE_PORT=9000 to change).
site-preview: site
	@echo "site on http://localhost:$(SITE_PORT)  (Ctrl+C to stop)"
	python3 -m http.server $(SITE_PORT) --bind 127.0.0.1 --directory site

# Deploy what is on origin/main right now. Pushing changes under site/ or
# docs/screenshots/ to main also deploys on its own. Needs the GitHub CLI (gh).
site-publish:
	@command -v gh >/dev/null || { echo "needs the GitHub CLI: brew install gh && gh auth login"; exit 1; }
	@git diff --quiet HEAD -- site docs/screenshots .github || echo "warning: uncommitted changes in site/ won't be published (commit and push first)"
	@git fetch -q origin main && [ -z "$$(git log --oneline origin/main..HEAD)" ] || echo "warning: local commits not on origin/main won't be published (git push first)"
	gh workflow run pages.yml --ref main
	@sleep 3; gh run list --workflow pages.yml --limit 1
	@echo "follow it with: gh run watch   site: $(PAGES_URL)"

docker:
	docker build --build-arg COMMIT=$(COMMIT)$(DIRTY) --build-arg BUILD_DATE=$(BUILD_DATE) \
		-t clickview:$(VERSION) -t clickview:latest .

# Cross-compile for the popular OS/CPU combos and package each one as
#   dist/clickview-<version>-<os>-<arch>.tgz
PLATFORMS ?= linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 windows/amd64 windows/arm64
RELEASE_FILES := config.example.yaml README.md SETUP.md VERSION.txt LICENSE

release:
	@rm -rf dist && mkdir -p dist
	@for p in $(PLATFORMS); do \
		os=$${p%/*}; arch=$${p#*/}; ext=; \
		[ "$$os" = windows ] && ext=.exe; \
		name=clickview-$(VERSION)-$$os-$$arch; \
		echo "building $$name.tgz"; \
		mkdir -p dist/$$name || exit 1; \
		CGO_ENABLED=0 GOOS=$$os GOARCH=$$arch go build -trimpath -ldflags "$(LDFLAGS)" \
			-o dist/$$name/clickview$$ext . || exit 1; \
		cp $(RELEASE_FILES) dist/$$name/ || exit 1; \
		COPYFILE_DISABLE=1 tar -C dist -czf dist/$$name.tgz $$name || exit 1; \
		rm -r dist/$$name; \
	done
	@cd dist && { command -v sha256sum >/dev/null && sha256sum *.tgz || shasum -a 256 *.tgz; } > SHA256SUMS
	@ls -lh dist

clean:
	rm -rf bin dist
