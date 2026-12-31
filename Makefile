# All tasks run inside Docker. Nothing is installed on the host.
# Usage:  make <target>          (macOS/Linux)
# Windows (PowerShell): use the docker compose commands in README.md verbatim.

COMPOSE = docker compose --profile dev
DC = COMPOSE=$(COMPOSE) docker compose

.PHONY: help build up down logs test typecheck lint dev shell ps fuzz webhooks-sync

help:
	@grep -E '^[a-zA-Z_-]+:' Makefile | cut -d: -f1

build:
	docker compose build

up:
	docker compose up -d --build

down:
	docker compose down

logs:
	docker compose logs -f api

test:
	$(COMPOSE) run --rm dev node --test tests/

typecheck:
	$(COMPOSE) run --rm dev npm run typecheck

lint:
	$(COMPOSE) run --rm dev npm run lint

ps:
	docker compose ps

dev:
	$(COMPOSE) up dev -d

shell:
	$(COMPOSE) exec dev sh
# Live API fuzzing runs INSIDE the compose network (api hostname, DATABASE_URL
# already set for Prisma in-container user verification). Nothing on the host.
fuzz:
	$(COMPOSE) run --rm -e API_BASE=http://api:3000 -e HAVE_DB=1 dev node scripts/fuzz-audit-2026.mjs

offensive-fuzz:
	$(COMPOSE) run --rm -e API_BASE=http://api:3000 dev node scripts/offensive-curl-fuzz.mjs

# Register/refresh Alchemy Notify webhooks (incl. BITCOIN_MAINNET/TESTNET4).
# Reads ALCHEMY_NOTIFY_AUTH_TOKEN + ALCHEMY_WEBHOOK_URL from .env (dev env_file).
webhooks-sync:
	$(COMPOSE) run --rm dev node scripts/alchemy-webhook-sync.mjs
