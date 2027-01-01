.PHONY: check setup agent tools auth keepalive keepalive-install keepalive-uninstall lab smoke smoke-hermes smoke-long smoke-installed backend backend-update backend-rollback install connect update check-update uninstall refresh dashboard menubar bench

backend:
	integrations/backend/build.sh

backend-update: backend
	integrations/backend/update.sh

backend-rollback:
	integrations/backend/update.sh --rollback

update:
	node integrations/update.mjs

check-update:
	node integrations/update.mjs --check

install:
	integrations/install.sh

connect:
	integrations/install.sh --connect

uninstall:
	node integrations/uninstall.mjs

refresh:
	node integrations/serve.mjs --refresh

dashboard:
	node integrations/dashboard.mjs

menubar:
	sh integrations/macos/build.sh

bench:
	node lab/gateway.mjs

integrations/installer/node_modules/yaml: integrations/installer/package-lock.json
	npm ci --prefix integrations/installer --ignore-scripts --no-audit --no-fund

check: integrations/installer/node_modules/yaml
	node --test integrations/*.test.mjs

setup:
	node integrations/gemini-web.mjs setup

agent:
	node integrations/gemini-web.mjs agent

tools:
	node integrations/gemini-web.mjs tools check

auth:
	node integrations/gemini-web.mjs auth status

keepalive:
	node integrations/keepalive.mjs run

keepalive-install:
	node integrations/keepalive.mjs install

keepalive-uninstall:
	node integrations/keepalive.mjs uninstall

lab:
	node lab/lab.mjs prepare

smoke: integrations/installer/node_modules/yaml
	RUN_HARNESSES=1 node --test integrations/*.test.mjs

smoke-hermes:
	RUN_HERMES=1 node --test integrations/harness.test.mjs

smoke-long:
	RUN_LONG=1 node --test integrations/harness.test.mjs

smoke-installed: integrations/installer/node_modules/yaml
	RUN_INSTALLED=1 node --test integrations/harness.test.mjs
