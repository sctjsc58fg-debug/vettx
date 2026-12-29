# All tasks run inside Docker. Nothing is installed on the host.
# Usage:  make <target>          (macOS/Linux)
# Windows (PowerShell): use the docker compose commands in README.md verbatim.

COMPOSE = docker compose --profile dev
DC = COMPOSE=$(COMPOSE) docker compose

.PHONY: help build up down logs test typecheck lint dev shell ps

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