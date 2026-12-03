# cartridge — common tasks. `make help` for a summary.

.PHONY: help toolchain cartridges demos test test-js test-rust test-tape serve arcade clean

help:
	@grep -E '^[a-z-]+:.*##' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-12s %s\n", $$1, $$2}'

toolchain: ## fetch the WASI SDK (one-time, ~335MB; needed to rebuild C/C++ cartridges)
	./scripts/fetch-toolchain.sh

cartridges: ## rebuild all cartridges into their sites
	cargo build -p minimal-cartridge --target wasm32-unknown-unknown --release
	cp target/wasm32-unknown-unknown/release/minimal_cartridge.wasm cartridges/minimal-rust/site/minimal.wasm
	./cartridges/box3d/build.sh
	./cartridges/box2d-port/build.sh
	./cartridges/sumo/build.sh

demos: ## run the native demo suite against the Box3D cartridge
	cargo run -p cartridge-console --release --example box3d

test: test-rust test-js test-tape ## run everything

test-rust: ## cargo tests + native demo suite (uses committed cartridges/box3d/site/box3d.wasm)
	cargo test --release
	cargo run -p cartridge-console --release --example box3d

test-js: ## V8 host tests — hashes must match the native output
	node js/test.mjs cartridges/box3d/site/box3d.wasm
	node js/test.mjs cartridges/sumo/site/sumo.wasm
	node cartridges/sumo/test.mjs

test-tape: ## tape format: unit tests + Rust<->JS cross-file golden check
	cargo test -p cartridge-tape --release
	node js/test-tape.mjs
	cargo run -p cartridge-tape --release --example golden -- write target/tape-golden-rs.tape
	node js/test-tape.mjs check target/tape-golden-rs.tape
	node js/test-tape.mjs write target/tape-golden-js.tape
	cargo run -p cartridge-tape --release --example golden -- check target/tape-golden-js.tape

serve: ## serve the demo pages at http://localhost:8631/web/
	python3 -m http.server 8631

arcade: ## run the networked arcade for the box3d game site
	cargo run -p cartridge-arcade --release -- --wasm cartridges/box3d/site/box3d.wasm

clean:
	cargo clean
